import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, ManagedRuntime, Option } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CleanupFailed } from "../../src/errors";
import {
  ConfigInvalid,
  coreLayer,
  getWorkspace,
  InvalidArgument,
  publicFailure,
  TextTooLarge,
  WorkspaceEnv,
  type CoreDomainError,
} from "../../src/index";
import { environmentLayer, SourceEnv } from "../../src/runtime/environment";
import { State } from "../../src/storage/state";

test.serial("a managed application resolves one state service and the host's project", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-managed-core-"));
  const previous = process.env.SKCTL_STATE_DIR;
  const stateRoot = join(root, "state");
  try {
    process.env.SKCTL_STATE_DIR = stateRoot;
    const runtime = ManagedRuntime.make(
      coreLayer({
        cwd: root,
        project: ".",
        userConfigPath: join(root, "config.jsonc"),
        githubApiBaseUrl: "https://api.example.com",
      }),
    );
    try {
      const first = await runtime.runPromise(State);
      expect(first.root).toBe(stateRoot);
      const exit = await runtime.runPromiseExit(getWorkspace());
      if (Exit.isFailure(exit)) throw new Error(publicFailure(exit.cause).message);
      expect(exit.value.value.project).toEqual({ resolution: "explicit", root });
      expect(await runtime.runPromise(State)).toBe(first);
      expect((await runtime.runPromise(SourceEnv)).githubApiBaseUrl).toBe(
        "https://api.example.com",
      );
      const spawner = await runtime.runPromise(ChildProcessSpawner.ChildProcessSpawner);
      expect(spawner.spawn).toBeFunction();
    } finally {
      await runtime.dispose();
    }
  } finally {
    if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test.serial("invalid state configuration fails before the CLI action runs", async () => {
  const previous = process.env.SKCTL_STATE_DIR;
  let started = false;
  try {
    process.env.SKCTL_STATE_DIR = "relative";
    const action = Effect.gen(function* () {
      started = true;
      yield* State;
    });
    const exit = await Effect.runPromiseExit(Effect.provide(action, coreLayer({ cwd: "/work" })));
    if (Exit.isSuccess(exit)) throw new Error("Expected invalid state configuration");
    expect(started).toBe(false);
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(InvalidArgument);
    expect(publicFailure(exit.cause)).toEqual({
      code: "INVALID_ARGUMENT",
      message: "SKCTL_STATE_DIR must be absolute",
    });
  } finally {
    if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = previous;
  }
});

test("workspace and source services expose only their own host inputs", async () => {
  const workspace = { cwd: "/work", project: "app", userConfigPath: "/user/config.jsonc" };
  const source = {
    sourceTransport: (url: string) => `mirror:${url}`,
    githubApiBaseUrl: "https://api.example.com",
  };
  const host = { ...workspace, ...source, proxy: "https://user:secret@proxy.example.com" };
  const program = Effect.gen(function* () {
    return { workspace: yield* WorkspaceEnv, source: yield* SourceEnv };
  });
  const result = await Effect.runPromise(Effect.provide(program, environmentLayer(host)));
  expect(result).toEqual({ workspace, source });
});

test("a reusable operation resolves transport from the current invocation", async () => {
  const origin = "https://example.com/team";
  const operation = Effect.gen(function* () {
    const { sourceTransport } = yield* SourceEnv;
    return sourceTransport?.(origin) ?? origin;
  });
  const mirror = environmentLayer({ cwd: "/a", sourceTransport: () => "file:///mirror" });
  const direct = environmentLayer({ cwd: "/b" });
  const results = await Effect.runPromise(
    Effect.all([Effect.provide(operation, mirror), Effect.provide(operation, direct)], {
      concurrency: "unbounded",
    }),
  );
  expect(results).toEqual(["file:///mirror", origin]);
});

test("a bounded read exposes its size to preview but only the safe failure to the host", () => {
  const read = Effect.gen(function* () {
    return yield* new TextTooLarge({ message: "Read limit exceeded", byteLength: 1025 });
  });
  const preview = read.pipe(
    Effect.catchTag("TEXT_TOO_LARGE", (error) => Effect.succeed(error.byteLength)),
  );
  expect(Effect.runSync(preview)).toBe(1025);
  const exit = Effect.runSyncExit(read);
  if (Exit.isSuccess(exit)) throw new Error("Expected the bounded read to fail");
  expect(publicFailure(exit.cause)).toEqual({
    code: "TEXT_TOO_LARGE",
    message: "Read limit exceeded",
  });
});

test("an update rejection retains its diagnostic for the TUI without rendering it", () => {
  const error = new ConfigInvalid({
    message: "Update metadata was rejected",
    diagnostics: [
      {
        code: "UPDATE_NOT_APPLIED",
        severity: "warning",
        message: "Installed content was kept",
        subject: { kind: "installed-skill", address: { source: "team", path: "review" } },
      },
    ],
  });
  const cause: Cause.Cause<CoreDomainError> = Cause.fail(error);
  expect(publicFailure(cause)).toEqual({ code: "CONFIG_INVALID", message: error.message });
  expect(Option.getOrThrow(Cause.findErrorOption(cause)).diagnostics?.[0]?.subject).toEqual({
    kind: "installed-skill",
    address: { source: "team", path: "review" },
  });
});

test("a failed release takes priority over the operation failure and interruption", async () => {
  const use = new InvalidArgument({ message: "Invalid revision" });
  const cleanup = new CleanupFailed({ message: "Process pipe drain failed" });
  const exit = await Effect.runPromiseExit(
    Effect.acquireUseRelease(
      Effect.void,
      () => Effect.failCause(Cause.combine(Cause.interrupt(), Cause.fail(use))),
      () => Effect.fail(cleanup),
    ),
  );
  if (Exit.isSuccess(exit)) throw new Error("Expected release to fail");
  expect(publicFailure(exit.cause)).toEqual({ code: "CLEANUP_FAILED", message: cleanup.message });
  expect(Cause.hasInterrupts(exit.cause)).toBe(true);
  expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBe(use);
});

test("only pure interruption reports cancellation", () => {
  const cancelled = Cause.interrupt();
  const failure = new InvalidArgument({ message: "Expected a remote origin" });
  expect(publicFailure(cancelled).code).toBe("CANCELLED");
  expect(publicFailure(Cause.combine(cancelled, Cause.fail(failure)))).toEqual({
    code: "INVALID_ARGUMENT",
    message: failure.message,
  });
});

test("defects are private even when combined with a typed failure", () => {
  const defect = Cause.die(new Error("provider token=secret"));
  const failure = Cause.fail(new InvalidArgument({ message: "Invalid revision" }));
  for (const cause of [Cause.empty, defect, Cause.combine(failure, defect)]) {
    expect(publicFailure(cause)).toEqual({ code: "INTERNAL", message: "Internal error" });
  }
});
