/**
 * Integration tests for automatic body disclosure: project-level
 * disclose: body collections and standalone skills must still render as
 * description while unapproved, with an observable degradation reason;
 * manual load/read is unaffected by approval. Everything is driven through
 * real public entries (browseCatalog, getWorkspace, installSkills, addUse,
 * addSkillUse) against a real auxiliary-file project — no hand-written
 * projections, no constructed BodyCandidate.
 *
 * Output-shape assumptions (owned by the implementation): entries carry a
 * disclosure result with requested/effective/reason fields, reason present
 * only when effective is weaker than requested. Negative assertions scan
 * the entire projection output for marker bytes, so body leakage in any
 * field fails.
 *
 * Post-approval paths use real reviewBody(captureBodyCandidate).confirm to
 * write the ledger in the test's private state — the ledger write is
 * confirm's own real behavior, never fixture-forged.
 */
import * as api from "../../src/index";
import { expect, spyOn, test as bunTest } from "bun:test";
import { Effect, Exit } from "effect";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicFailure } from "../../src/errors";
import { ReadFailed } from "../../src/storage/errors";
import { StateCoordinator } from "../../src/storage/state";
import { run, runExit } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

/**
 * Minimal typed read view of the disclosure dimension; no any.
 */
interface DisclosureView {
  readonly requested: "description" | "body";
  readonly effective: "description" | "body";
  readonly reason?: "requested" | "unconfirmed" | "changed" | "unsafe";
}
interface ItemWithDisclosure {
  readonly kind: string;
  readonly selector?: string;
  readonly id?: string;
  // Matches agentCatalogItemSchema: name is a required string on both entry kinds.
  readonly name: string;
  readonly disclosure?: DisclosureView;
}

const MEMBER_MARKER = "MEMBER-BODY-MARKER-7f3a";
const REVIEW_MARKER = "REVIEW-BODY-MARKER-91c2";
const SPECIALIST_MARKER = "SPECIALIST-BODY-MARKER-44de";
const INSTRUCTIONS_MARKER = "INSTRUCTIONS-MARKER-b01e";

