/**
 * Use-disclosure permission regression harness: the lstat probes guarding
 * installed-content reads (content/operations.ts `withTarget` marker,
 * `safeEntry` intermediate and leaf probes, storage/state.ts `snapshotRoot`
 * marker) must only treat ENOENT/ENOTDIR as absence. Every other errno —
 * EACCES above all — is a typed READ_FAILED carrying the absolute path and
 * the platform errno pair, never a misclassified PROVIDER_INTEGRITY_FAILED
 * or RESOURCE_NOT_FOUND. The CLI RESOURCE_NOT_FOUND fallback hint must never
 * mask that READ_FAILED either.
 *
 * A probe that collapses any failure to `undefined` would read a
 * permission denial as a missing marker or a missing resource. The ENOENT
 * cases pin the preserved missing semantics.
 *
 * Each case validates its baseline before chmod, drives the real permission
 * surface of a temporary directory, and restores permissions in `finally` so
 * cleanup always succeeds. Running as root makes permission denial
 * impossible, so the cases report a hard failure instead of silently passing.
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
import {
  bindingDigest,
  canonicalLocalOrigin,
  canonicalRemoteOrigin,
} from "../../src/source/identity";
import { SourceEnv, WorkspaceEnv } from "../../src/runtime/environment";

const demandExplainableUser = () => {
  if (typeof process.getuid === "function" && process.getuid() === 0)
    throw new Error("permission regression cases require a non-root user");
};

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

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-use-disclosure-"));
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

/**
 * A remote-style installed snapshot wired into a used collection so the
 * `c:s` selector resolves: collection "c" uses member "s" at path "skill".
 * The snapshot carries `sub/reference.md` so intermediate probes exist.
 */
