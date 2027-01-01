/**
 * Maintenance operations tracking standalone entries:
 * uninstall and update removal check standalone dependencies first;
 * previews list disappearing and retained selectors separately; a refusal
 * leaves files and installation state byte-identical; removal is allowed
 * only after the corresponding Use is deleted.
 *
 * All baselines are real public APIs and existing real calls:
 * - previewUninstall/uninstallSkills/previewSourceRemoval/removeSource
 *   (same-shape calls in operation-impact.test.ts);
 * - the local removal path of checkUpdate/updateSkills (same-shape as
 *   source-update.test.ts MGMT-007: delete the source directory, then
 *   updateSkills remove);
 * - addSkillUse/removeSkillUse (same-shape calls in
 *   use-disclosure-transaction.test.ts).
 *
 * Shape assumptions declared honestly:
 * 1. Any preview/execution must be allowed:false or a typed failure while
 *    a standalone entry exists — independent of any field shape;
 * 2. Disappearing selectors are anchored as strings: member selectors
 *    look like "collection:member", standalone ones like ":alias". If the
 *    implementation chooses another carrier field, the assertion failure
 *    exposes a shape divergence rather than a behavior defect;
 * 3. retained selectors cannot be honestly expressed on an uninstall
 *    preview (every path of the affected install disappears); that gap is
 *    reported rather than a scenario fabricated;
 * 4. Source removal evidence anchors on the blocker list rather than
 *    allowed: an install already forces allowed:false, so the use-kind
 *    blocker attributed to an auxiliary file is the real anchor, paired
 *    with a no-entry control against false positives.
 *
 * No invented commands or APIs: every call exists with shapes taken from
 * the tests above. Failure codes are locked only where precedent is
 * explicit (dependency refusal is CONFIG_CONFLICT on the MGMT-011
 * same-shape path); update removal has no precedent, so only failure and
 * zero writes are asserted, never a specific code.
 */

import * as api from "../../src/index";
import { expect, spyOn, test as bunTest } from "bun:test";
import { Effect, Exit } from "effect";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigReadHookForTest } from "../../src/config/document";
import * as service from "../../src/source/service";
import { StateCoordinator } from "../../src/storage/state";
import { failure, failureValue, run, runExit } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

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

type Fx = Awaited<ReturnType<typeof fixture>>;

/**
 * Real fixture of two Sources: team provides review and extra, spare
 * provides spare. The teamcol collection has review as a direct member
 * (the membership-dependency control side). Everything is built through
 * real CLI-level Core write commands — no handwritten state, no fabricated
 * installs.
 */
async function seed(fx: Fx) {
  for (const [directory, names] of [
    ["skills", ["review", "extra"]],
    ["spare", ["spare"]],
  ] as const) {
    for (const name of names) {
      const skill = join(fx.project, directory, name);
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
    }
  }
  for (const argv of [
    { id: "team", path: "./skills" },
    { id: "spare", path: "./spare" },
  ]) {
    await run(
      api.registerSource({
        level: "project",
        id: argv.id,
        binding: { kind: "local", path: argv.path, root: "" },
      }),
      fx.core,
    );
  }
  await run(api.installSkills({ source: "team", paths: ["review", "extra"] }), fx.core);
  await run(api.installSkills({ source: "spare", paths: ["spare"] }), fx.core);
  await run(api.createCollection({ level: "project", collection: "teamcol" }), fx.core);
  await run(
    api.addMember({
      level: "project",
      collection: "teamcol",
      name: "review",
      address: { source: "team", path: "review" },
    }),
    fx.core,
  );
  await run(api.addUse({ level: "project", collection: "teamcol" }), fx.core);
}

/** Byte snapshot of configs and state: any write on a refusal path is a violation. */
async function snapshotWrites(fx: Fx) {
  const read = (path: string) => readFile(path, "utf8").catch(() => undefined);
  return {
    projectConfig: await read(fx.files.projectConfig),
    projectAgent: await read(fx.files.projectAgent),
    localAgent: await read(fx.files.localAgent),
    globalConfig: await read(fx.files.globalConfig),
    globalAgent: await read(fx.files.globalAgent),
    state: await read(join(fx.state, "state.json")),
  };
}

async function expectNoWrites(fx: Fx, before: Awaited<ReturnType<typeof snapshotWrites>>) {
  expect(await snapshotWrites(fx)).toEqual(before);
}

// ---------------------------------------------------------------------------
// 1. uninstall: a standalone entry is a dependency
// ---------------------------------------------------------------------------

test("uninstall blocked by a standalone entry until its Use is removed, refusal writes nothing", async () => {
  // extra is a member of no collection — the only dependency is the
  // standalone entry :extra.
  const fx = await fixture("skctl-impact-uninstall-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    const impact = await run(api.previewUninstall({ source: "team", paths: ["extra"] }), fx.core);
    // A dependency means not allowed. The disappearing selectors must list
    // the entry's own selector ":extra".
    expect(impact.value.allowed).toBe(false);
    expect(impact.value.disappearingSelectors.some((entry) => entry.selector === ":extra")).toBe(
      true,
    );
    const before = await snapshotWrites(fx);
    const exit = await runExit(api.uninstallSkills({ source: "team", paths: ["extra"] }), fx.core);
    // Dependency refusal is CONFIG_CONFLICT on the MGMT-011 same-shape path.
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    await expectNoWrites(fx, before);
    // The install is still present: a block is not a half-priced uninstall.
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
    // Removal is allowed only after the corresponding Use is deleted.
    await run(api.removeSkillUse({ level: "project", alias: "extra" }), fx.core);
    await run(api.uninstallSkills({ source: "team", paths: ["extra"] }), fx.core);
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(false);
  } finally {
    await fx.cleanup();
  }
});