async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const state = join(root, "state");
  const globalHome = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(globalHome, { recursive: true });
  const skills: Record<string, string> = {
    member: `---\nname: member\ndescription: Member skill\n---\n${MEMBER_MARKER}\n`,
    review: `---\nname: review\ndescription: Review skill\n---\n${REVIEW_MARKER}\n`,
    specialist: `---\nname: specialist\ndescription: Specialist skill\n---\n${SPECIALIST_MARKER}\n`,
  };
  for (const [name, text] of Object.entries(skills)) {
    const directory = join(project, "skills", name);
    await mkdir(join(directory, "references"), { recursive: true });
    await writeFile(join(directory, "SKILL.md"), text);
    await writeFile(join(directory, "references", "checklist.md"), "checklist\n");
  }
  await writeFile(join(project, "skctl.jsonc"), "{}\n");
  await writeFile(join(globalHome, "config.jsonc"), "{}\n");
  const previousState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = state;
  const files = {
    projectConfig: join(project, "skctl.jsonc"),
    projectAgent: join(project, "skctl.agent.jsonc"),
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

/**
 * engineering is the root collection referencing specialty; specialist
 * belongs only to specialty. instructions carry markers distinguishing
 * "instructions appeared with the body" from "body not expanded".
 */
async function seed(fx: Awaited<ReturnType<typeof fixture>>) {
  await writeJson(fx.files.projectConfig, {
    sources: { team: { kind: "local", path: "./skills", root: "" } },
    collections: {
      engineering: {
        description: "Engineering entry points",
        instructions: `Load only what the task needs. ${INSTRUCTIONS_MARKER}`,
        members: { member: { source: "team", path: "member" } },
        references: { spec: { collection: "specialty", description: "Specialists" } },
      },
      specialty: {
        members: { specialist: { source: "team", path: "specialist" } },
      },
    },
    agents: { opencode: "managed" },
  });
  await run(
    api.installSkills({ source: "team", paths: ["member", "review", "specialist"] }),
    fx.core,
  );
}

/** Byte scan of the whole projection output: a body marker in any field is leakage. */
function outputBytes(value: unknown): string {
  return JSON.stringify(value);
}

function itemsOf(value: api.AgentBrowseProjection): readonly ItemWithDisclosure[] {
  if (value.status !== "available") throw new Error("catalog unavailable");
  return value.items as readonly ItemWithDisclosure[];
}

// ---------------------------------------------------------------------------
// 1. Unapproved degradation: body-requesting project content still renders as description
// ---------------------------------------------------------------------------

test("a project-level body collection renders as description while unapproved with observable reason", async () => {
  // Product semantics: a configuration field alone does not prove trust;
  // without verifiable trust the entry renders as description with an
  // observable reason.
  const fx = await fixture("skctl-auto-collection-unconfirmed-");
  try {
    await seed(fx);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    // Read back the projection to confirm the merged setting really is body.
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    if (workspace.effective.status !== "complete") throw new Error("workspace incomplete");
    const entry = workspace.effective.useEntries.collections.find(
      (item) => item.id === "engineering",
    );
    expect(entry?.disclose).toBe("body");
    const result = await run(api.browseCatalog({}), fx.core);
    const root = itemsOf(result.value).find((item) => item.id === "engineering");
    expect(root).toBeDefined();
    expect(root?.disclosure).toMatchObject({
      requested: "body",
      effective: "description",
      reason: "unconfirmed",
    });
    // Regardless of output shape, instruction and member body markers never appear.
    const bytes = outputBytes(result.value);
    expect(bytes).not.toContain(INSTRUCTIONS_MARKER);
    expect(bytes).not.toContain(MEMBER_MARKER);
    expect(bytes).not.toContain(SPECIALIST_MARKER);
  } finally {
    await fx.cleanup();
  }
});

test("a project-level body standalone skill renders as description while unapproved with observable reason", async () => {
  // Same as above for a standalone registration.
  const fx = await fixture("skctl-auto-skill-unconfirmed-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        disclose: "body",
      }),
      fx.core,
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    if (workspace.effective.status !== "complete") throw new Error("workspace incomplete");
    const entry = workspace.effective.useEntries.skills.find((item) => item.alias === "review");
    expect(entry?.disclose).toBe("body");
    const result = await run(api.browseCatalog({}), fx.core);
    const item = itemsOf(result.value).find((entry) => entry.selector === ":review");
    expect(item).toBeDefined();
    expect(item?.disclosure).toMatchObject({
      requested: "body",
      effective: "description",
      reason: "unconfirmed",
    });
    expect(outputBytes(result.value)).not.toContain(REVIEW_MARKER);
  } finally {
    await fx.cleanup();
  }
});

