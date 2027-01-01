import * as api from "../../src/index";
import { coreLayer } from "../../src/index";
import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber } from "effect";
import { ChildProcessSpawner } from "effect/process";
import * as BunServices from "@effect/platform-bun/BunServices";
import { runInteractiveProcess, runProcess } from "../../src/runtime/process";
import { publicFailure } from "../../src/errors";
import { run } from "../effect-kit";

test.serial(
  "content.run preserves real child signals and reaps a child interrupted during spawn",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-runtime-signal-"));
    const state = join(root, "state");
    const skill = join(root, "skills", "review");
    const previous = process.env.SKCTL_STATE_DIR;
    try {
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
      await writeFile(
        join(root, "skctl.jsonc"),
        JSON.stringify({
          sources: { local: { kind: "local", path: "./skills", root: "" } },
          collections: { c: { members: { review: { source: "local", path: "review" } } } },
          use: ["c"],
          agents: { opencode: "managed" },
        }),
      );
      process.env.SKCTL_STATE_DIR = state;
      const core = { cwd: root, userConfigPath: join(root, "global.jsonc") };
      await run(api.installSkills({ source: "local", paths: ["review"] }), core);
      const selector = "c:review";
      expect(
        await run(api.runSkill({ selector, argv: [process.execPath, "-e", "void 0"] }), core),
      ).toEqual({ selector, exitCode: 0, signal: null, cancelled: false });
      expect(await readdir(join(state, "runs"))).toEqual([]);
      if (process.platform !== "win32") {
        for (const signal of ["SIGTERM", "SIGKILL", "SIGUSR1"] as const) {
          const argv = ["/bin/sh", "-c", `kill -${constants.signals[signal]} $$`] as const;
          expect(await run(api.runSkill({ selector, argv }), core)).toEqual({
            selector,
            exitCode: 128 + constants.signals[signal],
            signal,
            cancelled: false,
          });
          expect(await readdir(join(state, "runs"))).toEqual([]);
        }
      }

      const controller = new AbortController();
      const original = Bun.spawn;
      const spawn = spyOn(Bun, "spawn").mockImplementation(
        new Proxy(original, {
          apply(target, receiver, args) {
            const child = Reflect.apply(target, receiver, args);
            // Interrupt after the OS has created a live child, before the handle is returned.
            controller.abort();
            return child;
          },
        }),
      );
      const program = Effect.provide(
        api.runSkill({ selector, argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"] }),
        coreLayer(core),
      );
      try {
        const before = await Effect.runPromiseExit(program, { signal: AbortSignal.abort() });
        if (Exit.isSuccess(before)) throw new Error("Expected pre-cancellation");
        expect(Cause.hasInterruptsOnly(before.cause)).toBe(true);
        expect(spawn).not.toHaveBeenCalled();
        expect(await readdir(join(state, "runs"))).toEqual([]);

        const outcome = await Effect.runPromiseExit(program, { signal: controller.signal });
        if (Exit.isSuccess(outcome)) throw new Error("Expected interruption during spawn");
        expect(Cause.hasInterruptsOnly(outcome.cause)).toBe(true);
        expect(spawn).toHaveBeenCalledTimes(1);
        const result = spawn.mock.results[0];
        if (result?.type !== "return") throw new Error("Expected a live child handle");
        if (process.platform !== "win32") {
          const signal = result.value.signalCode;
          expect(signal === "SIGTERM" || signal === constants.signals.SIGTERM).toBe(true);
          expect(await result.value.exited).toBe(128 + constants.signals.SIGTERM);
        } else expect(result.value.exitCode ?? result.value.signalCode).not.toBeNull();
        expect(await readdir(join(state, "runs"))).toEqual([]);
      } finally {
        const result = spawn.mock.results[0];
        spawn.mockRestore();
        if (result?.type === "return") {
          const child = result.value;
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      }
    } finally {
      if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
);
test.serial("a failed termination reports CLEANUP_FAILED ahead of cancellation", async () => {
  const controller = new AbortController();
  const spawn = spyOn(Bun, "spawn");
  const pending = Effect.runPromiseExit(
    runInteractiveProcess({ cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"] }),
    { signal: controller.signal },
  );
  const result = spawn.mock.results[0];
  spawn.mockRestore();
  if (result?.type !== "return") {
    controller.abort();
    await pending;
    throw new Error("Expected a live child handle");
  }
  const child = result.value;
  try {
    const kill = spyOn(child, "kill").mockImplementation(() => {
      throw new Error("private signal failure");
    });
    try {
      controller.abort();
      const exit = await pending;
      if (Exit.isSuccess(exit)) throw new Error("Expected child cleanup failure");
      expect(Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(publicFailure(exit.cause)).toEqual({
        code: "CLEANUP_FAILED",
        message: "Skill process did not exit after cancellation",
      });
      expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    } finally {
      kill.mockRestore();
    }
  } finally {
    controller.abort();
    child.kill("SIGKILL");
    await child.exited;
    await pending;
  }
});

test.skipIf(process.platform !== "linux")(
  "content.run preserves a real unnamed Linux signal number as text, not exit status",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-runtime-real-signal-"));
    const state = join(root, "state");
    const skill = join(root, "skills", "review");
    const previous = process.env.SKCTL_STATE_DIR;
    try {
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
      await writeFile(
        join(root, "skctl.jsonc"),
        JSON.stringify({
          sources: { local: { kind: "local", path: "./skills", root: "" } },
          collections: { c: { members: { review: { source: "local", path: "review" } } } },
          use: ["c"],
          agents: { opencode: "managed" },
        }),
      );
      process.env.SKCTL_STATE_DIR = state;
      const core = { cwd: root, userConfigPath: join(root, "global.jsonc") };
      await run(api.installSkills({ source: "local", paths: ["review"] }), core);
      // Linux x64 signal 35 is a real-time signal, not in Node's named constants.
      expect(Object.values(constants.signals)).not.toContain(35);
      const control = Bun.spawn(["/bin/sh", "-c", "kill -35 $$"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      expect(await control.exited).toBe(163);
      expect<unknown>(control.signalCode).toBe(35);
      const result = await run(
        api.runSkill({ selector: "c:review", argv: ["/bin/sh", "-c", "kill -35 $$"] }),
        core,
      );
      expect(result).toEqual({
        selector: "c:review",
        exitCode: 163,
        signal: "35",
        cancelled: false,
      });
      expect(await readdir(join(state, "runs"))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
);

// Supplementary runProcess-layer coverage. These cases do not replace the
// end-to-end assertions above; they pin the pipe-draining runner's own signal
// and escalation behavior.
const runCaptured = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.runPromiseExit(Effect.provide(effect, BunServices.layer));

test.skipIf(process.platform === "win32")(
  "a child terminated by a named signal reports 128 plus the signal number, not an exit status",
  async () => {
    for (const [name, script] of [
      ["SIGTERM", "kill -TERM $$"],
      ["SIGKILL", "kill -KILL $$"],
    ] as const) {
      const exit = await runCaptured(runProcess({ cmd: ["/bin/sh", "-c", script] }));
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        const expected = 128 + (constants.signals as Record<string, number>)[name]!;
        expect(exit.value.status).toBe(expected);
        expect(exit.value.status).not.toBe(0);
        expect(exit.value.status).not.toBe(1);
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a cancelled descendant that ignores SIGTERM is escalated and reaped",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-runtime-escalation-"));
    const pidFile = join(root, "pid");
    const fiber = Effect.runFork(
      Effect.provide(
        runProcess({
          cmd: [
            "/bin/sh",
            "-c",
            `trap 'exit 0' TERM; /bin/sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec >/dev/null 2>&1; while :; do sleep 1; done' & wait`,
          ],
        }),
        BunServices.layer,
      ),
    );
    try {
      for (let i = 0; i < 100 && !(await Bun.file(pidFile).exists()); i++) await Bun.sleep(10);
      expect(await Bun.file(pidFile).exists()).toBe(true);
      await Effect.runPromise(Fiber.interrupt(fiber));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit))
        expect(publicFailure(exit.cause)).toEqual({
          code: "CANCELLED",
          message: "Operation cancelled",
        });
      const pid = Number(await readFile(pidFile, "utf8"));
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      // The descendant is either fully reaped or at most a zombie of its dead parent.
      expect(!stat || /^\d+ \(.*\) Z /u.test(stat)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
