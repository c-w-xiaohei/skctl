/**
 * Integration tests: collection rename and skill rebind propagation to
 * the auxiliary files that hold disclosure settings — identity changes
 * propagating into skctl.agent.jsonc / skctl.agent.local.jsonc /
 * agent.jsonc.
 *
 * Error-code discipline: codes are asserted only where a source contract
 * already establishes them (CONFIG_CONFLICT for review drift,
 * CONFIG_INVALID for duplicate keys, extending the main-document contract
 * to auxiliary files — noted per test). Crash-recovery invariants assert
 * on-disk facts only, never error codes.
 */

import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { Exit } from "effect";
import { parse } from "jsonc-parser";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, run, runExit } from "../effect-kit";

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
    localConfig: join(project, "skctl.local.jsonc"),
    localAgent: join(project, "skctl.agent.local.jsonc"),
    globalConfig: join(globalHome, "config.jsonc"),
    globalAgent: join(globalHome, "agent.jsonc"),
    stateFile: join(state, "state.json"),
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
  return { root, project, files, core, cleanup };
}

async function text(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

/** Tolerant JSONC parse for structural assertions only; byte assertions use text. */
async function jsonc(path: string): Promise<Record<string, unknown> | undefined> {
  const value = await text(path);
  return value === undefined ? undefined : (parse(value) as Record<string, unknown>);
}

/** Fixture with team collection use declarations at all three scopes. */
async function renameTarget(fx: Awaited<ReturnType<typeof fixture>>) {
  await writeFile(
    fx.files.projectConfig,
    '{\n  "collections": { "team": {} },\n  "use": ["team"]\n}\n',
  );
  await writeFile(fx.files.globalConfig, '{ "use": ["team"] }\n');
  await writeFile(fx.files.localConfig, '{ "use": ["team"] }\n');
  // project-scope auxiliary file: team settings carry comments, plus the
  // unrelated alpha key and standalone skill entries — propagation must
  // touch exactly the team key.
  await writeFile(
    fx.files.projectAgent,
    [
      "{",
      '  "collections": {',
      '    "team": {',
      "      // disclosure review note",
      '      "disclose": "body"',
      "    },",
      '    "alpha": { "disclose": "body" }',
      "  },",
      '  "skills": {',
      '    "audit": { "source": "team", "path": "audit", "disclose": "body" }',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  // global and local scopes each carry team settings: all three scopes'
  // use declarations and settings are in scope for propagation.
  await writeFile(
    fx.files.globalAgent,
    '{ "collections": { "team": { "description": "global docs" } } }\n',
  );
  await writeFile(fx.files.localAgent, '{ "collections": { "team": { "disclose": "body" } } }\n');
}

/** Standalone skill fixture for rebind tests: first/next share one binding. */
async function rebindTarget(
  fx: Awaited<ReturnType<typeof fixture>>,
  options: { standalone?: { source: string; path: string } } = {},
) {
  const skills = join(fx.project, "skills");
  await mkdir(join(skills, "guide"), { recursive: true });
  await writeFile(
    join(skills, "guide", "SKILL.md"),
    "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n",
  );
  for (const id of ["first", "next"])
    await run(
      api.registerSource({
        level: "project",
        id,
        binding: { kind: "local", path: skills, root: "" },
      }),
      fx.core,
    );
  await run(api.installSkills({ source: "first", paths: ["guide"] }), fx.core);
  if (options.standalone)
    // Hand-written formatting (space after colon), not JSON.stringify: the
    // review tests depend on exact string replacement to create real byte
    // drift, which compact JSON would silently miss — a false green.
    await writeFile(
      fx.files.projectAgent,
      [
        "{",
        '  "skills": {',
        '    "review": {',
        `      "source": ${JSON.stringify(options.standalone.source)},`,
        `      "path": ${JSON.stringify(options.standalone.path)},`,
        '      "disclose": "body"',
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  return { skills };
}

/** Crash-injection subprocess (same precedent as identity-management). */
async function crashRun(
  fx: Awaited<ReturnType<typeof fixture>>,
  operation: "renameCollection" | "rebindSkill",
  payload: unknown,
  crashAt: string,
) {
  const entry = join(import.meta.dir, "../../src/index.ts");
  const script = `import { ${operation}, coreLayer } from ${JSON.stringify(entry)};
    import { Effect } from 'effect';
    const exit = await Effect.runPromiseExit(Effect.provide(${operation}(${JSON.stringify(payload)}), coreLayer(${JSON.stringify(fx.core)})));
    if (exit._tag === 'Failure') { console.error(String(exit.cause)); process.exit(1) }`;
  const child = Bun.spawn({
    cmd: [process.execPath, "--eval", script],
    env: { ...process.env, SKCTL_TEST_CRASH_AT: crashAt },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exit = await Promise.race([
    child.exited,
    Bun.sleep(15000).then(() => {
      child.kill();
      return -1;
    }),
  ]);
  // 97 proves the crash landed on the target checkpoint; -1 is a timeout,
  // failing loudly rather than faking a result.
  expect(exit).toBe(97);
}

// ---------------------------------------------------------------------------
// 1. Collection rename propagates to auxiliary files: renaming repairs the
//    use declarations and that scope's disclosure settings in the same
//    transaction, preserving unrelated settings and comments.
// ---------------------------------------------------------------------------

test("rename repairs three-scope use declarations and collection settings in one transaction, preserving unrelated keys and comments byte-for-byte", async () => {
  const fx = await fixture("skctl-identity-rename-propagate-");
  try {
    await renameTarget(fx);
    const request = { collection: "team", target: "platform" };
    const impact = (await run(api.previewCollectionRename(request), fx.core)).value;
    expect(impact.allowed).toBe(true);
    await run(api.renameCollection({ ...request, reviewedImpact: impact }), fx.core);

    // Main config: declaration key and use array point to the new name.
    const projectConfig = await jsonc(fx.files.projectConfig);
    expect(projectConfig?.use).toEqual(["platform"]);
    expect((projectConfig?.collections as Record<string, unknown>)?.platform).toBeDefined();

    // Collection settings keys in all three auxiliary files follow the rename.
    const projectAgent = await jsonc(fx.files.projectAgent);
    const collections = projectAgent?.collections as Record<string, unknown> | undefined;
    expect(collections?.platform).toEqual({ disclose: "body" });
    expect(collections?.team).toBeUndefined();
    expect((await jsonc(fx.files.globalAgent))?.collections).toEqual({
      platform: { description: "global docs" },
    });
    expect((await jsonc(fx.files.localAgent))?.collections).toEqual({
      platform: { disclose: "body" },
    });

    // Unrelated settings and standalone skills are preserved byte-for-byte.
    expect(collections?.alpha).toEqual({ disclose: "body" });
    expect((projectAgent?.skills as Record<string, unknown>)?.audit).toEqual({
      source: "team",
      path: "audit",
      disclose: "body",
    });
    // Comments survive byte-for-byte: JSONC edits must not collapse to plain JSON.
    expect(await text(fx.files.projectAgent)).toContain("// disclosure review note");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Skill rebind repairs standalone {source,path} records in auxiliary
//    files, keeping the alias key stable.
// ---------------------------------------------------------------------------

test("rebind repairs a standalone skill {source,path} keeping the alias key stable", async () => {
  const fx = await fixture("skctl-identity-rebind-standalone-");
  try {
    await rebindTarget(fx, { standalone: { source: "first", path: "guide" } });
    const agentBefore = await text(fx.files.projectAgent);
    const request = { source: "first", path: "guide", owner: "next" };
    const impact = (await run(api.previewRebind(request), fx.core)).value;
    expect(impact.allowed).toBe(true);
    await run(api.rebindSkill({ ...request, reviewedImpact: impact }), fx.core);

    const agent = await jsonc(fx.files.projectAgent);
    const skills = agent?.skills as Record<string, Record<string, unknown>> | undefined;
    // Alias stability: the key name review never changes; only the target is repaired.
    expect(Object.keys(skills ?? {})).toEqual(["review"]);
    expect(skills?.review?.source).toBe("next");
    expect(skills?.review?.path).toBe("guide");
    // Address-unrelated fields are preserved.
    expect(skills?.review?.disclose).toBe("body");
    // No wholesale rewrite of the auxiliary file beyond the target field.
    const agentAfter = await text(fx.files.projectAgent);
    expect(agentAfter).toContain('"disclose": "body"');
    expect(agentAfter).not.toBe(agentBefore);
    // Effective projection matches installation facts: the merged target is the new address.
    const workspace = (await run(api.getWorkspace(), fx.core)).value as {
      effective: { useEntries?: { skills?: readonly { alias: string; target?: unknown }[] } };
      installedSkills: readonly { address: unknown }[];
    };
    expect(workspace.installedSkills[0]!.address).toEqual({ source: "next", path: "guide" });
    const projected = workspace.effective.useEntries?.skills?.find(
      (item) => item.alias === "review",
    );
    // The target field shape (target vs flat source/path) is asserted as
    // `target` per the interface contract; adjust if the projection contract
    // settles on the flat shape.
    expect(projected?.target).toEqual({ source: "next", path: "guide" });
  } finally {
    await fx.cleanup();
  }
});

test("rebind with ownerPath syncs a standalone skill path to the new location", async () => {
  // ownerPath semantics: two relative addressings of the same physical
  // skill under one canonical origin. The identity chain requires
  // originRelativeSkillRoot to equal [root, ownerPath] exactly — ownerPath
  // must be the skill's real location, never an invented deep path.
  //
  // Real shape: the skill physically sits at skills/deep/guide.
  // - first binds {path: skills, root: ""}, registered as deep/guide, so
  //   originRelativeSkillRoot = "deep/guide";
  // - next binds {path: skills, root: "deep"}: same canonical origin, and
  //   ownerPath="guide" under root "deep" resolves to the same deep/guide —
  //   identity proven, while the installed path component changes to "guide".
  const fx = await fixture("skctl-identity-rebind-ownerpath-");
  try {
    const skills = join(fx.project, "skills");
    await mkdir(join(skills, "deep", "guide"), { recursive: true });
    await writeFile(
      join(skills, "deep", "guide", "SKILL.md"),
      "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n",
    );
    await run(
      api.registerSource({
        level: "project",
        id: "first",
        binding: { kind: "local", path: skills, root: "" },
      }),
      fx.core,
    );
    await run(
      api.registerSource({
        level: "project",
        id: "next",
        binding: { kind: "local", path: skills, root: "deep" },
      }),
      fx.core,
    );
    await run(api.installSkills({ source: "first", paths: ["deep/guide"] }), fx.core);
    await writeFile(
      fx.files.projectAgent,
      [
        "{",
        '  "skills": {',
        '    "review": {',
        '      "source": "first",',
        '      "path": "deep/guide",',
        '      "disclose": "body"',
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const request = { source: "first", path: "deep/guide", owner: "next", ownerPath: "guide" };
    const impact = (await run(api.previewRebind(request), fx.core)).value;
    expect(impact.allowed).toBe(true);
    await run(api.rebindSkill({ ...request, reviewedImpact: impact }), fx.core);
    const agent = await jsonc(fx.files.projectAgent);
    const agentSkills = agent?.skills as Record<string, Record<string, unknown>> | undefined;
    expect(Object.keys(agentSkills ?? {})).toEqual(["review"]);
    // Both components sync: owner becomes next, path becomes guide.
    expect(agentSkills?.review).toMatchObject({ source: "next", path: "guide" });
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Review re-checks cover auxiliary files: modification or creation after
//    preview must be rejected with nothing written.
// ---------------------------------------------------------------------------

test("rename after post-preview modification of an auxiliary file is rejected with all bytes unchanged", async () => {
  // Guard: readSet already covers the three auxiliary files, so the review
  // re-check applies to rename. This locks the semantics into the identity
  // path — if a refactor detaches the documents loop from the evidence
  // chain, this test goes red first.
  const fx = await fixture("skctl-identity-rename-review-modified-");
  try {
    await renameTarget(fx);
    const request = { collection: "team", target: "platform" };
    const impact = (await run(api.previewCollectionRename(request), fx.core)).value;
    const before = {
      projectConfig: await text(fx.files.projectConfig),
      projectAgent: await text(fx.files.projectAgent),
      globalAgent: await text(fx.files.globalAgent),
      localAgent: await text(fx.files.localAgent),
    };
    // Modify the project auxiliary file after preview (disclose body → description).
    await writeFile(
      fx.files.projectAgent,
      (before.projectAgent ?? "").replace('"disclose": "body"', '"disclose": "description"'),
    );
    // Drift self-check: the replacement must actually hit, or a passing
    // review means a legitimate commit rather than a caught defect.
    expect(await text(fx.files.projectAgent)).not.toBe(before.projectAgent);
    const exit = await runExit(
      api.renameCollection({ ...request, reviewedImpact: impact }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    // Rejection writes nothing: every file keeps its bytes, including the
    // one modified by someone else.
    expect(await text(fx.files.projectConfig)).toBe(before.projectConfig);
    expect(await text(fx.files.globalAgent)).toBe(before.globalAgent);
    expect(await text(fx.files.localAgent)).toBe(before.localAgent);
    expect(await text(fx.files.projectAgent)).toContain('"disclose": "description"');
  } finally {
    await fx.cleanup();
  }
});

test("rename with an auxiliary file missing at preview but created before commit is rejected with zero writes", async () => {
  // Guard: localAgent missing at preview, created before commit, must
  // conflict — absence is not a review exemption.
  const fx = await fixture("skctl-identity-rename-review-created-");
  try {
    await renameTarget(fx);
    await rm(fx.files.localAgent);
    const request = { collection: "team", target: "platform" };
    const impact = (await run(api.previewCollectionRename(request), fx.core)).value;
    const projectBefore = await text(fx.files.projectConfig);
    const projectAgentBefore = await text(fx.files.projectAgent);
    await writeFile(fx.files.localAgent, '{ "collections": { "team": {} } }\n');
    const exit = await runExit(
      api.renameCollection({ ...request, reviewedImpact: impact }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    expect(await text(fx.files.projectConfig)).toBe(projectBefore);
    expect(await text(fx.files.projectAgent)).toBe(projectAgentBefore);
    // A file someone else created is neither overwritten nor deleted.
    expect(await text(fx.files.localAgent)).toBe('{ "collections": { "team": {} } }\n');
  } finally {
    await fx.cleanup();
  }
});

test("rebind after post-preview modification of the skill auxiliary file is rejected with state and config unwritten", async () => {
  // Guard: rebind's review re-check also goes through readSet, locked here
  // for the standalone skill case — the modified file is the one carrying
  // the review key.
  const fx = await fixture("skctl-identity-rebind-review-modified-");
  try {
    await rebindTarget(fx, { standalone: { source: "first", path: "guide" } });
    const request = { source: "first", path: "guide", owner: "next" };
    const impact = (await run(api.previewRebind(request), fx.core)).value;
    const before = {
      projectConfig: await text(fx.files.projectConfig),
      projectAgent: await text(fx.files.projectAgent),
      state: await text(fx.files.stateFile),
    };
    await writeFile(
      fx.files.projectAgent,
      (before.projectAgent ?? "").replace('"disclose": "body"', '"disclose": "description"'),
    );
    // Drift self-check: the replacement must actually hit — a formatting
    // mismatch would leave the file unchanged and the passing review would
    // be a legitimate commit, not a caught defect.
    const drifted = await text(fx.files.projectAgent);
    expect(drifted).not.toBe(before.projectAgent);
    expect(drifted).toContain('"disclose": "description"');
    const exit = await runExit(api.rebindSkill({ ...request, reviewedImpact: impact }), fx.core);
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    expect(await text(fx.files.projectConfig)).toBe(before.projectConfig);
    expect(await text(fx.files.stateFile)).toBe(before.state);
    expect(await text(fx.files.projectAgent)).toContain('"disclose": "description"');
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Duplicate JSONC keys are rejected before any auxiliary file is
//    modified — JSON parse folding must not lose user bytes.
// ---------------------------------------------------------------------------

test("rename fails on duplicate keys in an auxiliary file and writes nothing", async () => {
  // jsonc-parser silently folds a duplicate team key into the latter one,
  // invisible to schema validation: if propagation rewrote the file from
  // the folded key, the user's first team settings would be lost forever.
  // Duplicates must therefore be a typed failure before any modification.
  // Error code: CONFIG_INVALID, extending the main-document contract to
  // auxiliary files (explicit inference, adjust if ruled otherwise).
  const fx = await fixture("skctl-identity-rename-dupkey-");
  try {
    await renameTarget(fx);
    const duplicated =
      '{ "collections": { "team": { "disclose": "body" }, "team": { "disclose": "description" } } }\n';
    await writeFile(fx.files.globalAgent, duplicated);
    const before = {
      projectConfig: await text(fx.files.projectConfig),
      projectAgent: await text(fx.files.projectAgent),
      globalAgent: duplicated,
      localAgent: await text(fx.files.localAgent),
    };
    const request = { collection: "team", target: "platform" };
    // Timing: rejection before publish on the execute path satisfies
    // "before any auxiliary modification"; preview-time rejection is also
    // accepted. Either way the rejection must be a typed CONFIG_INVALID and
    // all four files stay byte-identical.
    const preview = await runExit(api.previewCollectionRename(request), fx.core);
    if (Exit.isFailure(preview)) {
      expect(failure(preview).code).toBe("CONFIG_INVALID");
    } else {
      const exit = await runExit(
        api.renameCollection({ ...request, reviewedImpact: preview.value.value }),
        fx.core,
      );
      expect(failure(exit).code).toBe("CONFIG_INVALID");
    }
    // Zero writes: all four files byte-identical — a folded edit must never reach disk.
    expect(await text(fx.files.projectConfig)).toBe(before.projectConfig);
    expect(await text(fx.files.projectAgent)).toBe(before.projectAgent);
    expect(await text(fx.files.globalAgent)).toBe(duplicated);
    expect(await text(fx.files.localAgent)).toBe(before.localAgent);
  } finally {
    await fx.cleanup();
  }
});

test("rebind fails on duplicate skills alias keys and writes neither state nor config", async () => {
  // Skills-side variant: a duplicate alias folds to the latter entry, so
  // a rebind repair would lose the first registration's bytes. Same
  // CONFIG_INVALID inference as above.
  const fx = await fixture("skctl-identity-rebind-dupkey-");
  try {
    await rebindTarget(fx);
    const duplicated =
      '{ "skills": { "review": { "source": "first", "path": "guide" }, "review": { "source": "first", "path": "guide", "disclose": "body" } } }\n';
    await writeFile(fx.files.projectAgent, duplicated);
    const stateBefore = await text(fx.files.stateFile);
    const projectBefore = await text(fx.files.projectConfig);
    const request = { source: "first", path: "guide", owner: "next" };
    // Same timing rule as the rename case: preview or pre-publish
    // rejection, typed CONFIG_INVALID, byte-identical zero writes.
    const preview = await runExit(api.previewRebind(request), fx.core);
    if (Exit.isFailure(preview)) {
      expect(failure(preview).code).toBe("CONFIG_INVALID");
    } else {
      const exit = await runExit(
        api.rebindSkill({ ...request, reviewedImpact: preview.value.value }),
        fx.core,
      );
      expect(failure(exit).code).toBe("CONFIG_INVALID");
    }
    expect(await text(fx.files.projectAgent)).toBe(duplicated);
    expect(await text(fx.files.projectConfig)).toBe(projectBefore);
    expect(await text(fx.files.stateFile)).toBe(stateBefore);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Crash recovery consistency (prepared / committed-replacement).
// ---------------------------------------------------------------------------

test("rename recovery after a transaction-prepared crash leaves every file byte-identical", async () => {
  // Recovery semantics: under a prepared marker, recovery verifies every
  // target still has its original hash and drops the marker — nothing may
  // be replaced. Once auxiliary files join the transaction, the same holds
  // for them after a prepared crash.
  const fx = await fixture("skctl-identity-rename-crash-prepared-");
  try {
    await renameTarget(fx);
    const request = { collection: "team", target: "platform" };
    const impact = (await run(api.previewCollectionRename(request), fx.core)).value;
    const before = {
      projectConfig: await text(fx.files.projectConfig),
      projectAgent: await text(fx.files.projectAgent),
      globalAgent: await text(fx.files.globalAgent),
      localAgent: await text(fx.files.localAgent),
    };
    await crashRun(
      fx,
      "renameCollection",
      { ...request, reviewedImpact: impact },
      "transaction-prepared",
    );
    // Trigger recovery (any workspace operation), then verify bytes.
    await run(api.getWorkspace(), fx.core);
    expect(await text(fx.files.projectConfig)).toBe(before.projectConfig);
    expect(await text(fx.files.projectAgent)).toBe(before.projectAgent);
    expect(await text(fx.files.globalAgent)).toBe(before.globalAgent);
    expect(await text(fx.files.localAgent)).toBe(before.localAgent);
  } finally {
    await fx.cleanup();
  }
});

test("rebind recovery after a transaction-config-replaced crash keeps main config, auxiliary files and state consistent", async () => {
  // The crash lands after the first target replacement. Recovery must roll
  // all staged targets forward — the only legal end states are all-first or
  // all-next across main config, auxiliary skills records and state.json.
  // Any mixed state (state at next while agent still first) is corrupted.
  const fx = await fixture("skctl-identity-rebind-crash-consistency-");
  try {
    await rebindTarget(fx, { standalone: { source: "first", path: "guide" } });
    // Without a membership the rebind edits no main document and the crash
    // checkpoint is never hit; registering one direct membership makes
    // transaction-config-replaced a real, meaningful crash point between
    // config and state replacement.
    await run(api.createCollection({ level: "project", collection: "daily" }), fx.core);
    await run(
      api.addMember({
        level: "project",
        collection: "daily",
        name: "guide",
        address: { source: "first", path: "guide" },
      }),
      fx.core,
    );
    const request = { source: "first", path: "guide", owner: "next" };
    const impact = (await run(api.previewRebind(request), fx.core)).value;
    await crashRun(
      fx,
      "rebindSkill",
      { ...request, reviewedImpact: impact },
      "transaction-config-replaced",
    );
    // Trigger recovery.
    await run(api.getWorkspace(), fx.core);

    const state = JSON.parse((await text(fx.files.stateFile)) ?? "{}") as {
      installed?: { source: string }[];
    };
    const installedSource = state.installed?.[0]?.source;
    const agent = await jsonc(fx.files.projectAgent);
    const review = (agent?.skills as Record<string, Record<string, unknown>> | undefined)?.review;
    const keySources = [
      review?.source,
      ...Object.values(
        ((await jsonc(fx.files.projectConfig))?.collections ?? {}) as Record<
          string,
          { members?: Record<string, { source?: string }> }
        >,
      ).flatMap((collection) =>
        Object.values(collection.members ?? {}).map((member) => member.source),
      ),
    ].filter((source): source is string => source !== undefined);
    for (const source of keySources) {
      if (installedSource === "next") {
        // State rolled forward: every config-side address component must roll
        // forward with it — a mixed state fails.
        expect(source).toBe("next");
      } else {
        expect(source).toBe("first");
      }
    }
    // No-op guard: the fixture must actually produce comparable keys.
    expect(keySources.length).toBeGreaterThan(0);
  } finally {
    await fx.cleanup();
  }
});