async function installedFixture() {
  const base = await fixture();
  const source = join(base.root, "source");
  await mkdir(join(source, "sub"), { recursive: true });
  await writeFile(join(source, "SKILL.md"), "---\nname: remote\ndescription: Remote\n---\nbody\n");
  await writeFile(join(source, "sub", "reference.md"), "reference text\n");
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

/**
 * The same wiring with a local materialization: the selector resolution is
 * identical but `withInstalledRoot` uses `item.root` directly, so the
 * `withTarget` marker probe in content/operations.ts runs without the
 * snapshotRoot probe in storage/state.ts.
 */
async function localInstalledFixture() {
  const base = await fixture();
  const origin = join(base.root, "library");
  const skillRoot = join(origin, "review");
  await mkdir(skillRoot, { recursive: true });
  await writeFile(
    join(skillRoot, "SKILL.md"),
    "---\nname: review\ndescription: Review\n---\nbody\n",
  );
  const binding = { kind: "local" as const, path: "./library", root: "" };
  await writeFile(
    join(base.root, "skctl.jsonc"),
    JSON.stringify({
      sources: { fixture: binding },
      collections: { c: { members: { s: { source: "fixture", path: "review" } } } },
      use: ["c"],
      agents: { opencode: "managed" },
    }),
  );
  // The digest must match the real capture computation (config/bindings.ts):
  // the canonical absolute origin is hashed as both `origin` and `path`.
  const canonicalOrigin = await Effect.runPromise(canonicalLocalOrigin("./library", base.root));
  const item = {
    source: "fixture",
    path: "review",
    name: "review",
    description: "Review",
    kind: "local" as const,
    root: skillRoot,
    bindingDigest: bindingDigest({
      kind: "local",
      origin: canonicalOrigin,
      root: "",
      path: canonicalOrigin,
    }),
    identityEvidence: { status: "unavailable" as const },
  };
  await Effect.runPromise(base.state.write({ configs: {}, installed: [item] }, 0));
  return { ...base, skillRoot, item, selector: "c:s" };
}

test.serial(
  "snapshotRoot marker probe: an unsearchable snapshot root fails the selector read with READ_FAILED, not PROVIDER_INTEGRITY_FAILED",
  async () => {
    demandExplainableUser();
    const { root, snapshot, selector, runExit } = await installedFixture();
    try {
      const before = await readFile(join(snapshot, "SKILL.md"));
      // Baseline: the selector read succeeds while the snapshot is searchable.
      expect(Exit.isSuccess(await runExit(api.loadSkill({ selector })))).toBe(true);
      await chmod(snapshot, 0);
      const exit = await runExit(api.loadSkill({ selector }));
      expectExplainable(failureOf(exit), "READ_FAILED", [join(snapshot, "SKILL.md")]);
      await chmod(snapshot, 0o700);
      expect(await readFile(join(snapshot, "SKILL.md"))).toEqual(before);
    } finally {
      try {
        await chmod(snapshot, 0o700);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

test.serial(
  "snapshotRoot marker probe: ENOENT keeps the missing semantics of PROVIDER_INTEGRITY_FAILED",
  async () => {
    const { root, snapshot, selector, runExit } = await installedFixture();
    try {
      // Baseline: the selector read succeeds while the marker exists.
      expect(Exit.isSuccess(await runExit(api.loadSkill({ selector })))).toBe(true);
      await rm(join(snapshot, "SKILL.md"));
      const exit = await runExit(api.loadSkill({ selector }));
      const failure = failureOf(exit);
      expect(failure._tag).toBe("PROVIDER_INTEGRITY_FAILED");
      expect(failure.message).not.toMatch(/EACCES|EPERM|ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.serial(
  "withTarget marker probe: an unsearchable local Skill root fails the selector read with READ_FAILED, not PROVIDER_INTEGRITY_FAILED",
  async () => {
    demandExplainableUser();
    const { root, skillRoot, selector, runExit } = await localInstalledFixture();
    try {
      const before = await readFile(join(skillRoot, "SKILL.md"));
      // Baseline: the selector read succeeds while the Skill root is searchable.
      expect(Exit.isSuccess(await runExit(api.loadSkill({ selector })))).toBe(true);
      await chmod(skillRoot, 0);
      const exit = await runExit(api.loadSkill({ selector }));
      expectExplainable(failureOf(exit), "READ_FAILED", [join(skillRoot, "SKILL.md")]);
      await chmod(skillRoot, 0o700);
      expect(await readFile(join(skillRoot, "SKILL.md"))).toEqual(before);
    } finally {
      try {
        await chmod(skillRoot, 0o700);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

test.serial(
  "safeEntry intermediate probe: an unsearchable intermediate directory fails the resource read with READ_FAILED, not RESOURCE_NOT_FOUND",
  async () => {
    demandExplainableUser();
    const { root, snapshot, item, runExit } = await installedFixture();
    const intermediate = join(snapshot, "sub");
    const address = { source: item.source, path: item.path };
    try {
      const before = await readFile(join(intermediate, "reference.md"));
      // Baseline: the resource read succeeds while the tree is searchable.
      expect(
        Exit.isSuccess(
          await runExit(api.readInstalledResource({ address, path: "sub/reference.md" })),
        ),
      ).toBe(true);
      await chmod(intermediate, 0);
      const exit = await runExit(api.readInstalledResource({ address, path: "sub/reference.md" }));
      expectExplainable(failureOf(exit), "READ_FAILED", [intermediate]);
      await chmod(intermediate, 0o700);
      expect(await readFile(join(intermediate, "reference.md"))).toEqual(before);
    } finally {
      try {
        await chmod(intermediate, 0o700);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

test.serial(
  "safeEntry intermediate probe: a missing intermediate directory keeps the missing semantics of RESOURCE_NOT_FOUND",
  async () => {
    const { root, item, runExit } = await installedFixture();
    const address = { source: item.source, path: item.path };
    try {
      const exit = await runExit(
        api.readInstalledResource({ address, path: "missing/reference.md" }),
      );
      const failure = failureOf(exit);
      expect(failure._tag).toBe("RESOURCE_NOT_FOUND");
      expect(failure.message).not.toMatch(/EACCES|EPERM|ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.serial(
  "safeEntry probes: the selector read surfaces probe failures as READ_FAILED through the readResource seam",
  async () => {
    demandExplainableUser();
    const { root, snapshot, item, runExit } = await installedFixture();
    const intermediate = join(snapshot, "sub");
    const address = { source: item.source, path: item.path };
    try {
      const before = await readFile(join(intermediate, "reference.md"));
      // Baseline: the selector read succeeds while the tree is searchable.
      expect(
        Exit.isSuccess(
          await runExit(api.readResource({ selector: "c:s", path: "sub/reference.md" })),
        ),
      ).toBe(true);
      // A missing leaf keeps RESOURCE_NOT_FOUND through the same selector seam:
      // the leaf probe's ENOENT is absence, before and after the errno fix.
      const missing = failureOf(
        await runExit(api.readResource({ selector: "c:s", path: "reference.md" })),
      );
      expect(missing._tag).toBe("RESOURCE_NOT_FOUND");
      await chmod(intermediate, 0);
      // Both probes share one filesystem path — lstat of an intermediate and
      // lstat of the leaf inside it both need search on that directory — so
      // this denial exercises the seam the leaf probe sits on: whichever probe
      // runs first, the errno must surface as READ_FAILED instead of absence.
      const denied = await runExit(api.readResource({ selector: "c:s", path: "sub/reference.md" }));
      expectExplainable(failureOf(denied), "READ_FAILED", [intermediate]);
      // The installed-resource seam observes the same probe failure.
      const installedDenied = await runExit(
        api.readInstalledResource({ address, path: "sub/reference.md" }),
      );
      expectExplainable(failureOf(installedDenied), "READ_FAILED", [intermediate]);
      await chmod(intermediate, 0o700);
      expect(await readFile(join(intermediate, "reference.md"))).toEqual(before);
    } finally {
      try {
        await chmod(intermediate, 0o700);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

test.serial(
  "agent read CLI: the RESOURCE_NOT_FOUND hint never masks a probe READ_FAILED",
  async () => {
    demandExplainableUser();
    const { root, snapshot, state } = await installedFixture();
    const intermediate = join(snapshot, "sub");
    const stateDir = state.root;
    try {
      const spawnRead = () =>
        Bun.spawn({
          cmd: [
            process.execPath,
            join(import.meta.dir, "../../../skctl/src/main.ts"),
            "agent",
            "read",
            "c:s",
            "sub/reference.md",
          ],
          cwd: root,
          env: {
            ...process.env,
            SKCTL_STATE_DIR: stateDir,
            XDG_CONFIG_HOME: join(root, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
      // Baseline: the read prints the resource while the tree is searchable.
      const baseline = spawnRead();
      expect(await baseline.exited).toBe(0);
      expect(await new Response(baseline.stdout).text()).toBe("reference text\n");
      await chmod(intermediate, 0);
      const command = spawnRead();
      expect(await command.exited).not.toBe(0);
      const stderr = await new Response(command.stderr).text();
      // The failure is the typed read failure with its errno pair, never the
      // not-found fallback hint that would send the user to `agent ls`.
      expect(stderr).not.toContain("Use skctl agent ls");
      expect(stderr).not.toContain("Resource not found");
      expect(stderr).toContain(intermediate);
      expect(stderr).toMatch(/EACCES|EPERM/);
      if (stderr.includes("EACCES")) expect(stderr).toContain("permission denied");
      if (stderr.includes("EPERM")) expect(stderr).toContain("operation not permitted");
    } finally {
      try {
        await chmod(intermediate, 0o700);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
