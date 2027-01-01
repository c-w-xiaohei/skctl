import * as api from "../../src/index";
import { coreLayer } from "../../src/index";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { getSystemErrorMap } from "node:util";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { State, StateCoordinator } from "../../src/storage/state";
import { withFileLock } from "../../src/storage/file-lock";
import { snapshotId } from "../snapshot-fixture";
import { bindingDigest, canonicalRemoteOrigin } from "../../src/source/identity";
import { setContentHookForTest } from "../../src/content/operations";

// Injected filesystem failures are real errno-shaped system errors: the
// numeric errno is resolved from the platform error map by name, never
// hardcoded. A WriteFailed/ReadFailed boundary only explains errno-bearing
// failures; keeping injections errno-shaped tests the production path.
const systemError = (name: string, message: string): NodeJS.ErrnoException => {
  const entry = [...getSystemErrorMap()].find(([, [code]]) => code === name);
  if (!entry) throw new Error(`Platform has no errno named ${name}`);
  const error = new Error(message) as NodeJS.ErrnoException;
  error.errno = entry[0];
  error.code = name;
  return error;
};

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
        ?._tag
    : undefined;
/** Embedded program wrapper: executes the composed program and reports failures. */
const programScript = (imports: string, body: string) => `${imports}
  import { Effect } from 'effect';
  const exit = await Effect.runPromiseExit(${body});
  if (exit._tag === 'Failure') { console.error(String(exit.cause)); process.exit(1) }`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-use-"));
  const source = join(root, "source");
  const state = new StateCoordinator(join(root, "state"));
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\nbody\n");
  const digest = snapshotId();
  await Effect.runPromise(state.publishSnapshot(digest, source));
  const installed = () =>
    Effect.succeed({
      source: "fixture",
      path: "",
      name: "fixture",
      description: "Fixture",
      kind: "remote" as const,
      snapshotId: digest,
      adoptedRevision: "a".repeat(40),
      bindingDigest: "b".repeat(64),
      identityEvidence: { status: "unavailable" as const },
    });
  return { root, state, digest, installed };
}

async function contentFixture() {
  const { root, state, digest, installed } = await fixture();
  const origin = await Effect.runPromise(canonicalRemoteOrigin("https://example.test/repo"));
  const source = { kind: "git" as const, origin, root: "", ref: "main" };
  await writeFile(
    join(root, "skctl.jsonc"),
    JSON.stringify({
      sources: { fixture: source },
      collections: { c: { members: { s: { source: "fixture", path: "skill" } } } },
      use: ["c"],
      agents: { opencode: "managed" },
    }),
  );
  const item = await Effect.runPromise(installed());
  await Effect.runPromise(
    state.write(
      {
        configs: {},
        installed: [{ ...item, path: "skill", bindingDigest: bindingDigest(source) }],
      },
      0,
    ),
  );
  const layer = Layer.mergeAll(
    BunServices.layer,
    Layer.succeed(State, state),
    Layer.succeed(api.WorkspaceEnv, {
      cwd: root,
      project: root,
      userConfigPath: join(root, "global.jsonc"),
    }),
  );
  const snapshot = join(state.root, "snapshots", digest, "root");
  return { root, state, layer, snapshot };
}

