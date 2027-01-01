/**
 * Standalone Skill alias conflicts and cross-scope registration tests.
 *
 * Merge and edit rules:
 * - a standalone Skill's install target is the structured {source, path},
 *   the configuration key is a stable alias; the same alias pointing at a
 *   different target refuses to overwrite and reports the conflict
 *   location;
 * - fields merge local > project > global > object defaults, omitted
 *   fields inherit;
 * - target is the installation identity, owned as a whole by the
 *   innermost scope registering the alias.
 *
 * Semantics this file locks:
 * 1. When the same alias binds different targets across scopes, the outer
 *    effective entry stays unchanged: whether the inner target is healthy
 *    or not, the inner conflicting entry's target and all its fields
 *    (disclose/description) never join the merge, and the outer
 *    registration's target, disclose and description survive along the
 *    outer scope's own field chain.
 * 2. Conflict diagnostics must name both auxiliary file sources.
 * 3. Same-target cross-scope registrations inherit field by field (outer
 *    disclose/description flow to the inner same target).
 * 4. useEntries.skills entries carry declared: every registration source
 *    (level/file/pointer) pointing at the effective target; conflicting
 *    declarations pointing at other targets are not valid registrations.
 *    The global A / project B / local A cascade: conflict B is ignored,
 *    local A shares the target with effective outer A, merges and joins
 *    declared.
 * 5. addSkillUse checks every scope before writing: the same alias
 *    pointing at a different target refuses, and the target auxiliary
 *    file's bytes stay unchanged.
 *
 * Open point on diagnostic encoding: the two conflict sources may be one
 * diagnostic's location+related or two diagnostics — this file locks only
 * "both files must appear in the diagnostic message or locations", never
 * the count or field encoding; error codes are likewise not invented, the
 * refusal locking "a non-INTERNAL typed failure + unchanged bytes".
 */
import * as api from "../../src/index";
import { addSkillUse } from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, failureValue, run, runExit } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

/** Minimal typed view of the projection: existing fields plus declared registration sources, type-safe, no any. */
interface SkillEntriesView {
  readonly skills: readonly {
    readonly alias: string;
    readonly target: { readonly source: string; readonly path: string };
    readonly disclose: "description" | "body";
    readonly description?: string;
    readonly declared?: readonly {
      readonly level: string;
      readonly file: string;
      readonly pointer: string;
    }[];
  }[];
}

function skillEntries(workspace: unknown): SkillEntriesView["skills"] {
  const effective = (workspace as { effective?: unknown }).effective as
    | ({ status: "complete" } & Record<string, unknown>)
    | { status: "unavailable" }
    | undefined;
  if (!effective || effective.status !== "complete")
    throw new Error("expected a complete effective projection");
  const view = (effective as Record<string, unknown>).useEntries;
  if (!view || typeof view !== "object" || !("skills" in view))
    throw new Error("effective.useEntries projection is absent");
  return (view as SkillEntriesView).skills;
}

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

async function text(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

/** Builds two genuinely installed healthy local Skills, team/review and team/other. */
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
    sources: { team: { kind: "local", path: "./skills", root: "" } },
  });
  await run(api.installSkills({ source: "team", paths: ["review", "other"] }), fx.core);
}

async function workspace(fx: Awaited<ReturnType<typeof fixture>>) {
  return (await run(api.getWorkspace(), fx.core)).value;
}

function diagnosticsOf(workspace: { diagnostics?: unknown }): readonly {
  code?: string;
  message?: string;
  location?: { file?: string };
  related?: readonly { message?: string; file?: string }[];
}[] {
  return (workspace.diagnostics ?? []) as readonly {
    code?: string;
    message?: string;
    location?: { file?: string };
    related?: readonly { message?: string; file?: string }[];
  }[];
}