test("description entries are usable, carry no automatic body and no erroneous degradation reason", async () => {
  // Control: only body-requesting entries require a degradation reason;
  // default description entries may lack the metadata for legacy
  // compatibility. This test locks user-visible facts — usable entries, no
  // automatic body, no erroneous degradation reason. If metadata exists it
  // must be self-consistent (requested equals effective, no reason), proving
  // the unconfirmed assertions are not vacuously green.
  const fx = await fixture("skctl-auto-description-control-");
  try {
    await seed(fx);
    await run(api.addUse({ level: "project", collection: "engineering" }), fx.core);
    await run(
      api.addSkillUse({ level: "project", address: { source: "team", path: "review" } }),
      fx.core,
    );
    const result = await run(api.browseCatalog({}), fx.core);
    // Usable entries: both kinds appear in the root catalog with name and description.
    const collection = itemsOf(result.value).find((item) => item.id === "engineering");
    const skill = itemsOf(result.value).find((item) => item.selector === ":review");
    expect(collection).toBeDefined();
    expect(skill).toBeDefined();
    expect(skill?.name).toBe("review");
    // No automatic body: all three body markers absent.
    const bytes = outputBytes(result.value);
    expect(bytes).not.toContain(REVIEW_MARKER);
    expect(bytes).not.toContain(MEMBER_MARKER);
    expect(bytes).not.toContain(SPECIALIST_MARKER);
    // No erroneous degradation: metadata may be absent; if present it must
    // be self-consistent — requested equals effective as description with no
    // reason, never unconfirmed/changed/unsafe.
    for (const entry of [collection, skill]) {
      if (entry?.disclosure !== undefined) {
        expect(entry.disclosure).toMatchObject({
          requested: "description",
          effective: "description",
        });
        expect(entry.disclosure.reason).toBeUndefined();
      }
    }
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Manual reads need no approval (baseline guard)
// ---------------------------------------------------------------------------

test("manual load/read returns full text while unapproved", async () => {
  // Approval semantics constrain automatic disclosure only; manual reads
  // never consult the ledger.
  const fx = await fixture("skctl-auto-manual-read-");
  try {
    await seed(fx);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        disclose: "body",
      }),
      fx.core,
    );
    const member = await run(api.loadSkill({ selector: "engineering:member" }), fx.core);
    expect(member.text).toContain(MEMBER_MARKER);
    const standalone = await run(api.loadSkill({ selector: ":review" }), fx.core);
    expect(standalone.text).toContain(REVIEW_MARKER);
    const resource = await run(
      api.readResource({ selector: ":review", path: "references/checklist.md" }),
      fx.core,
    );
    expect(resource.text).toBe("checklist\n");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. No recursion, member isolation: expansion happens per entry only after approval
// ---------------------------------------------------------------------------

test("bodies of reference-target members never enter an unapproved catalog in any form", async () => {
  // specialist is a member of the reference target. Neither the root
  // catalog nor browse engineering may carry its body markers while
  // unapproved; this also locks the disclosure dimension on browse <id>.
  const fx = await fixture("skctl-auto-reference-isolation-");
  try {
    await seed(fx);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    for (const scope of [undefined, "engineering"]) {
      const result = await run(api.browseCatalog(scope ? { collection: scope } : {}), fx.core);
      const bytes = outputBytes(result.value);
      expect(bytes).not.toContain(SPECIALIST_MARKER);
      expect(bytes).not.toContain(MEMBER_MARKER);
    }
    // Collection instructions are baseline output of browse <id>, not part
    // of the leakage surface — but the root catalog must not show them.
    const root = await run(api.browseCatalog({}), fx.core);
    expect(outputBytes(root.value)).not.toContain(INSTRUCTIONS_MARKER);
    const inside0 = await run(api.browseCatalog({ collection: "engineering" }), fx.core);
    expect(outputBytes(inside0.value)).toContain(INSTRUCTIONS_MARKER);
    // Reference entries keep their own descriptions without any body
    // dimension of the target collection.
    const inside = await run(api.browseCatalog({ collection: "engineering" }), fx.core);
    const reference = itemsOf(inside.value).find((item) => item.id === "specialty");
    expect(reference).toMatchObject({ description: "Specialists" });
    expect((reference as { disclosure?: DisclosureView } | undefined)?.disclosure).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Post-approval path: automatic expansion after real reviewBody/confirm ledger writes
// ---------------------------------------------------------------------------

/** Approves one address through real capture+review+confirm. */
async function approve(address: string, core: CoreEnv) {
  const review = await run(api.reviewBody(api.captureBodyCandidate(address)), core);
  await run(review.confirm, core);
  return review;
}

test("an approved standalone skill expands its body in the root catalog while other bodies stay hidden", async () => {
  // Full chain: disclose body declaration → real capture/review/confirm →
  // browse. Asserts effective body with no degradation reason, REVIEW_MARKER
  // present; unapproved member and reference-target bodies stay hidden.
  const fx = await fixture("skctl-auto-approved-skill-");
  try {
    await seed(fx);
    await run(api.addUse({ level: "project", collection: "engineering" }), fx.core);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        disclose: "body",
      }),
      fx.core,
    );
    await approve(":review", fx.core);
    const result = await run(api.browseCatalog({}), fx.core);
    const item = itemsOf(result.value).find((entry) => entry.selector === ":review");
    expect(item).toBeDefined();
    expect(item?.disclosure).toMatchObject({ requested: "body", effective: "body" });
    expect(item?.disclosure?.reason).toBeUndefined();
    const bytes = outputBytes(result.value);
    expect(bytes).toContain(REVIEW_MARKER);
    expect(bytes).not.toContain(MEMBER_MARKER);
    expect(bytes).not.toContain(SPECIALIST_MARKER);
  } finally {
    await fx.cleanup();
  }
});

test("an approved skill whose content changed degrades to changed with neither body appearing", async () => {
  // confirm binds the exact reviewed bytes. After modifying the source
  // SKILL.md the digest no longer matches — output degrades to changed and
  // neither old nor new body may appear automatically; manual load is
  // unaffected.
  const fx = await fixture("skctl-auto-changed-skill-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        disclose: "body",
      }),
      fx.core,
    );
    await approve(":review", fx.core);
    const CHANGED_MARKER = "CHANGED-BODY-MARKER-55af";
    await writeFile(
      join(fx.project, "skills", "review", "SKILL.md"),
      `---\nname: review\ndescription: Review skill\n---\n${CHANGED_MARKER}\n`,
    );
    const result = await run(api.browseCatalog({}), fx.core);
    const item = itemsOf(result.value).find((entry) => entry.selector === ":review");
    expect(item?.disclosure).toMatchObject({
      requested: "body",
      effective: "description",
      reason: "changed",
    });
    const bytes = outputBytes(result.value);
    expect(bytes).not.toContain(REVIEW_MARKER);
    expect(bytes).not.toContain(CHANGED_MARKER);
    // Manual reads never consult the ledger: the new body reads normally.
    const manual = await run(api.loadSkill({ selector: ":review" }), fx.core);
    expect(manual.text).toContain(CHANGED_MARKER);
  } finally {
    await fx.cleanup();
  }
});

