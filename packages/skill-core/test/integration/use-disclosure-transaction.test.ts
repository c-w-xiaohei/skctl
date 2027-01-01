/**
 * Integration tests of the interface contract for configuration and scope
 * merging.
 *
 * Assertions go through the public APIs (getWorkspace, addUse, setUse,
 * previewCollectionUse, addSkillUse, removeSkillUse) and verify disk bytes
 * and process-level transaction recovery.
 *
 * ================== Interface contract ==================
 * Design basis: direct extensions of existing patterns, no new kinds.
 *
 * I. Files and schema (config/inputs.ts, config/document.ts, config/schema.ts)
 *   - Scope file names: global = <dirname(userConfigFile)>/agent.jsonc,
 *     project = <root>/skctl.agent.jsonc, local = <root>/skctl.agent.local.jsonc.
 *     Read with the resolved scope; they never join project root discovery.
 *   - AgentConfigDocument (independent strict validation, unknown keys rejected):
 *     { collections?: Record<id, { disclose?: "description"|"body", description?: string }>,
 *       skills?: Record<alias, { source: string, path: string,
 *         disclose?: "description"|"body", description?: string }> }
 *
 * II. Workspace projection (workspace/domain.schema.ts)
 *   - ConfigLevelView gains agent: ConfigFileView (missing/valid/invalid/unreadable).
 *   - effective (complete) gains useEntries, stable ordering:
 *     collections: { id, disclose, description, declared: ConfigDeclarationOwner[] }[]
 *       disclose/description are merged field by field: local > project > global,
 *       omitted fields inherit, an explicit "description" withdraws an
 *       inherited body; defaults disclose="description" and the
 *       collection declaration's own description; settings participate
 *       only when the same scope declares the use.
 *     skills: { alias, target: {source, path}, disclose, description? }[]
 *       target (source+path) is the installation identity; per entry the
 *       innermost scope wins; disclose/description inherit field by field,
 *       disclose defaulting to "description".
 *
 * III. use writes (collection/use.ts, collection/domain.schema.ts)
 *   - UseCollectionRequest gains optional disclose/description.
 *     addUse writes the use declaration (kept as string[]), and only when
 *     options are given writes those fields to the same scope's auxiliary
 *     file in the same transaction; given fields update, omitted keep.
 *   - removeUse withdraws the declaration and removes its settings (other
 *     keys byte-preserved). setUse does not touch the auxiliary file.
 *
 * IV. Standalone Skill operations (collection/use.ts, exported in index.ts)
 *   - addSkillUse({ level, address: {source, path}, alias?, description? }):
 *     validates the single installed target before writing (uninstalled
 *     fails first, nothing written); the default alias is the Skill name;
 *     the same alias targeting a different target is CONFIG_CONFLICT with
 *     the alias and conflicting file path in the message, bytes untouched.
 *   - removeSkillUse({ level, alias }): withdraws the registration,
 *     removing the key and preserving the others.
 *
 * V. Transactions (storage/transaction.ts, config/write.ts)
 *   - validTarget accepts the three auxiliary file names; a use write
 *     touching host config and auxiliary file registers one transaction,
 *     so crash recovery rolls both files forward or back consistently.
 *
 * VI. Review-commit recheck (collection/preview.ts, collection/domain.schema.ts)
 *   - previewCollectionUse's CollectionUseImpact carries captured input
 *     evidence (the existing impact-as-review-carrier convention);
 *   - SetUseRequest gains optional reviewedImpact: CollectionUseImpact;
 *     when present, commit rechecks the captured inputs in the existing
 *     "Declaration changed after review" pattern, and an auxiliary file
 *     missing at preview but added before commit is CONFIG_CONFLICT with
 *     both files untouched.
 * ==========================================================================
 */
import * as api from "../../src/index";
import { addSkillUse, removeSkillUse } from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, run, runExit } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

