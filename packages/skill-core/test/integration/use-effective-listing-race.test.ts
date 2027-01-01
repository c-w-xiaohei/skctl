/**
 * Race regression for the single-capture listing: listEffectiveUse composes
 * every fact of a row — merged settings, per-field provenance, registration
 * and the authorization verdict — inside one capture-evaluation pass. A
 * mutation landing between two independent reads must never produce a row
 * that concatenates the newer state with the older capture's provenance.
 *
 * Deterministic injection: setConfigReadHookForTest fires right after the
 * capture read the old auxiliary bytes and before decoding — the exact
 * seam of "the capture consumed the old world, the file now holds the new
 * one". The hook performs the test's intentional external mutation
 * synchronously, so any second read would see the mutated content.
 *
 * Honest-outcome contract (semantics updated after implementation evidence:
 * one sequential capture is not a cross-file atomic snapshot, so a mutation
 * landing mid-capture cannot be undone — it must be detected). Exactly two
 * outcomes are legal:
 * 1. the complete pre-mutation row, every fact from the capture-time world;
 * 2. a typed conflict failure — no fabricated or partial output at all.
 * Everything else is forbidden: a mixed row, new-world provenance, an empty
 * or unknown verdict presented as fact, or silent success with wrong bytes.
 *
 * Approval reachability is controlled, never assumed: the pre-mutation
 * world is approved through real reviewBody(captureBodyCandidate).confirm
 * and a baseline call must show effective body before the race runs, so a
 * vacuously degraded verdict cannot pass as correct. Why the grant remains
 * valid across the settings mutation: the evidence digest binds owner
 * provenance by file path and pointer — both unchanged — while neither the
 * disclose value nor an entry description enters the digest for a skill
 * entry. The mutation is approval-consistent by construction, so the only
 * correct row is the pre-mutation world exactly: effective body, old
 * provenance, old description. Anything else — an unconfirmed verdict,
 * new-file provenance, the new override text, a missing row — is
 * cross-capture mixing or a re-read.
 *
 * Zero-write discipline: the listing is read-only. The mutation is the
 * test's own write and is asserted separately byte-for-byte; every other
 * file and the private state tree must be untouched by the operation.
 */

import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { Exit } from "effect";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigReadHookForTest } from "../../src/config/document";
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

/** Real local source with the guide skill installed, no collection involvement. */
async function seed(fx: Fx) {
  const skill = join(fx.project, "skills", "guide");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n",
  );
  await run(
    api.registerSource({
      level: "project",
      id: "team",
      binding: { kind: "local", path: "./skills", root: "" },
    }),
    fx.core,
  );
  await run(api.installSkills({ source: "team", paths: ["guide"] }), fx.core);
}

/** Approves one address through the real capture/review/confirm chain. */
async function approve(fx: Fx, address: string) {
  const review = await run(api.reviewBody(api.captureBodyCandidate(address)), fx.core);
  await run(review.confirm, fx.core);
}

/** Byte snapshot of every config file plus the whole private state tree. */
async function snapshotWrites(fx: Fx) {
  const read = (path: string) => readFile(path, "utf8").catch(() => undefined);
  const stateFiles = new Map<string, string>();
  const visit = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(join(current, entry.name), relative);
      else stateFiles.set(relative, await readFile(join(current, entry.name), "utf8"));
    }
  };
  await visit(fx.state, "");
  return {
    projectConfig: await read(fx.files.projectConfig),
    projectAgent: await read(fx.files.projectAgent),
    localAgent: await read(fx.files.localAgent),
    globalConfig: await read(fx.files.globalConfig),
    globalAgent: await read(fx.files.globalAgent),
    state: stateFiles,
  };
}

interface RowView {
  readonly address: string;
  readonly requested: string;
  readonly effective: string;
  readonly reason?: string;
  readonly description?: string;
  readonly declared: readonly { readonly file: string }[];
  readonly sources: {
    readonly disclose: { readonly file: string } | null;
    readonly description: { readonly file: string } | null;
  };
}

function rowFor(rows: readonly unknown[], address: string): RowView | undefined {
  return (rows as readonly RowView[]).find((row) => row.address === address);
}