/** Whether both auxiliary files appear together in a USE_SETTING_ORPHANED diagnostic's message or locations. */
function diagnosticMentionsBoth(
  workspace: { diagnostics?: unknown },
  first: string,
  second: string,
): boolean {
  return diagnosticsOf(workspace).some((diagnostic) => {
    if (diagnostic.code !== "USE_SETTING_ORPHANED") return false;
    const haystack = [
      diagnostic.message ?? "",
      diagnostic.location?.file ?? "",
      ...(diagnostic.related ?? []).flatMap((item) => [item.message ?? "", item.file ?? ""]),
    ].join("\n");
    return haystack.includes(first) && haystack.includes(second);
  });
}

// ---------------------------------------------------------------------------
// 1. Shadowing safety: an outer body must never inherit into the inner target
// ---------------------------------------------------------------------------

test("with a healthy inner conflicting target the outer entry's target/disclose/description all survive", async () => {
  // The dangerous-permission dual: global expands review's body
  // (disclose: body) with a custom description; project binds the same
  // alias to another healthy target, other. The outer effective entry
  // stays unchanged — target is still review, body and the global
  // description survive; the inner conflicting entry's target and all its
  // fields never join the merge.
  const fx = await fixture("skctl-shadow-safety-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: {
        review: { source: "team", path: "review", disclose: "body", description: "全局介绍" },
      },
    });
    await writeJson(fx.files.projectAgent, {
      skills: { review: { source: "team", path: "other" } },
    });
    const entry = skillEntries(await workspace(fx)).find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    expect(entry!.disclose).toBe("body");
    expect(entry!.description).toBe("全局介绍");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Unhealthy inner registration: the outer effective registration stays
//    effective, inner fields never participate
// ---------------------------------------------------------------------------

test("with an unhealthy inner conflicting target the outer entry likewise survives, no inner field joins the merge", async () => {
  // The unhealthy variant (healthy or not alike): project binds the alias
  // to uninstalled missing with its own disclose/description fields;
  // global points at healthy review with body and a custom description.
  // The outer entry is unchanged — target, disclose and description all
  // survive; no inner registration field participates, and the inner
  // description must not override the outer one.
  const fx = await fixture("skctl-outer-fallback-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: {
        review: { source: "team", path: "review", disclose: "body", description: "全局介绍" },
      },
    });
    await writeJson(fx.files.projectAgent, {
      skills: {
        review: {
          source: "team",
          path: "missing",
          disclose: "description",
          description: "项目介绍",
        },
      },
    });
    const ws = await workspace(fx);
    const entry = skillEntries(ws).find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    expect(entry!.disclose).toBe("body");
    expect(entry!.description).toBe("全局介绍");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Conflict diagnostics name both auxiliary file sources
// ---------------------------------------------------------------------------

