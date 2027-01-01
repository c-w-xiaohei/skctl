import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { constants } from "node:os";
import { Cause, Deferred, Effect, Exit, Fiber, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CleanupFailed, findCleanupFailure, raiseCleanup, TextTooLarge } from "../errors";

export const processIdentitySchema = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  startToken: Schema.optionalKey(Schema.String),
});
export type ProcessIdentity = Readonly<typeof processIdentitySchema.Type>;

export class SpawnFailed extends Schema.TaggedError<SpawnFailed>()("SPAWN_FAILED", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
}) {}

export interface ProcessRequest {
  readonly cmd: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly input?: Uint8Array;
  readonly maxOutputBytes?: number;
}

export interface ProcessResult {
  readonly status: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export const processIdentity = Effect.fnUntraced(function* (
  pid = process.pid,
): Effect.fn.Return<ProcessIdentity> {
  if (process.platform !== "linux") return { pid };
  const stat = yield* Effect.promise(() => readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""));
  if (!stat) return { pid };
  return { pid, startToken: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] };
});

export const processStatus = Effect.fnUntraced(function* (
  owner: ProcessIdentity,
): Effect.fn.Return<"active" | "dead" | "unknown"> {
  const current = yield* processIdentity(owner.pid);
  if (owner.startToken && current.startToken)
    return owner.startToken === current.startToken ? "active" : "dead";
  return yield* Effect.sync((): "dead" | "unknown" => {
    try {
      process.kill(owner.pid, 0);
      return "unknown";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
  });
});

// The platform spawn error message echoes the full command line; only the
// original errno may cross this boundary, everything else is a fixed message.
const spawnErrno = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const reason = (error as { readonly reason?: unknown }).reason;
  if (typeof reason !== "object" || reason === null) return undefined;
  const cause = (reason as { readonly cause?: unknown }).cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = (cause as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
};

const groupSignal = (group: number, value: NodeJS.Signals) =>
  Effect.sync(() => {
    try {
      process.kill(-group, value);
    } catch {
      // A dead group is the goal; anything else is decided by the liveness poll.
    }
  });

const hasLiveGroup = Effect.fnUntraced(function* (group: number): Effect.fn.Return<boolean> {
  if (process.platform !== "linux") {
    return yield* Effect.sync(() => {
      try {
        process.kill(-group, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    });
  }
  for (const name of yield* Effect.promise(() => readdir("/proc"))) {
    if (!/^\d+$/.test(name)) continue;
    const stat = yield* Effect.promise(() =>
      readFile(`/proc/${name}/stat`, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      }),
    );
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === group && !["Z", "X"].includes(fields[0]!)) return true;
  }
  return false;
});

const terminateTree = Effect.fnUntraced(function* (
  group: number,
): Effect.fn.Return<void, CleanupFailed> {
  if (process.platform === "win32") {
    const code = yield* Effect.promise(
      () =>
        new Promise<number | null>((resolve, reject) => {
          execFile("taskkill", ["/PID", String(group), "/T", "/F"], (error, _stdout, _stderr) => {
            if (!error) return resolve(0);
            const exit = (error as NodeJS.ErrnoException & { code?: number | string }).code;
            if (typeof exit === "number") return resolve(exit);
            reject(error);
          });
        }),
    );
    if (code !== 0) return yield* new CleanupFailed({ message: "Child tree cleanup failed" });
    return;
  }
  yield* groupSignal(group, "SIGTERM");
  yield* Effect.sleep(250);
  yield* groupSignal(group, "SIGKILL");
  const deadline = Date.now() + 1_000;
  while (yield* hasLiveGroup(group)) {
    if (Date.now() >= deadline)
      return yield* new CleanupFailed({ message: "Owned process group did not stop" });
    yield* Effect.sleep(10);
  }
});

const drainPipe = Effect.fnUntraced(function* (
  stream: Stream.Stream<Uint8Array, unknown>,
  limit: number,
  bounded: boolean,
  drainFailed: Deferred.Deferred<void>,
): Effect.fn.Return<Buffer, TextTooLarge | CleanupFailed> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  return yield* Stream.runForEach(stream, (bytes) => {
    if (bounded && bytes.length > limit - size)
      return new TextTooLarge({ message: "Process output exceeds its limit" });
    return Effect.sync(() => {
      const kept = bytes.subarray(0, Math.max(0, limit - size));
      if (kept.length) chunks.push(kept);
      size += kept.length;
    });
  }).pipe(
    Effect.map(() => Buffer.concat(chunks)),
    Effect.mapError((error) =>
      error instanceof TextTooLarge
        ? error
        : new CleanupFailed({ message: "Process pipe drain failed" }),
    ),
    Effect.tapError(() => Deferred.succeed(drainFailed, undefined)),
  );
});

const exitStatusNumber = (status: ChildProcessSpawner.ExitStatus): number => {
  if (status._tag === "Exited") return status.code;
  const signals = constants.signals as Record<string, number>;
  const value = signals[status.signal];
  // Unnamed realtime signals may not survive the platform boundary; see process-api.md.
  return 128 + (typeof value === "number" ? value : 0);
};

export interface InteractiveProcessRequest {
  readonly cmd: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
}

export interface InteractiveProcessResult {
  readonly exitCode: number;
  readonly signal: string | null;
  readonly cancelled: boolean;
}

const normalizeSignalCode = (signal: Bun.Subprocess["signalCode"]): string | null =>
  typeof signal === "number"
    ? (Object.entries(constants.signals).find(([, value]) => value === signal)?.[0] ??
      String(signal))
    : signal;

const waitForExit = (child: Pick<Bun.Subprocess, "exited">) =>
  Effect.tryPromise({
    try: () => child.exited,
    catch: () => new CleanupFailed({ message: "Skill process exit status unavailable" }),
  });