test("an approved collection expands only its instructions, direct member descriptions and reference entries", async () => {
  // Collection body semantics: instructions + valid direct member
  // descriptions + reference entries — member bodies and reference-target
  // bodies never enter.
  const fx = await fixture("skctl-auto-approved-collection-");
  try {
    await seed(fx);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    await approve("engineering", fx.core);
    const result = await run(api.browseCatalog({}), fx.core);
    const item = itemsOf(result.value).find((entry) => entry.id === "engineering");
    expect(item?.disclosure).toMatchObject({ requested: "body", effective: "body" });
    const bytes = outputBytes(result.value);
    // Current object content enters: instruction markers, member lines, reference names and targets.
    expect(bytes).toContain(INSTRUCTIONS_MARKER);
    expect(bytes).toContain("Member skill");
    expect(bytes).toContain("spec");
    expect(bytes).toContain("specialty");
    expect(bytes).toContain("Specialists");
    // No recursion, no member leakage: all three body markers absent.
    expect(bytes).not.toContain(MEMBER_MARKER);
    expect(bytes).not.toContain(SPECIALIST_MARKER);
    expect(bytes).not.toContain(REVIEW_MARKER);
  } finally {
    await fx.cleanup();
  }
});

test("shared installation across projects: approval in one project does not affect another", async () => {
  // Two projects point at the same real skill directory by absolute path,
  // sharing one state installation. Ledger keys bind project identity:
  // projectA expands while projectB stays unconfirmed.
  const root = await mkdtemp(join(tmpdir(), "skctl-auto-cross-project-"));
  const state = join(root, "state");
  const shared = join(root, "shared-skills");
  const previousState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = state;
  try {
    await mkdir(join(shared, "review", "references"), { recursive: true });
    await writeFile(
      join(shared, "review", "SKILL.md"),
      `---\nname: review\ndescription: Review skill\n---\n${REVIEW_MARKER}\n`,
    );
    await writeFile(join(shared, "review", "references", "checklist.md"), "checklist\n");
    const globalHome = join(root, "home");
    await mkdir(globalHome, { recursive: true });
    await writeFile(join(globalHome, "config.jsonc"), "{}\n");
    const makeProject = async (name: string) => {
      const project = join(root, name);
      await mkdir(project, { recursive: true });
      await writeJson(join(project, "skctl.jsonc"), {
        sources: { team: { kind: "local", path: shared, root: "" } },
        agents: { opencode: "managed" },
      });
      return {
        project,
        core: { cwd: project, userConfigPath: join(globalHome, "config.jsonc") } satisfies CoreEnv,
      };
    };
    const a = await makeProject("projectA");
    const b = await makeProject("projectB");
    // Shared state: installed once, both projects register the same target.
    await run(api.installSkills({ source: "team", paths: ["review"] }), a.core);
    for (const side of [a, b])
      await run(
        api.addSkillUse({
          level: "project",
          address: { source: "team", path: "review" },
          disclose: "body",
        }),
        side.core,
      );
    // Baseline: adding projectB must not break projectA's installation.
    expect((await run(api.loadSkill({ selector: ":review" }), a.core)).text).toContain(
      REVIEW_MARKER,
    );
    await approve(":review", a.core);
    const inA = await run(api.browseCatalog({}), a.core);
    const itemA = itemsOf(inA.value).find((entry) => entry.selector === ":review");
    expect(itemA?.disclosure).toMatchObject({ requested: "body", effective: "body" });
    expect(outputBytes(inA.value)).toContain(REVIEW_MARKER);
    const inB = await run(api.browseCatalog({}), b.core);
    const itemB = itemsOf(inB.value).find((entry) => entry.selector === ":review");
    expect(itemB?.disclosure).toMatchObject({
      requested: "body",
      effective: "description",
      reason: "unconfirmed",
    });
    expect(outputBytes(inB.value)).not.toContain(REVIEW_MARKER);
  } finally {
    if (previousState === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = previousState;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Defect propagation: unknown defects must not silently degrade; typed evidence failures degrade unsafe
// ---------------------------------------------------------------------------

const PRIVATE_MARKER = "PRIVATE-DEFECT-MARKER-c317";

/**
 * Injected at the one unavoidable infrastructure boundary: withInstalledRoot
 * is the state-service method every candidate body read crosses. approve
 * completes before injection; injection affects only the later browse
 * evaluation; finally guarantees restoration.
 */
test("an unknown defect in candidate evaluation propagates as INTERNAL, never silently degraded", async () => {
  // Contract: an unknown defect surfaces as Internal error without leaking
  // internals; only unverifiable evidence degrades to description/unsafe. A
  // defect is not evidence — it must fail the browse.
  const fx = await fixture("skctl-auto-defect-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        disclose: "body",
      }),
      fx.core,
    );
    // Complete a real approval first as the control baseline.
    await approve(":review", fx.core);
    const baseline = await run(api.browseCatalog({}), fx.core);
    const baselineItem = itemsOf(baseline.value).find((entry) => entry.selector === ":review");
    expect(baselineItem?.disclosure).toMatchObject({ requested: "body", effective: "body" });
    const hook = spyOn(StateCoordinator.prototype, "withInstalledRoot").mockImplementation(
      function (this: StateCoordinator) {
        return Effect.die(new Error(PRIVATE_MARKER));
      } as StateCoordinator["withInstalledRoot"],
    );
    try {
      const exit = await runExit(api.browseCatalog({}), fx.core);
      // A defect must fail the call — success, even a degraded catalog, is silent swallowing.
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = publicFailure(exit.cause);
        expect(failure).toEqual({ code: "INTERNAL", message: "Internal error" });
        // Internals never cross the public boundary: private markers must
        // not appear in public output.
        expect(failure.message).not.toContain(PRIVATE_MARKER);
      }
    } finally {
      hook.mockRestore();
    }
  } finally {
    await fx.cleanup();
  }
});

test("a typed evidence read failure degrades to unsafe while the catalog stays usable", async () => {
  // Control: a verifiable typed ReadFailed must follow the degradation
  // semantics — catalog succeeds, the entry degrades to
  // { requested: body, effective: description, reason: "unsafe" } and its
  // body never appears. Together with the defect test this separates the
  // two failure kinds: typed evidence failure degrades, unknown defect fails.
  const fx = await fixture("skctl-auto-typed-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        disclose: "body",
      }),
      fx.core,
    );
    await approve(":review", fx.core);
    const hook = spyOn(StateCoordinator.prototype, "withInstalledRoot").mockImplementation(
      function (this: StateCoordinator) {
        return Effect.fail(new ReadFailed({ message: "injected typed failure" }));
      } as StateCoordinator["withInstalledRoot"],
    );
    try {
      const result = await run(api.browseCatalog({}), fx.core);
      const item = itemsOf(result.value).find((entry) => entry.selector === ":review");
      expect(item?.disclosure).toMatchObject({
        requested: "body",
        effective: "description",
        reason: "unsafe",
      });
      expect(outputBytes(result.value)).not.toContain(REVIEW_MARKER);
    } finally {
      hook.mockRestore();
    }
  } finally {
    await fx.cleanup();
  }
});