test("alias conflict or orphan diagnostics contain both auxiliary file sources", async () => {
  // The conflict location must be auditable: both the global and project
  // auxiliary files appear in the diagnostic message or locations
  // (encoding open: one diagnostic's location+related, or two diagnostics).
  const fx = await fixture("skctl-diagnostics-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "review" } },
    });
    await writeJson(fx.files.projectAgent, {
      skills: { review: { source: "team", path: "missing" } },
    });
    const ws = await workspace(fx);
    // Preliminary truthfulness check: the conflict really produced an orphan diagnostic.
    expect(diagnosticsOf(ws).some((diagnostic) => diagnostic.code === "USE_SETTING_ORPHANED")).toBe(
      true,
    );
    // Behavior assertion: both files visible at once.
    expect(diagnosticMentionsBoth(ws, fx.files.globalAgent, fx.files.projectAgent)).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Same-target cross-scope inheritance stays effective
// ---------------------------------------------------------------------------

test("same-target cross-scope registrations inherit outer disclose/description field by field", async () => {
  // Regression exclusion: outer target, disclose and description flow
  // inward only when the target agrees. global writes body plus a
  // description; local, on the same target, only withdraws disclose and
  // omits description, inheriting it from global.
  const fx = await fixture("skctl-same-target-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: {
        review: { source: "team", path: "review", disclose: "body", description: "全局介绍" },
      },
    });
    await writeJson(fx.files.localAgent, {
      skills: { review: { source: "team", path: "review", disclose: "description" } },
    });
    const entry = skillEntries(await workspace(fx)).find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    expect(entry!.disclose).toBe("description");
    expect(entry!.description).toBe("全局介绍");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. declared lists only valid registration sources of the same target
// ---------------------------------------------------------------------------

test("a skills entry's declared lists every same-target registration source, conflicting declarations excluded", async () => {
  // The alias points at the same healthy target review in two scopes:
  // both registrations are valid, so declared must list both the global
  // and project auxiliary file sources. The conflicting control is the
  // second case: registrations of different targets must not appear.
  const fx = await fixture("skctl-declared-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "review" } },
    });
    await writeJson(fx.files.projectAgent, {
      skills: { review: { source: "team", path: "review", disclose: "body" } },
    });
    const entry = skillEntries(await workspace(fx)).find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    const declared = entry!.declared ?? [];
    expect(declared).toContainEqual(
      expect.objectContaining({ level: "global", file: fx.files.globalAgent }),
    );
    expect(declared).toContainEqual(
      expect.objectContaining({ level: "project", file: fx.files.projectAgent }),
    );
    // A registration source's pointer names the skills alias key, never
    // an empty pointer or a main-config declaration.
    for (const owner of declared) expect(owner.pointer).toContain("skills");
  } finally {
    await fx.cleanup();
  }
});

test("conflicting declarations pointing at a different target never appear in declared", async () => {
  // global registers target review, project registers the conflicting
  // target other. The outer entry is unchanged: the effective target
  // stays global's review, and project's conflicting declaration never
  // counts as a valid registration source of the effective entry.
  const fx = await fixture("skctl-declared-conflict-excluded-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "review" } },
    });
    await writeJson(fx.files.projectAgent, {
      skills: { review: { source: "team", path: "other" } },
    });
    const entry = skillEntries(await workspace(fx)).find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    const declared = entry!.declared ?? [];
    expect(declared).toContainEqual(
      expect.objectContaining({ level: "global", file: fx.files.globalAgent }),
    );
    expect(declared.some((owner) => owner.file === fx.files.projectAgent)).toBe(false);
  } finally {
    await fx.cleanup();
  }
});

test("the global A / project B / local A cascade: conflicting B ignored, local merges with the effective outer same target and joins declared", async () => {
  // The cascade rule: once project's conflicting target other is ignored,
  // global's and local's registrations share target review and form one
  // valid chain — local's fields override and inherit as usual (local
  // withdraws the disclosure, omits the description and inherits
  // global's), both files join declared, and project's conflicting file
  // never appears.
  const fx = await fixture("skctl-cascade-aba-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: {
        review: { source: "team", path: "review", disclose: "body", description: "全局介绍" },
      },
    });
    await writeJson(fx.files.projectAgent, {
      skills: { review: { source: "team", path: "other", description: "项目介绍" } },
    });
    await writeJson(fx.files.localAgent, {
      skills: { review: { source: "team", path: "review", disclose: "description" } },
    });
    const entry = skillEntries(await workspace(fx)).find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry!.target).toEqual({ source: "team", path: "review" });
    // local explicitly withdraws the disclosure; the description is
    // omitted and inherited from global along the same-target chain.
    expect(entry!.disclose).toBe("description");
    expect(entry!.description).toBe("全局介绍");
    const declared = entry!.declared ?? [];
    expect(declared).toContainEqual(
      expect.objectContaining({ level: "global", file: fx.files.globalAgent }),
    );
    expect(declared).toContainEqual(
      expect.objectContaining({ level: "local", file: fx.files.localAgent }),
    );
    expect(declared.some((owner) => owner.file === fx.files.projectAgent)).toBe(false);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. addSkillUse checks cross-scope conflicts before writing and refuses
