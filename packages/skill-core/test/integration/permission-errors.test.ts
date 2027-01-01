/**
 * Permission regression harness: user file read/write failures must surface as
 * typed, explainable errors carrying the absolute path, the errno identity and
 * the errno description, never as bare internal defects. Reads of user files
 * target the READ_FAILED failure class, writes the WRITE_FAILED class, and
 * source read failures the existing PROVIDER_UNAVAILABLE class. Each case
 * validates its baseline before chmod, drives the real permission surface of a
 * temporary directory, and restores permissions in `finally` so cleanup always
 * succeeds. Running as root makes permission denial impossible, so the cases
 * report a hard failure instead of silently passing.
 */
import * as api from "../../src/index";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { State, StateCoordinator } from "../../src/storage/state";
import { snapshotId } from "../snapshot-fixture";
import { bindingDigest, canonicalRemoteOrigin } from "../../src/source/identity";
import { SourceEnv, WorkspaceEnv } from "../../src/runtime/environment";

const demandExplainableUser = () => {
  if (typeof process.getuid === "function" && process.getuid() === 0)
    throw new Error("permission regression cases require a non-root user");
};

/**
 * The explanation contract: errno code paired with its own description text
 * (EACCES/"permission denied", EPERM/"operation not permitted") plus every
 * required path fragment. A mismatched or missing pair fails the case.
 */
const expectExplainable = (
  failure: { _tag: string; message: string },
  tag: string,
  paths: readonly string[],
) => {
  expect(failure._tag).toBe(tag);
  expect(failure.message).toMatch(/EACCES|EPERM/);
  if (failure.message.includes("EACCES")) expect(failure.message).toContain("permission denied");
  if (failure.message.includes("EPERM"))
    expect(failure.message).toContain("operation not permitted");
  for (const path of paths) expect(failure.message).toContain(path);
};

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure exit");
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as
    | { _tag?: string; message?: string }
    | undefined;
  if (!failure?._tag || !failure.message)
    throw new Error("Expected a typed failure, not a defect or interruption");
  return failure as { _tag: string; message: string };
};

const stateBytes = (installed: unknown[] = [], generation = 0) =>
  `${JSON.stringify({ version: 4, generation, installed, configs: {} })}\n`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-permissions-"));
  const state = new StateCoordinator(join(root, "state"));
  await writeFile(join(root, "skctl.jsonc"), "{}\n");
  const layer = Layer.mergeAll(
    BunServices.layer,
    Layer.succeed(State, state),
    Layer.succeed(WorkspaceEnv, {
      cwd: root,
      project: root,
      userConfigPath: join(root, "global.jsonc"),
    }),
    // Mirrors `environmentLayer`'s host-input construction: both SourceEnv
    // fields are optional, so the no-transport default is an empty service.
    Layer.succeed(SourceEnv, {}),
  );
  const runExit = <A, E>(program: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
    Effect.runPromiseExit(Effect.provide(program, layer));
  return { root, state, layer, runExit };
}

/** A local source "mine" rooted at `<root>/skills` with one candidate "review". */
async function localSourceFixture() {
  const base = await fixture();
  const skills = join(base.root, "skills");
  const review = join(skills, "review");
  await mkdir(review, { recursive: true });
  await writeFile(join(review, "SKILL.md"), "---\nname: review\ndescription: Review\n---\nbody\n");
  await writeFile(
    join(base.root, "skctl.jsonc"),
    JSON.stringify({
      sources: { mine: { kind: "local", path: "./skills", root: "" } },
    }),
  );
  return { ...base, skills, review };
}

/**
 * A remote-style installed snapshot wired into a used collection so the
 * `c:s` selector resolves: collection "c" uses member "s" at path "skill".
 */
async function installedFixture() {
  const base = await fixture();
  const source = join(base.root, "source");
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\nbody\n");
  await writeFile(join(source, "reference.md"), "reference text\n");
  const digest = snapshotId();
  await Effect.runPromise(base.state.publishSnapshot(digest, source));
  const origin = await Effect.runPromise(canonicalRemoteOrigin("https://example.test/repo"));
  const binding = { kind: "git" as const, origin, root: "", ref: "main" };
  await writeFile(
    join(base.root, "skctl.jsonc"),
    JSON.stringify({
      sources: { fixture: binding },
      collections: { c: { members: { s: { source: "fixture", path: "skill" } } } },
      use: ["c"],
      agents: { opencode: "managed" },
    }),
  );
  const item = {
    source: "fixture",
    path: "skill",
    name: "remote",
    description: "Remote",
    kind: "remote" as const,
    snapshotId: digest,
    adoptedRevision: "a".repeat(40),
    bindingDigest: bindingDigest(binding),
    identityEvidence: { status: "unavailable" as const },
  };
  await Effect.runPromise(base.state.write({ configs: {}, installed: [item] }, 0));
  const snapshot = join(base.state.root, "snapshots", digest, "root");
  return { ...base, digest, item, snapshot, selector: "c:s" };
}

