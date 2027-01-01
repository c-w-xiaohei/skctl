/**
 * Integration tests of the write-safety rulings.
 *
 * The rulings, verbatim from the requirements:
 * - the final auxiliary content is strictly parse-validated before
 *   writing; when invalid aliases or the like fail, both main config and
 *   auxiliary file bytes stay unchanged;
 * - use set removing a collection deletes its settings from the same
 *   scope's auxiliary file in the same transaction; re-adding never
 *   restores the old body; settings of still-selected collections and
 *   standalone Skills survive;
 * - use remove cleans historical orphan settings even when the main
 *   config has lost the declaration.
 *
 * Interpretation of the read-once requirement, stated honestly: strict
 * validation applies to the final content about to be published after
 * editing, rather than validating the on-disk original once and trusting
 * the edits. Behaviorally distinguishable: content legal on disk but
 * invalid only after editing must still be refused (case 1 is exactly
 * that construction). This file never counts internal reads — that would
 * mirror implementation shape and shatter on refactoring — and never
 * injects filesystem races: within a single lock there is no interleaving
 * window, and injecting one would take a hook, again a mirror. If the
 * ruling meant "one physical read of the auxiliary file per write", that
 * literal reading cannot be told apart from multiple reads by a behavior
 * test without citing implementation details, and waits for clarification
 * rather than invention.
 *
 * No error codes specified: neither plan nor rulings fix concrete error
 * codes for these failures; assertions require only typed failure (not
 * success, not a crash) plus byte evidence.
 */

import * as api from "../../src/index";
import { addSkillUse } from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Exit } from "effect";
import { run, runExit } from "../effect-kit";

const test = bunTest.serial;

/** Minimal typed view of the projection, the same narrowing discipline as the interface tests, no any. */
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
  const view = (effective as Record<string, unknown>).useEntries;
  if (!view || typeof view !== "object" || !("collections" in view) || !("skills" in view))
    throw new Error("effective.useEntries projection is absent");
  return view as UseEntriesView;
}

async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const state = join(root, "state");
  const globalHome = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(globalHome, "config.jsonc"), "{}\n");
  const previousState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = state;
  const files = {
    projectConfig: join(project, "skctl.jsonc"),
    projectAgent: join(project, "skctl.agent.jsonc"),
    globalConfig: join(globalHome, "config.jsonc"),
  };
  const core = { cwd: project, userConfigPath: files.globalConfig };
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

type Fx = Awaited<ReturnType<typeof fixture>>;

/** Two real collections and two genuinely installed standalone Skills, all built through real entry points. */
async function seedWorkspace(fx: Fx) {
  for (const name of ["review", "other"]) {
    const skill = join(fx.project, "skills", name);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
  await writeFile(
    fx.files.projectConfig,
    '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {}, "keep": {} } }\n',
  );
  await run(api.installSkills({ source: "team", paths: ["review", "other"] }), fx.core);
}

const json = async (file: string): Promise<Record<string, unknown> | undefined> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

const text = async (file: string): Promise<string | undefined> => {
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------
// 1. Pre-write strict validation of the final auxiliary content
// ---------------------------------------------------------------------------

test("an invalid alias is refused through addSkillUse, main config and auxiliary bytes both unchanged", async () => {
  // The original auxiliary file is fully legal — the invalidity appears
  // only in the final content after editing. This distinguishes
  // "validation on the final content" from "validation of the on-disk
  // original only": the latter would let this write through.
  const fx = await fixture("skctl-invalid-alias-");
  try {
    await seedWorkspace(fx);
    const validAuxiliary =
      JSON.stringify({ skills: { review: { source: "team", path: "review" } } }) + "\n";
    await writeFile(fx.files.projectAgent, validAuxiliary);
    const configBefore = await readFile(fx.files.projectConfig, "utf8");
    // Whitespace is a shape nameSegmentSchema explicitly refuses, relying
    // on no unspecified code.
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "other" },
        alias: "bad alias",
      }),
      fx.core,
    );
    // Only a typed failure counts: the exit must be the failure channel,
    // never success and never an uncaught crash.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      // A crash (defect) is not an acceptable failure: validation failure
      // must be typed.
      expect(exit.cause.reasons.some(Cause.isDieReason)).toBe(false);
    }
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(configBefore);
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe(validAuxiliary);
  } finally {
    await fx.cleanup();
  }
});

test("after a refused invalid-alias write the read side stays unpolluted, existing registrations effective as before", async () => {
  // The completeness of a write refusal is more than bytes: a later real
  // read must see the same effective projection as before the write. Had
  // invalid bytes ever landed, the read would report the auxiliary file
  // invalid — this case catches that partial failure.
  const fx = await fixture("skctl-invalid-alias-read-");
  try {
    await seedWorkspace(fx);
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({ skills: { review: { source: "team", path: "review" } } }) + "\n",
    );
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "other" },
        alias: "../escape",
      }),
      fx.core,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    const entry = useEntries(workspace).skills.find((item) => item.alias === "review");
    expect(entry).toMatchObject({ target: { source: "team", path: "review" } });
    // The invalid alias never entered the effective projection in any form.
    expect(useEntries(workspace).skills.some((item) => item.alias === "../escape")).toBe(false);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. use set removing a collection deletes its settings in the same