//    to overwrite
// ---------------------------------------------------------------------------

test("addSkillUse refuses to overwrite a cross-scope conflicting alias, both main configs and auxiliary files byte-identical", async () => {
  // global already binds review to team/review; writing the same alias
  // with a different target team/other into project must be refused —
  // the sole reason for refusal is the cross-scope conflict. False-positive
  // exclusion:
  // - the project auxiliary file is fully legal: no unknown keys a strict
  //   schema would reject, its alias sentinel points at an installed
  //   healthy target with a legal name;
  // - the project scope does not pre-register the alias review: otherwise
  //   the same-scope conflict fires first and the case would pass even
  //   with cross-scope semantics entirely missing.
  // Sentinel protection: legal comments and unrelated registrations make
  // even a rewrite-to-equivalent-content break the bytes, so byte-level
  // comparison locks true "no modification".
  const fx = await fixture("skctl-write-conflict-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "review" } },
    });
    // A legal project auxiliary file: sentinel comment plus one unrelated
    // same-target registration. The alias review is deliberately absent —
    // only the write request would introduce it.
    const original =
      '{\n  // sentinel comment\n  "skills": { "sentinel": { "source": "team", "path": "review" } }\n}\n';
    await writeFile(fx.files.projectAgent, original);
    const projectConfigBefore = await readFile(fx.files.projectConfig, "utf8");
    const globalConfigBefore = await readFile(fx.files.globalConfig, "utf8");
    const globalAgentBefore = await readFile(fx.files.globalAgent, "utf8");
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "other" },
        alias: "review",
      }),
      fx.core,
    );
    // Typed failure, never INTERNAL, never silent success.
    expect(exit._tag).toBe("Failure");
    expect(failure(exit).code).not.toBe("INTERNAL");
    // All four files byte-identical: the refusal must not touch the main
    // configs or the other scope.
    expect(await text(fx.files.projectAgent)).toBe(original);
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(projectConfigBefore);
    expect(await readFile(fx.files.globalConfig, "utf8")).toBe(globalConfigBefore);
    expect(await readFile(fx.files.globalAgent, "utf8")).toBe(globalAgentBefore);
    // Conflict location evidence: the failure message or diagnostics must
    // name both auxiliary files; only "both files appear" is locked,
    // never the diagnostic count or field encoding.
    const error = failureValue(exit) as {
      readonly message: string;
      readonly diagnostics?: readonly {
        readonly message?: string;
        readonly location?: { readonly file?: string };
        readonly related?: readonly { readonly message?: string; readonly file?: string }[];
      }[];
    };
    const evidence = [
      error.message,
      ...(error.diagnostics ?? []).flatMap((diagnostic) => [
        diagnostic.message ?? "",
        diagnostic.location?.file ?? "",
        ...(diagnostic.related ?? []).flatMap((item) => [item.message ?? "", item.file ?? ""]),
      ]),
    ].join("\n");
    expect(evidence).toContain(fx.files.projectAgent);
    expect(evidence).toContain(fx.files.globalAgent);
  } finally {
    await fx.cleanup();
  }
});

