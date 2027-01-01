/**
 * Regression tests for the unified identityDocuments baseline algorithm
 * (single-version algorithm, not cross-version binary cases).
 *
 * The ruled algorithm:
 * - effective joins the baseline hash input with useEntries removed;
 * - when all three auxiliary (agent config) files are missing, the hash
 *   JSON carries no agents field and is byte-identical to the
 *   pre-migration baseline algorithm's result;
 * - when any auxiliary file exists, agents joins the input;
 * - readSet always lists the three auxiliary file paths, missing ones
 *   hashed null;
 * - an auxiliary file created after review, and later changes to one
 *   that existed before review, must both conflict a commit carrying
 *   review evidence. No legacy-only branch is written.
 *
 * How the old algorithm's structure is obtained (not invented): the
 * pre-migration baseline is the current baseline JSON minus the agents
 * field with effective free of useEntries — this file reads the
 * remaining inputs (project, documents, contributions, effective, state)
 * verbatim from the current construction in config/identity.ts, parsing
 * document values with the same jsonc-parser as parseDocument (fixture
 * contents carry no keys the schema would drop or rewrite, so the parse
 * output is byte-isomorphic to parseDocument's). Cross-version binary
 * verification of HEAD 4eea4550 against migration 37dfd5a6 is out of
 * scope here.
 */
import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { parse } from "jsonc-parser";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  return { root, project, state, files, core, cleanup };
}

async function writeJson(path: string, value: unknown) {
  await writeFile(path, `${JSON.stringify(value)}\n`);
}