test.serial("unreadable state.json fails the workspace query with READ_FAILED", async () => {
  demandExplainableUser();
  const { root, state, runExit } = await fixture();
  const file = join(state.root, "state.json");
  try {
    await mkdir(state.root, { recursive: true });
    await writeFile(file, stateBytes());
    const before = await readFile(file);
    // Baseline: the same query succeeds while the file is readable.
    expect(Exit.isSuccess(await runExit(api.getWorkspace()))).toBe(true);
    await chmod(file, 0);
    const exit = await runExit(api.getWorkspace());
    expectExplainable(failureOf(exit), "READ_FAILED", [file]);
    await chmod(file, 0o600);
    expect(await readFile(file)).toEqual(before);
  } finally {
    try {
      await chmod(file, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("repair CLI reports an unreadable state.json with path and errno", async () => {
  demandExplainableUser();
  const root = await mkdtemp(join(tmpdir(), "skctl-permissions-repair-"));
  const stateDir = join(root, "state");
  const file = join(stateDir, "state.json");
  try {
    await mkdir(stateDir, { recursive: true });
    await writeFile(file, stateBytes());
    const before = await readFile(file);
    const spawnRepair = () =>
      Bun.spawn({
        cmd: [process.execPath, join(import.meta.dir, "../../../skctl/src/main.ts"), "repair"],
        cwd: root,
        env: { ...process.env, SKCTL_STATE_DIR: stateDir, XDG_CONFIG_HOME: join(root, "config") },
        stdout: "pipe",
        stderr: "pipe",
      });
    // Baseline: repair succeeds while the state file is readable.
    const baseline = spawnRepair();
    expect(await baseline.exited).toBe(0);
    await chmod(file, 0);
    const command = spawnRepair();
    expect(await command.exited).toBe(2);
    const stderr = await new Response(command.stderr).text();
    expect(stderr).toContain("READ_FAILED");
    expect(stderr).toContain(file);
    expect(stderr).toMatch(/EACCES|EPERM/);
    if (stderr.includes("EACCES")) expect(stderr).toContain("permission denied");
    if (stderr.includes("EPERM")) expect(stderr).toContain("operation not permitted");
    await chmod(file, 0o600);
    expect(await readFile(file)).toEqual(before);
  } finally {
    try {
      await chmod(file, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unreadable source root fails discover with PROVIDER_UNAVAILABLE", async () => {
  demandExplainableUser();
  const { root, skills, runExit } = await localSourceFixture();
  try {
    const before = await readFile(join(skills, "review", "SKILL.md"));
    // Baseline: discovery succeeds against the readable tree.
    expect(Exit.isSuccess(await runExit(api.discoverSkills({ source: "mine" })))).toBe(true);
    await chmod(skills, 0);
    const exit = await runExit(api.discoverSkills({ source: "mine" }));
    expectExplainable(failureOf(exit), "PROVIDER_UNAVAILABLE", [skills]);
    await chmod(skills, 0o700);
    expect(await readFile(join(skills, "review", "SKILL.md"))).toEqual(before);
  } finally {
    try {
      await chmod(skills, 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unreadable single Skill fails discover with PROVIDER_UNAVAILABLE", async () => {
  demandExplainableUser();
  const { root, review, skills, runExit } = await localSourceFixture();
  try {
    const before = await readFile(join(review, "SKILL.md"));
    expect(Exit.isSuccess(await runExit(api.discoverSkills({ source: "mine" })))).toBe(true);
    await chmod(review, 0);
    const exit = await runExit(api.discoverSkills({ source: "mine" }));
    expectExplainable(failureOf(exit), "PROVIDER_UNAVAILABLE", [skills]);
    await chmod(review, 0o700);
    expect(await readFile(join(review, "SKILL.md"))).toEqual(before);
  } finally {
    try {
      await chmod(review, 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unreadable installed marker fails the installed read with READ_FAILED", async () => {
  demandExplainableUser();
  const { root, snapshot, item, runExit } = await installedFixture();
  const marker = join(snapshot, "SKILL.md");
  const address = { source: item.source, path: item.path };
  try {
    const before = await readFile(marker);
    // Baseline: the installed read succeeds while the marker is readable.
    expect(Exit.isSuccess(await runExit(api.loadInstalledSkill({ address })))).toBe(true);
    await chmod(marker, 0);
    const exit = await runExit(api.loadInstalledSkill({ address }));
    expectExplainable(failureOf(exit), "READ_FAILED", [marker]);
    await chmod(marker, 0o600);
    expect(await readFile(marker)).toEqual(before);
  } finally {
    try {
      await chmod(marker, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unreadable installed resource fails the resource read with READ_FAILED", async () => {
  demandExplainableUser();
  const { root, snapshot, item, runExit } = await installedFixture();
  const resource = join(snapshot, "reference.md");
  const address = { source: item.source, path: item.path };
  try {
    const before = await readFile(resource);
    expect(
      Exit.isSuccess(await runExit(api.readInstalledResource({ address, path: "reference.md" }))),
    ).toBe(true);
    await chmod(resource, 0);
    const exit = await runExit(api.readInstalledResource({ address, path: "reference.md" }));
    expectExplainable(failureOf(exit), "READ_FAILED", [resource]);
    await chmod(resource, 0o600);
    expect(await readFile(resource)).toEqual(before);
  } finally {
    try {
      await chmod(resource, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unwritable download parent fails with WRITE_FAILED and writes nothing", async () => {
  demandExplainableUser();
  const { root, selector, runExit } = await installedFixture();
  const parent = join(root, "downloads");
  const output = join(parent, "result.md");
  await mkdir(parent);
  try {
    // Baseline: the download succeeds through the same selector while the
    // parent is writable, proving the fixture wiring is legitimate.
    const baseline = await runExit(
      api.downloadResource({ selector, path: "reference.md", output, force: false }),
    );
    expect(Exit.isSuccess(baseline)).toBe(true);
    await rm(output, { force: true });
    await chmod(parent, 0o500);
    const exit = await runExit(
      api.downloadResource({ selector, path: "reference.md", output, force: true }),
    );
    expectExplainable(failureOf(exit), "WRITE_FAILED", [parent]);
    expect(
      await readFile(output).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    try {
      await chmod(parent, 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unwritable project directory fails collection create inside the project", async () => {
  demandExplainableUser();
  const { root, state, runExit } = await fixture();
  const document = join(root, "skctl.jsonc");
  try {
    // Pre-initialise the state directory while everything is writable, so the
    // failure cannot be an artifact of state bootstrapping: the write under
    // test is the project-directory edit itself.
    expect(Exit.isSuccess(await runExit(api.getWorkspace()))).toBe(true);
    expect(state.root).toBe(join(root, "state"));
    const before = await readFile(document);
    await chmod(root, 0o500);
    const exit = await runExit(api.createCollection({ level: "project", collection: "team" }));
    const failure = failureOf(exit);
    expectExplainable(failure, "WRITE_FAILED", [root]);
    // The failed write must be the project edit, not a state-side artifact:
    // the explanation names the project directory, never the state directory.
    expect(failure.message).not.toContain(state.root);
    // Transaction and staging residue under the state directory is the legacy
    // recovery contract: this case deliberately does not assert its absence.
    await chmod(root, 0o700);
    expect(await readFile(document)).toEqual(before);
  } finally {
    try {
      await chmod(root, 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial("unwritable state directory fails install with WRITE_FAILED", async () => {
  demandExplainableUser();
  const { root, state, review, runExit } = await localSourceFixture();
  try {
    await mkdir(state.root, { recursive: true });
    await chmod(state.root, 0o500);
    const exit = await runExit(api.installSkills({ source: "mine", paths: ["review"] }));
    expectExplainable(failureOf(exit), "WRITE_FAILED", [state.root]);
    await chmod(state.root, 0o700);
    // The source fixture is untouched by the failed installation.
    expect(await readFile(join(review, "SKILL.md"))).toEqual(
      Buffer.from("---\nname: review\ndescription: Review\n---\nbody\n"),
    );
  } finally {
    try {
      await chmod(state.root, 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.serial(
  "unreadable use record abandons collection and retains snapshots and record",
  async () => {
    demandExplainableUser();
    const { root, state, digest, snapshot, runExit } = await installedFixture();
    const uses = join(state.root, "uses");
    const recordPath = join(uses, "record.json");
    try {
      // Drop the installed reference so the snapshot is collectable; the only
      // live protection is the use record that becomes unreadable.
      await Effect.runPromise(state.write({ configs: {}, installed: [] }, 1));
      const stateFile = join(state.root, "state.json");
      const stateBefore = await readFile(stateFile);
      await mkdir(uses, { recursive: true });
      await writeFile(
        recordPath,
        JSON.stringify({ pid: process.pid, nonce: "nonce", snapshotId: digest }),
      );
      const recordBefore = await readFile(recordPath);
      await chmod(recordPath, 0);
      const exit = await runExit(api.gc());
      expectExplainable(failureOf(exit), "READ_FAILED", [recordPath]);
      // Zero collection while ownership is in doubt: the snapshot content, the
      // use record and the state file all survive byte-identical.
      expect(await readFile(join(snapshot, "SKILL.md"))).toEqual(
        Buffer.from("---\nname: remote\ndescription: Remote\n---\nbody\n"),
      );
      expect(await readFile(join(snapshot, "reference.md"))).toEqual(
        Buffer.from("reference text\n"),
      );
      await chmod(recordPath, 0o600);
      expect(await readFile(recordPath)).toEqual(recordBefore);
      expect(await readFile(stateFile)).toEqual(stateBefore);
      void digest;
    } finally {
      try {
        await chmod(recordPath, 0o600);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