test("an unhealthy outer registration is still a conflict: addSkillUse refuses to write a healthy target", async () => {
  // "Same alias pointing at a different target refuses" does not
  // distinguish healthy from unhealthy: global binds review to the
  // uninstalled missing (an unhealthy registration), project requests the
  // same alias pointing at installed healthy other. An unhealthy
  // registration merely cannot take effect — it is still a registration.
  // A write bypassing it would let the outer registration suddenly take
  // effect the day missing gets installed: a silent overwrite.
  const fx = await fixture("skctl-write-orphan-conflict-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "missing" } },
    });
    const original =
      '{\n  // sentinel comment\n  "skills": { "sentinel": { "source": "team", "path": "review" } }\n}\n';
    await writeFile(fx.files.projectAgent, original);
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "other" },
        alias: "review",
      }),
      fx.core,
    );
    expect(exit._tag).toBe("Failure");
    expect(failure(exit).code).not.toBe("INTERNAL");
    // Byte-identical: the refusal must not touch the target file.
    expect(await text(fx.files.projectAgent)).toBe(original);
    // Both scopes' location evidence: the unhealthy registration's side
    // must be visible too.
    const error = failureValue(exit) as {
      readonly message: string;
      readonly diagnostics?: readonly {
        readonly message?: string;
        readonly location?: { readonly file?: string };
        readonly related?: readonly { readonly message?: string; readonly file?: string }[];
      }[];
    };
    const evidence = [
      error.message,
      ...(error.diagnostics ?? []).flatMap((diagnostic) => [
        diagnostic.message ?? "",
        diagnostic.location?.file ?? "",
        ...(diagnostic.related ?? []).flatMap((item) => [item.message ?? "", item.file ?? ""]),
      ]),
    ].join("\n");
    expect(evidence).toContain(fx.files.projectAgent);
    expect(evidence).toContain(fx.files.globalAgent);
  } finally {
    await fx.cleanup();
  }
});

test("a same-target registration in the target scope never bypasses the cross-scope conflict", async () => {
  // global binds review to other; the project auxiliary file already
  // holds the same alias pointing at the requested target review (a legal
  // registration). Writing again to update fields: the same-scope check
  // passes (same target), yet the cross-scope conflict still exists —
  // there is no "the target scope already has a registration" exception.
  const fx = await fixture("skctl-write-existing-bypass-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "other" } },
    });
    const original = '{\n  "skills": { "review": { "source": "team", "path": "review" } }\n}\n';
    await writeFile(fx.files.projectAgent, original);
    const exit = await runExit(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "review",
        disclose: "body",
      }),
      fx.core,
    );
    expect(exit._tag).toBe("Failure");
    expect(failure(exit).code).not.toBe("INTERNAL");
    // Byte-identical: the disclose field must never be written.
    expect(await text(fx.files.projectAgent)).toBe(original);
    const error = failureValue(exit) as {
      readonly message: string;
      readonly diagnostics?: readonly {
        readonly message?: string;
        readonly location?: { readonly file?: string };
        readonly related?: readonly { readonly message?: string; readonly file?: string }[];
      }[];
    };
    const evidence = [
      error.message,
      ...(error.diagnostics ?? []).flatMap((diagnostic) => [
        diagnostic.message ?? "",
        diagnostic.location?.file ?? "",
        ...(diagnostic.related ?? []).flatMap((item) => [item.message ?? "", item.file ?? ""]),
      ]),
    ].join("\n");
    expect(evidence).toContain(fx.files.projectAgent);
    expect(evidence).toContain(fx.files.globalAgent);
  } finally {
    await fx.cleanup();
  }
});

test("addSkillUse never refuses writing fields on a same-target alias (excludes over-refusal)", async () => {
  // Reverse protection: conflict detection must not harm legal same-target
  // updates. project writes the alias with the same target as global plus
  // a disclose field; it must succeed and the file must carry the field.
  // Paired with the conflict cases, this blocks a refuse-everything fake
  // implementation from passing them.
  const fx = await fixture("skctl-write-same-target-");
  try {
    await seedInstalled(fx);
    await writeJson(fx.files.globalAgent, {
      skills: { review: { source: "team", path: "review" } },
    });
    await run(
      addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "review",
        disclose: "body",
      }),
      fx.core,
    );
    const written = await text(fx.files.projectAgent);
    expect(written).toBeDefined();
    const parsed = JSON.parse(written!) as {
      skills?: { review?: { source?: string; path?: string; disclose?: string } };
    };
    expect(parsed.skills?.review).toMatchObject({
      source: "team",
      path: "review",
      disclose: "body",
    });
  } finally {
    await fx.cleanup();
  }
});
