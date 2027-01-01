/**
 * Integration tests for the candidate-capture seam: real unified
 * address → minimal BodyCandidate capture.
 *
 * Contract: input is a bare collection id or ":alias" only. The capture is
 * not an authorization operation — no config write, no state write, no
 * ledger; it never expands description entries and never decides approval.
 *
 * body composition:
 * - skill: exact bytes of SKILL.md read under the protected snapshot;
 * - collection: its own instructions, one description line per valid direct
 *   member, and each reference entry — no member bodies, no recursion.
 * Both are deterministic text, byte-stable under one capture — approve
 * binds exactly this.
 */
import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, run, runExit } from "../effect-kit";
import { Effect } from "effect";
import { StateCoordinator } from "../../src/storage/state";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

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

/** Recursively reads every file's relative path and content for write-side-effect comparison. */
async function snapshotTree(directory: string, prefix = ""): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    const key = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [inner, content] of await snapshotTree(path, key)) out.set(inner, content);
    } else if (entry.isFile()) {
      out.set(key, await readFile(path, "utf8").catch(() => "<binary-or-unreadable>"));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Standalone skill candidate: full body, real target and field provenance
// ---------------------------------------------------------------------------

test("a standalone skill candidate carries exact SKILL.md bytes and the real installation target", async () => {
  // Assertion dimensions: kind/address/disclose, body byte-equal to the
  // on-disk original, target is the registered exact {source, path}, and
  // requestedBy points at the auxiliary file that wrote the setting.
  const fx = await fixture("skctl-cand-skill-");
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
    const candidate = await run(api.captureBodyCandidate(":review"), fx.core);
    expect(candidate.kind).toBe("skill");
    expect(candidate.address).toBe(":review");
    expect(candidate.disclose).toBe("body");
    const original = await readFile(join(fx.project, "skills", "review", "SKILL.md"), "utf8");
    expect(candidate.body).toBe(original);
    expect(candidate.body).toContain(REVIEW_MARKER);
    if (candidate.kind !== "skill") throw new Error("unreachable");
    expect(candidate.target.item).toMatchObject({ source: "team", path: "review" });
    expect(candidate.requestedBy.file).toBe(fx.files.projectAgent);
    expect(candidate.declarations.length).toBeGreaterThan(0);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Collection candidate: only the current object's content — no member bodies, no recursion
// ---------------------------------------------------------------------------

test("a collection candidate contains only instructions, member descriptions and reference entries", async () => {
  // Isolation assertions are the behavioral core:
  // - instruction markers must be in the body;
  // - MEMBER_MARKER never appears — members contribute description lines only;
  // - SPECIALIST_MARKER never appears — no recursion;
  // - reference entries themselves (target id and description) must appear.
  const fx = await fixture("skctl-cand-collection-");
  try {
    await seed(fx);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    const candidate = await run(api.captureBodyCandidate("engineering"), fx.core);
    expect(candidate.kind).toBe("collection");
    expect(candidate.address).toBe("engineering");
    expect(candidate.disclose).toBe("body");
    expect(candidate.body).toContain(INSTRUCTIONS_MARKER);
    expect(candidate.body).not.toContain(MEMBER_MARKER);
    expect(candidate.body).not.toContain(SPECIALIST_MARKER);
    expect(candidate.body).toContain("specialty");
    expect(candidate.body).toContain("Specialists");
    // Member description lines: selector and installed description recognizable.
    expect(candidate.body).toContain("engineering:member");
    expect(candidate.body).toContain("Member skill");
    if (candidate.kind !== "collection") throw new Error("unreachable");
    expect(candidate.collection.id).toBe("engineering");
    expect(candidate.targets.length).toBe(candidate.collection.members.length);
    expect(candidate.requestedBy.file).toBe(fx.files.projectAgent);
  } finally {
    await fx.cleanup();
  }
});

test("collection candidate determinism: repeated capture of an unchanged workspace is byte-stable", async () => {
  // approve binds the body bytes; two captures of one unchanged workspace
  // must be byte-identical or confirm's re-capture check could never pass.
  // Only stability is locked, never format.
  const fx = await fixture("skctl-cand-deterministic-");
  try {
    await seed(fx);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    const first = await run(api.captureBodyCandidate("engineering"), fx.core);
    const second = await run(api.captureBodyCandidate("engineering"), fx.core);
    expect(first.body).toBe(second.body);
    expect(first.body.length).toBeGreaterThan(0);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Refusal surface: invalid addresses, non-body entries, unhealthy targets — all typed failures
// ---------------------------------------------------------------------------

test("unregistered aliases and unused collections are refused as typed failures", async () => {
  // Never guess the target: any unresolvable address is a typed failure,
  // never a name-match fallback.
  const fx = await fixture("skctl-cand-reject-unknown-");
  try {
    await seed(fx);
    for (const address of [":internal", "specialty", "missing", ":missing", "engineering:member"]) {
      const exit = await runExit(api.captureBodyCandidate(address), fx.core);
      const code = failure(exit).code;
      expect(code).not.toBe("INTERNAL");
      expect(code).not.toBe("CANCELLED");
    }
  } finally {
    await fx.cleanup();
  }
});

test("entries without body disclosure construct no candidate", async () => {
  // description entries never enter capture: approving one for body
  // disclosure is itself an error and must fail at the seam.
  const fx = await fixture("skctl-cand-reject-description-");
  try {
    await seed(fx);
    await run(api.addUse({ level: "project", collection: "engineering" }), fx.core);
    await run(
      api.addSkillUse({ level: "project", address: { source: "team", path: "review" } }),
      fx.core,
    );
    for (const address of ["engineering", ":review"]) {
      const exit = await runExit(api.captureBodyCandidate(address), fx.core);
      expect(failure(exit).code).not.toBe("INTERNAL");
    }
    // Explicit description is refused identically.
    await writeJson(fx.files.projectAgent, {
      collections: { engineering: { disclose: "description" } },
    });
    const explicit = await runExit(api.captureBodyCandidate("engineering"), fx.core);
    expect(failure(explicit).code).not.toBe("INTERNAL");
  } finally {
    await fx.cleanup();
  }
});

test("a registered target that lost its healthy installation is refused as a typed failure", async () => {
  // Orphan semantics: registration bytes remain while the installation is
  // gone — the projection already dropped the entry, so the seam must not
  // construct a candidate from registration bytes alone.
  //
  // Orphan construction: controlled direct write to the private state —
  // remove the installation record while keeping registration bytes. This
  // is the exact state of "installation missing" as an external reality
  // (crash recovery, state corruption), not a bypass of business rules.
  const fx = await fixture("skctl-cand-reject-unhealthy-");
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
    const coordinator = new StateCoordinator(fx.state);
    const current = await Effect.runPromise(coordinator.read());
    await Effect.runPromise(
      coordinator.write(
        {
          configs: current.configs,
          installed: current.installed.filter(
            (item) => !(item.source === "team" && item.path === "review"),
          ),
        },
        current.generation,
      ),
    );
    // Registration bytes really survive — the subject is still the registered orphan.
    const registration = JSON.parse(await readFile(fx.files.projectAgent, "utf8")) as {
      skills?: Record<string, unknown>;
    };
    expect(registration.skills?.review).toBeDefined();
    const exit = await runExit(api.captureBodyCandidate(":review"), fx.core);
    expect(failure(exit).code).not.toBe("INTERNAL");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. No side effects: capture writes no config, no state, no ledger
// ---------------------------------------------------------------------------

test("capture itself writes no config, state or grant ledger", async () => {
  // The seam is read-only evidence construction; writes belong to
  // reviewBody's confirm. Byte-compare config files and the state tree
  // across the capture.
  const fx = await fixture("skctl-cand-no-write-");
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
    const before = {
      projectConfig: await readFile(fx.files.projectConfig, "utf8"),
      projectAgent: await readFile(fx.files.projectAgent, "utf8"),
      state: await snapshotTree(fx.state),
    };
    await run(api.captureBodyCandidate("engineering"), fx.core);
    await run(api.captureBodyCandidate(":review"), fx.core);
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(before.projectConfig);
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe(before.projectAgent);
    expect(await snapshotTree(fx.state)).toEqual(before.state);
    // The ledger is never created by capture.
    expect(
      await readFile(join(fx.state, "body-grants.json"), "utf8").catch(() => undefined),
    ).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Reference entry identifiability: entry name, target address and its own description
// ---------------------------------------------------------------------------

test("reference entries in a collection body carry entry name, target and their own description", async () => {
  // A reference entry must be identifiable as a direct reference: entry
  // name (the reference's own key), target collection id and the reference's
  // own description all visible. Entry name deliberately differs from the
  // target, so its appearance proves the name itself is rendered.
  const fx = await fixture("skctl-cand-reference-names-");
  try {
    await writeJson(fx.files.projectConfig, {
      sources: { team: { kind: "local", path: "./skills", root: "" } },
      collections: {
        daily: {
          instructions: `Daily workflow. ${INSTRUCTIONS_MARKER}`,
          members: { member: { source: "team", path: "member" } },
          references: {
            deep: { collection: "docs", description: "Read more" },
          },
        },
        docs: {
          members: { specialist: { source: "team", path: "specialist" } },
        },
      },
      agents: { opencode: "managed" },
    });
    await run(api.installSkills({ source: "team", paths: ["member", "specialist"] }), fx.core);
    await run(api.addUse({ level: "project", collection: "daily", disclose: "body" }), fx.core);
    const candidate = await run(api.captureBodyCandidate("daily"), fx.core);
    if (candidate.kind !== "collection") throw new Error("unreachable");
    // All three present: entry name, target address, own description.
    expect(candidate.body).toContain("deep");
    expect(candidate.body).toContain("docs");
    expect(candidate.body).toContain("Read more");
    // Reference-target bodies never appear — no recursion.
    expect(candidate.body).not.toContain(SPECIALIST_MARKER);
    expect(candidate.body).not.toContain(MEMBER_MARKER);
  } finally {
    await fx.cleanup();
  }
});

test("two different references to the same target keep both entries in the body", async () => {
  // Address-based dedup applies to search traversal, not to body entries:
  // the two references are separately named entries and both their names
  // and descriptions must be recognizable — never merged or deduplicated.
  const fx = await fixture("skctl-cand-reference-duplicates-");
  try {
    await writeJson(fx.files.projectConfig, {
      sources: { team: { kind: "local", path: "./skills", root: "" } },
      collections: {
        engineering: {
          instructions: `Load only what the task needs. ${INSTRUCTIONS_MARKER}`,
          members: { member: { source: "team", path: "member" } },
          references: {
            alpha: { collection: "specialty", description: "Specialists" },
            beta: { collection: "specialty", description: "Specialists again" },
          },
        },
        specialty: {
          members: { specialist: { source: "team", path: "specialist" } },
        },
      },
      agents: { opencode: "managed" },
    });
    await run(api.installSkills({ source: "team", paths: ["member", "specialist"] }), fx.core);
    await run(
      api.addUse({ level: "project", collection: "engineering", disclose: "body" }),
      fx.core,
    );
    const candidate = await run(api.captureBodyCandidate("engineering"), fx.core);
    if (candidate.kind !== "collection") throw new Error("unreachable");
    // The two entry names and descriptions share no substrings: separate
    // appearance proves both references survive.
    expect(candidate.body).toContain("alpha");
    expect(candidate.body).toContain("beta");
    expect(candidate.body).toContain("Specialists again");
    expect(candidate.body).toContain("Specialists");
    // Both entries point at specialty: the target id must appear at least twice.
    const occurrences = candidate.body.split("specialty").length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);
    expect(candidate.body).not.toContain(SPECIALIST_MARKER);
  } finally {
    await fx.cleanup();
  }
});