const sha256Hex = (input: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(input).digest("hex");

/**
 * The pre-migration baseline algorithm: the input shape taken verbatim
 * from the current identityDocuments construction, without the agents
 * field, effective passed through as given. Fixture document contents use
 * only keys the schema preserves verbatim (objects and arrays of use,
 * collections, sources), so jsonc-parser's parse output shares the key
 * order of parseDocument's strict decode.
 */
async function legacyBaseline(
  workspace: {
    project: unknown;
    configs: readonly { level: string; file: { file: string } }[];
    effective: unknown;
  },
  stateFile: string,
) {
  const documents = [];
  for (const { level, file } of workspace.configs) {
    const bytes = await readFile(file.file).catch(() => undefined);
    const text = bytes ? new TextDecoder().decode(bytes) : "{}\n";
    documents.push({
      level,
      file: file.file,
      text,
      exists: !!bytes,
      hash: bytes ? sha256Hex(bytes) : null,
      value: parse(text),
    });
  }
  const stateBytes = await readFile(stateFile).catch(() => undefined);
  const state = stateBytes
    ? (JSON.parse(new TextDecoder().decode(stateBytes)) as unknown)
    : { version: 4, generation: 0, installed: [], configs: {} };
  return sha256Hex(
    JSON.stringify({
      project: workspace.project,
      documents,
      contributions: [],
      effective: workspace.effective,
      state,
    }),
  );
}

/** Deep copy of effective without useEntries (other keys verbatim, key order kept). */
function withoutUseEntries(effective: unknown): unknown {
  if (!effective || typeof effective !== "object") return effective;
  const clone = { ...(effective as Record<string, unknown>) };
  delete clone.useEntries;
  return clone;
}

async function workspace(fx: Awaited<ReturnType<typeof fixture>>) {
  return (await run(api.getWorkspace(), fx.core)).value as {
    project: unknown;
    configs: readonly { level: string; file: { file: string } }[];
    effective: unknown;
    diagnostics?: unknown;
  };
}

async function previewBaseline(
  fx: Awaited<ReturnType<typeof fixture>>,
  collections: string[] = [],
): Promise<string> {
  const preview = await run(api.previewCollectionUse({ level: "project", collections }), fx.core);
  return (preview.value as { baseline: string }).baseline;
}

// ---------------------------------------------------------------------------
// 1. All three auxiliary files missing: baseline byte-identical to the
//    pre-migration algorithm
// ---------------------------------------------------------------------------

test("with no auxiliary files the baseline is byte-identical to the pre-migration algorithm", async () => {
  // The ruling: when all three auxiliary files are missing, the hash JSON
  // carries no agents field and equals the old baseline. The fixture has
  // no reusable contributions (no configSources), so contributions is
  // always empty.
  const fx = await fixture("skctl-legacy-equal-");
  try {
    await writeJson(fx.files.projectConfig, {
      collections: { team: { description: "team docs" } },
      use: ["team"],
    });
    const ws = await workspace(fx);
    // Precondition: effective is complete with useEntries (evidence the
    // projection exists).
    const effective = ws.effective as { status?: string; useEntries?: unknown };
    expect(effective.status).toBe("complete");
    // useEntries must not affect the baseline: the old algorithm faced an
    // effective without that field, so the comparison excludes it on both
    // sides — a correct implementation's baseline equals the old
    // algorithm's hash of a useEntries-free effective.
    const legacy = await legacyBaseline(
      { project: ws.project, configs: ws.configs, effective: withoutUseEntries(ws.effective) },
      fx.files.stateFile,
    );
    expect(await previewBaseline(fx, ["team"])).toBe(legacy);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. useEntries exists but never enters the baseline
// ---------------------------------------------------------------------------

test("the effective projection carries useEntries yet only document evidence affects the baseline", async () => {
  // useEntries is a deterministic projection of documents/state, carrying
  // no independent evidence. Under identical document bytes useEntries is
  // necessarily identical, so "the projection exists but does not
  // participate" is equivalent to the baseline input being free of
  // useEntries — this case verifies the projection exists (guarding
  // against a vacuous pass) and the baseline matches the old algorithm
  // with the field removed.
  const fx = await fixture("skctl-useentries-excluded-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    const ws = await workspace(fx);
    const effective = ws.effective as {
      status?: string;
      useEntries?: { collections?: unknown[] };
    };
    expect(effective.status).toBe("complete");
    // Evidence the projection really exists: vacuous-pass protection.
    expect(effective.useEntries).toBeDefined();
    const legacy = await legacyBaseline(
      { project: ws.project, configs: ws.configs, effective: withoutUseEntries(ws.effective) },
      fx.files.stateFile,
    );
    expect(await previewBaseline(fx, ["team"])).toBe(legacy);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. agents joins the hash input when any auxiliary file exists
// ---------------------------------------------------------------------------

test("with any auxiliary file present the baseline differs from the agents-free legacy result", async () => {
  // The ruling: any one existing file brings agents in. After writing a
  // project auxiliary file, the baseline must reflect its presence —
  // differing from the agents-free legacy result. This case alone cannot
  // distinguish both failure modes and pairs with case 1: case 1 locks
  // no-agents-when-missing, this one locks presence-must-matter.
  const fx = await fixture("skctl-agent-present-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    await writeJson(fx.files.projectAgent, {
      collections: { team: { disclose: "body" } },
    });
    const ws = await workspace(fx);
    const legacy = await legacyBaseline(
      { project: ws.project, configs: ws.configs, effective: withoutUseEntries(ws.effective) },
      fx.files.stateFile,
    );
    const baseline = await previewBaseline(fx, ["team"]);
    // The auxiliary file's presence must change the baseline: equaling
    // the agents-free result means the evidence was never taken in.
    expect(baseline).not.toBe(legacy);
  } finally {
    await fx.cleanup();
  }
});

test("changes to an auxiliary file's content change the baseline", async () => {
  // Additional discrimination: a present auxiliary file is not merely
  // taken in but hashed by its bytes — different content, different
  // baseline.
  const fx = await fixture("skctl-agent-bytes-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    await writeJson(fx.files.projectAgent, {
      collections: { team: { disclose: "body" } },
    });
    const before = await previewBaseline(fx, ["team"]);
    await writeJson(fx.files.projectAgent, {
      collections: { team: { disclose: "description" } },
    });
    const after = await previewBaseline(fx, ["team"]);
    expect(after).not.toBe(before);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. readSet always lists the three auxiliary file paths, missing ones null
// ---------------------------------------------------------------------------

test("the review recheck always checks all three auxiliary file paths (missing ones null)", async () => {
  // readSet is not directly exposed; it is locked through recheck
  // behavior: whether an auxiliary file of any scope existed at preview,
  // creating or modifying it before commit must conflict. This case
  // covers the global and local sides (the interface tests cover project).
  for (const [scope, agentFile] of [
    ["global", "globalAgent"],
    ["local", "localAgent"],
  ] as const) {
    const fx = await fixture(`skctl-readset-${scope}-`);
    try {
      await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
      const preview = await run(
        api.previewCollectionUse({ level: "project", collections: ["team"] }),
        fx.core,
      );
      // Creating the auxiliary file in this scope after the preview:
      // missing-then-added must conflict.
      await writeJson(fx.files[agentFile], { collections: { team: { disclose: "body" } } });
      const exit = await runExit(
        api.setUse({
          level: "project",
          collections: ["team"],
          reviewedImpact: preview.value,
        }),
        fx.core,
      );
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    } finally {
      await fx.cleanup();
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Changes to an auxiliary file existing before review conflict alike
// ---------------------------------------------------------------------------

test("modifying an auxiliary file that existed before the preview refuses the commit", async () => {
  // The ruling: a review with pre-existing auxiliary files stays
  // sensitive to their changes. The project auxiliary file exists at
  // preview (disclose: body) and is changed to description before commit —
  // the byte change must conflict; missing-then-added is not the only
  // checked case.
  const fx = await fixture("skctl-modified-agent-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    await writeJson(fx.files.projectAgent, {
      collections: { team: { disclose: "body" } },
    });
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
    await writeJson(fx.files.projectAgent, {
      collections: { team: { disclose: "description" } },
    });
    const exit = await runExit(
      api.setUse({
        level: "project",
        collections: ["team"],
        reviewedImpact: preview.value,
      }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    // The refusal never overwrites others' bytes: the modified content survives.
    const after = JSON.parse(await readFile(fx.files.projectAgent, "utf8")) as {
      collections: { team: { disclose: string } };
    };
    expect(after.collections.team.disclose).toBe("description");
  } finally {
    await fx.cleanup();
  }
});

test("committing with no changes after review succeeds (excludes over-refusal)", async () => {
  // Reverse protection: the recheck must not harm unchanged evidence.
  // Committing right after the preview must succeed, blocking a
  // conflict-everything fake implementation from passing the cases above.
  const fx = await fixture("skctl-clean-commit-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
    await run(
      api.setUse({
        level: "project",
        collections: ["team"],
        reviewedImpact: preview.value,
      }),
      fx.core,
    );
    const config = JSON.parse(await readFile(fx.files.projectConfig, "utf8")) as {
      use?: string[];
    };
    expect(config.use).toEqual(["team"]);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Agent file paths resolve by scope convention
// ---------------------------------------------------------------------------

test("the three readSet paths match the scoped auxiliary file naming", async () => {
  // Path correctness locked indirectly: creating a file at the global
  // auxiliary file location is refused (case 4), while creating an
  // unrelated file in the same directory must not affect the commit —
  // the recheck works by exact paths, not directory-level watching.
  const fx = await fixture("skctl-path-precision-");
  try {
    await writeJson(fx.files.projectConfig, { collections: { team: {} }, use: ["team"] });
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
    // An unrelated file in the same directory: not a captured input.
    await writeFile(join(dirname(fx.files.projectAgent), "unrelated.jsonc"), "{}\n");
    await run(
      api.setUse({
        level: "project",
        collections: ["team"],
        reviewedImpact: preview.value,
      }),
      fx.core,
    );
  } finally {
    await fx.cleanup();
  }
});
