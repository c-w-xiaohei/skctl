/**
 * Integration tests: catalog, search and address resolution sharing the
 * effective result.
 *
 * Coverage (only existing public entry points browseCatalog, searchSkills,
 * loadSkill, readResource, listResources, addSkillUse, installSkills,
 * getWorkspace):
 * - catalog and search include effective standalone Skills (the
 *   effective.useEntries.skills projection);
 * - unified reading of `<collection>:<entry>` and `:alias` addresses;
 * - undisclosed same-source siblings invisible in read, list and search;
 * - `--recursive` semantics deduplicating cycles and diamonds;
 * - resource path traversal and unsafe links validated against real
 *   installs on standalone addresses.
 *
 * The bare-Collection-ID resolution dimension (read returning browse
 * content) is Agent CLI command-layer behavior, covered by
 * packages/skctl/test/integration/agent-read-search.test.ts.
 */
import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, run, runExit } from "../effect-kit";
import { Effect, Exit } from "effect";
import { setConfigReadHookForTest } from "../../src/config/document";
import { StateCoordinator } from "../../src/storage/state";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

const memberText = "---\nname: member\ndescription: Member skill\n---\n# Member\n";
const reviewText = "---\nname: review\ndescription: Review skill\n---\n# Review\n";
const specialistText = "---\nname: specialist\ndescription: Specialist skill\n---\n";
const internalText = "---\nname: internal\ndescription: Internal skill\n---\n";
const checklistText = "Check only authorized changes.\n";