test("mutation after the capture read never mixes into the row: verdict, provenance and description stay one capture", async () => {
  const fx = await fixture("skctl-listrace-mutation-");
  try {
    await seed(fx);
    // Pre-mutation registration: project agent file, plain disclose body.
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "guide" },
        alias: "guide",
        disclose: "body",
      }),
      fx.core,
    );
    await approve(fx, ":guide");
    // Controlled reachability: the approved expansion is real before the
    // race, so the post-race verdict is measured against proof, not hope.
    const baseline = await run(api.listEffectiveUse(), fx.core);
    const approvedRow = rowFor(baseline.value.rows, ":guide");
    expect(approvedRow?.effective).toBe("body");

    // The mutation: same alias, same target, same file path and pointer —
    // but moved to the local file with an entry-specific description
    // override. The hook fires after the capture read the old bytes, so a
    // second read would compose the row from the new world.
    const mutated = `${JSON.stringify({
      skills: {
        guide: {
          source: "team",
          path: "guide",
          disclose: "body",
          description: "Override from the mutated world",
        },
      },
    })}\n`;
    const before = await snapshotWrites(fx);
    setConfigReadHookForTest((path) => {
      if (path === fx.files.projectAgent) {
        writeFileSync(fx.files.projectAgent, "{}\n");
        writeFileSync(fx.files.localAgent, mutated);
      }
    });
    let exit;
    try {
      exit = await runExit(api.listEffectiveUse(), fx.core);
    } finally {
      setConfigReadHookForTest();
    }

    if (Exit.isFailure(exit)) {
      // Legal outcome two: the mutation intersected the capture and was
      // detected — a typed conflict, never a fabricated row. Any unrelated
      // failure code is a defect, so the code is locked.
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    } else {
      // Legal outcome one: the complete pre-mutation row. Not vacuously
      // green — the row exists, the verdict is the approved body, and every
      // fact comes from the capture-time world.
      const row = rowFor(exit.value.value.rows, ":guide");
      expect(row).toBeDefined();
      expect(row?.requested).toBe("body");
      expect(row?.effective).toBe("body");
      // Provenance of the old world exactly: the project agent file wrote
      // the disclose setting and the registration — the local file's
      // override and the mutated world's facts never enter the row.
      expect(row?.sources.disclose?.file).toBe(fx.files.projectAgent);
      expect(row?.declared.map((owner) => owner.file)).toEqual([fx.files.projectAgent]);
      expect(row?.sources.description).toBeNull();
      // The old description is the object's own text, never the mutation's.
      expect(row?.description).not.toBe("Override from the mutated world");
      expect(row?.description).toBe("Guide");
      // Whole-row leakage scan: no byte of the mutated world's distinctive
      // strings anywhere in any row.
      const output = JSON.stringify(exit.value.value.rows);
      expect(output).not.toContain("skctl.agent.local.jsonc");
      expect(output).not.toContain("Override from the mutated world");
    }

    // Zero-write discipline: the operation wrote nothing anywhere; the
    // auxiliary files are exactly what the test itself wrote in the hook.
    const after = await snapshotWrites(fx);
    expect(after.projectConfig).toBe(before.projectConfig);
    expect(after.globalConfig).toBe(before.globalConfig);
    expect(after.globalAgent).toBe(before.globalAgent);
    expect(after.state).toEqual(before.state);
    expect(after.projectAgent).toBe("{}\n");
    expect(after.localAgent).toBe(mutated);
  } finally {
    await fx.cleanup();
  }
});

test("an unapproved entry degrades with its capture-time reason and provenance under the same race", async () => {
  // Control angle: without any approval the verdict must be description
  // with reason unconfirmed — still with old-world provenance, so the
  // race assertions cannot pass on a accidentally consistent new world.
  const fx = await fixture("skctl-listrace-unapproved-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "guide" },
        alias: "guide",
        disclose: "body",
      }),
      fx.core,
    );
    const mutated = `${JSON.stringify({
      skills: {
        guide: {
          source: "team",
          path: "guide",
          disclose: "body",
          description: "Override from the mutated world",
        },
      },
    })}\n`;
    const before = await snapshotWrites(fx);
    setConfigReadHookForTest((path) => {
      if (path === fx.files.projectAgent) {
        writeFileSync(fx.files.projectAgent, "{}\n");
        writeFileSync(fx.files.localAgent, mutated);
      }
    });
    let exit;
    try {
      exit = await runExit(api.listEffectiveUse(), fx.core);
    } finally {
      setConfigReadHookForTest();
    }

    if (Exit.isFailure(exit)) {
      // Legal outcome two: detected interference, typed conflict, no output.
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    } else {
      // Legal outcome one: the complete pre-mutation degraded row — every
      // fact still from the capture-time world.
      const row = rowFor(exit.value.value.rows, ":guide");
      expect(row).toBeDefined();
      expect(row?.requested).toBe("body");
      expect(row?.effective).toBe("description");
      expect(row?.reason).toBe("unconfirmed");
      expect(row?.sources.disclose?.file).toBe(fx.files.projectAgent);
      expect(row?.declared.map((owner) => owner.file)).toEqual([fx.files.projectAgent]);
      expect(row?.description).toBe("Guide");
      const output = JSON.stringify(exit.value.value.rows);
      expect(output).not.toContain("skctl.agent.local.jsonc");
      expect(output).not.toContain("Override from the mutated world");
    }

    const after = await snapshotWrites(fx);
    expect(after.projectConfig).toBe(before.projectConfig);
    expect(after.state).toEqual(before.state);
    expect(after.projectAgent).toBe("{}\n");
    expect(after.localAgent).toBe(mutated);
  } finally {
    await fx.cleanup();
  }
});
