import * as api from "../../src/index";
import { coreLayer, type CoreEnvironment } from "../../src/index";
import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One execution boundary per test host: the environment composes once into
 * `coreLayer`, and every operation runs as its lazy Effect through it.
 */
const execute = (environment: CoreEnvironment) => {
  const layer = coreLayer(environment);
  return <A, E>(program: Effect.Effect<A, E, import("effect").Layer.Success<typeof layer>>) =>
    Effect.runPromise(Effect.provide(program, layer));
};
const executeExit = (environment: CoreEnvironment) => {
  const layer = coreLayer(environment);
  return <A, E>(program: Effect.Effect<A, E, import("effect").Layer.Success<typeof layer>>) =>
    Effect.runPromiseExit(Effect.provide(program, layer));
};
/** The first typed failure's tag in a Cause, for assertions that were `.rejects code` before. */
const failureTag = <E>(cause: Cause.Cause<E>): string | undefined =>
  (Option.getOrUndefined(Cause.findErrorOption(cause)) as { _tag?: string } | undefined)?._tag;

test("empty Use is an available empty catalog; incomplete Use remains unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-catalog-"));
  const state = join(root, "state");
  try {
    process.env.SKCTL_STATE_DIR = state;
    await writeFile(join(root, "skctl.jsonc"), JSON.stringify({ use: [] }));
    const core = { cwd: root };
    const run = execute(core);
    expect(await run(api.browseCatalog({}))).toMatchObject({
      value: { status: "available", items: [] },
    });
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        agents: { opencode: "managed" },
        collections: { c: { members: { review: { source: "source", path: "review" } } } },
        use: ["c"],
      }),
    );
    expect(await run(api.browseCatalog({}))).toMatchObject({
      value: { status: "unavailable", reason: expect.any(String) },
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("PROJ-015/016 projects root and collection nodes without aliases or graph terms", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-catalog-records-"));
  const state = join(root, "state");
  const global = join(root, "global.jsonc");
  try {
    const skill = join(root, "skills", "review");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: { source: { kind: "local", path: "./skills", root: "" } },
        collections: {
          alpha: {
            description: "Engineering review workflows",
            members: { review: { source: "source", path: "review" } },
            references: { docs: { collection: "zeta", description: "Documentation" } },
          },
          zeta: { members: { again: { source: "source", path: "review" } } },
        },
        use: ["alpha"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    await writeFile(global, "{}\n");
    const core = { cwd: root, userConfigPath: global };
    const run = execute(core);
    const exit = executeExit(core);
    await run(api.installSkills({ source: "source", paths: ["review"] }));
    const catalog = await run(api.browseCatalog({}));
    expect(catalog.value).toEqual(
      expect.objectContaining({
        status: "available",
        scope: { kind: "root" },
        items: [
          {
            kind: "collection",
            id: "alpha",
            name: "alpha",
            description: "Engineering review workflows",
          },
        ],
      }),
    );
    expect(await run(api.browseCatalog({ collection: "alpha" }))).toMatchObject({
      value: {
        scope: { kind: "collection", id: "alpha" },
        items: [
          { kind: "skill", selector: "alpha:review", name: "review", description: "Review" },
          { kind: "collection", id: "zeta", name: "docs", description: "Documentation" },
        ],
      },
    });
    expect(await run(api.searchSkills({ query: "review" }))).toMatchObject({
      value: {
        results: [{ selector: "alpha:review", name: "review", description: "Review" }],
        truncated: false,
      },
    });
    expect((await run(api.inspectCollection({ collection: "alpha" }))).value).toMatchObject({
      id: "alpha",
      catalogPreview: { skills: 1, linkedSkills: 0, collections: 1 },
      disclosure: { available: true, useRoot: true, referenceReachable: false },
    });
    expect(
      (await run(api.inspectCollection({ collection: "zeta" }))).value.disclosure,
    ).toMatchObject({ useRoot: false, referenceReachable: true });
    expect(
      (await run(api.inspectCollection({ collection: "alpha", level: "global" }))).value,
    ).toMatchObject({
      declared: [],
      references: [],
      links: [],
      catalogPreview: { skills: 1, linkedSkills: 0, collections: 0 },
      disclosure: { useRoot: true, referenceReachable: false },
    });
    expect(await run(api.searchSkills({ query: "again" }))).toMatchObject({
      value: { results: [] },
    });
    expect((await run(api.searchSkills({ query: "review", limit: 0 }))).value).toEqual({
      results: [],
      truncated: true,
    });
    expect((await run(api.searchSkills({ query: "absent", limit: 0 }))).value).toEqual({
      results: [],
      truncated: false,
    });
    const limited = await exit(api.searchSkills({ query: "review", limit: -1 }));
    expect(Exit.isFailure(limited)).toBe(true);
    if (Exit.isFailure(limited)) expect(failureTag(limited.cause)).toBe("INVALID_ARGUMENT");
    expect(await run(api.searchSkills({ query: "review", collection: "zeta" }))).toMatchObject({
      value: { results: [{ selector: "zeta:again", name: "review", description: "Review" }] },
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("Collection inspection does not match colliding source/path concatenations", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-catalog-address-collision-"));
  const state = join(root, "state");
  const global = join(root, "global.jsonc");
  try {
    const skill = join(root, "skills", "main", "guide");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: guide\ndescription: Guide\n---\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: {
          team: { kind: "local", path: "./skills", root: "" },
          "team/main": { kind: "local", path: "./skills/main", root: "" },
        },
        collections: {
          docs: { members: { guide: { source: "team/main", path: "guide" } } },
        },
        use: ["docs"],
        agents: { opencode: "managed" },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    await writeFile(global, "{}\n");
    const core = { cwd: root, userConfigPath: global };
    const run = execute(core);
    await run(api.installSkills({ source: "team", paths: ["main/guide"] }));
    expect((await run(api.getWorkspace())).value.installedSkills[0]?.owner.health).toBe("healthy");
    const inspection = await run(api.inspectCollection({ collection: "docs" }));
    expect(inspection.value.members[0]?.address).toEqual({ source: "team/main", path: "guide" });
    expect(inspection.value.catalogPreview.skills).toBe(0);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});

test("reusable Collection instructions are disclosed on entry but not inherited through Links", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-collection-instructions-"));
  const previousState = process.env.SKCTL_STATE_DIR;
  try {
    process.env.SKCTL_STATE_DIR = join(root, "state");
    const global = join(root, "global.jsonc");
    const reusable = join(root, "shared");
    await mkdir(join(reusable, "skills", "review"), { recursive: true });
    await writeFile(
      join(reusable, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review changes\n---\nReview body\n",
    );
    await writeFile(global, "{}");
    await writeFile(
      join(reusable, "config.jsonc"),
      JSON.stringify({
        sources: { local: { kind: "local", path: "./skills", root: "" } },
        collections: {
          base: {
            description: "Base entry",
            instructions: "Base guidance",
            members: { review: { source: "local", path: "review" } },
          },
          combined: {
            description: "Combined entry",
            instructions: "Combined guidance",
            links: ["base"],
            references: { base: { collection: "base", description: "Enter base" } },
          },
          plain: { links: ["base"] },
        },
      }),
    );
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        configSources: { shared: { kind: "local", path: "./shared", root: "" } },
        agents: { opencode: "managed" },
        use: ["shared/combined", "shared/plain"],
      }),
    );
    const core = { cwd: root, userConfigPath: global };
    const run = execute(core);
    await run(api.installSkills({ source: "shared/local", paths: ["review"] }));
    expect((await run(api.browseCatalog({}))).value).toEqual({
      status: "available",
      scope: { kind: "root" },
      items: [
        {
          kind: "collection",
          id: "shared/combined",
          name: "shared/combined",
          description: "Combined entry",
        },
        { kind: "collection", id: "shared/plain", name: "shared/plain" },
      ],
    });
    expect((await run(api.browseCatalog({ collection: "shared/combined" }))).value).toEqual({
      status: "available",
      scope: { kind: "collection", id: "shared/combined", instructions: "Combined guidance" },
      items: [
        {
          kind: "skill",
          selector: "shared/combined:review",
          name: "review",
          description: "Review changes",
        },
        { kind: "collection", id: "shared/base", name: "base", description: "Enter base" },
      ],
    });
    const plain = (await run(api.browseCatalog({ collection: "shared/plain" }))).value;
    if (plain.status !== "available") throw new Error("Expected available catalog");
    expect(plain.scope).toEqual({ kind: "collection", id: "shared/plain" });
    expect((await run(api.browseCatalog({ collection: "shared/base" }))).value).toMatchObject({
      scope: { kind: "collection", id: "shared/base", instructions: "Base guidance" },
    });
    expect((await run(api.loadSkill({ selector: "shared/combined:review" }))).text).toContain(
      "Review body",
    );
  } finally {
    if (previousState === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = previousState;
    await rm(root, { recursive: true, force: true });
  }
});
