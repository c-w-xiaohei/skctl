import * as api from "../../src/index";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindingDigest, canonicalLocalOrigin } from "../../src/source/identity";
import * as service from "../../src/source/service";
import { snapshotId } from "../snapshot-fixture";
import { failure, run, runExit } from "../effect-kit";
import { Effect } from "effect";
afterEach(() => {
  delete process.env.SKCTL_SOURCE_CACHE_DIR;
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-management-"));
  const skills = join(root, "skills");
  const global = join(root, "global.jsonc");
  await mkdir(join(skills, "one"), { recursive: true });
  await mkdir(join(skills, "two"), { recursive: true });
  await writeFile(join(root, "skctl.jsonc"), "{}\n");
  await writeFile(global, "{}\n");
  await writeFile(join(skills, "one", "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
  await writeFile(
    join(skills, "two", "SKILL.md"),
    "---\nname: publish\ndescription: Publish\n---\n",
  );
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  return { root, skills, global, core: { cwd: root, userConfigPath: global } };
}
async function reviewedRebind(core: api.CoreEnvironment, request: api.RebindRequest) {
  const reviewedImpact = (await run(api.previewRebind(request), core)).value;
  return run(api.rebindSkill({ ...request, reviewedImpact }), core);
}
function legacyLocal(root: string, source: string, path: string) {
  // canonicalLocalOrigin is an Effect in the source batch; the fixture needs
  // the same canonical string the product computes for its binding digest.
  const origin = Effect.runSync(canonicalLocalOrigin("./skills", root));
  return {
    kind: "local" as const,
    source,
    path,
    root: join(root, "skills", path),
    name: "review",
    description: "Review",
    digest: "a".repeat(64),
    bindingDigest: bindingDigest({ kind: "local", origin, root: "", path: origin }),
  };
}
test("MGMT-006 Local discovery installs an atomic selected set without an invented revision", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "team/local",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    expect(
      failure(
        await runExit(
          api.registerSource({
            level: "project",
            id: "team/local",
            binding: { kind: "local", path: "./other", root: "" },
          }),
          value.core,
        ),
      ),
    ).toMatchObject({ code: "CONFIG_CONFLICT" });
    expect(
      failure(
        await runExit(
          api.registerSource({
            level: "project",
            id: "team/local",
            binding: { kind: "local", path: "./skills", root: "" },
          }),
          value.core,
        ),
      ),
    ).toMatchObject({ code: "CONFIG_CONFLICT" });
    const discovery = await run(api.discoverSkills({ source: "team/local" }), value.core);
    expect(discovery.value.candidates.map((candidate) => candidate.path)).toEqual(["one", "two"]);
    await run(api.installSkills({ source: "team/local", paths: ["two", "one"] }), value.core);
    expect((await run(api.checkUpdate({ source: "team/local" }), value.core)).value).toMatchObject({
      source: "team/local",
      kind: "local",
      changed: [],
      added: [],
      removed: [],
      unchanged: [
        { path: "one", name: "review", description: "Review" },
        { path: "two", name: "publish", description: "Publish" },
      ],
    });
    await run(api.uninstallSkills({ source: "team/local", paths: ["two"] }), value.core);
    await run(api.installSkills({ source: "team/local", paths: ["two"] }), value.core);
    expect(
      (await run(api.checkUpdate({ source: "team/local" }), value.core)).value.unchanged.map(
        (item) => item.path,
      ),
    ).toEqual(["one", "two"]);
    expect((await run(api.getWorkspace(), value.core)).value.effective.sources).toHaveLength(1);
    expect(
      (await run(api.getWorkspace(), value.core)).value.installedSkills.map(
        (item) => item.address.path,
      ),
    ).toEqual(["one", "two"]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-006 rejects the whole selected Local set when one candidate is invalid", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "local",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    expect(
      failure(
        await runExit(
          api.installSkills({ source: "local", paths: ["one", "missing"] }),
          value.core,
        ),
      ),
    ).toMatchObject({
      code: "SKILL_NOT_FOUND",
    });
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills).toEqual([]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("INS-001 permits same frontmatter names for distinct Local identities", async () => {
  const value = await fixture();
  try {
    await mkdir(join(value.root, "other", "review"), { recursive: true });
    await writeFile(
      join(value.root, "other", "review", "SKILL.md"),
      "---\nname: review\ndescription: Other\n---\n",
    );
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(
      api.registerSource({
        level: "project",
        id: "second",
        binding: { kind: "local", path: "./other", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["one"] }), value.core);
    await run(api.installSkills({ source: "second", paths: ["review"] }), value.core);
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills).toHaveLength(2);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("INS-001 rejects a second Source that attempts to install the same Local identity", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(
      api.registerSource({
        level: "project",
        id: "second",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["one"] }), value.core);
    expect(
      failure(await runExit(api.installSkills({ source: "second", paths: ["one"] }), value.core)),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills).toHaveLength(1);
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills[0]).toMatchObject({
      address: { source: "first", path: "one" },
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("INS-001 rejects a first install whose owner is removed after acquisition", async () => {
  const value = await fixture();
  const prepare = service.withPreparedSkills;
  const acquisition = spyOn(service, "withPreparedSkills").mockImplementation(function <A, E, R>(
    context: service.SourceContext,
    paths: readonly string[],
    revision: string | undefined,
    operation: (skills: readonly service.PreparedSkill[]) => Effect.Effect<A, E, R>,
  ) {
    return prepare(context, paths, revision, (skills) =>
      Effect.andThen(
        Effect.promise(() => writeFile(join(value.root, "skctl.jsonc"), "{}\n")),
        operation(skills),
      ),
    );
  });
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "local",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    expect(
      failure(await runExit(api.installSkills({ source: "local", paths: ["one"] }), value.core)),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills).toEqual([]);
  } finally {
    acquisition.mockRestore();
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-003 Source removal independently rejects every owned Installed address without changing state", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "local",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "local", paths: ["one", "two"] }), value.core);
    const impact = await run(api.previewSourceRemoval({ source: "local" }), value.core);
    expect(impact.value).toMatchObject({
      allowed: false,
      installed: [
        { source: "local", path: "one" },
        { source: "local", path: "two" },
      ],
      repairs: [{ actions: ["rebind", "uninstall"] }, { actions: ["rebind", "uninstall"] }],
    });
    const before = await readFile(join(value.root, "state", "state.json"), "utf8");
    expect(failure(await runExit(api.removeSource({ source: "local" }), value.core))).toMatchObject(
      {
        code: "CONFIG_CONFLICT",
      },
    );
    expect(await readFile(join(value.root, "state", "state.json"), "utf8")).toBe(before);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-005 diagnoses missing or drifted owners, keeps content readable, and limits repair to Rebind or Uninstall", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["one"] }), value.core);
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "first": { "kind": "local", "path": "./other", "root": "" } } }\n',
    );
    expect(
      failure(await runExit(api.discoverSkills({ source: "first" }), value.core)),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(
      (await run(api.loadInstalledSkill({ address: { source: "first", path: "one" } }), value.core))
        .name,
    ).toBe("review");
    await writeFile(join(value.root, "skctl.jsonc"), "{}\n");
    expect(
      failure(await runExit(api.discoverSkills({ source: "first" }), value.core)),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "first": { "kind": "local", "path": "./skills", "root": "" }, "second": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    await reviewedRebind(value.core, { source: "first", path: "one", owner: "second" });
    expect(
      (await run(api.getWorkspace(), value.core)).value.installedSkills[0]!.address.source,
    ).toBe("second");
    await run(api.uninstallSkills({ source: "second", paths: ["one"] }), value.core);
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills).toEqual([]);
    expect(await readFile(join(value.root, "skctl.jsonc"), "utf8")).toContain('"second"');
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("SRC-003 rebinds same canonical identity through a different binding and rejects a distinct identity", async () => {
  const value = await fixture();
  try {
    await mkdir(join(value.skills, "nested", "one"), { recursive: true });
    await writeFile(
      join(value.skills, "nested", "one", "SKILL.md"),
      "---\nname: nested\ndescription: Nested\n---\n",
    );
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["nested/one"] }), value.core);
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "first": { "kind": "local", "path": "./skills", "root": "" }, "second": { "kind": "local", "path": "./skills", "root": "nested" }, "third": { "kind": "local", "path": "./skills", "root": "other" } } }\n',
    );
    const before = await Bun.file(join(value.root, "state", "state.json")).text();
    await reviewedRebind(value.core, {
      source: "first",
      path: "nested/one",
      owner: "second",
      ownerPath: "one",
    });
    const rebound = JSON.parse(await Bun.file(join(value.root, "state", "state.json")).text())
      .installed[0];
    expect(rebound).toMatchObject({ source: "second", path: "one" });
    {
      const rebind = { source: "second", path: "one", owner: "third" };
      const reviewedImpact = (await run(api.previewRebind(rebind), value.core)).value;
      expect(
        failure(await runExit(api.rebindSkill({ ...rebind, reviewedImpact }), value.core)),
      ).toMatchObject({ code: "CONFIG_CONFLICT" });
    }
    expect(await Bun.file(join(value.root, "state", "state.json")).text()).not.toBe(before);
    expect(
      JSON.parse(await Bun.file(join(value.root, "state", "state.json")).text()).installed[0],
    ).toMatchObject({ source: "second", path: "one" });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-009 rebinds a missing legacy owner only when retained identity evidence proves the replacement", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["one"] }), value.core);
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "second": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    await reviewedRebind(value.core, { source: "first", path: "one", owner: "second" });
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills[0]!.address).toEqual({
      source: "second",
      path: "one",
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-009 preview reports proven, distinct, and unprovable Rebind proof without private state", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(
      api.registerSource({
        level: "project",
        id: "second",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["one"] }), value.core);
    expect(
      (await run(api.previewRebind({ source: "first", path: "one", owner: "second" }), value.core))
        .value,
    ).toMatchObject({ proof: "proven", allowed: true });
    const serialized = JSON.stringify(
      (await run(api.previewRebind({ source: "first", path: "one", owner: "second" }), value.core))
        .value,
    );
    for (const field of [
      "weight",
      "dialog",
      "task",
      "effects",
      "route",
      "label",
      "token",
      "generation",
      "digest",
      "cache",
      "state",
      "Snapshot",
      "target",
      "editable",
      "writable",
    ])
      expect(serialized).not.toContain(`"${field}"`);
    await run(
      api.registerSource({
        level: "project",
        id: "other",
        binding: { kind: "local", path: "./other", root: "" },
      }),
      value.core,
    );
    expect(
      (await run(api.previewRebind({ source: "first", path: "one", owner: "other" }), value.core))
        .value,
    ).toMatchObject({ proof: "distinct", allowed: false });
    await writeFile(join(value.root, "skctl.jsonc"), "{}\n");
    expect(
      (await run(api.previewRebind({ source: "first", path: "one", owner: "other" }), value.core))
        .value,
    ).toMatchObject({ proof: "unprovable", allowed: false });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-009 migrates literal v1 Local evidence once, then proves a differently sliced replacement after owner removal", async () => {
  const value = await fixture();
  try {
    await mkdir(join(value.skills, "nested", "one"), { recursive: true });
    await writeFile(
      join(value.skills, "nested", "one", "SKILL.md"),
      "---\nname: nested\ndescription: Nested\n---\n",
    );
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "first": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    const legacy = legacyLocal(value.root, "first", "nested/one");
    await mkdir(join(value.root, "state"), { recursive: true });
    await writeFile(
      join(value.root, "state", "state.json"),
      `${JSON.stringify({ version: 1, generation: 4, installed: [legacy], configs: {} })}\n`,
    );
    const before = await readFile(join(value.root, "state", "state.json"), "utf8");
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills).toHaveLength(1);
    expect(await readFile(join(value.root, "state", "state.json"), "utf8")).toBe(before);
    await run(api.installSkills({ source: "first", paths: ["two"] }), value.core);
    const migrated = JSON.parse(await readFile(join(value.root, "state", "state.json"), "utf8"));
    expect(migrated).toMatchObject({ version: 4, generation: 5 });
    expect(migrated.installed[0]).toMatchObject({
      source: "first",
      path: "nested/one",
      identityEvidence: {
        status: "known",
        canonicalOrigin: join(value.root, "skills"),
        originRelativeSkillRoot: "nested/one",
      },
    });
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "second": { "kind": "local", "path": "./skills", "root": "nested" } } }\n',
    );
    await reviewedRebind(value.core, {
      source: "first",
      path: "nested/one",
      owner: "second",
      ownerPath: "one",
    });
    expect(
      (await run(api.getWorkspace(), value.core)).value.installedSkills.map((item) => item.address),
    ).toContainEqual({
      source: "second",
      path: "one",
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-009 degrades an already-missing literal v1 owner without provider access and leaves it readable and uninstallable", async () => {
  const value = await fixture();
  try {
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "second": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    const legacy = legacyLocal(value.root, "missing", "one");
    await mkdir(join(value.root, "state"), { recursive: true });
    await writeFile(
      join(value.root, "state", "state.json"),
      `${JSON.stringify({ version: 1, generation: 2, installed: [legacy], configs: {} })}\n`,
    );
    const core = {
      cwd: value.root,
      sourceTransport: () => {
        throw new Error("migration must not contact a provider");
      },
    };
    await run(api.installSkills({ source: "second", paths: ["two"] }), core);
    const migrated = JSON.parse(await readFile(join(value.root, "state", "state.json"), "utf8"));
    expect(migrated).toMatchObject({ version: 4, generation: 3 });
    expect(migrated.installed[0]).toMatchObject({
      source: "missing",
      identityEvidence: { status: "unavailable" },
    });
    expect(
      (await run(api.getWorkspace(), core)).value.installedSkills.map((item) => item.address),
    ).toContainEqual({
      source: "missing",
      path: "one",
    });
    {
      const rebind = { source: "missing", path: "one", owner: "second" };
      const reviewedImpact = (await run(api.previewRebind(rebind), core)).value;
      expect(
        failure(await runExit(api.rebindSkill({ ...rebind, reviewedImpact }), core)),
      ).toMatchObject({ code: "REBIND_UNPROVABLE" });
    }
    await run(api.uninstallSkills({ source: "missing", paths: ["one"] }), core);
    expect(
      (await run(api.getWorkspace(), core)).value.installedSkills.map((item) => item.address),
    ).not.toContainEqual({
      source: "missing",
      path: "one",
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-009 derives literal v1 Remote evidence during a state-only uninstall without resolving its ref", async () => {
  const value = await fixture();
  try {
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "remote": { "kind": "git", "origin": "https://example.test/skills.git", "root": "skills", "ref": "main" } } }\n',
    );
    await mkdir(join(value.root, "state"), { recursive: true });
    await writeFile(
      join(value.root, "state", "state.json"),
      `${JSON.stringify({
        version: 1,
        generation: 8,
        installed: [
          {
            kind: "remote",
            source: "remote",
            path: "review",
            name: "review",
            description: "Review",
            digest: "a".repeat(64),
            bindingDigest: bindingDigest({
              kind: "git",
              origin: "https://example.test/skills.git",
              root: "skills",
              ref: "main",
            }),
            adoptedRevision: "b".repeat(40),
          },
        ],
        configs: {},
      })}\n`,
    );
    const core = {
      cwd: value.root,
      sourceTransport: () => {
        throw new Error("migration must not resolve a remote ref");
      },
    };
    await run(api.uninstallSkills({ source: "remote", paths: ["review"] }), core);
    expect(JSON.parse(await readFile(join(value.root, "state", "state.json"), "utf8"))).toEqual({
      version: 4,
      generation: 9,
      installed: [],
      configs: {},
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("MGMT-029 Rebind rejects a reviewed owner removed after preview without state publication", async () => {
  const value = await fixture();
  try {
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      value.core,
    );
    await run(api.installSkills({ source: "first", paths: ["one"] }), value.core);
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "first": { "kind": "local", "path": "./skills", "root": "" }, "second": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    const before = await Bun.file(join(value.root, "state", "state.json")).text();
    const request = { source: "first", path: "one", owner: "second" };
    const reviewedImpact = (await run(api.previewRebind(request), value.core)).value;
    expect(reviewedImpact).toMatchObject({ proof: "proven", allowed: true });
    const removedOwnerBytes =
      '{ "sources": { "first": { "kind": "local", "path": "./skills", "root": "" } } }\n';
    await writeFile(join(value.root, "skctl.jsonc"), removedOwnerBytes);
    expect(
      failure(await runExit(api.rebindSkill({ ...request, reviewedImpact }), value.core)),
    ).toMatchObject({ code: "CONFIG_CONFLICT" });
    expect(await Bun.file(join(value.root, "state", "state.json")).text()).toBe(before);
    expect(await Bun.file(join(value.root, "skctl.jsonc")).text()).toBe(removedOwnerBytes);
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "first": { "kind": "local", "path": "./skills", "root": "" }, "second": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    await reviewedRebind(value.core, request);
    expect(
      (await run(api.getWorkspace(), value.core)).value.installedSkills[0]!.address.source,
    ).toBe("second");
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("private snapshot fixture publication cannot forge a Remote Installed identity", async () => {
  const value = await fixture();
  try {
    const coordinator = new (await import("../../src/storage/state")).StateCoordinator(
      join(value.root, "state"),
    );
    const digest = snapshotId();
    const state = Bun.file(join(value.root, "state", "state.json"));
    expect(await state.exists()).toBe(false);
    expect(
      failure(
        await Effect.runPromiseExit(
          coordinator.publishSnapshot("../escape", join(value.skills, "one")),
        ),
      ),
    ).toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(await state.exists()).toBe(false);
    expect(await Bun.file(join(value.root, "state", "snapshots", digest)).exists()).toBe(false);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  if (await child.exited) throw new Error(await new Response(child.stderr).text());
  return output.trim();
}
async function initBare(cwd: string, path: string) {
  await git(cwd, "init", "--bare", path);
  await git(cwd, `--git-dir=${path}`, "config", "uploadpack.allowFilter", "true");
  await git(cwd, `--git-dir=${path}`, "config", "uploadpack.allowReachableSHA1InWant", "true");
}
test("MGMT-006 Remote discovery installs the reviewed exact commit after the tracked ref moves", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-managed-git-"));
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  try {
    await mkdir(join(work, "skills", "review"), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await git(work, "init");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    await writeFile(
      join(work, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Remote\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "initial");
    const revision = await git(work, "rev-parse", "HEAD");
    await initBare(root, bare);
    await git(work, "remote", "add", "origin", bare);
    await git(work, "push", "origin", "HEAD:main");
    try {
      const core = {
        cwd: root,
        sourceTransport: (url: string) =>
          url === "https://example.test/skills.git" ? bare : undefined,
      };
      await run(
        api.registerSource({
          level: "project",
          id: "remote",
          binding: {
            kind: "git",
            origin: "https://example.test/skills.git",
            root: "skills",
            ref: "main",
          },
        }),
        core,
      );
      const observation = await run(api.discoverSkills({ source: "remote" }), core);
      expect(observation.value.candidates.map((candidate) => candidate.path)).toEqual(["review"]);
      await writeFile(
        join(work, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Moved\n---\n",
      );
      await git(work, "add", ".");
      await git(work, "commit", "-m", "moved");
      await git(work, "push", "origin", "HEAD:main");
      await run(
        api.installSkills({
          source: "remote",
          paths: ["review"],
          exactRevision: observation.value.exactRevision,
        }),
        core,
      );
      const state = JSON.parse(await Bun.file(join(root, "state", "state.json")).text());
      expect(state.installed[0]).toMatchObject({
        kind: "remote",
        path: "review",
        adoptedRevision: revision,
      });
      expect(
        await Bun.file(
          join(root, "state", "snapshots", state.installed[0].snapshotId, "root", "SKILL.md"),
        ).exists(),
      ).toBe(true);
      expect(
        await Bun.file(
          join(root, "state", "snapshots", state.installed[0].snapshotId, "root", "SKILL.md"),
        ).text(),
      ).toContain("description: Remote");
      expect(await Bun.file(join(root, "skctl.jsonc")).text()).not.toContain("members");
      expect(await Bun.file(join(root, "skctl.jsonc")).text()).not.toContain('"use"');
    } finally {
    }
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-034 install rejects foreign paths, duplicate selections, unavailable commits, and binding drift without publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-install-integrity-"));
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  try {
    await mkdir(join(work, "skills", "review"), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await git(work, "init", "-b", "main");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    await writeFile(
      join(work, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Remote\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "initial");
    await initBare(root, bare);
    await git(work, "remote", "add", "origin", bare);
    await git(work, "push", "origin", "HEAD:main");
    const core = {
      cwd: root,
      sourceTransport: () => bare,
    };
    await run(
      api.registerSource({
        level: "project",
        id: "remote",
        binding: {
          kind: "git",
          origin: "https://example.test/skills.git",
          root: "skills",
          ref: "main",
        },
      }),
      core,
    );
    const observed = await run(api.discoverSkills({ source: "remote" }), core);
    for (const request of [
      { source: "remote", paths: ["foreign"], exactRevision: observed.value.exactRevision },
      {
        source: "remote",
        paths: ["review", "review"],
        exactRevision: observed.value.exactRevision,
      },
      { source: "remote", paths: ["review"], exactRevision: "f".repeat(40) },
    ]) {
      expect(failure(await runExit(api.installSkills(request), core))).toMatchObject({
        code: expect.stringMatching(/SKILL_NOT_FOUND|INVALID_ARGUMENT|PINNED_COMMIT_UNAVAILABLE/),
      });
      expect(await Bun.file(join(root, "state", "state.json")).exists()).toBe(false);
    }
    const beforeConfig = await Bun.file(join(root, "skctl.jsonc")).text();
    const prepare = service.withPreparedSkills;
    const acquisition = spyOn(service, "withPreparedSkills").mockImplementation(function <A, E, R>(
      context: service.SourceContext,
      paths: readonly string[],
      revision: string | undefined,
      operation: (skills: readonly service.PreparedSkill[]) => Effect.Effect<A, E, R>,
    ) {
      return prepare(context, paths, revision, (skills) =>
        Effect.andThen(
          Effect.promise(() =>
            writeFile(
              join(root, "skctl.jsonc"),
              beforeConfig.replace('"root": "skills"', '"root": "other"'),
            ),
          ),
          operation(skills),
        ),
      );
    });
    try {
      expect(
        failure(
          await runExit(
            api.installSkills({
              source: "remote",
              paths: ["review"],
              exactRevision: observed.value.exactRevision,
            }),
            core,
          ),
        ),
      ).toMatchObject({ code: "CONFIG_CONFLICT" });
    } finally {
      acquisition.mockRestore();
    }
    expect(await Bun.file(join(root, "state", "state.json")).exists()).toBe(false);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-006 GitHub discovery and install use its controlled API at the reviewed exact revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-managed-github-"));
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  try {
    await mkdir(join(work, "skills", "review"), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await git(work, "init");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    const skill = "---\nname: review\ndescription: GitHub\n---\n";
    await writeFile(join(work, "skills", "review", "SKILL.md"), skill);
    await git(work, "add", ".");
    await git(work, "commit", "-m", "initial");
    const revision = await git(work, "rev-parse", "HEAD");
    await initBare(root, bare);
    await git(work, "remote", "add", "origin", bare);
    await git(work, "push", "origin", "HEAD:main");
    const blob = createHash("sha1")
      .update(`blob ${Buffer.byteLength(skill)}\0`)
      .update(skill)
      .digest("hex");
    const tree = await git(work, "rev-parse", `${revision}^{tree}`);
    const sourceTree = await git(work, "rev-parse", `${revision}:skills`);
    const rootTree = await git(work, "rev-parse", `${revision}:skills/review`);
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path === "/repos/acme/skills/git/ref/heads/main")
          return Response.json({ object: { type: "commit", sha: revision } });
        if (path === `/repos/acme/skills/commits/${revision}`)
          return Response.json({ sha: revision, commit: { tree: { sha: tree } } });
        if (
          path === `/repos/acme/skills/git/trees/${tree}` &&
          url.searchParams.get("recursive") === "1"
        )
          return Response.json({
            sha: tree,
            truncated: false,
            tree: [
              { path: "skills", mode: "040000", type: "tree", sha: sourceTree },
              { path: "skills/review", mode: "040000", type: "tree", sha: rootTree },
              {
                path: "skills/review/SKILL.md",
                mode: "100644",
                type: "blob",
                sha: blob,
                size: Buffer.byteLength(skill),
              },
            ],
          });
        if (path === `/repos/acme/skills/git/trees/${tree}`)
          return Response.json({
            sha: tree,
            truncated: false,
            tree: [{ path: "skills", mode: "040000", type: "tree", sha: sourceTree }],
          });
        if (path === `/repos/acme/skills/git/trees/${sourceTree}`)
          return Response.json({
            sha: sourceTree,
            truncated: false,
            tree: [{ path: "review", mode: "040000", type: "tree", sha: rootTree }],
          });
        if (path === `/repos/acme/skills/git/trees/${rootTree}`)
          return Response.json({
            sha: rootTree,
            truncated: false,
            tree: [
              {
                path: "SKILL.md",
                mode: "100644",
                type: "blob",
                sha: blob,
                size: Buffer.byteLength(skill),
              },
            ],
          });
        if (path === `/repos/acme/skills/git/blobs/${blob}`)
          return Response.json({
            sha: blob,
            encoding: "base64",
            content: Buffer.from(skill).toString("base64"),
            size: Buffer.byteLength(skill),
          });
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    try {
      const core = {
        cwd: root,
        sourceTransport: (url: string) =>
          url === "https://github.com/acme/skills.git" ? bare : undefined,
        githubApiBaseUrl: server.url.toString(),
      };
      await run(
        api.registerSource({
          level: "project",
          id: "github",
          binding: {
            kind: "github",
            origin: "https://github.com/acme/skills.git",
            root: "skills",
            ref: "main",
          },
        }),
        core,
      );
      const observation = await run(api.discoverSkills({ source: "github" }), core);
      expect(observation.value.candidates.map((candidate) => candidate.path)).toEqual(["review"]);
      await run(
        api.installSkills({
          source: "github",
          paths: ["review"],
          exactRevision: observation.value.exactRevision,
        }),
        core,
      );
      const state = JSON.parse(await Bun.file(join(root, "state", "state.json")).text());
      expect(state.installed[0]).toMatchObject({ kind: "remote", adoptedRevision: revision });
      expect((await run(api.checkUpdate({ source: "github" }), core)).value).toMatchObject({
        source: "github",
        kind: "github",
        exactRevision: revision,
        changed: [],
        added: [],
        removed: [],
        unchanged: [{ path: "review", name: "review", description: "GitHub" }],
      });
    } finally {
      server.stop(true);
    }
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