const stopInteractive = Effect.fnUntraced(function* (
  child: Pick<Bun.Subprocess, "exited" | "kill" | "exitCode" | "signalCode">,
) {
  const stopped = waitForExit(child).pipe(Effect.timeout(250), Effect.isSuccess);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Exit can race the signal. Only the child's exit promise confirms cleanup.
      }
    }
    if (yield* stopped) return;
  }
  return yield* new CleanupFailed({ message: "Skill process did not exit after cancellation" });
});

// Bun preserves unnamed numeric signals and the child's 128+n exit status.
// Register release before making the wait interruptible, including an abort inside spawn.
export const runInteractiveProcess = (
  request: InteractiveProcessRequest,
): Effect.Effect<InteractiveProcessResult, SpawnFailed | CleanupFailed> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn({
          cmd: [...request.cmd],
          cwd: request.cwd,
          env: request.env,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }),
      catch: (error) => {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        return new SpawnFailed({
          message: "Unable to spawn skill command",
          ...(typeof code === "string" ? { code } : {}),
        });
      },
    }),
    (child) =>
      Effect.map(waitForExit(child), (exitCode) => ({
        exitCode,
        signal: normalizeSignalCode(child.signalCode),
        cancelled: false,
      })),
    (child, exit) => (Exit.isFailure(exit) ? stopInteractive(child) : Effect.void),
  );

/** Owns the child group and both pipe drains until completion or verified cancellation. */
export const runProcess = Effect.fnUntraced(function* (
  request: ProcessRequest,
): Effect.fn.Return<
  ProcessResult,
  SpawnFailed | TextTooLarge | CleanupFailed,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return yield* Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const [commandName, ...args] = request.cmd;
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(commandName!, args, {
              cwd: request.cwd,
              env: request.env,
              // Input is written through the handle below; without input the
              // child gets a closed stdin, exactly like the old "ignore".
              stdin: request.input ? "pipe" : "ignore",
              stdout: "pipe",
              stderr: "pipe",
              detached: process.platform !== "win32",
              forceKillAfter: 250,
            }),
          )
          .pipe(
            Effect.mapError((error) => {
              const code = spawnErrno(error);
              return new SpawnFailed({
                message: "Process spawn failed",
                ...(code === undefined ? {} : { code }),
              });
            }),
          );
        // `spawn` failures keep the original errno for callers that probe for
        // missing executables, without exposing the command line echo.
        const group = Number(handle.pid);
        const drainFailed = yield* Deferred.make<void>();
        const stdoutFiber = yield* Effect.forkChild(
          drainPipe(handle.stdout, request.maxOutputBytes ?? 64 * 1024 * 1024, true, drainFailed),
        );
        const stderrFiber = yield* Effect.forkChild(
          drainPipe(handle.stderr, 64 * 1024, false, drainFailed),
        );
        const statusFiber = yield* Effect.forkChild(handle.exitStatus);
        const writerFiber = request.input
          ? yield* Effect.forkChild(
              Effect.ignore(Stream.run(Stream.succeed(request.input), handle.stdin)),
            )
          : undefined;
        const fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown>> = [
          stdoutFiber,
          stderrFiber,
          statusFiber,
          ...(writerFiber ? [writerFiber] : []),
        ];
        // Interruptible region: finish early on interruption or the first drain
        // failure, otherwise when exit status and both pipes have settled.
        const waitOutcome = yield* Effect.exit(
          restore(Effect.raceFirst(Fiber.awaitAll(fibers), Deferred.await(drainFailed))),
        );
        const interrupted = Exit.isFailure(waitOutcome);
        const needsTermination = interrupted || (yield* Deferred.isDone(drainFailed));
        // Uninterruptible final phase: terminate, then collect every outcome so a
        // real failure is never hidden by cancellation, matching allSettled order.
        // terminateTree runs inside the uninterruptible mask, so its exit can
        // only be a success or its typed cleanup failure.
        const termination = needsTermination ? yield* Effect.exit(terminateTree(group)) : undefined;
        const stdoutOutcome = yield* Fiber.await(stdoutFiber);
        const stderrOutcome = yield* Fiber.await(stderrFiber);
        const statusOutcome = yield* Fiber.await(statusFiber);
        if (writerFiber) yield* Fiber.await(writerFiber);
        // Inside the uninterruptible final phase a pending interruption would
        // replace a typed failure re-delivered at the next interruptible
        // boundary. Cleanup failures cross that boundary as a defect of the
        // same instance; every other failure keeps its exact original cause.
        const terminal = <E>(cause: Cause.Cause<E>): Effect.Effect<never, E | CleanupFailed> => {
          const cleanup = findCleanupFailure(cause);
          return cleanup ? raiseCleanup(cleanup) : Effect.failCause(cause);
        };
        if (termination && Exit.isFailure(termination)) return yield* terminal(termination.cause);
        if (Exit.isFailure(statusOutcome))
          return yield* terminal(
            Cause.fail(new CleanupFailed({ message: "Process exit status unavailable" })),
          );
        if (Exit.isFailure(stdoutOutcome)) return yield* terminal(stdoutOutcome.cause);
        if (Exit.isFailure(stderrOutcome)) return yield* terminal(stderrOutcome.cause);
        if (interrupted && Exit.isFailure(waitOutcome)) return yield* terminal(waitOutcome.cause);
        // Deliver any interruption that arrived while cleanup was shielded.
        yield* Effect.interruptible(Effect.void);
        return {
          status: exitStatusNumber(statusOutcome.value),
          stdout: stdoutOutcome.value,
          stderr: stderrOutcome.value,
        };
      }),
    ),
  );
});
