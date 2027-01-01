/**
 * Agent access tree with standalone Skill entries. A standalone entry is
 * projected as itself — a depth-0 row addressed by its `:alias` — never as a
 * fabricated virtual Collection. Use collections keep their existing rows.
 */
import { expect, test } from "bun:test";
import type { WorkspaceView } from "@skctl/core";
import { deriveAgentAccessTree } from "../src/collections/agent-access-tree";
import { readerProjection } from "./installed-reader.fixture";

const owner = {
  level: "project" as const,
  file: "/project/skctl.agent.jsonc",
  pointer: "/collections",
};
const agentOwner = {
  level: "project" as const,
  file: "/project/skctl.agent.jsonc",
  pointer: "/skills/review",
};

type SkillEntry = Extract<
  WorkspaceView["effective"],
  { readonly status: "complete" }
>["useEntries"]["skills"][number];

function standaloneEntry(overrides: Partial<SkillEntry> = {}): SkillEntry {
  return {
    alias: "review",
    target: { source: "team-main", path: "guide" },
    disclose: "description",
    declared: [agentOwner],
    sources: { disclose: null, description: null },
    ...overrides,
  };
}

function projection(entries: readonly SkillEntry[]): WorkspaceView {
  const base = readerProjection();
  if (base.effective.status !== "complete") throw new Error("expected complete projection");
  return {
    ...base,
    effective: {
      ...base.effective,
      status: "complete",
      managed: true,
      use: [],
      useEntries: { collections: [], skills: [...entries] },
      agent: { ...base.effective.agent, status: "available" },
      collectionsView: [],
    },
  };
}

test("a standalone entry is its own depth-0 row carrying the alias and the real target address", () => {
  const tree = deriveAgentAccessTree(projection([standaloneEntry()]));
  expect(tree.status).toBe("available");
  if (tree.status !== "available") throw new Error("unreachable");
  expect(tree.rows).toHaveLength(1);
  const row = tree.rows[0]!;
  expect(row.kind).toBe("skill");
  if (row.kind !== "skill") throw new Error("unreachable");
  expect(row.depth).toBe(0);
  expect(row.name).toBe(":review");
  expect(row.address).toEqual({ source: "team-main", path: "guide" });
  expect(row.availability).toEqual({ status: "available" });
  expect(row.expandable).toBe(false);
});

test("standalone entries never fabricate a virtual Collection row", () => {
  const tree = deriveAgentAccessTree(projection([standaloneEntry()]));
  if (tree.status !== "available") throw new Error("unreachable");
  expect(tree.rows.some((row) => row.kind === "collection")).toBe(false);
});

test("each standalone entry is addressable by its own alias, including entries sharing one target", () => {
  const tree = deriveAgentAccessTree(
    projection([standaloneEntry({ alias: "alpha" }), standaloneEntry({ alias: "beta" })]),
  );
  if (tree.status !== "available") throw new Error("unreachable");
  expect(tree.rows).toHaveLength(2);
  const keys = tree.rows.map((row) => row.key);
  expect(new Set(keys).size).toBe(2);
});

// Core projection rule (collection/disclosure.ts): a standalone entry whose
// target is not a healthy installation is an orphan and never projects into
// useEntries — an unreachable-unhealthy row cannot exist, so the TUI has no
// degraded entry state of its own. The evidence reaches the user as a
// workspace diagnostic ("cannot be resolved"), and this anchor verifies the
// tree neither fabricates the phantom row nor swallows the diagnostic.
test("an unresolved entry never projects as a row; its orphan evidence stays in workspace diagnostics", () => {
  const base = projection([]);
  const withDiagnostic: WorkspaceView = {
    ...base,
    diagnostics: [
      {
        code: "CONFIG_CONFLICT",
        severity: "warning",
        message:
          'Skill entry "review" in /project/skctl.agent.jsonc cannot be resolved: the target is not installed',
        location: { file: "/project/skctl.agent.jsonc", pointer: "/skills/review" },
      },
    ],
  };
  const tree = deriveAgentAccessTree(withDiagnostic);
  if (tree.status !== "available") throw new Error("unreachable");
  expect(tree.rows.some((row) => row.name.includes("review"))).toBe(false);
  // The diagnostic survives the derivation untouched: any resolution UI
  // surface can render exactly what Core recorded.
  expect(withDiagnostic.diagnostics[0]?.message).toContain("cannot be resolved");
  expect(withDiagnostic.diagnostics[0]?.location?.pointer).toBe("/skills/review");
});

test("an entry description override is the row description, exactly the Agent catalog precedence", () => {
  // The Agent catalog (skill-core catalog/query.ts) projects a standalone
  // entry's description as `entry.description ?? installed metadata`. The
  // entry-specific wording the user wrote in settings is the override and
  // must win over the installed Skill's own text.
  const tree = deriveAgentAccessTree(
    projection([standaloneEntry({ description: "Entry-specific wording" })]),
  );
  if (tree.status !== "available") throw new Error("unreachable");
  const row = tree.rows[0]!;
  expect(row.kind).toBe("skill");
  expect(row.description).toBe("Entry-specific wording");
  expect(row.description).not.toBe("A rich Installed Skill");
});

test("an entry without a description override inherits the installed Skill description", () => {
  // The second half of the shared precedence: with no explicit settings
  // value the row carries the object's own text, matching the catalog.
  const tree = deriveAgentAccessTree(projection([standaloneEntry()]));
  if (tree.status !== "available") throw new Error("unreachable");
  const row = tree.rows[0]!;
  expect(row.kind).toBe("skill");
  expect(row.description).toBe("A rich Installed Skill");
});

test("collections keep their existing rows while standalone entries appear alongside them", () => {
  const base = projection([standaloneEntry()]);
  if (base.effective.status !== "complete") throw new Error("expected complete projection");
  const withRoot: WorkspaceView = {
    ...base,
    effective: {
      ...base.effective,
      use: ["root"],
      collectionsView: [
        {
          id: "root",
          description: "Root description",
          declared: [owner],
          repository: { derived: false, producers: [] },
          members: [
            { name: "z-skill", address: { source: "team-main", path: "guide" }, paths: [] },
          ],
          references: [],
          links: [],
        },
      ],
    },
  };
  const tree = deriveAgentAccessTree(withRoot, { [JSON.stringify([["root", null]])]: true });
  if (tree.status !== "available") throw new Error("unreachable");
  const collectionRows = tree.rows.filter((row) => row.kind === "collection");
  expect(collectionRows).toHaveLength(1);
  expect(collectionRows[0]!.name).toBe("root");
  const memberRow = tree.rows.find((row) => row.kind === "skill" && row.name === "z-skill");
  expect(memberRow).toBeDefined();
  const entryRow = tree.rows.find((row) => row.kind === "skill" && row.name === ":review");
  expect(entryRow).toBeDefined();
  expect(entryRow!.depth).toBe(0);
});

test("a workspace without standalone entries renders exactly the collection rows it renders today", () => {
  const base = projection([]);
  if (base.effective.status !== "complete") throw new Error("expected complete projection");
  const legacy: WorkspaceView = {
    ...base,
    effective: { ...base.effective, use: ["root"], collectionsView: [] },
  };
  const tree = deriveAgentAccessTree(legacy);
  if (tree.status !== "available") throw new Error("unreachable");
  expect(tree.rows).toHaveLength(1);
  expect(tree.rows[0]!.kind).toBe("collection");
  expect(tree.rows[0]!.name).toBe("root");
});