//    transaction
// ---------------------------------------------------------------------------

test("use set removing team deletes its settings from the auxiliary file, keep and standalone Skill bytes surviving", async () => {
  const fx = await fixture("skctl-set-prune-");
  try {
    await seedWorkspace(fx);
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {}, "keep": {} }, "use": ["team", "keep"] }\n',
    );
    const auxiliary =
      JSON.stringify({
        collections: {
          team: { disclose: "body", description: "team notes" },
          keep: { disclose: "body" },
        },
        skills: { review: { source: "team", path: "review", description: "评审" } },
      }) + "\n";
    await writeFile(fx.files.projectAgent, auxiliary);
    await run(api.setUse({ level: "project", collections: ["keep"] }), fx.core);
    // The main config only replaces the list.
    expect(await json(fx.files.projectConfig)).toMatchObject({ use: ["keep"] });
    // The auxiliary file: the team key is deleted; every byte of keep and
    // skills survives.
    expect(await json(fx.files.projectAgent)).toEqual({
      collections: { keep: { disclose: "body" } },
      skills: { review: { source: "team", path: "review", description: "评审" } },
    });
  } finally {
    await fx.cleanup();
  }
});

test("re-adding a collection after use set removal never restores the old body disclosure", async () => {
  // The semantic core: deletion is real deletion — re-adding is a fresh
  // registration falling back to the object default disclose=description,
  // never reviving the pre-removal body.
  const fx = await fixture("skctl-set-rejoin-");
  try {
    await seedWorkspace(fx);
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {}, "keep": {} }, "use": ["team", "keep"] }\n',
    );
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({ collections: { team: { disclose: "body" } } }) + "\n",
    );
    await run(api.setUse({ level: "project", collections: ["keep"] }), fx.core);
    await run(api.addUse({ level: "project", collection: "team" }), fx.core);
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    const entry = useEntries(workspace).collections.find((item) => item.id === "team");
    // After re-adding, the deleted body must not be inherited: the
    // default disclosure is description.
    expect(entry).toBeDefined();
    expect(entry!.disclose).toBe("description");
    // The auxiliary file must never revive the old key at any point.
    const auxiliary = await json(fx.files.projectAgent);
    const collections = auxiliary?.collections as Record<string, unknown> | undefined;
    expect(collections?.team).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. use remove cleans historical orphan settings
// ---------------------------------------------------------------------------

test("use remove cleans the same scope's historical orphan settings even when the main config has lost the declaration", async () => {
  // How orphans arise: a legacy version or manual edit removed the use
  // declaration while auxiliary settings survived. The ruling requires
  // use remove to converge even here — deleting keys is the semantics of
  // withdrawing a registration, independent of the declaration's
  // existence. Stated honestly: this case may already pass as a guard;
  // its value is locking the semantics against later implementations and
  // verifying that the host edit (use array unchanged) and the auxiliary
  // edit land in one transaction.
  const fx = await fixture("skctl-remove-orphan-");
  try {
    await seedWorkspace(fx);
    // The use declaration is already lost: team's settings are historical orphans.
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {}, "keep": {} }, "use": ["keep"] }\n',
    );
    const auxiliary =
      JSON.stringify({
        collections: {
          team: { disclose: "body", description: "orphan" },
          keep: { disclose: "body" },
        },
      }) + "\n";
    await writeFile(fx.files.projectAgent, auxiliary);
    await run(api.removeUse({ level: "project", collection: "team" }), fx.core);
    // The orphan key cleaned; keep's settings byte-identical; the main
    // config's use unaffected.
    expect(await json(fx.files.projectAgent)).toEqual({
      collections: { keep: { disclose: "body" } },
    });
    expect(await json(fx.files.projectConfig)).toMatchObject({ use: ["keep"] });
  } finally {
    await fx.cleanup();
  }
});

test("after use remove cleans an orphan, the collection's legal settings in other scopes are unaffected", async () => {
  // Scope boundary: withdrawal acts on the same scope only. The same-name
  // settings in the global agent.jsonc belong to the global use
  // declaration system, and a project-level remove must never touch them.
  const fx = await fixture("skctl-remove-scope-");
  try {
    await seedWorkspace(fx);
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {}, "keep": {} }, "use": ["keep"] }\n',
    );
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({ collections: { team: { disclose: "body" } } }) + "\n",
    );
    // The global scope declares and sets the same-name collection — legal
    // data of another scope.
    await writeFile(fx.files.globalConfig, '{ "use": ["team"] }\n');
    const globalAuxiliary =
      JSON.stringify({ collections: { team: { disclose: "body", description: "global notes" } } }) +
      "\n";
    await writeFile(join(fx.root, "home", "agent.jsonc"), globalAuxiliary);
    await run(api.removeUse({ level: "project", collection: "team" }), fx.core);
    expect(await text(fx.files.projectAgent)).toBeDefined();
    const projectAuxiliary = await json(fx.files.projectAgent);
    expect(
      (projectAuxiliary?.collections as Record<string, unknown> | undefined)?.team,
    ).toBeUndefined();
    // The global auxiliary file untouched byte for byte.
    expect(await readFile(join(fx.root, "home", "agent.jsonc"), "utf8")).toBe(globalAuxiliary);
  } finally {
    await fx.cleanup();
  }
});