/** Minimal typed view of the projection in section II of the contract, type-safe, no any. */
interface UseEntriesView {
  readonly collections: readonly {
    readonly id: string;
    readonly disclose: "description" | "body";
    readonly description?: string;
  }[];
  readonly skills: readonly {
    readonly alias: string;
    readonly target: { readonly source: string; readonly path: string };
    readonly disclose: "description" | "body";
    readonly description?: string;
  }[];
}

function useEntries(workspace: unknown): UseEntriesView {
  const effective = (workspace as { effective?: unknown }).effective as
    | ({ status: "complete" } & Record<string, unknown>)
    | { status: "unavailable" }
    | undefined;
  if (!effective || effective.status !== "complete")
    throw new Error("expected a complete effective projection");
  // A missing contract field is a real projection failure: a narrowing
  // check, not a placeholder exception.
  const view = (effective as Record<string, unknown>).useEntries;
  if (!view || typeof view !== "object" || !("collections" in view) || !("skills" in view))
    throw new Error("effective.useEntries projection is absent");
  return view as UseEntriesView;
}

const collectionEntry = (view: UseEntriesView, id: string) =>
  view.collections.find((entry) => entry.id === id);
const skillEntry = (view: UseEntriesView, alias: string) =>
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

async function text(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

async function json(path: string): Promise<Record<string, unknown> | undefined> {
  const value = await text(path);
  return value === undefined ? undefined : (JSON.parse(value) as Record<string, unknown>);
}

/**
 * Two genuinely installed standalone Skills (team/review and team/other):
 * conflict, removal and inheritance cases construct the registered state
 * through preset auxiliary file bytes, never through the operation under
 * test as initialization.
 */
async function seedInstalledReview(fx: Awaited<ReturnType<typeof fixture>>) {
  for (const name of ["review", "other"]) {
    const skill = join(fx.project, "skills", name);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
  await writeFile(
    fx.files.projectConfig,
    '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } } }\n',
  );
  await run(api.installSkills({ source: "team", paths: ["review", "other"] }), fx.core);
}

// ---------------------------------------------------------------------------
// 1. Cross-scope field-by-field inheritance and explicit withdrawal
// ---------------------------------------------------------------------------

test("same-name fields merge local > project > global field by field, omitted fields inherit, explicit description withdraws inherited body", async () => {
  const fx = await fixture("skctl-merge-");
  try {
    await writeFile(
      fx.files.projectConfig,
      '{ "collections": { "team": { "description": "Object default" } }, "use": ["team"] }\n',
    );
    await writeFile(fx.files.globalConfig, '{ "use": ["team"] }\n');
    await writeFile(fx.files.localConfig, '{ "use": ["team"] }\n');
    // global expands the body with a custom description; project overrides
    // only the description; local explicitly withdraws the disclosure level.
    await writeFile(
      fx.files.globalAgent,
      '{ "collections": { "team": { "disclose": "body", "description": "Global intro" } } }\n',
    );
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "team": { "description": "Project intro" } } }\n',
    );
    await writeFile(
      fx.files.localAgent,
      '{ "collections": { "team": { "disclose": "description" } } }\n',
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    // local's disclose wins; description is omitted at local, inherited
    // from project, never falling back to global.
    expect(collectionEntry(useEntries(workspace), "team")).toMatchObject({
      disclose: "description",
      description: "Project intro",
    });
  } finally {
    await fx.cleanup();
  }
});

