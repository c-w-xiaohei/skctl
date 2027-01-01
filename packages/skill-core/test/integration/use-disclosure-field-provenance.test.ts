/**
 * Field-provenance tests for merged fields.
 *
 * Requirements:
 * - `use list --effective` shows the final address, disclosure,
 *   description and the source of each setting;
 * - effective entries for new consumers carry target, settings and
 *   sources;
 * - merge rules: field by field local > project > global > object
 *   defaults, omitted fields inherit, an explicit "description" withdraws
 *   an inherited body; Collection settings take effect only when the
 *   same scope declares that use.
 *
 * Test subject: the effective.useEntries projection of the real public
 * api.getWorkspace(). The minimal natural projection (a typed view only;
 * the implementer owns the encoding):
 *   each effective entry adds, beside {id/alias, disclose, description?},
 *   sources: { disclose: source|null, description: source|null }, where
 *   "source" follows the ConfigDeclarationOwner shape { level, file,
 *   pointer }:
 *   - an explicitly set field → the auxiliary file that actually wrote
 *     it, pointer naming the setting key (e.g. /collections/team/disclose);
 *   - an object default → null (no config file source; nothing may be
 *     passed off as a source).
 *   An inherited field's source is the innermost scope file that actually
 *   provides the field — not the inner file where it was omitted, and not
 *   the main config file holding the use declaration.
 *
 * declared proves a declaration exists; it cannot prove where a field
 * value came from — the two differ structurally in file (main config vs
 * auxiliary file) and pointer (/use vs the setting key).
 */
import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

/** A source following the ConfigDeclarationOwner shape; null means object default. */
type FieldSource = {
  readonly level: string;
  readonly file: string;
  readonly pointer: string;
} | null;

/** Minimal typed view of the projection: existing fields plus per-field sources, type-safe, no any. */
interface ProvenanceView {
  readonly collections: readonly {
    readonly id: string;
    readonly disclose: "description" | "body";
    readonly description?: string;
    readonly sources?: {
      readonly disclose?: FieldSource;
      readonly description?: FieldSource;
    };
  }[];
  readonly skills: readonly {
    readonly alias: string;
    readonly target: { readonly source: string; readonly path: string };
    readonly disclose: "description" | "body";
    readonly description?: string;
    readonly sources?: {
      readonly disclose?: FieldSource;
      readonly description?: FieldSource;
    };
  }[];
}

function useEntries(workspace: unknown): ProvenanceView {
  const effective = (workspace as { effective?: unknown }).effective as
    | ({ status: "complete" } & Record<string, unknown>)
    | { status: "unavailable" }
    | undefined;
  if (!effective || effective.status !== "complete")
    throw new Error("expected a complete effective projection");
  const view = (effective as Record<string, unknown>).useEntries;
  if (!view || typeof view !== "object" || !("collections" in view) || !("skills" in view))
    throw new Error("effective.useEntries projection is absent");
  return view as ProvenanceView;
}

const collectionEntry = (view: ProvenanceView, id: string) =>
  view.collections.find((entry) => entry.id === id);
const skillEntry = (view: ProvenanceView, alias: string) =>
  view.skills.find((entry) => entry.alias === alias);

