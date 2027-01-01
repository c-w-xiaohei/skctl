/**
 * Real-behavior tests of the review read set (readSet): auxiliary files
 * must participate in the pre-commit recheck as recheck entries with
 * correct paths.
 *
 * Background defect (revealed by typecheck run 20261230T142901-7fl9we):
 * config/identity.ts built agents entries in { file, hash } shape and
 * mixed them directly into a readSet declared as { path, hash }.
 * TypeScript refused to compile, but bun test does no typechecking — at
 * runtime the entries simply had no path key, and
 * readTargetBytesOptional(item.path) received undefined. This file proves
 * real runtime behavior, not type annotations.
 *
 * Public-seam assessment (recorded honestly, no invented hooks):
 * - every review impact schema (rename/rebind/collection-use) carries
 *   only the baseline string, never the readSet; the readSet exists only
 *   inside the commit-time capture's internal evidence object and is not
 *   directly observable from outside.
 * - the transaction recheck (write.ts's reviewed.readSet loop and
 *   transaction.ts's validateReadSet) and sameReview's baseline
 *   comparison cover exactly the same input set, and the in-lock
 *   recomputation runs first: any drift is refused by sameReview before
 *   the readset recheck, so the readset recheck's independent refusal
 *   cannot be distinguished from sameReview through public seams. No
 *   reliable pre-transaction injection window exists (single lock, no
 *   interleaving), so attribution isolation is impossible on public
 *   seams.
 * - By the authorized fallback: the tests exercise the exported
 *   identityDocuments return semantics directly (a named export of
 *   config/identity.ts), the sole producer of readSet shared by the
 *   rebind/rename/use review paths — no code shape is guessed; the
 *   assertions target the returned keys and contents.
 *
 * Division of proof:
 * - cases 1/2 prove readSet entry shape and content: auxiliary files
 *   appear with their real absolute paths as the path key, hash matching
 *   an independently computed sha256 of the file content; missing files
 *   are recorded with null hashes as existence evidence.
 * - case 3 proves the clean-review commit success path really reaches the
 *   recheck and publish (a recheck crashing on undefined paths or
 *   false-positive conflicts would make success impossible); its limit,
 *   stated honestly: if the recheck silently skipped malformed entries,
 *   success could happen too, and this case alone cannot exclude that —
 *   exclusion rests on cases 1/2's shape proof.
 * - cases 4/5 prove modifying or adding an auxiliary file before commit
 *   is refused with bytes unchanged; their limit, stated honestly: the
 *   refusal is triggered first by sameReview's baseline comparison and
 *   cannot be attributed to the readset recheck — they prove the refusal
 *   requirement itself, not the recheck attribution.
 */

import * as api from "../../src/index";
import { identityDocuments } from "../../src/config/identity";
import { parseState } from "../../src/storage/transaction";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { failure, run, runExit } from "../effect-kit";

const test = bunTest.serial;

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

/** Implementation-independent hashing: the test never reuses the code under test's hash function. */
function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** A real install and state file, so identityDocuments' state evidence is non-empty. */
async function seedInstalled(fx: Fx) {
  const skill = join(fx.project, "skills", "review");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
  await writeFile(
    fx.files.projectConfig,
    '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {} } }\n',
  );
  await run(api.installSkills({ source: "team", paths: ["review"] }), fx.core);
}

/**
 * Calls the exported identityDocuments inside one Effect: the workspace
 * view comes from a real getWorkspace, the state from real state.json
 * bytes parsed by parseState, and stateRoot is the fixture's isolated
 * state directory. Nothing is mocked — every argument comes from the real
 * workspace and the real state file.
 */
function captureIdentity(fx: Fx) {
  return Effect.gen(function* () {
    const workspace = (yield* api.getWorkspace()).value;
    const stateBytes = yield* Effect.promise(() => readFile(join(fx.state, "state.json")));
    const state = yield* parseState(stateBytes);
    return yield* identityDocuments(workspace, state, fx.state);
  });
}

// ---------------------------------------------------------------------------
// 1/2. readSet entry shape and content: auxiliary files registered by real
//      path and content hash
// ---------------------------------------------------------------------------

test("readSet registers the three scopes' auxiliary files by real absolute path, hashes matching file content", async () => {
  // Entries shaped { file, hash } would carry no path key — entry.path
  // undefined — and the first exact-path assertion fails loudly.
  const fx = await fixture("skctl-readset-shape-");
  try {
    await seedInstalled(fx);
    const projectAgentBytes = new TextEncoder().encode(
      '{ "collections": { "team": { "disclose": "body" } } }\n',
    );
    await writeFile(fx.files.projectAgent, projectAgentBytes);
    const globalAgentBytes = new TextEncoder().encode('{ "skills": {} }\n');
    await writeFile(fx.files.globalAgent, globalAgentBytes);
    // The local auxiliary file is absent: the miss must still register as
    // null-hash existence evidence.
    const identity = await run(captureIdentity(fx), fx.core);
    const byPath = new Map(identity.readSet.map((entry) => [entry.path, entry.hash]));
    // Every entry's path must be a string key — a malformed shape (a file
    // key) surfaces here.
    for (const entry of identity.readSet) expect(typeof entry.path).toBe("string");
    expect(byPath.get(fx.files.projectAgent)).toBe(sha256Hex(projectAgentBytes));
    expect(byPath.get(fx.files.globalAgent)).toBe(sha256Hex(globalAgentBytes));
    // The missing local auxiliary file: registered with a null hash rather
    // than absent — added-after-preview and existing-before-preview must
    // be distinguishable in the evidence.
    expect(byPath.has(fx.files.localAgent)).toBe(true);
    expect(byPath.get(fx.files.localAgent)).toBeNull();
    // The host config registers alike, with the same path-key shape.
    expect(typeof byPath.get(fx.files.projectConfig)).toBe("string");
  } finally {
    await fx.cleanup();
  }
});