test("with all settings omitted the projection falls back to the object default disclosure and the declaration's description", async () => {
  const fx = await fixture("skctl-defaults-");
  try {
    await writeFile(
      fx.files.projectConfig,
      '{ "collections": { "team": { "description": "Object default" } }, "use": ["team"] }\n',
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(collectionEntry(useEntries(workspace), "team")).toMatchObject({
      disclose: "description",
      description: "Object default",
    });
    // effective.use keeps the string[] compatibility view.
    if (workspace.effective.status !== "complete") throw new Error("expected complete");
    expect(workspace.effective.use).toEqual(["team"]);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. use add option writes (add or update with options, modifying only
//    explicitly given fields)
// ---------------------------------------------------------------------------

test("use add with disclose writes the declaration and records it in the same-scope auxiliary file; host use stays string[]", async () => {
  const fx = await fixture("skctl-add-disclose-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    // Contract III: UseCollectionRequest extends optional disclose/description.
    await run(api.addUse({ level: "project", collection: "team", disclose: "body" }), fx.core);
    expect(await json(fx.files.projectConfig)).toMatchObject({
      collections: { team: {} },
      use: ["team"],
    });
    expect(await json(fx.files.projectAgent)).toEqual({
      collections: { team: { disclose: "body" } },
    });
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(collectionEntry(useEntries(workspace), "team")).toMatchObject({ disclose: "body" });
  } finally {
    await fx.cleanup();
  }
});

test("use add updates only explicitly given fields, preserving the entry's other settings", async () => {
  const fx = await fixture("skctl-add-partial-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "team": { "disclose": "body" } } }\n',
    );
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} }, "use": ["team"] }\n');
    // Only description is added on the registered entry: disclose must survive.
    await run(
      api.addUse({ level: "project", collection: "team", description: "项目入口" }),
      fx.core,
    );
    expect(await json(fx.files.projectAgent)).toEqual({
      collections: { team: { disclose: "body", description: "项目入口" } },
    });
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Standalone Skill operations and stable aliases
// ---------------------------------------------------------------------------

test("addSkillUse normal write: file bytes record the target and explicit options", async () => {
  const fx = await fixture("skctl-skill-add-");
  try {
    await seedInstalledReview(fx);
    await run(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "review",
        description: "提交前检查",
      }),
      fx.core,
    );
    expect(await json(fx.files.projectAgent)).toEqual({
      skills: { review: { source: "team", path: "review", description: "提交前检查" } },
    });
  } finally {
    await fx.cleanup();
  }
});

test("the effective projection of registered standalone Skills: default disclosure and explicit disclose presented per alias", async () => {
  // Pure projection behavior: all state is built from real installs and
  // preset bytes, never through the operation under test.
  const fx = await fixture("skctl-skill-projection-");
  try {
    await seedInstalledReview(fx);
    // The default alias is the Skill name; audit is an explicit alias of
    // the same target with the disclosure level explicitly expanded.
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({
        skills: {
          review: { source: "team", path: "review" },
          audit: { source: "team", path: "review", disclose: "body", description: "审查正文" },
        },
      }) + "\n",
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(skillEntry(useEntries(workspace), "review")).toMatchObject({
      target: { source: "team", path: "review" },
      disclose: "description",
    });
    expect(skillEntry(useEntries(workspace), "audit")).toMatchObject({
      target: { source: "team", path: "review" },
      disclose: "body",
      description: "审查正文",
    });
  } finally {
    await fx.cleanup();
  }
});

test("addSkillUse defaults the alias to the installed skill's name when omitted", async () => {
  // Contract IV: the default alias is the Skill name. The write-layer
  // assertion checks file keys only; alias presentation in the projection
  // is covered by the projection case.
  const fx = await fixture("skctl-skill-default-alias-");
  try {
    await seedInstalledReview(fx);
    await run(
      addSkillUse({ level: "project", address: { source: "team", path: "review" } }),
      fx.core,
    );
    const agent = await json(fx.files.projectAgent);
    const skills = agent?.skills as Record<string, unknown> | undefined;
    expect(skills?.review).toEqual({ source: "team", path: "review" });
    // No second alias derived from the path or any other form.
    expect(Object.keys(skills ?? {})).toEqual(["review"]);
  } finally {
    await fx.cleanup();
  }
});

test("re-registering the same target under an explicit alias updates only explicitly given fields", async () => {
  // Re-registering the same target is no conflict: disclose updates, the
  // omitted description survives byte for byte.
  const fx = await fixture("skctl-skill-realias-");
  try {
    await seedInstalledReview(fx);
    const registered =
      JSON.stringify({
        skills: { audit: { source: "team", path: "review", description: "保留我" } },
      }) + "\n";
    await writeFile(fx.files.projectAgent, registered);
    await run(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "audit",
        disclose: "body",
      }),
      fx.core,
    );
    expect(await json(fx.files.projectAgent)).toEqual({
      skills: {
        audit: { source: "team", path: "review", description: "保留我", disclose: "body" },
      },
    });
  } finally {
    await fx.cleanup();
  }
});