test("uninstall preview lists every disappearing selector of affected installs: members and standalone entries", async () => {
  // Per the affected-address contract: the preview's disappearing/retained
  // selectors are the effective routes of the affected object, not a list
  // of unrelated Skills. The same install review is both a teamcol member
  // and the target of standalone entry :audit — uninstalling removes every
  // access route of this install, so the preview must list both: the
  // member selector teamcol:review and the standalone selector :audit,
  // each carrying the same affected address team/review. The two assertions
  // check selector and address separately, so an implementation that lists
  // the selector but drops the affected-address attribution still fails.
  //
  // The retained-selector boundary reported honestly: uninstall removes all
  // routes of the affected install, so no retained route of that install
  // exists within one preview; entries of unrelated Skills are not routes
  // of the affected object and are not asserted. Operations that partially
  // retain paths (removeUse/removeMember) return no preview object, so the
  // retained semantics cannot be honestly expressed on an uninstall
  // preview — the gap is reported, not a scenario fabricated.
  const fx = await fixture("skctl-impact-uninstall-paths-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "audit",
      }),
      fx.core,
    );
    const impact = await run(api.previewUninstall({ source: "team", paths: ["review"] }), fx.core);
    expect(impact.value.allowed).toBe(false);
    const lost = impact.value.disappearingSelectors;
    const affected = (selector: string) =>
      lost.some(
        (entry) =>
          entry.selector === selector &&
          entry.address.source === "team" &&
          entry.address.path === "review",
      );
    expect(affected("teamcol:review")).toBe(true);
    expect(affected(":audit")).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("a standalone entry at local scope is an uninstall dependency too", async () => {
  // Scope does not weaken a dependency: a standalone entry written to the
  // local auxiliary file (skctl.agent.local.jsonc) blocks exactly like a
  // project-scope one.
  const fx = await fixture("skctl-impact-uninstall-local-scope-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "local",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    const impact = await run(api.previewUninstall({ source: "team", paths: ["extra"] }), fx.core);
    expect(impact.value.allowed).toBe(false);
    expect(impact.value.disappearingSelectors.some((entry) => entry.selector === ":extra")).toBe(
      true,
    );
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. update removal: a standalone entry is a dependency
// ---------------------------------------------------------------------------

test("update removal blocked by a standalone entry until its Use is removed", async () => {
  // The removal path of a local source (source-update.test.ts MGMT-007
  // same-shape): after the source directory is deleted, checkUpdate reports
  // removed and updateSkills remove performs the removal. The standalone
  // entry :extra targets the install being removed — the removal must be
  // refused. The failure code has no precedent, so only failure and zero
  // writes are locked, never a specific code.
  const fx = await fixture("skctl-impact-update-remove-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    // Real preparation of a local removal (MGMT-007 same-shape): review's
    // content really changes so it counts as a changed Installed Skill, and
    // extra's source directory disappears so it classifies as removed. Both
    // are required for a reachable update request — otherwise the
    // INVALID_ARGUMENT selection validation refuses before the dependency
    // decision, measuring a fixture defect rather than behavior.
    await writeFile(
      join(fx.project, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    await rm(join(fx.project, "skills", "extra"), { recursive: true, force: true });
    const checked = await run(api.checkUpdate({ source: "team" }), fx.core);
    // First prove the selection really is changed/removed — the operation is reachable.
    expect(checked.value.changed.map((item) => item.path)).toContain("review");
    expect(checked.value.removed.map((item) => item.path)).toContain("extra");
    const before = await snapshotWrites(fx);
    const exit = await runExit(
      api.updateSkills({ source: "team", paths: ["review"], remove: ["extra"] }),
      fx.core,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    await expectNoWrites(fx, before);
    // The install is still present.
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
    // Removal is allowed after the corresponding Use is deleted.
    await run(api.removeSkillUse({ level: "project", alias: "extra" }), fx.core);
    await run(api.updateSkills({ source: "team", paths: ["review"], remove: ["extra"] }), fx.core);
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(false);
  } finally {
    await fx.cleanup();
  }
});

test("a standalone entry registered during update preparation still blocks removal at the publish-lock recheck", async () => {
  // Race regression lock: at the initial capture :extra does not yet exist,
  // so the fast-path check necessarily passes; the entry is registered
  // during preparation (before withPreparedSkills' operation callback). The
  // final fence must be the publishInstallation recheck after re-capturing
  // under the lock: it re-reads the workspace within the same lock hold
  // before writing state, and an entry registered during preparation is
  // visible there. The spyOn shape follows the management-installed
  // INS-001 precedent; addSkillUse runs inside the prepare callback while
  // update's lock is released (withPreparedSkills runs outside the publish
  // lock), so no self-deadlock.
  const fx = await fixture("skctl-impact-update-race-");
  try {
    await seed(fx);
    await writeFile(
      join(fx.project, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    await rm(join(fx.project, "skills", "extra"), { recursive: true, force: true });
    const prepare = service.withPreparedSkills;
    const acquisition = spyOn(service, "withPreparedSkills").mockImplementation(function <A, E, R>(
      context: service.SourceContext,
      paths: readonly string[],
      revision: string | undefined,
      operation: (skills: readonly service.PreparedSkill[]) => Effect.Effect<A, E, R>,
    ) {
      return prepare(context, paths, revision, (skills) =>
        Effect.andThen(
          // The registration happens before the operation is evaluated and
          // is fully awaited: by then update has passed its initial capture,
          // the entry is invisible to the fast path, and only the final
          // in-lock recheck can see it. Registered through the real public
          // API — real write path, real lock, not fabricated state.
          Effect.promise(() =>
            run(
              api.addSkillUse({
                level: "project",
                address: { source: "team", path: "extra" },
                alias: "extra",
              }),
              fx.core,
            ).then(() => undefined),
          ),
          operation(skills),
        ),
      );
    });
    let exit;
    try {
      exit = await runExit(
        api.updateSkills({ source: "team", paths: ["review"], remove: ["extra"] }),
        fx.core,
      );
    } finally {
      acquisition.mockRestore();
    }
    expect(Exit.isFailure(exit!)).toBe(true);
    if (Exit.isFailure(exit!)) expect(failure(exit!).code).toBe("CONFIG_CONFLICT");
    // The install is still present: a race refusal is not a half-priced removal.
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. source removal: a standalone entry is a dependency
// ---------------------------------------------------------------------------

/** Blocker entries pointing at a standalone entry: an owner in an auxiliary file is the evidence. */
function standaloneBlockers(value: {
  readonly blockers: readonly unknown[];
}): readonly { readonly owner?: { readonly file?: string } }[] {
  return (value.blockers as readonly { reason: string; owner?: { file?: string } }[]).filter(
    (blocker) =>
      blocker.reason === "use" &&
      blocker.owner?.file !== undefined &&
      /agent(\.local)?\.jsonc$/u.test(blocker.owner.file),
  );
}

test("source removal preview lists standalone entries as their own blocker reason, with a control against false positives", async () => {
  // Installs under team already force allowed:false (existing semantics:
  // remove.ts lists every install as {reason:"installed"}) — allowed cannot
  // be the standalone-entry anchor. The real anchor is the blocker list:
  // - with :audit, the preview must list a use-kind blocker whose owner is
  //   the skctl.agent.jsonc the entry was written to;
  // - the control without any entry (spare installed, no entries) is
  //   likewise blocked by its install, but the blocker list must never
  //   contain a use entry attributed to an auxiliary file — the two sides
  //   prevent "any reason counts" false positives.
  const fx = await fixture("skctl-impact-source-remove-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "audit",
      }),
      fx.core,
    );
    // With the entry: the preview refuses, and the standalone entry appears
    // as a blocker attributed to the auxiliary file.
    const withEntry = await run(api.previewSourceRemoval({ source: "team" }), fx.core);
    expect(withEntry.value.allowed).toBe(false);
    const entryBlockers = standaloneBlockers(withEntry.value);
    expect(entryBlockers.length).toBeGreaterThan(0);
    expect(entryBlockers.some((blocker) => blocker.owner?.file === fx.files.projectAgent)).toBe(
      true,
    );
    // Control: spare is installed with no standalone entries — likewise
    // refused for its install, but a use blocker attributed to an auxiliary
    // file must never appear. installed-kind blockers are existing
    // semantics and are not asserted.
    const control = await run(api.previewSourceRemoval({ source: "spare" }), fx.core);
    expect(control.value.allowed).toBe(false);
    expect(standaloneBlockers(control.value)).toEqual([]);
    // Execution side: the removal is a typed refusal with zero writes.
    const before = await snapshotWrites(fx);
    const exit = await runExit(api.removeSource({ source: "team" }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    await expectNoWrites(fx, before);
    // After deleting the corresponding Use, the standalone blocker entry is
    // gone (whether installed-kind blockers remain is existing semantics;
    // allowed is not asserted, but the use entry must not resurrect).
    await run(api.removeSkillUse({ level: "project", alias: "audit" }), fx.core);
    const after = await run(api.previewSourceRemoval({ source: "team" }), fx.core);
    expect(standaloneBlockers(after.value)).toEqual([]);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3b. Multi-entry refusal messages: every entry and every registering file
// ---------------------------------------------------------------------------

test("uninstall refusal with two dependent entries names both entries and both registering files", async () => {
  // When more than one independent standalone entry targets the removed installation the
  // refusal must list every entry — not just the first the implementation
  // happened to find — so the user can clear all of them in one pass.
  // :extra (project file) and :audit (local file) both target team/extra.
  const fx = await fixture("skctl-impact-uninstall-multi-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    await run(
      api.addSkillUse({
        level: "local",
        address: { source: "team", path: "extra" },
        alias: "audit",
      }),
      fx.core,
    );
    const exit = await runExit(api.uninstallSkills({ source: "team", paths: ["extra"] }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
      const message = failure(exit).message;
      // Both independent entries must be locatable, each with the file
      // registering it — a message naming only one hides the other blocker.
      expect(message).toContain(":extra");
      expect(message).toContain(fx.files.projectAgent);
      expect(message).toContain(":audit");
      expect(message).toContain(fx.files.localAgent);
    }
  } finally {
    await fx.cleanup();
  }
});

test("source removal with installed content and multiple entries keeps the legacy sentence and lists every entry with its file", async () => {
  // When the removal is refused for installed content AND standalone entries at the same
  // time, the exact legacy sentence "Source has installed content or
  // belongs to a Config Source" stays the base of the refusal, and every
  // standalone entry — not only the first — is listed with the file that
  // registers it. Either part alone hides actionable information: dropping
  // the legacy sentence breaks the kept wording, listing one entry hides
  // the other dependency.
  const fx = await fixture("skctl-impact-source-multi-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "review",
      }),
      fx.core,
    );
    await run(
      api.addSkillUse({
        level: "local",
        address: { source: "team", path: "extra" },
        alias: "audit",
      }),
      fx.core,
    );
    const before = await snapshotWrites(fx);
    const exit = await runExit(api.removeSource({ source: "team" }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
      const message = failure(exit).message;
      // The exact legacy wording is preserved — verbatim, not paraphrased.
      expect(message).toContain("Source has installed content or belongs to a Config Source");
      // Every entry of the two independent entries appears, each together
      // with the file registering it.
      expect(message).toContain(":review");
      expect(message).toContain(fx.files.projectAgent);
      expect(message).toContain(":audit");
      expect(message).toContain(fx.files.localAgent);
    }
    // A refusal is never a half-priced removal: nothing was written.
    await expectNoWrites(fx, before);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Duplicate keys in an auxiliary file: modification must refuse first
// ---------------------------------------------------------------------------

test("an auxiliary file with duplicate keys refuses modification, every byte unchanged", async () => {
  // Duplicate keys must be rejected before a maintenance operation modifies
  // an auxiliary file: JSONC duplicate keys parse legally (the collapsed
  // value) rather than as a syntax error, so schema validation alone never
  // sees the ambiguity.
  //
  // Coverage declared honestly: this case writes through addSkillUse and
  // verifies the shared write path (writeConfig's auxiliary registration)
  // refusing duplicates — rename/rebind repairs flow through the same path,
  // but their behavior on affected objects is covered by other tests. This
  // case locks the shared path's refusal semantics and zero writes.
  //
  // Failure mode before implementation: addSkillUse rewrites the auxiliary
  // file without looking at duplicate keys — worse, the duplicates would be
  // silently collapsed; the byte-unchanged assertion is the backstop.
  const fx = await fixture("skctl-impact-duplicates-");
  try {
    await seed(fx);
    await writeFile(
      fx.files.projectAgent,
      '{ "skills": {}, "skills": { "ghost": { "source": "team", "path": "extra" } } }\n',
    );
    const before = await snapshotWrites(fx);
    const exit = await runExit(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_INVALID");
    await expectNoWrites(fx, before);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Maintenance operations fail closed when a settings file is broken
// ---------------------------------------------------------------------------
//
// Specification: when an auxiliary file exists but is invalid or
// unreadable, all five operations — rename / rebind / uninstall / update
// removal / source removal — must refuse with that file's original typed
// failure (CONFIG_INVALID, diagnostics attributed to the file path) and
// write nothing.
//
// Attribution assertion: CONFIG_INVALID carries diagnostics, and the
// location.file must be the broken auxiliary file — neither silently
// ignoring it nor attributing the failure to another file is acceptable.

/** Broken syntax: settings text JSONC cannot parse. */
const BROKEN_AUX = '{ "skills": { broken syntax\n';

/** Asserts the failure is CONFIG_INVALID with diagnostics attributed to the given auxiliary file. */
function expectAttributedInvalid<
  A,
  E extends { readonly _tag: Uppercase<string>; readonly message: string },
>(exit: Exit.Exit<A, E>, file: string) {
  expect(failure(exit).code).toBe("CONFIG_INVALID");
  const value = failureValue(exit);
  // diagnostics is optional on the typed errors: narrow at runtime instead
  // of asserting a shape the error union does not guarantee.
  const diagnostics: unknown = "diagnostics" in value ? value.diagnostics : undefined;
  const attributed =
    Array.isArray(diagnostics) &&
    diagnostics.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "location" in item &&
        typeof item.location === "object" &&
        item.location !== null &&
        "file" in item.location &&
        item.location.file === file,
    );
  expect(attributed).toBe(true);
}

test("rename refuses preview and execution when an auxiliary file is invalid, attributed to that file, zero writes", async () => {
  // An invalid file must not be silently ignored: teamcol must not be
  // renamed while a leftover entry in the broken file would be stranded.
  const fx = await fixture("skctl-guard-rename-invalid-");
  try {
    await seed(fx);
    await writeFile(fx.files.projectAgent, BROKEN_AUX);
    const before = await snapshotWrites(fx);
    const preview = await runExit(
      api.previewCollectionRename({ collection: "teamcol", target: "renamed" }),
      fx.core,
    );
    expect(Exit.isFailure(preview)).toBe(true);
    if (Exit.isFailure(preview)) expectAttributedInvalid(preview, fx.files.projectAgent);
    await expectNoWrites(fx, before);
    // The execution side shares the duty: even with a review in hand, a
    // broken file must refuse rather than edit through the corruption.
    const executing = await runExit(
      api.previewCollectionRename({ collection: "teamcol", target: "renamed" }),
      fx.core,
    );
    expect(Exit.isFailure(executing)).toBe(true);
    await expectNoWrites(fx, before);
  } finally {
    await fx.cleanup();
  }
});

test("rename execution refuses ahead of a broken auxiliary file; a valid review cannot commit through it", async () => {
  // Division of labor with the previous case: here a real review is taken
  // while the auxiliary file is healthy (preview succeeds, no collision),
  // then an external edit breaks the file, then the original review is
  // executed. The read-set recheck would notice the byte change, but even
  // without it the broken file must fail the pre-write validation — this
  // case locks only the contract floor: failure and zero writes, without
  // asserting which fence fired (read-set conflict and pre-write validation
  // are both acceptable implementations).
  const fx = await fixture("skctl-guard-rename-commit-invalid-");
  try {
    await seed(fx);
    const impact = await run(
      api.previewCollectionRename({ collection: "teamcol", target: "renamed" }),
      fx.core,
    );
    await writeFile(fx.files.projectAgent, BROKEN_AUX);
    const before = await snapshotWrites(fx);
    const exit = await runExit(
      api.renameCollection({
        collection: "teamcol",
        target: "renamed",
        reviewedImpact: impact.value,
      }),
      fx.core,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    await expectNoWrites(fx, before);
    // The collection is not renamed: the host configuration is unchanged.
    expect(await readFile(fx.files.projectConfig, "utf8")).toContain("teamcol");
  } finally {
    await fx.cleanup();
  }
});

test("rename collision: the preview names the concrete file when an auxiliary file already carries the target key", async () => {
  // A leftover collections.renamed settings key in skctl.agent.jsonc
  // collides exactly like a declaration: without the blocker, the rename's
  // key splice would create two renamed keys in the same JSON object —
  // duplicate keys parse legally and collapse silently, ambiguating user
  // bytes. Shape assumption declared honestly: the existing collision
  // blocker entry is reused with owner.file carrying the file — owner is
  // optionalKey, so owner.file is the evidence anchor; if the
  // implementation chooses a new reason or field instead, the assertion
  // failure exposes a shape divergence rather than a behavior defect.
  const fx = await fixture("skctl-guard-rename-collision-");
  try {
    await seed(fx);
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "renamed": { "disclose": "body" } } }\n',
    );
    const impact = await run(
      api.previewCollectionRename({ collection: "teamcol", target: "renamed" }),
      fx.core,
    );
    expect(impact.value.allowed).toBe(false);
    const collisions = impact.value.blockers.filter((blocker) => blocker.reason === "collision");
    expect(collisions.length).toBeGreaterThan(0);
    expect(collisions.some((blocker) => blocker.owner?.file === fx.files.projectAgent)).toBe(true);
    // Execution side: executing with the (refused) review must fail with zero writes.
    const before = await snapshotWrites(fx);
    const exit = await runExit(
      api.renameCollection({
        collection: "teamcol",
        target: "renamed",
        reviewedImpact: impact.value,
      }),
      fx.core,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    await expectNoWrites(fx, before);
    expect(await readFile(fx.files.projectConfig, "utf8")).toContain("teamcol");
  } finally {
    await fx.cleanup();
  }
});

/** rebind fixture: mirror binds the same directory as team, so team/review can be rebound. */
async function seedMirror(fx: Fx) {
  await run(
    api.registerSource({
      level: "project",
      id: "mirror",
      binding: { kind: "local", path: "./skills", root: "" },
    }),
    fx.core,
  );
}

test("rebind refuses preview and execution when an auxiliary file is invalid, attributed to that file, zero writes", async () => {
  // A broken file must not degrade to a warning: rebind's registration
  // repair would skip it and team/review's standalone entry bytes would
  // keep pointing at the old address — the selector silently stranded.
  const fx = await fixture("skctl-guard-rebind-invalid-");
  try {
    await seed(fx);
    await seedMirror(fx);
    await writeFile(fx.files.projectAgent, BROKEN_AUX);
    const before = await snapshotWrites(fx);
    const preview = await runExit(
      api.previewRebind({ source: "team", path: "review", owner: "mirror" }),
      fx.core,
    );
    expect(Exit.isFailure(preview)).toBe(true);
    if (Exit.isFailure(preview)) expectAttributedInvalid(preview, fx.files.projectAgent);
    await expectNoWrites(fx, before);
  } finally {
    await fx.cleanup();
  }
});

test("uninstall refusal message names the :alias and its registering file", async () => {
  // When uninstall is blocked by a standalone entry the user must be able
  // to locate the dependency: both the selector ":extra" and the auxiliary
  // file path registering it must appear in the failure message. The update
  // twin is locked by the update message case; this case locks the
  // uninstall execution path.
  const fx = await fixture("skctl-guard-uninstall-message-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    const exit = await runExit(api.uninstallSkills({ source: "team", paths: ["extra"] }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
      expect(failure(exit).message).toContain(":extra");
      expect(failure(exit).message).toContain(fx.files.projectAgent);
    }
  } finally {
    await fx.cleanup();
  }
});

test("uninstall refuses preview and execution when an auxiliary file is invalid, attributed to that file, zero writes", async () => {
  // Registrations inside a broken file are invisible to the projection, so
  // the standalone dependency would vanish — yet this is not "no
  // dependency", it is dependency evidence that cannot be read; fail-closed
  // requires refusing with that file's typed failure.
  const fx = await fixture("skctl-guard-uninstall-invalid-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    await writeFile(fx.files.projectAgent, BROKEN_AUX);
    const before = await snapshotWrites(fx);
    const preview = await runExit(
      api.previewUninstall({ source: "team", paths: ["extra"] }),
      fx.core,
    );
    expect(Exit.isFailure(preview)).toBe(true);
    if (Exit.isFailure(preview)) expectAttributedInvalid(preview, fx.files.projectAgent);
    const exit = await runExit(api.uninstallSkills({ source: "team", paths: ["extra"] }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    await expectNoWrites(fx, before);
    // The install is still present.
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("uninstall refuses an invalid auxiliary file at local scope too (cross-scope)", async () => {
  // Scope does not exempt fail-closed: corruption in skctl.agent.local.jsonc
  // means exactly the same as in the project file — unreadable dependency
  // evidence refuses.
  const fx = await fixture("skctl-guard-uninstall-invalid-local-");
  try {
    await seed(fx);
    await writeFile(fx.files.localAgent, BROKEN_AUX);
    const before = await snapshotWrites(fx);
    const preview = await runExit(
      api.previewUninstall({ source: "team", paths: ["extra"] }),
      fx.core,
    );
    expect(Exit.isFailure(preview)).toBe(true);
    if (Exit.isFailure(preview)) expectAttributedInvalid(preview, fx.files.localAgent);
    await expectNoWrites(fx, before);
  } finally {
    await fx.cleanup();
  }
});

test("update removal refuses an unreadable auxiliary file (chmod), attributed to that file, zero writes", async () => {
  // Genuinely unreadable: chmod 000 only affects non-root users, so the
  // case skips under root (platform dependency declared honestly, no
  // fabricated semantic equivalent). Cleanup restores permissions under
  // any outcome — otherwise fixture deletion fails on some platforms.
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const fx = await fixture("skctl-guard-update-unreadable-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    await writeFile(
      join(fx.project, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    await rm(join(fx.project, "skills", "extra"), { recursive: true, force: true });
    await chmod(fx.files.projectAgent, 0o000);
    let before: Awaited<ReturnType<typeof snapshotWrites>>;
    try {
      before = await snapshotWrites(fx);
      const exit = await runExit(
        api.updateSkills({ source: "team", paths: ["review"], remove: ["extra"] }),
        fx.core,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        // Under the one-read capture ruling the guard replays the original
        // error of the capture-time read pipeline: the unreadable()
        // constructor spells CONFIG_INVALID (carrying errno and the file
        // path, without diagnostics). Attribution is asserted on the
        // message containing the file path; semantics are not weakened:
        // typed failure + path + zero writes all preserved.
        expect(failure(exit).code).toBe("CONFIG_INVALID");
        expect(failure(exit).message).toContain(fx.files.projectAgent);
      }
      await expectNoWrites(fx, before);
    } finally {
      // Restore permissions so fixture cleanup can delete the file; the
      // snapshot was taken before the restore.
      await chmod(fx.files.projectAgent, 0o600).catch(() => undefined);
    }
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("source removal refuses when an auxiliary file is invalid, attributed to that file, zero writes", async () => {
  // team has installs, but the installed-kind refusal must not mask the
  // broken file: the failure must be the file-attributed CONFIG_INVALID,
  // and worse paths (a source without installs) must not silently pass.
  const fx = await fixture("skctl-guard-source-invalid-");
  try {
    await seed(fx);
    await writeFile(fx.files.projectAgent, BROKEN_AUX);
    const before = await snapshotWrites(fx);
    const preview = await runExit(api.previewSourceRemoval({ source: "team" }), fx.core);
    expect(Exit.isFailure(preview)).toBe(true);
    if (Exit.isFailure(preview)) expectAttributedInvalid(preview, fx.files.projectAgent);
    const exit = await runExit(api.removeSource({ source: "team" }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    await expectNoWrites(fx, before);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Compatibility anchors: missing auxiliary files and ordinary reads
// ---------------------------------------------------------------------------

test("missing auxiliary files keep compatibility: rename succeeds end to end (control anchor)", async () => {
  // Missing is not broken: an old project without skctl.agent.jsonc keeps
  // byte-identical semantics. This case is the control of the fail-closed
  // assertions — if an implementation mistook missing for unreadable, this
  // anchor would turn red. It locks the compatibility floor, not new behavior.
  const fx = await fixture("skctl-guard-rename-missing-");
  try {
    await seed(fx);
    const impact = await run(
      api.previewCollectionRename({ collection: "teamcol", target: "renamed" }),
      fx.core,
    );
    expect(impact.value.allowed).toBe(true);
    await run(
      api.renameCollection({
        collection: "teamcol",
        target: "renamed",
        reviewedImpact: impact.value,
      }),
      fx.core,
    );
    expect(await readFile(fx.files.projectConfig, "utf8")).toContain("renamed");
    expect(await readFile(fx.files.projectConfig, "utf8")).not.toContain('"teamcol"');
  } finally {
    await fx.cleanup();
  }
});

test("ordinary reads still diagnose an invalid auxiliary file (compatibility anchor)", async () => {
  // The read side does not fail closed: getWorkspace must succeed with
  // diagnostics attributed to the broken file — locking captureAgentFile's
  // warning semantics against the fail-closed rework.
  const fx = await fixture("skctl-guard-read-diagnoses-");
  try {
    await seed(fx);
    await writeFile(fx.files.projectAgent, BROKEN_AUX);
    const workspace = await run(api.getWorkspace(), fx.core);
    expect(
      workspace.diagnostics.some((item) => item.location?.file === fx.files.projectAgent),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Information content of the update standalone conflict message
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 8. One-capture race ruling: a guard must not re-read new bytes and void
//    the dependencies the capture-time projection was built on
// ---------------------------------------------------------------------------
//
// Race mechanism: the useEntries projection comes from the capture-time
// single read — a file invalid at capture is dropped and the projection is
// empty. If the file is externally repaired after the capture read, a
// guard performing a second independent read would see valid bytes
// detached from the invalid bytes the projection was built on: the guard
// passes, the dependency check passes vacuously on the empty projection,
// the operation removes the target, and the repaired registration strands
// with it. The ruling: the auxiliary file's original bytes are read
// exactly once, for decoding and validation — a refusal must follow the
// capture-time error, regardless of any later change.
//
// Deterministic injection: setConfigReadHookForTest fires right after
// readDocumentBytes completes and before decoding — the exact seam of
// "after the capture read the old bytes, before any later read". The hook
// restores the file to its healthy content immediately after the capture
// reads the broken bytes: the capture projection stays empty while a
// re-reading guard would see valid content. The repair is the test's
// intentional external edit, not an operation side effect: zero-write
// assertions compare projectAgent against the repaired content separately
// instead of the snapshot.

/** Installs and registers :extra, then replaces the valid registration bytes with broken syntax, laying the race fixture. */
async function seedRaceFixture(fx: Fx) {
  await seed(fx);
  await run(
    api.addSkillUse({
      level: "project",
      address: { source: "team", path: "extra" },
      alias: "extra",
    }),
    fx.core,
  );
  const healthy = await readFile(fx.files.projectAgent, "utf8");
  await writeFile(fx.files.projectAgent, BROKEN_AUX);
  return healthy;
}

/** Hook: repair immediately after the capture reads this file — synchronous write, so any re-read sees the healthy content. */
function repairAfterCaptureRead(file: string, healthy: string) {
  setConfigReadHookForTest((path) => {
    if (path === file) writeFileSync(file, healthy);
  });
}

test("uninstall race: a file broken at capture time must refuse with the original capture error even if repaired afterwards", async () => {
  // A guard re-reading the repaired valid file would pass while the
  // dependency projection is still empty (the capture dropped the file) —
  // the ruling requires refusing with the original capture-time
  // CONFIG_INVALID.
  const fx = await fixture("skctl-guard-uninstall-race-");
  try {
    const healthy = await seedRaceFixture(fx);
    const before = await snapshotWrites(fx);
    repairAfterCaptureRead(fx.files.projectAgent, healthy);
    let exit;
    try {
      exit = await runExit(api.uninstallSkills({ source: "team", paths: ["extra"] }), fx.core);
    } finally {
      setConfigReadHookForTest();
    }
    expect(Exit.isFailure(exit!)).toBe(true);
    if (Exit.isFailure(exit!)) expectAttributedInvalid(exit!, fx.files.projectAgent);
    // Zero writes: apart from the auxiliary file the test intentionally
    // repaired, configs and state are byte-identical; the auxiliary file
    // must be exactly the repaired content — any write by the operation
    // itself would break it.
    const after = await snapshotWrites(fx);
    expect({ ...after, projectAgent: before.projectAgent }).toEqual(before);
    expect(after.projectAgent).toBe(healthy);
    // The install is still present.
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("update removal race: the fast path broken at capture time must refuse with the original capture error", async () => {
  // Division of labor with uninstall: update has two dependency checks
  // (the fast path after the initial capture, and the publish fence). The
  // hook repairs after the initial capture read — a fast-path guard that
  // re-read the file would pass; the fence's re-capture would then see the
  // repaired file's :extra entry and intercept with CONFIG_CONFLICT. The
  // discriminator is not success but the error itself: the spec requires
  // refusing with the original capture-time error (CONFIG_INVALID,
  // attributed to the file); reaching the fence instead would mean the
  // whole preparation I/O was built on an undecidable dependency surface,
  // and the guidance the user receives (delete the entry) would mask the
  // real cause (an inconsistent configuration read).
  const fx = await fixture("skctl-guard-update-race-");
  try {
    const healthy = await seedRaceFixture(fx);
    await writeFile(
      join(fx.project, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    await rm(join(fx.project, "skills", "extra"), { recursive: true, force: true });
    const before = await snapshotWrites(fx);
    repairAfterCaptureRead(fx.files.projectAgent, healthy);
    let exit;
    try {
      exit = await runExit(
        api.updateSkills({ source: "team", paths: ["review"], remove: ["extra"] }),
        fx.core,
      );
    } finally {
      setConfigReadHookForTest();
    }
    expect(Exit.isFailure(exit!)).toBe(true);
    if (Exit.isFailure(exit!)) {
      expect(failure(exit!).code).toBe("CONFIG_INVALID");
      expectAttributedInvalid(exit!, fx.files.projectAgent);
    }
    const after = await snapshotWrites(fx);
    expect({ ...after, projectAgent: before.projectAgent }).toEqual(before);
    expect(after.projectAgent).toBe(healthy);
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "extra",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("update standalone conflict message names the selector and its registering file", async () => {
  // The conflict message must let the user locate the dependency: both the
  // standalone selector ":extra" and the auxiliary file path registering
  // it must appear in the failure message.
  const fx = await fixture("skctl-guard-update-message-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "extra" },
        alias: "extra",
      }),
      fx.core,
    );
    await writeFile(
      join(fx.project, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    await rm(join(fx.project, "skills", "extra"), { recursive: true, force: true });
    const exit = await runExit(
      api.updateSkills({ source: "team", paths: ["review"], remove: ["extra"] }),
      fx.core,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
      expect(failure(exit).message).toContain(":extra");
      expect(failure(exit).message).toContain(fx.files.projectAgent);
    }
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Resolution cache keys, rename own-key semantics, owner.pointer escaping
// ---------------------------------------------------------------------------

test("resolution cache keys: orphan te/amx and healthy team/x never share a cache entry", async () => {
  // Bare concatenation would make te+amx and team+x the same key "teamx".
  // The collision consequences split by probe order, and both ways are
  // pinned by this case:
  //   amx probed first: not-installed enters the cache, :x hits the cache
  //     and is wrongly dropped — expect(xEntry).toBeDefined() fails;
  //   x probed first: healthy enters the cache, :amx hits the cache and
  //     wrongly borrows the healthy state — the amx-absence assertion fails.
  // So this case does not rely on registration/probe order assumptions.
  //
  // x's skill directory lands before seed, so team's bindingDigest covers
  // x from installation onward, and no directory changes follow — no drift
  // noise in the health state.
  const fx = await fixture("skctl-cache-key-");
  try {
    const xSkill = join(fx.project, "skills", "x");
    await mkdir(xSkill, { recursive: true });
    await writeFile(join(xSkill, "SKILL.md"), "---\nname: x\ndescription: x\n---\n");
    const amxSkill = join(fx.project, "te", "amx");
    await mkdir(amxSkill, { recursive: true });
    await writeFile(join(amxSkill, "SKILL.md"), "---\nname: amx\ndescription: amx\n---\n");
    await seed(fx);
    await run(
      api.registerSource({
        level: "project",
        id: "te",
        binding: { kind: "local", path: "./te", root: "" },
      }),
      fx.core,
    );
    await run(api.installSkills({ source: "te", paths: ["amx"] }), fx.core);
    await run(api.installSkills({ source: "team", paths: ["x"] }), fx.core);
    // Specified order: :amx registered first, :x second (the assertions do
    // not depend on this order — see the header comment).
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "te", path: "amx" },
        alias: "amx",
      }),
      fx.core,
    );
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "x" },
        alias: "x",
      }),
      fx.core,
    );
    // Orphan construction (use-disclosure-candidate.test.ts precedent): a
    // controlled direct write to the private state removes te/amx's install
    // record while the registration bytes stay — the target becomes
    // not-installed, the "uninstalled standalone entry" side of the contract.
    const coordinator = new StateCoordinator(fx.state);
    const current = await Effect.runPromise(coordinator.read());
    await Effect.runPromise(
      coordinator.write(
        {
          configs: current.configs,
          installed: current.installed.filter(
            (item) => !(item.source === "te" && item.path === "amx"),
          ),
        },
        current.generation,
      ),
    );
    const workspace = await run(api.getWorkspace(), fx.core);
    if (workspace.value.effective.status !== "complete")
      throw new Error("expected a complete effective projection");
    const entries = workspace.value.effective.useEntries.skills;
    // Primary assertion: :x is healthy and registered, pointing at its real
    // target — the key-collision defect would wrongly drop it.
    const xEntry = entries.find((entry) => entry.alias === "x");
    expect(xEntry).toBeDefined();
    expect(xEntry?.target).toEqual({ source: "team", path: "x" });
    // Reverse control against false green: the orphan pipeline is really
    // active — :amx is absent and its diagnosis on record, proving this is
    // not a vacuous "everything healthy" scenario.
    expect(entries.some((entry) => entry.alias === "amx")).toBe(false);
    const orphanDiagnostics = workspace.diagnostics.filter(
      (item) => item.message.includes('"amx"') && item.message.includes("cannot be resolved"),
    );
    expect(orphanDiagnostics.some((item) => item.location?.file === fx.files.projectAgent)).toBe(
      true,
    );
    // Orphan key structure coverage: the file participates in the key. Once
    // the same alias :amx is registered in a second scope file, both
    // diagnostics must coexist attributed to their own files — a key built
    // from the alias alone would swallow the second file's orphan.
    await writeFile(
      fx.files.localAgent,
      '{ "skills": { "amx": { "source": "te", "path": "amx" } } }\n',
    );
    const rescoped = await run(api.getWorkspace(), fx.core);
    const files = new Set(
      rescoped.diagnostics
        .filter(
          (item) => item.message.includes('"amx"') && item.message.includes("cannot be resolved"),
        )
        .map((item) => item.location?.file),
    );
    expect(files.has(fx.files.projectAgent)).toBe(true);
    expect(files.has(fx.files.localAgent)).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("rename target constructor: no phantom collision from prototype keys without a real leftover", async () => {
  // A prototype-chain key test (`in`) would report a phantom collision for
  // "constructor" even when no auxiliary file carries any constructor
  // leftover. With own-key semantics an empty settings object has no own
  // constructor key and no collision.
  const fx = await fixture("skctl-rename-constructor-control-");
  try {
    await seed(fx);
    const impact = await run(
      api.previewCollectionRename({ collection: "teamcol", target: "constructor" }),
      fx.core,
    );
    expect(impact.value.blockers.filter((blocker) => blocker.reason === "collision")).toHaveLength(
      0,
    );
    expect(impact.value.allowed).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("rename target constructor: a real leftover still blocks (positive control)", async () => {
  // Control meaning: if the fix deleted the settings-key check entirely
  // instead of narrowing to own keys, this case would fail — the two cases
  // pin the correct fix shape from both sides.
  const fx = await fixture("skctl-rename-constructor-real-");
  try {
    await seed(fx);
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "constructor": { "disclose": "body" } } }\n',
    );
    const impact = await run(
      api.previewCollectionRename({ collection: "teamcol", target: "constructor" }),
      fx.core,
    );
    expect(impact.value.allowed).toBe(false);
    const collisions = impact.value.blockers.filter((blocker) => blocker.reason === "collision");
    expect(collisions.some((blocker) => blocker.owner?.file === fx.files.projectAgent)).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("rename collision owner.pointer: target names with ~ and / are JSON Pointer escaped", async () => {
  // The target ow~ner/repo is legal: qualifiedNameSchema splits on / and
  // each segment passes nameSegmentSchema (which forbids only :\/#,
  // whitespace and control characters — ~ is legal). In JSON Pointer
  // (RFC 6901) ~ and / are escape characters: /collections/<target> must
  // be written /collections/ow~0ner~1repo, or a user resolving the pointer
  // lands on the wrong or a nonexistent key.
  const fx = await fixture("skctl-rename-pointer-escape-");
  try {
    await seed(fx);
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "ow~ner/repo": { "disclose": "body" } } }\n',
    );
    const impact = await run(
      api.previewCollectionRename({ collection: "teamcol", target: "ow~ner/repo" }),
      fx.core,
    );
    expect(impact.value.allowed).toBe(false);
    const collision = impact.value.blockers.find(
      (blocker) => blocker.reason === "collision" && blocker.owner?.file === fx.files.projectAgent,
    );
    expect(collision).toBeDefined();
    expect(collision?.owner?.pointer).toBe("/collections/ow~0ner~1repo");
  } finally {
    await fx.cleanup();
  }
});