test.serial("cancelled runSkill holds both roots until copy settles and skips spawn", async () => {
  const { root, state, layer, snapshot } = await contentFixture();
  const controller = new AbortController();
  const copying = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const cp = fs.cp;
  const copy = spyOn(fs, "cp").mockImplementation(async (from, to, options) => {
    await cp(from, to, options);
    if (from === snapshot) {
      copying.resolve(String(to));
      await release.promise;
    }
  });
  const spawn = spyOn(Bun, "spawn");
  const pending = Effect.runPromiseExit(
    Effect.provide(
      api.runSkill({ selector: "c:s", argv: [process.execPath, "-e", "void 0"] }),
      layer,
    ),
    { signal: controller.signal },
  );
  try {
    const destination = await Promise.race([copying.promise, pending]);
    if (typeof destination !== "string") throw new Error("Skill copy did not start");
    controller.abort();
    // Drop the installed reference so only the in-flight reader can protect the snapshot.
    await Effect.runPromise(state.write({ configs: {}, installed: [] }, 1));
    await Effect.runPromise(state.gc());
    expect(await readdir(join(state.root, "uses"))).toHaveLength(1);
    expect(await fs.readFile(join(destination, "SKILL.md"))).toEqual(
      await fs.readFile(join(snapshot, "SKILL.md")),
    );
    release.resolve();
    const exit = await pending;
    if (Exit.isSuccess(exit)) throw new Error("Expected copy interruption");
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(await readdir(join(state.root, "uses"))).toEqual([]);
    expect(await readdir(join(state.root, "runs"))).toEqual([]);
    await Effect.runPromise(state.gc());
    expect(await Bun.file(join(snapshot, "SKILL.md")).exists()).toBe(false);
  } finally {
    release.resolve();
    await pending;
    spawn.mockRestore();
    copy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

async function downloadFixture() {
  const { root, layer, snapshot } = await contentFixture();
  const parent = join(root, "downloads");
  const output = join(parent, "result.md");
  await mkdir(parent);
  await writeFile(output, "original");
  const download = Effect.provide(
    api.downloadResource({ selector: "c:s", path: "SKILL.md", output, force: true }),
    layer,
  );
  return { root, parent, output, download, snapshot };
}

for (const step of ["write", "sync", "close", "rename"] as const) {
  for (const outcome of ["failure", "interruption"] as const) {
    test.serial(
      `download ${step} ${outcome} closes once and leaves only complete output`,
      async () => {
        const { root, parent, output, download, snapshot } = await downloadFixture();
        const controller = new AbortController();
        const error = systemError("EIO", `Injected ${step} failure`);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const events: string[] = [];
        const intercept = async (operation: typeof step) => {
          if (operation !== step) return;
          if (outcome === "failure") throw error;
          entered.resolve();
          await release.promise;
        };
        const { open, rename } = fs;
        const handle = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
          const file = await open(path, flags, mode);
          if (dirname(String(path)) !== parent) return file;
          const write = file.writeFile.bind(file);
          const sync = file.sync.bind(file);
          const close = file.close.bind(file);
          file.writeFile = async (data, options) => {
            await write(step === "write" ? "partial" : data, options);
            await intercept("write");
            events.push("written");
          };
          file.sync = async () => {
            await sync();
            await intercept("sync");
            events.push("synced");
          };
          file.close = async () => {
            events.push("closing");
            await close();
            await intercept("close");
            events.push("closed");
          };
          return file;
        });
        const publish = spyOn(fs, "rename").mockImplementation(async (from, to) => {
          if (to === output) {
            events.push("renaming");
            await intercept("rename");
          }
          await rename(from, to);
          if (to === output) events.push("renamed");
        });
        const pending = Effect.runPromiseExit(download, { signal: controller.signal });
        try {
          if (outcome === "interruption") {
            if ((await Promise.race([entered.promise, pending])) !== undefined)
              throw new Error(`Download did not reach ${step}`);
            controller.abort();
            expect(await fs.readFile(output, "utf8")).toBe("original");
            expect(await readdir(parent)).toHaveLength(2);
            if (step === "write" || step === "sync") expect(events).not.toContain("closing");
            release.resolve();
          }
          const exit = await pending;
          if (Exit.isSuccess(exit)) throw new Error(`Expected ${outcome} during ${step}`);
          if (outcome === "failure") {
            expect(Cause.hasDies(exit.cause)).toBe(false);
            const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as
              | { _tag?: string; message?: string }
              | undefined;
            expect(failure?._tag).toBe("WRITE_FAILED");
            expect(failure?.message).toContain("EIO");
            expect(failure?.message).not.toContain(`Injected ${step} failure`);
          } else {
            expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          }
          const published = step === "rename" && outcome === "interruption";
          const staged = ["written", "synced", "closing", "closed"];
          const failures = {
            write: ["closing", "closed"],
            sync: ["written", "closing", "closed"],
            close: ["written", "synced", "closing"],
            rename: [...staged, "renaming"],
          };
          if (outcome === "failure") expect(events).toEqual(failures[step]);
          else expect(events).toEqual(published ? [...staged, "renaming", "renamed"] : staged);
          expect(await fs.readFile(output, "utf8")).toBe(
            published ? await fs.readFile(join(snapshot, "SKILL.md"), "utf8") : "original",
          );
          expect(await readdir(parent)).toEqual(["result.md"]);
        } finally {
          release.resolve();
          await pending;
          publish.mockRestore();
          handle.mockRestore();
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  }
}

test.serial("download preserves a temporary file when exclusive open loses a race", async () => {
  const { root, parent, output, download } = await downloadFixture();
  const open = fs.open;
  let occupied: string | undefined;
  const collision = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (dirname(String(path)) === parent && flags === "wx") {
      occupied = String(path);
      await writeFile(path, "other writer", { flag: "wx" });
    }
    return open(path, flags, mode);
  });
  try {
    const exit = await Effect.runPromiseExit(download);
    if (Exit.isSuccess(exit) || !occupied) throw new Error("Expected a temporary file collision");
    const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as
      | { _tag?: string; message?: string }
      | undefined;
    expect(failure?._tag).toBe("WRITE_FAILED");
    expect(failure?.message).toContain("EEXIST");
    expect(await fs.readFile(occupied, "utf8")).toBe("other writer");
    expect(await fs.readFile(output, "utf8")).toBe("original");
  } finally {
    collision.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.serial(
  "download refuses to publish a different file placed at the temporary name",
  async () => {
    const { root, parent, output, download } = await downloadFixture();
    const open = fs.open;
    let replaced: string | undefined;
    const swap = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const file = await open(path, flags, mode);
      if (dirname(String(path)) === parent) {
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          replaced = String(path);
          await fs.rename(path, join(root, "moved"));
          await writeFile(path, "other writer", { flag: "wx" });
        };
      }
      return file;
    });
    try {
      const exit = await Effect.runPromiseExit(download);
      expect(failureTag(exit)).toBe("WRITE_FAILED");
      if (!replaced) throw new Error("Expected the temporary file to be replaced");
      expect(await fs.readFile(replaced, "utf8")).toBe("other writer");
      expect(await fs.readFile(output, "utf8")).toBe("original");
    } finally {
      swap.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.serial(
  "download preserves a reused temporary name after rename reports a late failure",
  async () => {
    const { root, output, download, snapshot } = await downloadFixture();
    const rename = fs.rename;
    const failure = systemError("EIO", "Late rename failure");
    let reused: string | undefined;
    const publish = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === output) {
        reused = String(from);
        await writeFile(from, "other writer", { flag: "wx" });
        throw failure;
      }
    });
    try {
      const exit = await Effect.runPromiseExit(download);
      if (Exit.isSuccess(exit) || !reused) throw new Error("Expected a late rename failure");
      const collision = Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as
        | { _tag?: string; message?: string }
        | undefined;
      expect(collision?._tag).toBe("WRITE_FAILED");
      expect(collision?.message).toContain("EIO");
      expect(collision?.message).not.toContain("Late rename failure");
      expect(await fs.readFile(reused, "utf8")).toBe("other writer");
      expect(await fs.readFile(output)).toEqual(await fs.readFile(join(snapshot, "SKILL.md")));
    } finally {
      publish.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

for (const step of ["file", "directory"] as const) {
  test.serial(`a failed use ${step} sync cannot leave a permanent GC barrier`, async () => {
    if (step === "directory" && process.platform === "win32") return;
    const { root, state, digest, installed } = await fixture();
    const uses = join(state.root, "uses");
    let consumed = false;
    const open = fs.open;
    const fault = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const file = await open(path, flags, mode);
      if (step === "file" ? dirname(String(path)) === uses : path === uses) {
        file.sync = async () => {
          throw new Error("Failed to sync use");
        };
      }
      return file;
    });
    try {
      const exit = await Effect.runPromiseExit(
        state.withInstalledRoot(installed, () =>
          Effect.sync(() => {
            consumed = true;
          }),
        ),
      );
      expect(failureTag(exit)).toBe("WRITE_FAILED");
      expect(consumed).toBe(false);
      expect(await readdir(uses)).toEqual([]);
      await Effect.runPromise(state.gc());
      expect(
        await Bun.file(join(state.root, "snapshots", digest, "root", "SKILL.md")).exists(),
      ).toBe(false);
    } finally {
      fault.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test.serial(
  "readers can cancel their first lock wait without registering a use",
  async () => {
    const { root, state, installed } = await fixture();
    const lock = join(state.root, "mutation.lock");
    const controller = new AbortController();
    await writeFile(lock, "unverifiable owner");
    const link = fs.link;
    let attempts = 0;
    const waiting = spyOn(fs, "link").mockImplementation(async (from, to) => {
      try {
        await link(from, to);
      } finally {
        if (to === lock) {
          attempts++;
          controller.abort();
        }
      }
    });
    try {
      const exit = await Effect.runPromiseExit(
        state.withInstalledRoot(installed, () => Effect.void),
        {
          signal: controller.signal,
        },
      );
      if (Exit.isSuccess(exit)) throw new Error("Expected reader interruption");
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(attempts).toBe(1);
      expect(await Bun.file(lock).text()).toBe("unverifiable owner");
      const entries = await readdir(state.root);
      expect(entries).not.toContain("uses");
      expect(entries.filter((name) => name.endsWith(".owner"))).toEqual([]);
    } finally {
      waiting.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

test.serial("cancellation during unlock removes a use before the reader starts", async () => {
  const { root, state, installed } = await fixture();
  const lock = join(state.root, "mutation.lock");
  const controller = new AbortController();
  let consumed = false;
  const link = fs.link;
  const unlock = spyOn(fs, "link").mockImplementation(async (from, to) => {
    await link(from, to);
    if (to === `${lock}.election`) controller.abort();
  });
  try {
    const exit = await Effect.runPromiseExit(
      state.withInstalledRoot(installed, () =>
        Effect.sync(() => {
          consumed = true;
        }),
      ),
      { signal: controller.signal },
    );
    if (Exit.isSuccess(exit)) throw new Error("Expected reader interruption");
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(consumed).toBe(false);
    expect(await readdir(join(state.root, "uses"))).toEqual([]);
    expect(await Bun.file(lock).exists()).toBe(false);
  } finally {
    unlock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.serial(
  "interrupted readers unregister their use after a contended lock is released",
  async () => {
    const { root, state, installed } = await fixture();
    const lock = join(state.root, "mutation.lock");
    const controller = new AbortController();
    const reading = Promise.withResolvers<void>();
    const pending = Effect.runPromiseExit(
      state.withInstalledRoot(installed, () =>
        Effect.andThen(Effect.sync(reading.resolve), Effect.never),
      ),
      { signal: controller.signal },
    );
    try {
      if ((await Promise.race([reading.promise, pending])) !== undefined)
        throw new Error("Reader did not start");
      await Effect.runPromise(
        withFileLock(
          lock,
          Effect.promise(async () => {
            const link = fs.link;
            const waiting = Promise.withResolvers<void>();
            const observe = spyOn(fs, "link").mockImplementation(async (from, to) => {
              try {
                return await link(from, to);
              } finally {
                if (to === lock) waiting.resolve();
              }
            });
            try {
              controller.abort();
              if ((await Promise.race([waiting.promise, pending])) !== undefined)
                throw new Error("Skipped cleanup");
              expect(await readdir(join(state.root, "uses"))).toHaveLength(1);
            } finally {
              observe.mockRestore();
            }
          }),
        ),
      );
      const exit = await pending;
      if (Exit.isSuccess(exit)) throw new Error("Expected reader interruption");
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(await readdir(join(state.root, "uses"))).toEqual([]);
    } finally {
      controller.abort();
      await pending;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.serial("interrupted GC waits for a started tombstone deletion", async () => {
  const { root, state } = await fixture();
  const trash = join(state.root, "trash");
  const controller = new AbortController();
  const remove = fs.rm;
  let deleted = false;
  const cleanup = spyOn(fs, "rm").mockImplementation(async (path, options) => {
    if (dirname(String(path)) !== trash) return remove(path, options);
    controller.abort();
    await remove(path, options);
    deleted = true;
  });
  try {
    const exit = await Effect.runPromiseExit(state.gc(), { signal: controller.signal });
    if (Exit.isSuccess(exit)) throw new Error("Expected GC interruption");
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(deleted).toBe(true);
    expect(await readdir(trash)).toEqual([]);
  } finally {
    cleanup.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("USE-001/USE-002 creates a synced use only for a validated immutable snapshot and removes it", async () => {
  const value = await fixture();
  try {
    let record: Record<string, unknown> | undefined;
    await Effect.runPromise(
      value.state.withInstalledRoot(value.installed, () =>
        Effect.promise(async () => {
          const names = await readdir(join(value.state.root, "uses"));
          record = JSON.parse(await Bun.file(join(value.state.root, "uses", names[0]!)).text());
        }),
      ),
    );
    expect(record).toMatchObject({ snapshotId: value.digest, pid: process.pid });
    expect(typeof record?.startToken).toBe("string");
    expect(typeof record?.nonce).toBe("string");
    expect(await readdir(join(value.state.root, "uses"))).toEqual([]);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});
test("Snapshot allocation IDs reject collisions without overwriting content", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-digest-"));
  const state = join(root, "state");
  const source = join(root, "source");
  try {
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\none\n");
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    process.env.SKCTL_STATE_DIR = state;
    const coordinator = new StateCoordinator(state);
    const digest = snapshotId();
    const escaped = await Effect.runPromiseExit(coordinator.publishSnapshot("../escape", source));
    expect(failureTag(escaped)).toBe("INVALID_ARGUMENT");
    expect(
      await Bun.file(join(state, "snapshots", "0".repeat(64), "root", "SKILL.md")).exists(),
    ).toBe(false);
    await Effect.runPromise(coordinator.publishSnapshot(digest, source));
    const original = await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).text();
    await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\ntwo\n");
    const collision = await Effect.runPromiseExit(coordinator.publishSnapshot(digest, source));
    expect(failureTag(collision)).toBe("DESTINATION_EXISTS");
    expect(await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).text()).toBe(
      original,
    );
    expect(await Effect.runPromise(coordinator.snapshotRoot(digest))).toContain(digest);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("USE-001/GC-001 public content read holds a use barrier against public GC", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-use-process-"));
  const state = join(root, "state");
  const source = join(root, "source");
  const global = join(root, "global.jsonc");
  try {
    await mkdir(source);
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: remote\ndescription: Remote\n---\nbody\n",
    );
    await writeFile(global, "{}\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          remote: { kind: "git", origin: "https://example.test/repo", root: "", ref: "main" },
        },
        collections: { c: { members: { s: { source: "remote", path: "skill" } } } },
        use: ["c"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const digest = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(digest, source));
    // canonicalRemoteOrigin is an Effect in the source batch; the fixture
    // executes it so the recorded binding digest matches runtime resolution.
    const canonicalOrigin = await Effect.runPromise(
      canonicalRemoteOrigin("https://example.test/repo"),
    );
    await Effect.runPromise(
      new StateCoordinator(state).write(
        {
          configs: {},
          installed: [
            {
              source: "remote",
              path: "skill",
              name: "remote",
              description: "Remote",
              kind: "remote",
              snapshotId: digest,
              bindingDigest: bindingDigest({
                kind: "git",
                origin: canonicalOrigin,
                root: "",
                ref: "main",
              }),
              adoptedRevision: "a".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/repo",
                originRelativeSkillRoot: "skill",
              },
            },
          ],
        },
        0,
      ),
    );
    const entry = join(import.meta.dir, "../../src/index.ts");
    const gcScript = programScript(
      `import { gc, coreLayer } from ${JSON.stringify(entry)};`,
      `Effect.provide(gc(), coreLayer({ cwd: '/' }))`,
    );
    setContentHookForTest(async () => {
      expect(await readdir(join(state, "uses"))).toHaveLength(1);
      // Remove the state reference during the read: only its live use protects it.
      const coordinator = new StateCoordinator(state);
      await Effect.runPromise(
        Effect.gen(function* () {
          const current = yield* coordinator.read();
          yield* coordinator.write({ configs: {}, installed: [] }, current.generation);
        }),
      );
      const gc = Bun.spawn({
        cmd: [process.execPath, "-e", gcScript],
        env: { ...process.env, SKCTL_STATE_DIR: state },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await gc.exited).toBe(0);
      expect(await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).exists()).toBe(
        true,
      );
    });
    try {
      expect(
        (
          await Effect.runPromise(
            Effect.provide(
              api.readResource({ selector: "c:s", path: "SKILL.md" }),
              coreLayer({ cwd: root, userConfigPath: global }),
            ),
          )
        ).text,
      ).toContain("body");
    } finally {
      setContentHookForTest();
    }
    expect(await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).exists()).toBe(
      true,
    );
    process.env.SKCTL_STATE_DIR = state;
    await Effect.runPromise(
      Effect.provide(
        api.removeMember({
          level: "project",
          collection: "c",
          name: "s",
        }),
        coreLayer({ cwd: root, userConfigPath: global }),
      ),
    );
    await Effect.runPromise(
      Effect.provide(api.gc(), coreLayer({ cwd: root, userConfigPath: global })),
    );
    expect(await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).exists()).toBe(
      false,
    );
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("GC-003 retains unknown tombstones and a later same-digest public publication is independent", async () => {
  const value = await fixture();
  try {
    await mkdir(join(value.state.root, "trash", "unknown"), { recursive: true });
    await writeFile(join(value.state.root, "trash", "unknown", "owner"), "unknown");
    await Effect.runPromise(value.state.gc());
    expect(await Bun.file(join(value.state.root, "trash", "unknown", "owner")).exists()).toBe(true);
    await Effect.runPromise(value.state.gc());
    await Effect.runPromise(value.state.publishSnapshot(value.digest, join(value.root, "source")));
    expect(
      await Bun.file(
        join(value.state.root, "snapshots", value.digest, "root", "SKILL.md"),
      ).exists(),
    ).toBe(true);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});
test("GC-003 public collection crash retains a recorded tombstone until a later collector proves ownership dead", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-trash-crash-"));
  const state = join(root, "state");
  const source = join(root, "source");
  try {
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\n");
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    process.env.SKCTL_STATE_DIR = state;
    const digest = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(digest, source));
    delete process.env.SKCTL_STATE_DIR;
    const entry = join(import.meta.dir, "../../src/index.ts");
    const script = programScript(
      `import {spyOn} from 'bun:test';import * as fs from 'node:fs/promises';
      import {gc, coreLayer} from ${JSON.stringify(entry)};const rename=fs.rename;
      spyOn(fs,'rename').mockImplementation(async(a,b)=>{await rename(a,b);if(String(b).endsWith('/content'))process.exit(97)});`,
      `Effect.provide(gc(), coreLayer({ cwd: '/' }))`,
    );
    const child = Bun.spawn({
      cmd: [process.execPath, "--eval", script],
      env: { ...process.env, SKCTL_STATE_DIR: state },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(
      await Promise.race([
        child.exited,
        Bun.sleep(5000).then(() => {
          child.kill();
          return -1;
        }),
      ]),
    ).toBe(97);
    expect((await readdir(join(state, "trash"))).length).toBe(1);
    process.env.SKCTL_STATE_DIR = state;
    await Effect.runPromise(Effect.provide(api.gc(), coreLayer({ cwd: root })));
    expect((await readdir(join(state, "trash")).catch(() => [])).length).toBe(0);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("GC-001..003 retains malformed uses conservatively and collects only after ownership is knowable", async () => {
  const value = await fixture();
  const deadSource = join(value.root, "dead");
  try {
    await mkdir(deadSource);
    await writeFile(join(deadSource, "SKILL.md"), "---\nname: dead\ndescription: Dead\n---\n");
    const dead = snapshotId();
    await Effect.runPromise(value.state.publishSnapshot(dead, deadSource));
    expect(
      await Bun.file(join(value.state.root, "snapshots", dead, "root", "SKILL.md")).exists(),
    ).toBe(true);
    await mkdir(join(value.state.root, "uses"), { recursive: true });
    await writeFile(join(value.state.root, "uses", "malformed.json"), "not json");
    await Effect.runPromise(value.state.gc());
    expect(
      await Bun.file(
        join(value.state.root, "snapshots", value.digest, "root", "SKILL.md"),
      ).exists(),
    ).toBe(true);
    expect(
      await Bun.file(join(value.state.root, "snapshots", dead, "root", "SKILL.md")).exists(),
    ).toBe(true);
    expect(await Bun.file(join(value.state.root, "uses", "malformed.json")).exists()).toBe(true);
    await rm(join(value.state.root, "uses", "malformed.json"));
    await Effect.runPromise(value.state.gc());
    expect(
      await Bun.file(join(value.state.root, "snapshots", dead, "root", "SKILL.md")).exists(),
    ).toBe(false);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});
