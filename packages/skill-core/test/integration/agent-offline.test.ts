import * as api from "../../src/index";
import { coreLayer, type CoreEnvironment } from "../../src/index";
import { expect, spyOn, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
// OWNER: source batch — validation helpers are lazy Effects run at this boundary.
import { bindingDigest, canonicalRemoteOrigin } from "../../src/source/identity";
import { StateCoordinator } from "../../src/storage/state";
import { snapshotId } from "../snapshot-fixture";

const execute = (environment: CoreEnvironment) => {
  const layer = coreLayer(environment);
  return <A, E>(program: Effect.Effect<A, E, import("effect").Layer.Success<typeof layer>>) =>
    Effect.runPromise(Effect.provide(program, layer));
};
const executeExit = (environment: CoreEnvironment) => {
  const layer = coreLayer(environment);
  return <A, E>(
    program: Effect.Effect<A, E, import("effect").Layer.Success<typeof layer>>,
    options?: { readonly signal?: AbortSignal },
  ) => Effect.runPromiseExit(Effect.provide(program, layer), options);
};
const failureTag = <E>(cause: Cause.Cause<E>): string | undefined =>
  (Option.getOrUndefined(Cause.findErrorOption(cause)) as { _tag?: string } | undefined)?._tag;

const isolatedCore = (root: string): CoreEnvironment => ({
  cwd: root,
  userConfigPath: join(root, "global.jsonc"),
  sourceTransport: () => {
    throw new Error("Agent must not acquire Sources");
  },
});
function remoteBindingDigest(origin: string, root = "") {
  return bindingDigest({
    kind: "git",
    origin: Effect.runSync(canonicalRemoteOrigin(origin)),
    root,
    ref: "main",
  });
}
test("AGT-001/AGT-002/CNT-001 uses only exposed installed Local content across all operations", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-"));
  const state = join(root, "state");
  try {
    const skill = join(root, "skills", "review");
    await mkdir(join(skill, "nested"), { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\nbody\n");
    await writeFile(join(skill, "nested", "note.txt"), "note");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: { source: { kind: "local", path: "./skills", root: "" } },
        collections: { engineering: { members: { review: { source: "source", path: "review" } } } },
        use: ["engineering"],
        agents: { opencode: "managed" },
      }),
    );
    const previous = process.env.SKCTL_STATE_DIR;
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const run = execute(core);
    const exit = executeExit(core);
    await run(api.installSkills({ source: "source", paths: ["review"] }));
    const selector = "engineering:review";
    expect((await run(api.loadSkill({ selector }))).text).toContain("body");
    expect(
      await run(api.listInstalledResources({ address: { source: "source", path: "review" } })),
    ).toContainEqual(expect.objectContaining({ path: "nested/note.txt", size: 4 }));
    expect((await run(api.readResource({ selector, path: "nested/note.txt" }))).text).toBe("note");
    const output = join(root, "output.txt");
    await run(api.downloadResource({ selector, path: "nested/note.txt", output, force: false }));
    expect(await Bun.file(output).text()).toBe("note");
    const rejected = await exit(api.loadSkill({ selector: "source:review" }));
    expect(Exit.isFailure(rejected)).toBe(true);
    if (Exit.isFailure(rejected)) expect(failureTag(rejected.cause)).toBe("SKILL_NOT_FOUND");
    process.env.SKCTL_STATE_DIR = previous;
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-033 browse refresh and Agent projection remain offline for Local and Remote materializations", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-trap-"));
  const state = join(root, "state");
  const local = join(root, "skills", "local");
  const remote = join(root, "acquired");
  const fetch = globalThis.fetch;
  try {
    await mkdir(local, { recursive: true });
    await mkdir(remote, { recursive: true });
    await writeFile(join(local, "SKILL.md"), "---\nname: local\ndescription: Local\n---\n");
    await writeFile(join(local, "note.txt"), "local");
    await writeFile(join(remote, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\n");
    await writeFile(join(remote, "note.txt"), "remote");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          local: { kind: "local", path: "./skills", root: "" },
          remote: { kind: "git", origin: "https://example.test/repo", root: "", ref: "main" },
        },
        collections: {
          c: {
            members: {
              local: { source: "local", path: "local" },
              remote: { source: "remote", path: "remote" },
            },
          },
        },
        use: ["c"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const run = execute(core);
    await run(api.installSkills({ source: "local", paths: ["local"] }));
    const digest = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(digest, remote));
    const coordinator = new StateCoordinator(state),
      current = await Effect.runPromise(coordinator.read());
    await Effect.runPromise(
      coordinator.write(
        {
          configs: {},
          installed: [
            ...current.installed,
            {
              source: "remote",
              path: "remote",
              name: "remote",
              description: "Remote",
              kind: "remote",
              snapshotId: digest,
              bindingDigest: remoteBindingDigest("https://example.test/repo"),
              adoptedRevision: "a".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/repo",
                originRelativeSkillRoot: "remote",
              },
            },
          ],
        },
        current.generation,
      ),
    );
    globalThis.fetch = (() => {
      throw new Error("network acquisition occurred");
    }) as unknown as typeof fetch;
    for (const selector of ["c:local", "c:remote"]) {
      await run(api.browseCatalog({ collection: "c" }));
      await run(api.searchSkills({ query: selector }));
      await run(api.loadSkill({ selector }));
      await run(
        api.listInstalledResources({
          address: { source: selector.slice(2), path: selector.slice(2) },
        }),
      );
      await run(api.readResource({ selector, path: "note.txt" }));
      await run(
        api.downloadResource({
          selector,
          path: "note.txt",
          output: join(root, `${selector.replace(":", "-")}.txt`),
          force: false,
        }),
      );
      await run(api.runSkill({ selector, argv: [process.execPath, "--eval", ""] }));
    }
  } finally {
    globalThis.fetch = fetch;
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("CNT-001 rejects invalid and oversized installed text without side effects", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-text-"));
  const state = join(root, "state");
  try {
    const skill = join(root, "skills", "review");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\nok\n");
    await writeFile(join(skill, "bad.txt"), Buffer.from([0xc3, 0x28]));
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: { source: { kind: "local", path: "./skills", root: "" } },
        collections: { engineering: { members: { review: { source: "source", path: "review" } } } },
        use: ["engineering"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    await execute(isolatedCore(root))(api.installSkills({ source: "source", paths: ["review"] }));
    await writeFile(join(skill, "large.txt"), Buffer.alloc(1048577, "x"));
    const core = isolatedCore(root);
    const exit = executeExit(core);
    const invalid = await exit(
      api.readResource({ selector: "engineering:review", path: "bad.txt" }),
    );
    expect(Exit.isFailure(invalid)).toBe(true);
    if (Exit.isFailure(invalid)) expect(failureTag(invalid.cause)).toBe("INVALID_UTF8");
    const oversized = await exit(
      api.readResource({ selector: "engineering:review", path: "large.txt" }),
    );
    expect(Exit.isFailure(oversized)).toBe(true);
    if (Exit.isFailure(oversized)) expect(failureTag(oversized.cause)).toBe("TEXT_TOO_LARGE");
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("AGT-001/002 USE-002 exposes all catalog and content operations from a Remote Snapshot only", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-remote-"));
  const state = join(root, "state");
  const source = join(root, "acquired");
  const output = join(root, "download.txt");
  const argv = join(root, "argv.json");
  try {
    await mkdir(join(source, "nested"), { recursive: true });
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: remote\ndescription: Remote review\n---\nbody\n",
    );
    await writeFile(join(source, "nested", "note.txt"), "note");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          remote: { kind: "git", origin: "https://example.test/skills", root: "", ref: "main" },
        },
        collections: { engineering: { members: { review: { source: "remote", path: "review" } } } },
        use: ["engineering"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const run = execute(core);
    const digest = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(digest, source));
    await Effect.runPromise(
      new StateCoordinator(state).write(
        {
          configs: {},
          installed: [
            {
              source: "remote",
              path: "review",
              name: "remote",
              description: "Remote review",
              kind: "remote",
              snapshotId: digest,
              bindingDigest: remoteBindingDigest("https://example.test/skills"),
              adoptedRevision: "a".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/skills",
                originRelativeSkillRoot: "review",
              },
            },
          ],
        },
        0,
      ),
    );
    const browsed = (await run(api.browseCatalog({ collection: "engineering" }))).value;
    expect(browsed).toMatchObject({ status: "available" });
    if (browsed.status === "available") expect(browsed.items).toHaveLength(1);
    expect((await run(api.searchSkills({ query: "remote" }))).value.results).toHaveLength(1);
    expect((await run(api.loadSkill({ selector: "engineering:review" }))).name).toBe("remote");
    expect(
      await run(api.listInstalledResources({ address: { source: "remote", path: "review" } })),
    ).toContainEqual(expect.objectContaining({ path: "nested/note.txt" }));
    expect(
      (await run(api.readResource({ selector: "engineering:review", path: "nested/note.txt" })))
        .text,
    ).toBe("note");
    await run(
      api.downloadResource({
        selector: "engineering:review",
        path: "nested/note.txt",
        output,
        force: false,
      }),
    );
    expect(await Bun.file(output).text()).toBe("note");
    // The --eval payload is a plain child script: it observes the run root and
    // the uses directory from outside Core and never executes any operation.
    const result = await run(
      api.runSkill({
        selector: "engineering:review",
        argv: [
          process.execPath,
          "--eval",
          `import { readdir } from "node:fs/promises"; await Bun.write(${JSON.stringify(argv)}, JSON.stringify({ argv: process.argv.slice(-2), uses: await readdir(${JSON.stringify(join(state, "uses"))}).catch(() => []) }))`,
          "one two",
          "$(not-a-shell)",
        ],
      }),
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(await Bun.file(argv).text())).toEqual({
      argv: ["one two", "$(not-a-shell)"],
      uses: [],
    });
    expect(await readdir(join(state, "uses"))).toEqual([]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("AGT-002 does not repair a missing or corrupt Remote Snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-remote-missing-"));
  const state = join(root, "state");
  const source = join(root, "acquired");
  try {
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          remote: { kind: "git", origin: "https://example.test/skills", root: "", ref: "main" },
        },
        collections: { engineering: { members: { review: { source: "remote", path: "review" } } } },
        use: ["engineering"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const exit = executeExit(core);
    const digest = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(digest, source));
    await Effect.runPromise(
      new StateCoordinator(state).write(
        {
          configs: {},
          installed: [
            {
              source: "remote",
              path: "review",
              name: "remote",
              description: "Remote",
              kind: "remote",
              snapshotId: digest,
              bindingDigest: remoteBindingDigest("https://example.test/skills"),
              adoptedRevision: "a".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/skills",
                originRelativeSkillRoot: "review",
              },
            },
          ],
        },
        0,
      ),
    );
    await rm(join(state, "snapshots", digest), { recursive: true, force: true });
    const missing = await exit(api.loadSkill({ selector: "engineering:review" }));
    expect(Exit.isFailure(missing)).toBe(true);
    if (Exit.isFailure(missing))
      expect(failureTag(missing.cause)).toBe("PROVIDER_INTEGRITY_FAILED");
    expect(await Bun.file(join(state, "snapshots", digest)).exists()).toBe(false);
    await writeFile(join(source, "different.txt"), "different");
    const corrupt = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(corrupt, source));
    await Effect.runPromise(
      new StateCoordinator(state).write(
        {
          configs: {},
          installed: [
            {
              source: "remote",
              path: "review",
              name: "remote",
              description: "Remote",
              kind: "remote",
              snapshotId: corrupt,
              bindingDigest: remoteBindingDigest("https://example.test/skills"),
              adoptedRevision: "b".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/skills",
                originRelativeSkillRoot: "review",
              },
            },
          ],
        },
        1,
      ),
    );
    await symlink("SKILL.md", join(state, "snapshots", corrupt, "root", "corrupt-link"));
    const unsafe = await exit(
      api.listInstalledResources({ address: { source: "remote", path: "review" } }),
    );
    expect(Exit.isFailure(unsafe)).toBe(true);
    if (Exit.isFailure(unsafe)) expect(failureTag(unsafe.cause)).toBe("UNSUPPORTED_ENTRY");
    expect(await Bun.file(join(state, "snapshots", corrupt, "root", "corrupt-link")).exists()).toBe(
      true,
    );
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("Remote reads trust published private content and protect its snapshot without hashing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-remote-tamper-"));
  const state = join(root, "state");
  const source = join(root, "acquired");
  try {
    await mkdir(source);
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: remote\ndescription: Remote\n---\noriginal\n",
    );
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          remote: { kind: "git", origin: "https://example.test/repo", root: "", ref: "main" },
        },
        collections: { c: { members: { remote: { source: "remote", path: "remote" } } } },
        use: ["c"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const run = execute(core);
    const digest = snapshotId();
    await Effect.runPromise(new StateCoordinator(state).publishSnapshot(digest, source));
    await Effect.runPromise(
      new StateCoordinator(state).write(
        {
          configs: {},
          installed: [
            {
              source: "remote",
              path: "remote",
              name: "remote",
              description: "Remote",
              kind: "remote",
              snapshotId: digest,
              bindingDigest: remoteBindingDigest("https://example.test/repo"),
              adoptedRevision: "a".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/repo",
                originRelativeSkillRoot: "remote",
              },
            },
          ],
        },
        0,
      ),
    );
    const snapshot = join(state, "snapshots", digest, "root", "SKILL.md");
    const stateBefore = await Bun.file(join(state, "state.json")).text();
    const cacheBefore = await Bun.file(join(state, "configs")).exists();
    await writeFile(snapshot, "---\nname: remote\ndescription: Remote\n---\nchanged privately\n");
    expect((await run(api.loadSkill({ selector: "c:remote" }))).text).toContain(
      "changed privately",
    );
    expect(await readdir(join(state, "uses"))).toEqual([]);
    expect(await Bun.file(join(state, "state.json")).text()).toBe(stateBefore);
    expect(await Bun.file(join(state, "configs")).exists()).toBe(cacheBefore);
    expect(await run(api.readResource({ selector: "c:remote", path: "SKILL.md" }))).toMatchObject({
      text: expect.stringContaining("changed privately"),
    });
    expect(
      await run(api.runSkill({ selector: "c:remote", argv: [process.execPath, "--eval", ""] })),
    ).toMatchObject({ exitCode: 0 });
    expect(await readdir(join(state, "uses"))).toEqual([]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("CNT-001 rejects traversal, unsafe entries, output collisions, spawn failure, and cleans run roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-safety-"));
  const state = join(root, "state");
  const skill = join(root, "skills", "review");
  try {
    await mkdir(join(skill, "nested"), { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\nok\n");
    await writeFile(join(skill, "nested", "note.txt"), "note");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: { source: { kind: "local", path: "./skills", root: "" } },
        collections: { engineering: { members: { review: { source: "source", path: "review" } } } },
        use: ["engineering"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const run = execute(core);
    const exit = executeExit(core);
    await run(api.installSkills({ source: "source", paths: ["review"] }));
    const traversal = await exit(
      api.readResource({ selector: "engineering:review", path: "../SKILL.md" }),
    );
    expect(Exit.isFailure(traversal)).toBe(true);
    if (Exit.isFailure(traversal))
      expect(failureTag(traversal.cause)).toBe("INVALID_RESOURCE_PATH");
    const absolute = await exit(
      api.readResource({ selector: "engineering:review", path: "/etc/passwd" }),
    );
    expect(Exit.isFailure(absolute)).toBe(true);
    if (Exit.isFailure(absolute)) expect(failureTag(absolute.cause)).toBe("INVALID_RESOURCE_PATH");
    await symlink("nested/note.txt", join(skill, "unsafe-link"));
    const unsafe = await exit(
      api.listInstalledResources({ address: { source: "source", path: "review" } }),
    );
    expect(Exit.isFailure(unsafe)).toBe(true);
    if (Exit.isFailure(unsafe)) expect(failureTag(unsafe.cause)).toBe("UNSUPPORTED_ENTRY");
    await rm(join(skill, "unsafe-link"));
    const output = join(root, "output.txt");
    await writeFile(output, "old");
    const collision = await exit(
      api.downloadResource({
        selector: "engineering:review",
        path: "nested/note.txt",
        output,
        force: false,
      }),
    );
    expect(Exit.isFailure(collision)).toBe(true);
    if (Exit.isFailure(collision)) expect(failureTag(collision.cause)).toBe("DESTINATION_EXISTS");
    await run(
      api.downloadResource({
        selector: "engineering:review",
        path: "nested/note.txt",
        output,
        force: true,
      }),
    );
    expect(await Bun.file(output).text()).toBe("note");
    const overwrite = await exit(
      api.downloadResource({
        selector: "engineering:review",
        path: "nested/note.txt",
        output: join(skill, "nested", "note.txt"),
        force: true,
      }),
    );
    expect(Exit.isFailure(overwrite)).toBe(true);
    if (Exit.isFailure(overwrite)) expect(failureTag(overwrite.cause)).toBe("WRITE_FAILED");
    const spawn = await exit(
      api.runSkill({
        selector: "engineering:review",
        argv: ["/definitely/missing-executable"],
      }),
    );
    expect(Exit.isFailure(spawn)).toBe(true);
    if (Exit.isFailure(spawn)) expect(failureTag(spawn.cause)).toBe("SPAWN_FAILED");
    expect(await readdir(join(state, "runs"))).toEqual([]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test.serial(
  "CNT-001 cancellation escalates a resistant child and removes its run root",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-run-cancel-"));
    const state = join(root, "state");
    const skill = join(root, "skills", "review");
    const ready = join(root, "child-ready.json");
    const term = join(root, "child-term");
    const previous = process.env.SKCTL_STATE_DIR;
    const controller = new AbortController();
    const core = isolatedCore(root);
    // Observe the native handle without replacing spawn or its exit status.
    const spawn = spyOn(Bun, "spawn");
    let pending: Promise<Exit.Exit<unknown, unknown>> | undefined;
    try {
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
      await writeFile(
        join(root, "skctl.jsonc"),
        JSON.stringify({
          sources: { source: { kind: "local", path: "./skills", root: "" } },
          collections: { c: { members: { review: { source: "source", path: "review" } } } },
          use: ["c"],
          agents: { opencode: "managed" },
        }),
      );
      process.env.SKCTL_STATE_DIR = state;
      await execute(core)(api.installSkills({ source: "source", paths: ["review"] }));
      // The --eval payload is a plain child script: it installs a TERM-resistant
      // handler and reports its own pid and cwd. It never executes any Core code.
      pending = executeExit(core)(
        api.runSkill({
          selector: "c:review",
          argv: [
            process.execPath,
            "--eval",
            `import { renameSync, writeFileSync } from "node:fs";
           process.on("SIGTERM", () => writeFileSync(${JSON.stringify(term)}, process.cwd()));
           setInterval(() => {}, 1000);
           writeFileSync(${JSON.stringify(`${ready}.tmp`)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
           renameSync(${JSON.stringify(`${ready}.tmp`)}, ${JSON.stringify(ready)});`,
          ],
        }),
        { signal: controller.signal },
      );
      // Observe the real child only after its TERM-resistant handler is installed.
      let child:
        | {
            pid: number;
            cwd: string;
          }
        | undefined;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try {
          child = JSON.parse(await readFile(ready, "utf8"));
          break;
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        await Bun.sleep(10);
      }
      if (!child) throw new Error("Resistant child did not report readiness within 10 seconds");
      expect(child.pid).toBeGreaterThan(0);
      expect(spawn).toHaveBeenCalledTimes(1);
      const result = spawn.mock.results[0];
      if (result?.type !== "return") throw new Error("Expected the resistant child's handle");
      const handle = result.value;
      expect(handle.pid).toBe(child.pid);
      const entries = await readdir(join(state, "runs"));
      expect(entries).toHaveLength(1);
      const directory = join(state, "runs", entries[0]!);
      expect(child.cwd).toBe(join(directory, "root"));
      expect((await lstat(child.cwd)).isDirectory()).toBe(true);
      controller.abort();
      const outcome = await Promise.race([
        pending,
        Bun.sleep(2000).then(() => {
          throw new Error("Resistant child cancellation did not complete within 2 seconds");
        }),
      ]);
      if (Exit.isSuccess(outcome)) throw new Error("Expected runSkill to be interrupted");
      expect(Cause.hasInterruptsOnly(outcome.cause)).toBe(true);
      expect(await readFile(term, "utf8")).toBe(child.cwd);
      expect(
        handle.signalCode === "SIGKILL" || handle.signalCode === constants.signals.SIGKILL,
      ).toBe(true);
      expect(await handle.exited).toBe(137);
      await expect(lstat(child.cwd)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(state, "runs"))).toEqual([]);
    } finally {
      controller.abort();
      const result = spawn.mock.results[0];
      spawn.mockRestore();
      try {
        if (result?.type === "return") {
          const handle = result.value;
          if (handle.exitCode === null && handle.signalCode === null) handle.kill("SIGKILL");
          await handle.exited;
        }
        if (pending) await pending;
      } finally {
        if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
        else process.env.SKCTL_STATE_DIR = previous;
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  15000,
);
test("CNT-001 coordinator rejects a symlinked runs tree for Local and Remote runs without mutating content", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-run-tree-"));
  const state = join(root, "state");
  const local = join(root, "skills", "local");
  const remote = join(root, "acquired");
  const outside = join(root, "outside");
  try {
    await mkdir(local, { recursive: true });
    await mkdir(remote, { recursive: true });
    await mkdir(outside);
    for (const skill of [local, remote])
      await writeFile(
        join(skill, "SKILL.md"),
        `---\nname: ${skill === local ? "local" : "remote"}\ndescription: Test\n---\n`,
      );
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          local: { kind: "local", path: "./skills", root: "" },
          remote: { kind: "git", origin: "https://example.test/repo", root: "", ref: "main" },
        },
        collections: {
          c: {
            members: {
              local: { source: "local", path: "local" },
              remote: { source: "remote", path: "remote" },
            },
          },
        },
        use: ["c"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = isolatedCore(root);
    const run = execute(core);
    const exit = executeExit(core);
    const coordinator = new StateCoordinator(state);
    await run(api.installSkills({ source: "local", paths: ["local"] }));
    const digest = snapshotId();
    await Effect.runPromise(coordinator.publishSnapshot(digest, remote));
    const current = await Effect.runPromise(coordinator.read());
    await Effect.runPromise(
      coordinator.write(
        {
          configs: {},
          installed: [
            ...current.installed,
            {
              source: "remote",
              path: "remote",
              name: "remote",
              description: "Remote",
              kind: "remote",
              snapshotId: digest,
              bindingDigest: remoteBindingDigest("https://example.test/repo"),
              adoptedRevision: "a".repeat(40),
              identityEvidence: {
                status: "known",
                canonicalOrigin: "https://example.test/repo",
                originRelativeSkillRoot: "remote",
              },
            },
          ],
        },
        current.generation,
      ),
    );
    const before = await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).text();
    await symlink(outside, join(state, "runs"));
    for (const selector of ["c:local", "c:remote"]) {
      const rejected = await exit(
        api.runSkill({ selector, argv: [process.execPath, "--eval", ""] }),
      );
      expect(Exit.isFailure(rejected)).toBe(true);
      if (Exit.isFailure(rejected)) expect(failureTag(rejected.cause)).toBe("CONFIG_SYMLINK");
    }
    expect(await Bun.file(join(outside, "root", "SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(state, "snapshots", digest, "root", "SKILL.md")).text()).toBe(
      before,
    );
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("CNT-001 rejects gitlinks before Snapshot publication and Local run copying without state mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-gitlink-"));
  const state = join(root, "state");
  const skill = join(root, "skills", "review");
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
    const core = isolatedCore(root);
    const run = execute(core);
    const exit = executeExit(core);
    const coordinator = new StateCoordinator(state);
    await run(api.installSkills({ source: "local", paths: ["review"] }));
    await mkdir(join(skill, ".git"));
    await writeFile(join(skill, ".git", "config"), "gitdir");
    const before = await Bun.file(join(state, "state.json")).text();
    const published = await Effect.runPromiseExit(
      coordinator.publishSnapshot("a".repeat(64), skill),
    );
    expect(Exit.isFailure(published)).toBe(true);
    if (Exit.isFailure(published))
      expect(failureTag(published.cause)).toBe("PROVIDER_INTEGRITY_FAILED");
    const rejected = await exit(
      api.runSkill({ selector: "c:review", argv: [process.execPath, "--eval", ""] }),
    );
    expect(Exit.isFailure(rejected)).toBe(true);
    if (Exit.isFailure(rejected)) expect(failureTag(rejected.cause)).toBe("UNSUPPORTED_ENTRY");
    expect(
      await Bun.file(join(state, "snapshots", "a".repeat(64), "root", "SKILL.md")).exists(),
    ).toBe(false);
    expect(await Bun.file(join(state, "state.json")).text()).toBe(before);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