test("readSet's auxiliary file paths equal each scope's file name exactly, never guessed or relative", async () => {
  // Ownership verification: entry paths must equal the fixture's absolute
  // paths character by character — the recheck loop re-reads files by
  // item.path, and any spelling or relativization drift would read the
  // wrong file or nothing at all.
  const fx = await fixture("skctl-readset-paths-");
  try {
    await seedInstalled(fx);
    await writeFile(fx.files.projectAgent, '{ "collections": {} }\n');
    const identity = await run(captureIdentity(fx), fx.core);
    const agentEntries = identity.readSet.filter((entry) =>
      [fx.files.projectAgent, fx.files.localAgent, fx.files.globalAgent].includes(entry.path),
    );
    // All three scopes' auxiliary files, none missing, paths exact.
    expect(agentEntries.map((entry) => entry.path).sort()).toEqual(
      [fx.files.globalAgent, fx.files.localAgent, fx.files.projectAgent].sort(),
    );
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Clean-review commit success path: recheck and publish really reached,
//    both files landing in one transaction
// ---------------------------------------------------------------------------

test("a use set carrying review evidence commits successfully with no changes, declaration and settings landing in one transaction", async () => {
  // A recheck crashing on undefined paths or false-positive conflicts on
  // unchanged inputs would make success impossible — success proves the
  // recheck at least executes correctly on real-path entries. Limit,
  // honestly: if the recheck silently skipped malformed entries, success
  // could happen too; cases 1/2's shape proof excludes that, this case
  // does not.
  const fx = await fixture("skctl-review-clean-commit-");
  try {
    await seedInstalled(fx);
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {} }, "use": [] }\n',
    );
    await writeFile(fx.files.projectAgent, '{ "collections": {} }\n');
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
    // Zero changes between preview and commit: the baseline case the
    // review recheck must let through.
    const result = await run(
      api.setUse({
        level: "project",
        collections: ["team"],
        reviewedImpact: preview.value,
      }),
      fx.core,
    );
    expect(result.value.use.after).toEqual(["team"]);
    const config = JSON.parse(await readFile(fx.files.projectConfig, "utf8")) as {
      use?: string[];
    };
    expect(config.use).toEqual(["team"]);
    // The auxiliary file's bytes untouched by the commit: it is not this
    // write's target.
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe('{ "collections": {} }\n');
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4/5. Modifying or adding an auxiliary file before commit is refused;
//      attribution limits stated honestly
// ---------------------------------------------------------------------------

test("a use set carrying review evidence is refused when an existing auxiliary file is modified before commit, bytes unchanged", async () => {
  // The refusal is the requirement itself. Attribution limit, honestly:
  // sameReview's baseline comparison covers the same inputs and runs
  // first, so this case cannot prove the refusal comes from the readset
  // recheck rather than the baseline comparison; the recheck-correctness
  // evidence is carried by cases 1/2 (shape) and 3 (reach).
  const fx = await fixture("skctl-modify-reject-");
  try {
    await seedInstalled(fx);
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {} }, "use": [] }\n',
    );
    const original = '{ "collections": {} }\n';
    await writeFile(fx.files.projectAgent, original);
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
    const modified = '{ "collections": { "team": { "disclose": "body" } } }\n';
    await writeFile(fx.files.projectAgent, modified);
    const exit = await runExit(
      api.setUse({
        level: "project",
        collections: ["team"],
        reviewedImpact: preview.value,
      }),
      fx.core,
    );
    expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe(modified);
    const config = JSON.parse(await readFile(fx.files.projectConfig, "utf8")) as {
      use?: string[];
    };
    expect(config.use).toEqual([]);
  } finally {
    await fx.cleanup();
  }
});

test("a use set carrying review evidence is refused when an auxiliary file missing at preview is added before commit, bytes unchanged", async () => {
  // Missing-then-added is the key scenario the readSet null-hash entries
  // carry: the evidence must distinguish "absent at preview" from
  // "present before preview". Attribution limits as in the previous case.
  const fx = await fixture("skctl-add-reject-");
  try {
    await seedInstalled(fx);
    await writeFile(
      fx.files.projectConfig,
      '{ "sources": { "team": { "kind": "local", "path": "./skills", "root": "" } }, "collections": { "team": {} }, "use": [] }\n',
    );
    const preview = await run(
      api.previewCollectionUse({ level: "project", collections: ["team"] }),
      fx.core,
    );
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
    const config = JSON.parse(await readFile(fx.files.projectConfig, "utf8")) as {
      use?: string[];
    };
    expect(config.use).toEqual([]);
  } finally {
    await fx.cleanup();
  }
});
