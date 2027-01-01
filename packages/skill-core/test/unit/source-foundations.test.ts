import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Cause, Effect, Exit, Fiber, Layer, Option, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { systemError } from "effect/PlatformError";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  processIdentity,
  processIdentitySchema,
  processStatus,
  runProcess,
} from "../../src/runtime/process";
import { publicFailure } from "../../src/errors";
import { withFileLock } from "../../src/storage/file-lock";

const fixture = async () => {
  return mkdtemp(join(tmpdir(), "skctl-foundations-"));
};

const run = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.runPromiseExit(Effect.provide(effect, BunServices.layer));

const successOf = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`Expected success, got ${Cause.pretty(exit.cause)}`);
  return exit.value;
};

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
        ?._tag
    : undefined;

// The lock cases consume the state batch's withFileLock contract (state-api.md):
// an effect-returning lock with fiber interruption instead of AbortSignal.
test("file lock serializes independent callers and permits same-task reentry", async () => {
  const path = join(await fixture(), "operation.lock");
  const order: number[] = [];
  await Effect.runPromise(
    Effect.all(
      [1, 2, 3].map((id) =>
        withFileLock(
          path,
          Effect.gen(function* () {
            order.push(id);
            yield* withFileLock(
              path,
              Effect.sync(() => {
                order.push(-id);
              }),
            );
            yield* Effect.sleep(10);
          }),
        ),
      ),
      { concurrency: "unbounded" },
    ),
  );
  expect(order).toHaveLength(6);
  for (let index = 0; index < order.length; index += 2)
    expect(order[index + 1]).toBe(-order[index]!);
  await expect(readFile(path)).rejects.toHaveProperty("code", "ENOENT");
});

test("unknown lock ownership is retained, and an interrupted waiter cannot remove a live lock", async () => {
  const path = join(await fixture(), "operation.lock");
  await writeFile(path, "unreadable owner");
  const timeout = await Effect.runPromiseExit(withFileLock(path, Effect.void, { timeoutMs: 25 }));
  expect(failureTag(timeout)).toBe("LOCK_TIMEOUT");
  expect(await readFile(path, "utf8")).toBe("unreadable owner");
  const fiber = Effect.runFork(withFileLock(path, Effect.void));
  // Let the acquisition pass its first masked attempt before interrupting.
  await Bun.sleep(25);
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(publicFailure(exit.cause)).toEqual({
      code: "CANCELLED",
      message: "Operation cancelled",
    });
  }
  expect(await readFile(path, "utf8")).toBe("unreadable owner");
});

test("process runner returns binary output", async () => {
  const exit = await run(
    runProcess({
      cmd: [process.execPath, "-e", "process.stdout.write(new Uint8Array([0,255,10]))"],
    }),
  );
  const result = successOf(exit);
  expect([...result.stdout]).toEqual([0, 255, 10]);
  expect(result.status).toBe(0);
});

test("process runner interruption is a pure interrupt and owns the child", async () => {
  const fiber = Effect.runFork(
    Effect.provide(
      runProcess({ cmd: [process.execPath, "-e", "setInterval(()=>{},1000)"] }),
      BunServices.layer,
    ),
  );
  await Bun.sleep(150);
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(publicFailure(exit.cause)).toEqual({
      code: "CANCELLED",
      message: "Operation cancelled",
    });
  }
});

test("process runner fails bounded stdout without leaking the excess", async () => {
  const exit = await run(
    runProcess({
      cmd: [process.execPath, "-e", "process.stdout.write('x'.repeat(70000))"],
      maxOutputBytes: 1024,
    }),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(publicFailure(exit.cause)).toEqual({
      code: "TEXT_TOO_LARGE",
      message: "Process output exceeds its limit",
    });
  }
});

test("process runner truncates unbounded stderr instead of failing", async () => {
  const exit = await run(
    runProcess({
      cmd: [process.execPath, "-e", "process.stderr.write('e'.repeat(80000))"],
    }),
  );
  const result = successOf(exit);
  expect(result.status).toBe(0);
  expect(result.stderr.length).toBeLessThanOrEqual(64 * 1024);
  expect(result.stderr.length).toBeGreaterThan(0);
});

test("process runner pipes input into the child stdin", async () => {
  const exit = await run(
    runProcess({
      cmd: [
        process.execPath,
        "-e",
        "const c=[];process.stdin.on('data',d=>c.push(d)).on('end',()=>process.stdout.write(Buffer.concat(c)))",
      ],
      input: new Uint8Array([1, 2, 3, 250]),
    }),
  );
  const result = successOf(exit);
  expect(result.status).toBe(0);
  expect([...result.stdout]).toEqual([1, 2, 3, 250]);
});

test("process runner reports a missing executable as a spawn failure with its errno", async () => {
  const exit = await run(runProcess({ cmd: ["skctl-definitely-missing-executable"] }));
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const failure = Cause.findErrorOption(exit.cause);
    expect(failure._tag).toBe("Some");
    if (failure._tag === "Some") {
      expect(failure.value).toMatchObject({ _tag: "SPAWN_FAILED", code: "ENOENT" });
      expect((failure.value as { message: string }).message).not.toContain(
        "skctl-definitely-missing-executable",
      );
    }
  }
});

test("a concurrent pipe drain failure wins over cancellation and is sanitized", async () => {
  const token = `drain-${Math.random().toString(36).slice(2)}`;
  const wrapped = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const base = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) =>
        Effect.map(base.spawn(command), (handle) => {
          const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
          if (!args.some((arg) => arg.includes(token))) return handle;
          return {
            ...handle,
            stdout: Stream.fromEffect(
              Effect.andThen(
                Effect.sleep(40),
                Effect.fail(
                  systemError({
                    _tag: "Unknown",
                    module: "ChildProcess",
                    method: "spawn.stdout",
                    description: `fixture pipe read failed; token=${token}-secret`,
                  }),
                ),
              ),
            ),
          };
        }),
      );
    }),
  ).pipe(Layer.provide(BunServices.layer));
  const fiber = Effect.runFork(
    Effect.provide(
      runProcess({
        cmd: [process.execPath, "-e", `setInterval(()=>{},1000); void "${token}"`],
      }),
      wrapped,
    ),
  );
  await Bun.sleep(120);
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(publicFailure(exit.cause)).toEqual({
      code: "CLEANUP_FAILED",
      message: "Process pipe drain failed",
    });
    expect(Cause.pretty(exit.cause)).not.toContain(`${token}-secret`);
  }
});

test.skipIf(process.platform !== "linux")(
  "process identity tracks the same process and rejects a recycled pid",
  async () => {
    const identity = await Effect.runPromise(processIdentity(process.pid));
    expect(identity.pid).toBe(process.pid);
    expect(identity.startToken).toBeTruthy();
    expect(await Effect.runPromise(processStatus(identity))).toBe("active");
    expect(await Effect.runPromise(processStatus({ ...identity, startToken: "1" }))).toBe("dead");
    expect(await Effect.runPromise(processStatus({ pid: process.pid }))).toBe("unknown");
  },
);

test("process identity schema accepts a plain pid and an optional start token", async () => {
  const { Schema } = await import("effect");
  expect(Schema.is(processIdentitySchema)({ pid: 1 })).toBe(true);
  expect(Schema.is(processIdentitySchema)({ pid: 1, startToken: "42" })).toBe(true);
  expect(Schema.is(processIdentitySchema)({ pid: 0 })).toBe(false);
  expect(Schema.is(processIdentitySchema)({ pid: 1.5 })).toBe(false);
});