test("addSkillUse validates the single installed target before writing: an uninstalled target is refused and no file is created", async () => {
  // The target is a candidate that really exists on disk but was never
  // installed: what validation refuses is "not installed", not "file
  // missing" — missing files are integrity-check territory, not conflated
  // here.
  const fx = await fixture("skctl-skill-target-validation-");
  try {
    await seedInstalledReview(fx);
    // candidate is a legal SKILL.md present on the source's disk, but
    // installSkills installed only review and other — it never entered
    // the installation state.
    const candidate = join(fx.project, "skills", "candidate");
    await mkdir(candidate, { recursive: true });
    await writeFile(
      join(candidate, "SKILL.md"),
      "---\nname: candidate\ndescription: Candidate\n---\n",
    );
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "candidate" },
        alias: "candidate",
      }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    expect(await text(fx.files.projectAgent)).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
});

test("the same alias pointing at a different target refuses to overwrite, reports the conflict location, bytes unchanged", async () => {
  // The registered state is built directly from preset bytes; both targets
  // are genuinely installed, so the conflict branch entered is the alias
  // conflict rather than target validation.
  const fx = await fixture("skctl-alias-conflict-");
  try {
    await seedInstalledReview(fx);
    const registered =
      JSON.stringify({ skills: { review: { source: "team", path: "review" } } }) + "\n";
    await writeFile(fx.files.projectAgent, registered);
    const before = await readFile(fx.files.projectAgent, "utf8");
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "other" },
        alias: "review",
      }),
      fx.core,
    );
    const failed = failure(exit);
    expect(failed.code).toBe("CONFIG_CONFLICT");
    expect(failed.message).toContain("review");
    expect(failed.message).toContain(fx.files.projectAgent);
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe(before);
  } finally {
    await fx.cleanup();
  }
});

test("removeSkillUse withdraws the registration and removes its key, preserving other entries", async () => {
  // The registered state is built from preset bytes; removeSkillUse is the
  // operation under test, not initialization.
  const fx = await fixture("skctl-skill-remove-");
  try {
    await seedInstalledReview(fx);
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({
        skills: {
          keep: { source: "team", path: "review" },
          review: { source: "team", path: "review", description: "评审" },
        },
      }) + "\n",
    );
    await run(removeSkillUse({ level: "project", alias: "review" }), fx.core);
    const agent = await json(fx.files.projectAgent);
    expect((agent?.skills as Record<string, unknown>)?.review).toBeUndefined();
    expect((agent?.skills as Record<string, unknown>)?.keep).toEqual({
      source: "team",
      path: "review",
    });
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(skillEntry(useEntries(workspace), "review")).toBeUndefined();
    expect(skillEntry(useEntries(workspace), "keep")).toBeDefined();
  } finally {
    await fx.cleanup();
  }
});