async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const state = join(root, "state");
  const globalHome = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(globalHome, { recursive: true });
  const texts: Record<string, string> = {
    member: memberText,
    review: reviewText,
    specialist: specialistText,
    internal: internalText,
  };
  for (const [name, text] of Object.entries(texts)) {
    const directory = join(project, "skills", name);
    await mkdir(join(directory, "references"), { recursive: true });
    await writeFile(join(directory, "SKILL.md"), text);
    await writeFile(join(directory, "references", "checklist.md"), checklistText);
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
 * The same topology as packages/skctl/test/integration/agent-read-search.test.ts:
 * engineering is the root collection, pointing at specialty through two
 * References (a diamond); specialty references engineering back (a cycle);
 * hidden is not in use; review registers only as a standalone Skill, and
 * internal has no disclosure entry at all.
 */
async function seed(fx: Awaited<ReturnType<typeof fixture>>) {
  await writeJson(fx.files.projectConfig, {
    sources: { team: { kind: "local", path: "./skills", root: "" } },
    collections: {
      engineering: {
        description: "Engineering entry points",
        instructions: "Load only what the task needs.",
        members: { member: { source: "team", path: "member" } },
        references: {
          spec: { collection: "specialty", description: "Specialists" },
          specAgain: { collection: "specialty", description: "Specialists again" },
        },
      },
      specialty: {
        instructions: "Check the specialist evidence.",
        members: {
          member: { source: "team", path: "member" },
          specialist: { source: "team", path: "specialist" },
        },
        references: { back: { collection: "engineering", description: "Back to engineering" } },
      },
      hidden: { members: { internal: { source: "team", path: "internal" } } },
    },
    use: ["engineering"],
    agents: { opencode: "managed" },
  });
  await run(
    api.installSkills({ source: "team", paths: ["member", "review", "specialist", "internal"] }),
    fx.core,
  );
  await run(
    api.addSkillUse({ level: "project", address: { source: "team", path: "review" } }),
    fx.core,
  );
}

/** Builds a search request with the optional recursive traversal flag. */
function searchRequest(input: {
  query: string;
  collection?: string;
  recursive?: boolean;
}): api.SearchSkillsRequest {
  return input as api.SearchSkillsRequest;
}

// ---------------------------------------------------------------------------
// 1. Catalog sharing the effective result: standalone Skills enter browse
// ---------------------------------------------------------------------------

test("the root catalog lists effective standalone Skills with :alias selectors", async () => {
  const fx = await fixture("skctl-share-browse-root-");
  try {
    await seed(fx);
    const result = await run(api.browseCatalog({}), fx.core);
    expect(result.value.status).toBe("available");
    if (result.value.status !== "available") throw new Error("unreachable");
    const skills = result.value.items.filter((item) => item.kind === "skill");
    expect(skills).toContainEqual(expect.objectContaining({ selector: ":review", name: "review" }));
  } finally {
    await fx.cleanup();
  }
});

test("the catalog works with only standalone Skills and no root collections", async () => {
  // Acceptance wording: the catalog works with only standalone Skills.
  const fx = await fixture("skctl-share-browse-standalone-only-");
  try {
    await writeJson(fx.files.projectConfig, {
      sources: { team: { kind: "local", path: "./skills", root: "" } },
      agents: { opencode: "managed" },
    });
    await run(api.installSkills({ source: "team", paths: ["review"] }), fx.core);
    await run(
      api.addSkillUse({ level: "project", address: { source: "team", path: "review" } }),
      fx.core,
    );
    const result = await run(api.browseCatalog({}), fx.core);
    expect(result.value.status).toBe("available");
    if (result.value.status !== "available") throw new Error("unreachable");
    expect(result.value.items).toContainEqual(
      expect.objectContaining({ kind: "skill", selector: ":review" }),
    );
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Search sharing the effective result
// ---------------------------------------------------------------------------

test("default search covers root collection members and standalone Skills", async () => {
  const fx = await fixture("skctl-share-search-standalone-");
  try {
    await seed(fx);
    const result = await run(api.searchSkills({ query: "review" }), fx.core);
    expect(result.value.results).toEqual([
      { selector: ":review", name: "review", description: "Review skill" },
    ]);
  } finally {
    await fx.cleanup();
  }
});

test("search does not traverse References (non-recursive default)", async () => {
  // Compatibility baseline guard: specialty is a Reference target, so a
  // non-recursive search must never surface its members.
  const fx = await fixture("skctl-share-search-nonrecursive-");
  try {
    await seed(fx);
    const result = await run(api.searchSkills({ query: "specialist" }), fx.core);
    expect(result.value.results).toEqual([]);
    const member = await run(api.searchSkills({ query: "member" }), fx.core);
    expect(member.value.results.length).toBeGreaterThan(0);
  } finally {
    await fx.cleanup();
  }
});

test("recursive search reaches along References once, deduplicating diamonds and cycles by address", async () => {
  // Topology: engineering → specialty through two References (a diamond),
  // specialty → engineering closes a cycle. Contract: the same address
  // appears once; different legal addresses of the same install
  // (engineering:member and specialty:member) are both kept.
  const fx = await fixture("skctl-share-search-recursive-");
  try {
    await seed(fx);
    const recursive = await run(
      api.searchSkills(searchRequest({ query: "specialist", recursive: true })),
      fx.core,
    );
    expect(recursive.value.results).toEqual([
      { selector: "specialty:specialist", name: "specialist", description: "Specialist skill" },
    ]);
    const scoped = await run(
      api.searchSkills(
        searchRequest({ query: "specialist", collection: "engineering", recursive: true }),
      ),
      fx.core,
    );
    expect(scoped.value.results).toEqual([
      { selector: "specialty:specialist", name: "specialist", description: "Specialist skill" },
    ]);
    const both = await run(
      api.searchSkills(searchRequest({ query: "member", recursive: true })),
      fx.core,
    );
    expect(both.value.results.map((entry) => entry.selector).sort()).toEqual([
      "engineering:member",
      "specialty:member",
    ]);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Unified address reading: <collection>:<entry> and :alias
// ---------------------------------------------------------------------------

test("reading a member address yields bytes identical to a batch load", async () => {
  // Compatibility baseline guard: engineering:member is an existing legal selector.
  const fx = await fixture("skctl-share-read-member-");
  try {
    await seed(fx);
    const loaded = await run(api.loadSkill({ selector: "engineering:member" }), fx.core);
    expect(loaded.text).toBe(memberText);
  } finally {
    await fx.cleanup();
  }
});

test("a standalone Skill reads its body through the :alias address", async () => {
  // The standalone address resolves through the registered entry rather
  // than a collection split — ":review" has no collection segment at all.
  const fx = await fixture("skctl-share-read-alias-");
  try {
    await seed(fx);
    const loaded = await run(api.loadSkill({ selector: ":review" }), fx.core);
    expect(loaded.text).toBe(reviewText);
  } finally {
    await fx.cleanup();
  }
});

test("resource reads on standalone and member addresses are isomorphic", async () => {
  const fx = await fixture("skctl-share-read-alias-resource-");
  try {
    await seed(fx);
    for (const selector of ["engineering:member", ":review"]) {
      const resource = await run(
        api.readResource({ selector, path: "references/checklist.md" }),
        fx.core,
      );
      expect(resource.text).toBe(checklistText);
    }
  } finally {
    await fx.cleanup();
  }
});

test("resource listing on standalone and member addresses is isomorphic", async () => {
  const fx = await fixture("skctl-share-ls-alias-");
  try {
    await seed(fx);
    const entries = await run(
      api.listResources({
        selector: ":review",
        all: false,
        recursive: false,
        offset: 0,
        limit: 50,
      }),
      fx.core,
    );
    expect(entries.entries).toContainEqual({ path: "references", kind: "directory" });
    const nested = await run(
      api.listResources({
        selector: ":review",
        directory: "references",
        all: false,
        recursive: false,
        offset: 0,
        limit: 50,
      }),
      fx.core,
    );
    expect(nested.entries).toEqual([{ path: "references/checklist.md", kind: "file" }]);
  } finally {
    await fx.cleanup();
  }
});

test("addresses given by search and browse read directly", async () => {
  // Acceptance wording: addresses given by search and browse can be passed
  // directly to read.
  const fx = await fixture("skctl-share-search-then-read-");
  try {
    await seed(fx);
    const found = await run(api.searchSkills({ query: "review" }), fx.core);
    expect(found.value.results.length).toBeGreaterThan(0);
    for (const entry of found.value.results) {
      const loaded = await run(api.loadSkill({ selector: entry.selector }), fx.core);
      expect(loaded.text.length).toBeGreaterThan(0);
    }
    const standalone = found.value.results.find((entry) => entry.selector === ":review");
    expect(standalone).toBeDefined();
    const loaded = await run(api.loadSkill({ selector: ":review" }), fx.core);
    expect(loaded.text).toBe(reviewText);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Invisibility of undisclosed members (safety coverage)
// ---------------------------------------------------------------------------

test("undisclosed same-source siblings are unreachable in reads and listings", async () => {
  // internal shares the source and directory tree with review, but is
  // neither registered standalone nor in any effective collection.
  // Contract: no address form may reach it. The assertions stay on the
  // refusal side so an implementation that let aliases through by
  // same-source guessing could never silently pass.
  const fx = await fixture("skctl-share-sibling-invisible-");
  try {
    await seed(fx);
    for (const selector of [":internal", "hidden:internal", "team:internal"]) {
      const exit = await runExit(api.loadSkill({ selector }), fx.core);
      expect(failure(exit).code).not.toBe("INTERNAL");
      const ls = await runExit(
        api.listResources({ selector, all: false, recursive: false, offset: 0, limit: 50 }),
        fx.core,
      );
      expect(failure(ls).code).not.toBe("INTERNAL");
    }
  } finally {
    await fx.cleanup();
  }
});

test("undisclosed members never appear in recursive search either", async () => {
  // Safety dual: even when recursion traverses the whole effective graph,
  // internal has no disclosure entry and must not become visible by
  // association with the discovered same-source specialist. The control is
  // required for discrimination: review must appear in the same recursive
  // search, or the empty assertion proves nothing.
  const fx = await fixture("skctl-share-search-sibling-invisible-");
  try {
    await seed(fx);
    const result = await run(
      api.searchSkills(searchRequest({ query: "internal", recursive: true })),
      fx.core,
    );
    expect(result.value.results).toEqual([]);
    const control = await run(
      api.searchSkills(searchRequest({ query: "review", recursive: true })),
      fx.core,
    );
    expect(control.value.results.length).toBeGreaterThan(0);
  } finally {
    await fx.cleanup();
  }
});

test("members of unselected collections are invisible in every content operation", async () => {
  // Acceptance wording: unselected sibling members are invisible in search
  // and every content operation. specialty:member is a legal install and
  // specialty is reachable through References — but under the non-recursive
  // default it is not part of the search surface; whether the read side
  // exposes specialty is Reference semantics, so only the search surface
  // is locked here.
  const fx = await fixture("skctl-share-unselected-member-");
  try {
    await seed(fx);
    const result = await run(api.searchSkills({ query: "specialist" }), fx.core);
    expect(result.value.results).toEqual([]);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Safe paths and real install validation
// ---------------------------------------------------------------------------

test("standalone-address resource paths refuse traversal and absolute paths", async () => {
  // Safety coverage: with alias resolution in place, readResource's path
  // validation must be identical to member addresses. The positive read is
  // asserted first; on the refusal side INVALID_ARGUMENT is excluded
  // because it can only come from selector parsing (path problems are
  // INVALID_RESOURCE_PATH/UNSUPPORTED_ENTRY), so the refusal can never go
  // falsely green on "Invalid Skill Selector".
  const fx = await fixture("skctl-share-alias-path-safety-");
  try {
    await seed(fx);
    const positive = await run(
      api.readResource({ selector: ":review", path: "references/checklist.md" }),
      fx.core,
    );
    expect(positive.text).toBe(checklistText);
    for (const selector of ["engineering:member", ":review"])
      for (const path of ["../SKILL.md", "../../escape", "/etc/passwd", "references/../../x"]) {
        const exit = await runExit(api.readResource({ selector, path }), fx.core);
        const code = failure(exit).code;
        expect(code).not.toBe("INTERNAL");
        expect(code).not.toBe("INVALID_ARGUMENT");
      }
  } finally {
    await fx.cleanup();
  }
});

test("standalone-address install health: drifted or missing registrations must not read", async () => {
  // Contract: use add validates the single installed target before
  // writing; the read side likewise honors the real installation. When the
  // registration bytes survive but the install is unhealthy, :review must
  // refuse rather than guess a directory by name.
  //
  // Unhealthy states are built by controlled direct writes to the real
  // private state (the StateCoordinator read/write precedent of
  // operation-impact.test.ts installRemoteReview), in two scenarios:
  //   1. missing — review's install record removed, registration bytes
  //      preserved (in the real world crash recovery, state corruption or
  //      legacy behavior produces this state, unrelated to uninstall);
  //   2. drift — the record remains but its bindingDigest disagrees with
  //      the binding (ownership drift).
  // In both scenarios the registration bytes really survive, and the
  // assertion subject is always the registered unhealthy target.
  // INVALID_ARGUMENT is excluded because it can only come from selector
  // parsing: a real health failure is SKILL_NOT_FOUND/CONFIG_CONFLICT.
  const fx = await fixture("skctl-share-alias-health-");
  try {
    await seed(fx);
    // Positive first: with a healthy install :review reads.
    const positive = await run(api.loadSkill({ selector: ":review" }), fx.core);
    expect(positive.text).toBe(reviewText);
    // Controlled direct write to the real private state (StateCoordinator
    // read/write precedent). The original records are captured first so
    // scenario 2 can restore them — the scenarios are independent, each
    // starting from a complete install.
    const coordinator = new StateCoordinator(fx.state);
    const original = await Effect.runPromise(coordinator.read());
    const rewrite = (mutate: (installed: typeof original.installed) => typeof original.installed) =>
      Effect.gen(function* () {
        const current = yield* coordinator.read();
        yield* coordinator.write(
          { configs: current.configs, installed: mutate(current.installed) },
          current.generation,
        );
      });
    // Scenario 1: missing — the install record is gone, the registration bytes survive.
    await Effect.runPromise(
      rewrite((installed) =>
        installed.filter((item) => !(item.source === "team" && item.path === "review")),
      ),
    );
    const registration = JSON.parse(await readFile(fx.files.projectAgent, "utf8")) as {
      skills?: Record<string, unknown>;
    };
    expect(registration.skills?.review).toBeDefined();
    const missing = await runExit(api.loadSkill({ selector: ":review" }), fx.core);
    const missingCode = failure(missing).code;
    expect(missingCode).not.toBe("INTERNAL");
    expect(missingCode).not.toBe("INVALID_ARGUMENT");
    // Scenario 2: drift — restore the original records, then tamper the
    // ownership digest (a bindingDigest disagreeing with the binding is
    // drift); the registration bytes likewise survive.
    await Effect.runPromise(rewrite(() => original.installed));
    await Effect.runPromise(
      rewrite((installed) =>
        installed.map((item) =>
          item.source === "team" && item.path === "review"
            ? { ...item, bindingDigest: "0".repeat(64) }
            : item,
        ),
      ),
    );
    const drifted = await runExit(api.loadSkill({ selector: ":review" }), fx.core);
    const driftedCode = failure(drifted).code;
    expect(driftedCode).not.toBe("INTERNAL");
    expect(driftedCode).not.toBe("INVALID_ARGUMENT");
  } finally {
    await fx.cleanup();
  }
});

test("symlinked resources on member addresses refuse isomorphically to standalone addresses", async () => {
  // Safety coverage: when references/evil is a symlink pointing outside
  // the skill root, both address forms must refuse (UnsupportedEntry
  // family) and no byte may be read. The positive read comes first;
  // INVALID_ARGUMENT is excluded on the refusal side.
  const fx = await fixture("skctl-share-alias-symlink-");
  try {
    await seed(fx);
    await writeFile(join(fx.project, "outside.txt"), "secret\n");
    for (const name of ["member", "review"])
      await symlink(
        join(fx.project, "outside.txt"),
        join(fx.project, "skills", name, "references", "evil.md"),
      );
    const positive = await run(
      api.readResource({ selector: ":review", path: "references/checklist.md" }),
      fx.core,
    );
    expect(positive.text).toBe(checklistText);
    for (const selector of ["engineering:member", ":review"]) {
      const exit = await runExit(
        api.readResource({ selector, path: "references/evil.md" }),
        fx.core,
      );
      const code = failure(exit).code;
      expect(code).not.toBe("INTERNAL");
      expect(code).not.toBe("INVALID_ARGUMENT");
    }
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. The effective projection is the single source of truth for catalog and search
// ---------------------------------------------------------------------------

test("standalone Skill registrations' disclose/description and effectiveness enter the projection first", async () => {
  // Catalog and search consume exactly this projection; this case locks
  // the projection itself as the source of truth for the cases that follow.
  const fx = await fixture("skctl-share-projection-source-");
  try {
    await seed(fx);
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    if (workspace.effective.status !== "complete") throw new Error("workspace incomplete");
    const entry = workspace.effective.useEntries.skills.find((item) => item.alias === "review");
    expect(entry).toBeDefined();
    expect(entry?.target).toEqual({ source: "team", path: "review" });
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Entry descriptions: merged settings override the current entry's
//    description, never rewriting the original declaration
// ---------------------------------------------------------------------------

test("root catalog Collection items show the merged entry description", async () => {
  // The settings description overrides the current entry's description
  // (the merged result in effective.useEntries.collections), not the
  // original Collection declaration. engineering's declaration carries
  // "Engineering entry points"; the settings write a project description —
  // the root catalog item must show the latter.
  const fx = await fixture("skctl-share-entry-description-");
  try {
    await seed(fx);
    await writeJson(fx.files.projectAgent, {
      collections: { engineering: { description: "项目介绍" } },
    });
    const result = await run(api.browseCatalog({}), fx.core);
    if (result.value.status !== "available") throw new Error("unavailable");
    const root = result.value.items.find(
      (item) => item.kind === "collection" && item.id === "engineering",
    );
    expect(root).toMatchObject({ description: "项目介绍" });
  } finally {
    await fx.cleanup();
  }
});

test("an entry description override never rewrites the declaration or other reference descriptions", async () => {
  // The dual assertion: the Reference descriptions inside engineering
  // ("Specialists"/"Specialists again"/"Back to engineering") are part of
  // the declaration, while settings override only the entry item itself —
  // browsing engineering keeps the reference descriptions byte for byte;
  // and the merged projection value is distinguishable from the original
  // declaration value (read-back verifies the fixture took effect).
  const fx = await fixture("skctl-share-entry-description-scope-");
  try {
    await seed(fx);
    await writeJson(fx.files.projectAgent, {
      collections: { engineering: { description: "项目介绍" } },
    });
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    if (workspace.effective.status !== "complete") throw new Error("workspace incomplete");
    const merged = workspace.effective.useEntries.collections.find(
      (item) => item.id === "engineering",
    );
    expect(merged?.description).toBe("项目介绍");
    const inside = await run(api.browseCatalog({ collection: "engineering" }), fx.core);
    if (inside.value.status !== "available") throw new Error("unavailable");
    const references = inside.value.items.filter((item) => item.kind === "collection");
    expect(references).toContainEqual(
      expect.objectContaining({ id: "specialty", description: "Specialists" }),
    );
    expect(references).toContainEqual(
      expect.objectContaining({ id: "specialty", description: "Specialists again" }),
    );
    // The root item itself must be the merged description, not the declaration text.
    const root = await run(api.browseCatalog({}), fx.core);
    if (root.value.status !== "available") throw new Error("unavailable");
    const item = root.value.items.find(
      (entry) => entry.kind === "collection" && entry.id === "engineering",
    );
    expect(item).toMatchObject({ description: "项目介绍" });
    expect((item as { description?: string }).description).not.toBe("Engineering entry points");
  } finally {
    await fx.cleanup();
  }
});

test("an explicit empty-string description is an explicit field value, never falling back to the declaration", async () => {
  // collectionDisclosureSettingsSchema's description is
  // Schema.optionalKey(Schema.String) — an empty string is legal and an
  // explicit field value. An explicit value is the effective result and
  // must never be treated as "unset" falling back to the declaration text.
  const fx = await fixture("skctl-share-entry-empty-description-");
  try {
    await seed(fx);
    await writeJson(fx.files.projectAgent, {
      collections: { engineering: { description: "" } },
    });
    // Projection read-back: the merged result must be the explicit empty
    // string, not the declaration text.
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    if (workspace.effective.status !== "complete") throw new Error("workspace incomplete");
    const merged = workspace.effective.useEntries.collections.find(
      (item) => item.id === "engineering",
    );
    expect(merged?.description).toBe("");
    const result = await run(api.browseCatalog({}), fx.core);
    if (result.value.status !== "available") throw new Error("unavailable");
    const item = result.value.items.find(
      (entry) => entry.kind === "collection" && entry.id === "engineering",
    );
    expect(item).toBeDefined();
    // The explicit empty string is the effective description: at minimum
    // it must never fall back to the declaration text.
    expect((item as { description?: string } | undefined)?.description).not.toBe(
      "Engineering entry points",
    );
  } finally {
    await fx.cleanup();
  }
});

test("standalone Skill entry descriptions take effect consistently in search and browse", async () => {
  // Control case: a standalone Skill registered through addSkillUse with a
  // custom description must show it — in search and in the root catalog —
  // rather than the SKILL.md text ("Review skill"). This case is a
  // behavior lock: a future implementation regressing to metadata or the
  // declaration text turns red.
  const fx = await fixture("skctl-share-standalone-description-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        description: "本项目的评审入口",
      }),
      fx.core,
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    if (workspace.effective.status !== "complete") throw new Error("workspace incomplete");
    const entry = workspace.effective.useEntries.skills.find((item) => item.alias === "review");
    expect(entry?.description).toBe("本项目的评审入口");
    const searched = await run(api.searchSkills({ query: "review" }), fx.core);
    const hit = searched.value.results.find((item) => item.selector === ":review");
    expect(hit).toBeDefined();
    expect(hit?.description).toBe("本项目的评审入口");
    const browsed = await run(api.browseCatalog({}), fx.core);
    if (browsed.value.status !== "available") throw new Error("unavailable");
    const item = browsed.value.items.find(
      (entry) => entry.kind === "skill" && entry.selector === ":review",
    );
    expect(item).toBeDefined();
    expect((item as { description?: string } | undefined)?.description).toBe("本项目的评审入口");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Unified addresses across download/run and all-operation invisibility
// ---------------------------------------------------------------------------

test("download on a standalone address publishes bytes identical to a member address", async () => {
  // The member address positive comes first (baseline guard), then :review.
  // The output directory is test-created and empty; published bytes are
  // compared byte for byte against the resource text.
  const fx = await fixture("skctl-share-alias-download-");
  try {
    await seed(fx);
    const out = join(fx.project, "out");
    await mkdir(out, { recursive: true });
    for (const selector of ["engineering:member", ":review"]) {
      const output = join(out, `${selector.replace(":", "_")}.md`);
      const result = await run(
        api.downloadResource({
          selector,
          path: "references/checklist.md",
          output,
          force: false,
        }),
        fx.core,
      );
      expect(result.bytesWritten).toBe(checklistText.length);
      expect(await readFile(output, "utf8")).toBe(checklistText);
    }
  } finally {
    await fx.cleanup();
  }
});

test("run on a standalone address copies the run root, passes arguments and exit code through", async () => {
  // Harmless script: it only writes the received argv tail into a
  // test-created path, touching no system resource. The member address
  // positive comes first (baseline guard).
  const fx = await fixture("skctl-share-alias-run-");
  try {
    await seed(fx);
    const marker = join(fx.project, "run-marker.json");
    const script = `await Bun.write(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(-2)))`;
    for (const selector of ["engineering:member", ":review"]) {
      const result = await run(
        api.runSkill({
          selector,
          argv: [process.execPath, "--eval", script, "one two", "$(not-a-shell)"],
        }),
        fx.core,
      );
      expect(result.exitCode).toBe(0);
      expect(result.cancelled).toBe(false);
    }
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual(["one two", "$(not-a-shell)"]);
    // Exit code pass-through: a harmless immediately-exiting script.
    const exiting = await run(
      api.runSkill({ selector: ":review", argv: [process.execPath, "--eval", "process.exit(3)"] }),
      fx.core,
    );
    expect(exiting.exitCode).toBe(3);
  } finally {
    await fx.cleanup();
  }
});

test("unregistered and undisclosed addresses refuse list/read/download/run with no side effects", async () => {
  // Anti-false-green structure: before every refusal assertion, the same
  // operation is proven to succeed on the authorized :review — a refusal
  // can never go falsely green on "the operation itself being unusable".
  // "No script execution" is evidenced by the absence of marker files and
  // download outputs.
  const fx = await fixture("skctl-share-all-ops-invisible-");
  try {
    await seed(fx);
    // Positive control: all four operations succeed on the authorized target.
    expect((await run(api.loadSkill({ selector: ":review" }), fx.core)).text).toBe(reviewText);
    const control = await run(
      api.readResource({ selector: ":review", path: "references/checklist.md" }),
      fx.core,
    );
    expect(control.text).toBe(checklistText);
    const outDir = join(fx.project, "out");
    await mkdir(outDir, { recursive: true });
    const controlOutput = join(outDir, "control.md");
    await run(
      api.downloadResource({
        selector: ":review",
        path: "references/checklist.md",
        output: controlOutput,
        force: false,
      }),
      fx.core,
    );
    expect(await readFile(controlOutput, "utf8")).toBe(checklistText);
    const controlMarker = join(fx.project, "control-marker.json");
    const controlRun = await run(
      api.runSkill({
        selector: ":review",
        argv: [
          process.execPath,
          "--eval",
          `await Bun.write(${JSON.stringify(controlMarker)}, "1")`,
        ],
      }),
      fx.core,
    );
    expect(controlRun.exitCode).toBe(0);
    expect(await readFile(controlMarker, "utf8")).toBe("1");
    // The refusal side: :internal has no disclosure entry at all, and
    // hidden:internal's collection is not Use-selected — no address form
    // of the same install may reach either.
    for (const selector of [":internal", "hidden:internal"]) {
      const load = await runExit(api.loadSkill({ selector }), fx.core);
      expect(failure(load).code).not.toBe("INTERNAL");
      const listed = await runExit(
        api.listResources({ selector, all: false, recursive: false, offset: 0, limit: 50 }),
        fx.core,
      );
      expect(failure(listed).code).not.toBe("INTERNAL");
      const read = await runExit(
        api.readResource({ selector, path: "references/checklist.md" }),
        fx.core,
      );
      expect(failure(read).code).not.toBe("INTERNAL");
      const output = join(outDir, `rejected-${selector.replace(":", "_")}.md`);
      const download = await runExit(
        api.downloadResource({
          selector,
          path: "references/checklist.md",
          output,
          force: false,
        }),
        fx.core,
      );
      expect(failure(download).code).not.toBe("INTERNAL");
      expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
      const marker = join(fx.project, `rejected-${selector.replace(":", "_")}.json`);
      const ran = await runExit(
        api.runSkill({
          selector,
          argv: [process.execPath, "--eval", `await Bun.write(${JSON.stringify(marker)}, "1")`],
        }),
        fx.core,
      );
      expect(failure(ran).code).not.toBe("INTERNAL");
      expect(await readFile(marker, "utf8").catch(() => undefined)).toBeUndefined();
    }
  } finally {
    await fx.cleanup();
  }
});

test("collection-scoped search does not leak standalone Skills", async () => {
  // Design ruling locked in implementation: standalone entries belong to
  // the root-level exposure surface, so a collection-scoped search covers
  // only that collection and (when recursive) its Reference closure.
  // Standalone entries must appear in neither form.
  const fx = await fixture("skctl-share-scoped-search-standalone-");
  try {
    await seed(fx);
    const scoped = await run(
      api.searchSkills({ query: "review", collection: "engineering" }),
      fx.core,
    );
    expect(scoped.value.results).toEqual([]);
    const recursive = await run(
      api.searchSkills(
        searchRequest({ query: "review", collection: "engineering", recursive: true }),
      ),
      fx.core,
    );
    expect(recursive.value.results).toEqual([]);
    // Control: members of the same collection are visible in the scoped
    // search, proving the assertion discriminates.
    const member = await run(
      api.searchSkills({ query: "member", collection: "engineering" }),
      fx.core,
    );
    expect(member.value.results.length).toBeGreaterThan(0);
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9. One workspace snapshot: disclosure descriptions and bodies resolve from
//    the same capture — a mid-read mutation never produces a mixed catalog
// ---------------------------------------------------------------------------

test("browse resolves introductions and bodies against one workspace snapshot: a mutation between the outer capture and a body candidate's own capture yields a complete old world, a complete new world or a typed conflict — never a mixture", async () => {
  // The root catalog composes entry
  // introductions from the outer workspace capture, while every entry
  // requesting body disclosure needs its own evidence — facts that must
  // come from the same snapshot or the catalog concatenates two worlds.
  //
  // Why an introduction-only mutation can never exercise this: without a
  // body-requesting entry there is no candidate capture at all, so a
  // single-capture pipeline trivially "passes" — it proves nothing about
  // the introduction/body join. This test therefore drives a real
  // body-requesting standalone entry through the real approval chain.
  //
  // The two worlds, each internally consistent:
  //   W1 (pre-mutation): :review registered with disclose body and the
  //     description override "W1-INTRO-TEXT", the body approved through
  //     the real reviewBody/confirm chain.
  //   W2 (post-mutation): the same entry no longer requests body (disclose
  //     removed) and its introduction is "W2-INTRO-TEXT". The mutation is
  //     approval-consistent by construction: neither the disclose value
  //     nor an entry description enters the evidence digest for a skill
  //     entry (the use-effective-listing-race.test.ts precedent), so in
  //     W1 the grant honestly approves the body.
  //
  // Deterministic injection: every agent settings file is read exactly
  // once per workspace capture through agentDocumentText, and
  // setConfigReadHookForTest fires right after readDocumentBytes completes
  // and before decoding. The hook rewrites the project agent file to W2
  // the first time it is read — which is inside the outer capture — so
  // the outer capture provably consumes pure W1 (the hook fires only
  // after its bytes were read), while any independent later capture of
  // the same operation provably consumes pure W2. No read ordering
  // assumption is needed: the mutated file is the only file that changes,
  // and every other file is byte-identical across the two captures. The
  // write is idempotent, so repeated firing cannot distort either world.
  //
  // Honest-outcome contract: exactly three outcomes are legal —
  //   A. the complete W1 catalog: :review present with the W1 introduction
  //      and effective body, because the whole row is the pre-mutation
  //      world the grant honestly covers;
  //   B. the complete W2 catalog: every visible fact from the post-mutation
  //      world — the W2 introduction, no body expansion anywhere;
  //   C. a typed conflict failure — detected interference, no output at all.
  // Forbidden: any concatenation of the two worlds, in particular the W1
  // introduction beside a degraded disclosure verdict (unsafe/changed/
  // missing body) — that verdict can only come from the W2 world, and
  // presenting it as fact next to W1's introduction is exactly the
  // cross-snapshot mixture this requirement forbids. A silently degraded
  // "safe-looking" catalog is worse than an honest conflict.
  //
  // Zero-write discipline: browse is read-only; the only tolerated byte
  // changes are the mutation the test itself writes through the hook.
  const fx = await fixture("skctl-share-browse-body-race-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "review",
        disclose: "body",
        description: "W1-INTRO-TEXT",
      }),
      fx.core,
    );
    // Real approval through the capture/review/confirm chain, then a
    // controlled baseline: before any race the W1 catalog really shows
    // effective body beside the W1 introduction — the verdict is measured
    // against proof, never against hope.
    const review = await run(api.reviewBody(api.captureBodyCandidate(":review")), fx.core);
    await run(review.confirm, fx.core);
    const baseline = await run(api.browseCatalog({}), fx.core);
    if (baseline.value.status !== "available") throw new Error("unavailable");
    const baselineItem = baseline.value.items.find(
      (item) => item.kind === "skill" && item.selector === ":review",
    );
    expect((baselineItem as { description?: string } | undefined)?.description).toBe(
      "W1-INTRO-TEXT",
    );
    expect(
      (baselineItem as { disclosure?: { effective?: string; body?: string } } | undefined)
        ?.disclosure?.effective,
    ).toBe("body");
    expect(
      (baselineItem as { disclosure?: { effective?: string; body?: string } } | undefined)
        ?.disclosure?.body,
    ).toContain("# Review");

    const mutated = `${JSON.stringify({
      skills: {
        review: { source: "team", path: "review", description: "W2-INTRO-TEXT" },
      },
    })}\n`;
    const projectConfigBefore = await readFile(fx.files.projectConfig, "utf8");
    setConfigReadHookForTest((path) => {
      if (path === fx.files.projectAgent) writeFileSync(fx.files.projectAgent, mutated);
    });
    let exit;
    try {
      exit = await runExit(api.browseCatalog({}), fx.core);
    } finally {
      setConfigReadHookForTest();
    }

    type ItemView = {
      selector?: string;
      description?: string;
      disclosure?: { requested?: string; effective?: string; reason?: string; body?: string };
    };
    if (Exit.isFailure(exit)) {
      // Legal outcome C: detected interference, typed conflict, no output.
      // Any unrelated failure code is a defect, so the code is locked.
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
    } else {
      if (exit.value.value.status !== "available") throw new Error("unavailable");
      const item = exit.value.value.items.find(
        (entry) => entry.kind === "skill" && entry.selector === ":review",
      ) as ItemView | undefined;
      expect(item).toBeDefined();
      const completeW1 =
        item?.description === "W1-INTRO-TEXT" &&
        item.disclosure?.effective === "body" &&
        item.disclosure.body?.includes("# Review") === true;
      const completeW2 =
        item?.description === "W2-INTRO-TEXT" &&
        item.disclosure?.effective === "description" &&
        item.disclosure.body === undefined;
      // Exactly one whole world or nothing: a mixture fails both sides at
      // once. The degraded artifact of a second capture — W1 introduction
      // beside unsafe/changed/missing body — satisfies neither.
      expect(completeW1 || completeW2).toBe(true);
      // No byte of the other world may leak into either legal outcome.
      if (completeW1) {
        expect(JSON.stringify(exit.value.value.items)).not.toContain("W2-INTRO-TEXT");
      }
      if (completeW2) {
        expect(JSON.stringify(exit.value.value.items)).not.toContain("W1-INTRO-TEXT");
      }
    }

    // Zero-write discipline: the operation wrote nothing anywhere; the
    // project agent file is exactly what the test itself wrote in the hook.
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(projectConfigBefore);
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe(mutated);
  } finally {
    await fx.cleanup();
  }
});