async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const state = join(root, "state");
  const globalHome = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(project, "skctl.jsonc"), "{}\n");
  await writeFile(join(globalHome, "config.jsonc"), "{}\n");
  const previousState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = state;
  const files = {
    projectConfig: join(project, "skctl.jsonc"),
    projectAgent: join(project, "skctl.agent.jsonc"),
    localConfig: join(project, "skctl.local.jsonc"),
    localAgent: join(project, "skctl.agent.local.jsonc"),
    globalConfig: join(globalHome, "config.jsonc"),
    globalAgent: join(globalHome, "agent.jsonc"),
  };
  const core: CoreEnv = { cwd: project, userConfigPath: files.globalConfig };
  const cleanup = async () => {
    try {
      if (previousState === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previousState;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  return { root, project, state, files, core, cleanup };
}

async function writeJson(path: string, value: unknown) {
  await writeFile(path, `${JSON.stringify(value)}\n`);
}

/** Builds two genuinely installed local Skills, team/review and team/other. */
async function seedInstalled(fx: Awaited<ReturnType<typeof fixture>>) {
  for (const name of ["review", "other"]) {
    const skill = join(fx.project, "skills", name);
    await mkdir(skill, { recursive: true });
    await writeFile(
      join(skill, "SKILL.md"),
      `---\nname: ${name}\ndescription: installed ${name} description\n---\n`,
    );
  }
  await writeJson(fx.files.projectConfig, {
    collections: { team: {} },
    sources: { team: { kind: "local", path: "./skills", root: "" } },
  });
  await run(api.installSkills({ source: "team", paths: ["review", "other"] }), fx.core);
}

async function workspace(fx: Awaited<ReturnType<typeof fixture>>) {
  return (await run(api.getWorkspace(), fx.core)).value;
}

// ---------------------------------------------------------------------------
// 1. Per-field sources: explicitly set fields point at the auxiliary file
//    and scope that actually wrote them
// ---------------------------------------------------------------------------

test("global's body disclosure, project's description and local's explicit description disclosure each carry their real file source", async () => {
  // The global file writes use+disclose:body, the project file writes
  // use+description, the local file writes use+disclose:description.
  // The merge yields disclose=description (local explicitly withdraws)
  // and description from project; each field's source must be the
  // auxiliary file that wrote it — never the main config holding the use
  // declaration.
  const fx = await fixture("skctl-scope-fields-");
  try {
    // Sole-declaration rule: team is declared only in projectConfig;
    // global/local carry use only.
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    await writeJson(fx.files.globalConfig, { use: ["team"] });
    await writeJson(fx.files.localConfig, { use: ["team"] });
    await writeJson(fx.files.globalAgent, {
      collections: { team: { disclose: "body" } },
    });
    await writeJson(fx.files.projectAgent, {
      collections: { team: { description: "project introduction" } },
    });
    await writeJson(fx.files.localAgent, {
      collections: { team: { disclose: "description" } },
    });
    const entry = collectionEntry(useEntries(await workspace(fx)), "team");
    expect(entry).toBeDefined();
    expect(entry!.disclose).toBe("description");
    expect(entry!.description).toBe("project introduction");
    // disclose is explicitly set in the local auxiliary file: the source
    // is its scope and file, never the main config skctl.local.jsonc
    // holding the declaration. The source's existence is verified
    // strictly before the pointer is checked.
    const discloseSource = entry!.sources?.disclose;
    expect(discloseSource).toMatchObject({
      level: "local",
      file: fx.files.localAgent,
      pointer: expect.stringContaining("disclose") as unknown as string,
    });
    if (!discloseSource) throw new Error("disclose field provenance is absent");
    // description is explicitly set in the project auxiliary file.
    const descriptionSource = entry!.sources?.description;
    expect(descriptionSource).toMatchObject({
      level: "project",
      file: fx.files.projectAgent,
      pointer: expect.stringContaining("description") as unknown as string,
    });
    if (!descriptionSource) throw new Error("description field provenance is absent");
    // Counter-proof: a source must never land on any main config file
    // (the shape of a declaration owner).
    for (const source of [discloseSource, descriptionSource]) {
      expect(source.file).not.toBe(fx.files.localConfig);
      expect(source.file).not.toBe(fx.files.projectConfig);
      expect(source.file).not.toBe(fx.files.globalConfig);
    }
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Omission inheritance: when the inner scope omits a field, the source
//    points at the outer file that actually provides it
// ---------------------------------------------------------------------------

test("an omitted inherited field's source is the outer auxiliary file providing it, never the inner file omitting it", async () => {
  // global writes disclose:body; local writes only description, omitting
  // disclose. The merged disclose=body inherits from global, so its
  // source must be global's agent.jsonc, not local's auxiliary file
  // (local never provided disclose).
  const fx = await fixture("skctl-inherit-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    await writeJson(fx.files.globalConfig, { use: ["team"] });
    await writeJson(fx.files.localConfig, { use: ["team"] });
    await writeJson(fx.files.globalAgent, {
      collections: { team: { disclose: "body" } },
    });
    await writeJson(fx.files.localAgent, {
      collections: { team: { description: "local introduction" } },
    });
    const entry = collectionEntry(useEntries(await workspace(fx)), "team");
    expect(entry!.disclose).toBe("body");
    const discloseSource = entry!.sources?.disclose;
    expect(discloseSource).toMatchObject({
      level: "global",
      file: fx.files.globalAgent,
    });
    if (!discloseSource) throw new Error("disclose field provenance is absent");
    // An inherited field's source must never be passed off as the inner file.
    expect(discloseSource.file).not.toBe(fx.files.localAgent);
    const descriptionSource = entry!.sources?.description;
    expect(descriptionSource).toMatchObject({
      level: "local",
      file: fx.files.localAgent,
    });
    if (!descriptionSource) throw new Error("description field provenance is absent");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Object-default source: null when no field is set, never passed off
//    as a declaration or file
// ---------------------------------------------------------------------------

test("an unset field's object-default disclose source is null", async () => {
  // Object defaults come from no configuration file: the source must be
  // null — not the /use pointer, not a main config file, not any
  // auxiliary file.
  const fx = await fixture("skctl-default-");
  try {
    await writeJson(fx.files.projectConfig, {
      collections: { team: { description: "declared introduction" } },
      use: ["team"],
    });
    const entry = collectionEntry(useEntries(await workspace(fx)), "team");
    expect(entry).toBeDefined();
    // The object default disclose=description has no config file source.
    expect(entry!.disclose).toBe("description");
    expect(entry!.sources?.disclose).toBeNull();
    // The description comes from the collection declaration itself (when
    // no setting overrides it), likewise from no auxiliary file setting;
    // it may point at the main config's collection declaration or be null
    // by implementation convention — the one thing forbidden is passing
    // it off as some auxiliary file's collections setting key.
    const description = entry!.sources?.description;
    if (description !== null && description !== undefined) {
      expect((description as { file: string }).file).not.toBe(fx.files.projectAgent);
      expect((description as { pointer: string }).pointer).not.toContain(
        "/collections/team/description",
      );
    }
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Settings without a matching use declaration are ignored: their
//    source never appears
// ---------------------------------------------------------------------------

test("settings in a scope without the use declaration never join the merge, and their file never appears as a source", async () => {
  // The local scope writes settings for team but the local main config
  // does not use team; global declares and sets body. The effective
  // disclose's source must land only on the global file.
  const fx = await fixture("skctl-orphan-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} } });
    await writeJson(fx.files.globalConfig, { use: ["team"] });
    await writeJson(fx.files.localConfig, {});
    await writeJson(fx.files.globalAgent, {
      collections: { team: { disclose: "body" } },
    });
    await writeJson(fx.files.localAgent, {
      collections: { team: { disclose: "description", description: "orphan setting" } },
    });
    const entry = collectionEntry(useEntries(await workspace(fx)), "team");
    expect(entry).toBeDefined();
    expect(entry!.disclose).toBe("body");
    expect(entry!.sources?.disclose).toMatchObject({
      level: "global",
      file: fx.files.globalAgent,
    });
    // The orphan setting's file must never appear on any field source.
    for (const source of [entry!.sources?.disclose, entry!.sources?.description]) {
      if (source == null) continue;
      expect((source as { file: string }).file).not.toBe(fx.files.localAgent);
    }
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Field sources of standalone Skills
// ---------------------------------------------------------------------------

test("a standalone Skill's setting sources point at the auxiliary files writing the alias settings, the default disclosure source null", async () => {
  // The global auxiliary file registers the alias review with
  // disclose:body; the local auxiliary file writes description for the
  // same alias (both files write the same target, isolating field-source
  // semantics from target ownership).
  const fx = await fixture("skctl-skill-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "review", disclose: "body" } },
    });
    await writeJson(fx.files.localAgent, {
      skills: {
        review: { source: "team", path: "review", description: "local skill introduction" },
      },
    });
    const entry = skillEntry(useEntries(await workspace(fx)), "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    expect(entry!.disclose).toBe("body");
    expect(entry!.description).toBe("local skill introduction");
    expect(entry!.sources?.disclose).toMatchObject({
      level: "global",
      file: fx.files.globalAgent,
    });
    expect(entry!.sources?.description).toMatchObject({
      level: "local",
      file: fx.files.localAgent,
    });
  } finally {
    await fx.cleanup();
  }
});

test("a standalone Skill with unset fields has a null disclosure source, never passed off as an install target or file", async () => {
  // The default disclose and the description falling back to the
  // installed Skill's metadata both come from no auxiliary file setting:
  // the disclose source must be null; if a description source is recorded
  // at all, it must never point at the auxiliary file's skills setting
  // key (that key carries the target here, not a description setting).
  const fx = await fixture("skctl-skill-default-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.projectAgent, {
      skills: { review: { source: "team", path: "review" } },
    });
    const entry = skillEntry(useEntries(await workspace(fx)), "review");
    expect(entry).toBeDefined();
    expect(entry!.disclose).toBe("description");
    expect(entry!.sources?.disclose).toBeNull();
    expect(entry!.description).toBe("installed review description");
    const description = entry!.sources?.description;
    if (description !== null && description !== undefined) {
      expect((description as { pointer: string }).pointer).not.toContain("skills");
    }
  } finally {
    await fx.cleanup();
  }
});