test("standalone Skill cross-scope same-target field inheritance: local disclosure wins, project description inherits, omitted fields fall outward", async () => {
  // Pure projection behavior: all state is built from real installs and
  // preset bytes at three scopes. Cross-scope inheritance merges per same
  // target: when three scopes register the same {source, path},
  // disclose/description inherit field by field local > project > global,
  // omitted fields inherit, an explicit description withdraws an inherited
  // body. Inner-scope override across different targets is out of scope
  // here (conflict semantics live in use-disclosure-alias-conflict.test.ts).
  const fx = await fixture("skctl-skill-merge-");
  try {
    await seedInstalledReview(fx);
    // global: target review, body expanded with a custom description.
    await writeFile(
      fx.files.globalAgent,
      JSON.stringify({
        skills: {
          review: { source: "team", path: "review", disclose: "body", description: "全局介绍" },
        },
      }) + "\n",
    );
    // project: same target review, overriding only the description, not
    // the disclosure level.
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({
        skills: { review: { source: "team", path: "review", description: "项目介绍" } },
      }) + "\n",
    );
    // local: same target review, only explicitly withdrawing the disclosure
    // level, description omitted.
    await writeFile(
      fx.files.localAgent,
      JSON.stringify({
        skills: { review: { source: "team", path: "review", disclose: "description" } },
      }) + "\n",
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    // target agrees across all three scopes as review; disclose is won by
    // local's explicit description; description is omitted at local and
    // inherited from project, never falling back to global's description.
    expect(skillEntry(useEntries(workspace), "review")).toMatchObject({
      target: { source: "team", path: "review" },
      disclose: "description",
      description: "项目介绍",
    });
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Cross-file transaction crash recovery (precise registration, one
//    transaction, consistent recovery)
// ---------------------------------------------------------------------------

/** Runs use add --disclose in an independent child process and crashes at the named transaction checkpoint. */
async function crashDuringAddUse(
  fx: Awaited<ReturnType<typeof fixture>>,
  hook: "transaction-prepared" | "transaction-committed",
) {
  const entry = join(import.meta.dir, "../../src/index.ts");
  const script = `
    import { addUse, coreLayer } from ${JSON.stringify(entry)};
    import { Effect } from 'effect';
    const exit = await Effect.runPromiseExit(Effect.provide(
      addUse({ level: "project", collection: "team", disclose: "body" }),
      coreLayer({ cwd: ${JSON.stringify(fx.project)}, userConfigPath: ${JSON.stringify(fx.files.globalConfig)} }),
    ));
    if (exit._tag === 'Failure') { console.error(String(exit.cause)); process.exit(1) }
  `;
  const child = Bun.spawn({
    cmd: [process.execPath, "--eval", script],
    env: { ...process.env, SKCTL_STATE_DIR: fx.state, SKCTL_TEST_CRASH_AT: hook },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(
    await Promise.race([
      child.exited,
      Bun.sleep(15000).then(() => {
        child.kill();
        return -1;
      }),
    ]),
  ).toBe(97);
}

test("a cross-file transaction crashing after committed rolls both files forward consistently", async () => {
  const fx = await fixture("skctl-tx-committed-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    await crashDuringAddUse(fx, "transaction-committed");
    await run(api.getWorkspace(), fx.core);
    expect(await json(fx.files.projectConfig)).toMatchObject({ use: ["team"] });
    expect(await json(fx.files.projectAgent)).toEqual({
      collections: { team: { disclose: "body" } },
    });
  } finally {
    await fx.cleanup();
  }
});

test("a cross-file transaction crashing after prepared rolls both files back consistently", async () => {
  const fx = await fixture("skctl-tx-prepared-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    const before = await readFile(fx.files.projectConfig, "utf8");
    await crashDuringAddUse(fx, "transaction-prepared");
    await run(api.getWorkspace(), fx.core);
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(before);
    expect(await text(fx.files.projectAgent)).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Review-commit recheck: an auxiliary file missing at preview but added
//    before commit enters the conflict check
// ---------------------------------------------------------------------------

test("use set carrying review evidence is refused when the auxiliary file appears after the preview, both files unchanged", async () => {
  // Contract VI: previewCollectionUse's impact carries captured input
  // evidence; setUse accepts reviewedImpact and rechecks in the existing
  // review pattern.
  const fx = await fixture("skctl-reviewed-readset-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} }, "use": [] }\n');
    // Inputs captured at preview: the auxiliary file is missing (hash null evidence).
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
    // Someone creates the auxiliary file before commit: missing-then-added
    // must enter the conflict check.
    const foreign = '{ "collections": { "team": { "description": "Hand-written" } } }\n';
    await writeFile(fx.files.projectAgent, foreign);
    const exit = await runExit(
      api.setUse({
        level: "project",
        collections: ["team"],
        reviewedImpact: preview.value,
      }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe(foreign);
    expect(await json(fx.files.projectConfig)).toMatchObject({ use: [] });
  } finally {
    await fx.cleanup();
  }
});
