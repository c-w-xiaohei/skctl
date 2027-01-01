/** @jsxImportSource @opentui/solid */
/**
 * Review presentation of standalone-entry dependencies. When a standalone
 * Use entry blocks an uninstall, the review names the entry and every file
 * registering it, so the user can locate and delete the dependency without
 * inspecting state. Rename collision blockers carry the same locating facts.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { ScrollBoxRenderable, type BaseRenderable } from "@opentui/core";
import type { CollectionReview, InstalledSkillReview } from "../src/session";
import type { SourceRemovalReview } from "../src/session";
import {
  CollectionReviewOverlay,
  InstalledSkillReviewOverlay,
  SourceRemovalOverlay,
} from "../src/operations";

const address = { source: "team-main", path: "guide" };
const agentOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.agent.jsonc",
  pointer: "/skills/review",
};
const localAgentOwner = {
  level: "local" as const,
  file: "/workspace/skctl/skctl.agent.local.jsonc",
  pointer: "/skills/review",
};

test("uninstall review renders a standalone-entry blocker with the registering file and entry pointer", async () => {
  const review: InstalledSkillReview = {
    kind: "uninstall",
    id: "standalone-blocked",
    address,
    impact: {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [{ reason: "use", owner: agentOwner }],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <InstalledSkillReviewOverlay
        review={review}
        pending={false}
        onCancel={() => {}}
        onConfirm={() => {}}
        onResolveMembership={() => {}}
      />
    ),
    { width: 100, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    // The user must see what blocks the removal and where to delete it:
    // the entry address (its alias) and the registering file. The internal
    // blocker reason code is implementation detail and never asserted.
    expect(frame).toContain(":review");
    expect(frame).toContain(agentOwner.file);
    expect(frame).toContain("Operation is blocked by current dependencies.");
    // The confirm action is not offered for a blocked review.
    expect(setup.renderer.root.findDescendantById("installed-skill-review-confirm")).toBeFalsy();
  } finally {
    setup.renderer.destroy();
  }
});

test("uninstall review renders every registering file of a standalone entry", async () => {
  const review: InstalledSkillReview = {
    kind: "uninstall",
    id: "multi-owner",
    address,
    impact: {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [
        { reason: "use", owner: agentOwner },
        { reason: "use", owner: localAgentOwner },
      ],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <InstalledSkillReviewOverlay
        review={review}
        pending={false}
        onCancel={() => {}}
        onConfirm={() => {}}
        onResolveMembership={() => {}}
      />
    ),
    { width: 100, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain(agentOwner.file);
    expect(frame).toContain(localAgentOwner.file);
  } finally {
    setup.renderer.destroy();
  }
});

test("uninstall review renders the entry alias as the user-facing address of a standalone blocker", async () => {
  const review: InstalledSkillReview = {
    kind: "uninstall",
    id: "alias-visible",
    address,
    impact: {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [{ reason: "use", owner: agentOwner }],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <InstalledSkillReviewOverlay
        review={review}
        pending={false}
        onCancel={() => {}}
        onConfirm={() => {}}
        onResolveMembership={() => {}}
      />
    ),
    { width: 100, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain(":review");
  } finally {
    setup.renderer.destroy();
  }
});

test("rename collision review keeps the auxiliary registering file and entry pointer readable", async () => {
  const review: CollectionReview = {
    kind: "collection-rename",
    id: "collision",
    intent: { kind: "collection-rename", collection: "team", target: "review" },
    impact: {
      kind: "collection-rename",
      collection: "team",
      target: "review",
      scope: "captured-workspace",
      limitation: "External projects excluded",
      baseline: "opaque",
      declarations: [],
      references: [],
      addresses: [],
      blockers: [{ reason: "collision", owner: agentOwner }],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <CollectionReviewOverlay
        review={review}
        pending={false}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    ),
    { width: 100, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Blocker: collision");
    expect(frame).toContain(agentOwner.file);
    expect(frame).toContain(agentOwner.pointer);
  } finally {
    setup.renderer.destroy();
  }
});

test("source removal review renders a standalone-entry blocker with the entry address and registering file", async () => {
  const review: SourceRemovalReview = {
    id: "source-use-blocked",
    intent: {
      kind: "source-removal" as const,
      source: "team-main",
      owner: {
        level: "project" as const,
        file: "/workspace/skctl/skctl.jsonc",
        pointer: "/sources/team-main",
      },
    },
    impact: {
      kind: "source-removal",
      source: "team-main",
      owner: {
        level: "project" as const,
        file: "/workspace/skctl/skctl.jsonc",
        pointer: "/sources/team-main",
      },
      installed: [],
      repairs: [],
      blockers: [{ reason: "use", owner: agentOwner }],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <SourceRemovalOverlay
        review={review}
        pending={false}
        onConfirm={() => {}}
        onCancel={() => {}}
        onRepair={() => {}}
      />
    ),
    { width: 100, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain(":review");
    expect(frame).toContain(agentOwner.file);
    // A blocked removal offers no confirm action.
    expect(setup.renderer.root.findDescendantById("source-removal-confirm")).toBeFalsy();
  } finally {
    setup.renderer.destroy();
  }
});

/** Whole rendered lines carrying the needle, so a wrapped blocker row still counts once. */
function linesContaining(frame: string, needle: string): number {
  return frame.split("\n").filter((line) => line.includes(needle)).length;
}

const membershipOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/collections/engineering/members/guide",
};

test("uninstall review lists a direct Membership once and appends only standalone use blockers", async () => {
  // Real Core composition (installed/uninstall.ts): one direct membership
  // produces a membership blocker AND the use line of a standalone entry in
  // the same review. The Direct Membership list already locates the member
  // relation; rendering the membership blocker again restates it.
  const review: InstalledSkillReview = {
    kind: "uninstall",
    id: "mixed-blockers",
    address,
    impact: {
      kind: "uninstall",
      installed: [address],
      directMemberships: [membershipOwner],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [
        { reason: "membership", owner: membershipOwner },
        { reason: "use", owner: agentOwner },
      ],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <InstalledSkillReviewOverlay
        review={review}
        pending={false}
        onCancel={() => {}}
        onConfirm={() => {}}
        onResolveMembership={() => {}}
      />
    ),
    { width: 140, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(linesContaining(frame, "Direct Membership:")).toBe(1);
    expect(frame).toContain(membershipOwner.pointer);
    expect(linesContaining(frame, "Blocker: membership")).toBe(0);
    expect(linesContaining(frame, "Used by standalone entry")).toBe(1);
    expect(frame).toContain(":review");
    expect(frame).toContain(agentOwner.file);
  } finally {
    setup.renderer.destroy();
  }
});

test("source removal review lists installed content once and appends only standalone use blockers", async () => {
  // Real Core composition (source/remove.ts): every installed Skill of this
  // source yields both the dedicated installed list and an installed blocker.
  // A use blocker naming the same source is a separate fact that must render.
  const removalOwner = {
    level: "project" as const,
    file: "/workspace/skctl/skctl.jsonc",
    pointer: "/sources/team-main",
  };
  const review: SourceRemovalReview = {
    id: "source-mixed-blockers",
    intent: {
      kind: "source-removal" as const,
      source: "team-main",
      owner: removalOwner,
    },
    impact: {
      kind: "source-removal",
      source: "team-main",
      owner: removalOwner,
      installed: [address],
      // No repair rows: the duplicated listing is what this regression pins,
      // and the count assertions need the installed address line to be unique.
      repairs: [],
      blockers: [
        { reason: "installed", address },
        { reason: "use", owner: agentOwner },
      ],
      allowed: false,
    },
  };
  const setup = await testRender(
    () => (
      <SourceRemovalOverlay
        review={review}
        pending={false}
        onConfirm={() => {}}
        onCancel={() => {}}
        onRepair={() => {}}
      />
    ),
    { width: 140, height: 30 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(linesContaining(frame, "Removal is blocked by installed Skills:")).toBe(1);
    expect(linesContaining(frame, "team-main/guide")).toBe(1);
    expect(linesContaining(frame, "Blocker: installed")).toBe(0);
    expect(linesContaining(frame, "Used by standalone entry")).toBe(1);
    expect(frame).toContain(":review");
    expect(frame).toContain(agentOwner.file);
  } finally {
    setup.renderer.destroy();
  }
});

function narrowUninstallReview(
  id: string,
  overrides: Partial<Extract<InstalledSkillReview, { readonly kind: "uninstall" }>["impact"]> = {},
): InstalledSkillReview {
  return {
    kind: "uninstall",
    id,
    address,
    impact: {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [{ reason: "use", owner: agentOwner }],
      allowed: false,
      ...overrides,
    },
  };
}

async function renderNarrowReview(review: InstalledSkillReview) {
  const setup = await testRender(
    () => (
      <InstalledSkillReviewOverlay
        review={review}
        pending={false}
        onCancel={() => {}}
        onConfirm={() => {}}
        onResolveMembership={() => {}}
      />
    ),
    { width: 43, height: 13 },
  );
  await setup.renderOnce();
  return setup;
}

test("a single standalone blocker fits the narrow review without scrolling and stays complete", async () => {
  // 8 == 8 observed: the short content is fully visible, no overflow exists.
  // The requirement is reachability of the entry address and its file, not
  // scrolling for its own sake — this case pins the directly-visible path.
  const setup = await renderNarrowReview(narrowUninstallReview("narrow-short"));
  try {
    const scroll = findScrollbox(setup.renderer.root);
    expect(scroll).toBeDefined();
    const frame = setup.captureCharFrame();
    expect(frame).toContain(":review");
    expect(frame).toContain("agent.jsonc");
    // No overflow, so nothing may be hidden: the whole body is on screen.
    expect(scroll!.scrollHeight).toBeLessThanOrEqual(scroll!.viewport.height);
  } finally {
    setup.renderer.destroy();
  }
});

test("overflowing uninstall review scrolls the blocker evidence into view, never dropping it", async () => {
  // Enough real evidence to guarantee overflow: the same entry registered in
  // several scope files plus direct Membership lines, every one of them a
  // legitimate line of the review.
  const owners = [agentOwner, localAgentOwner].concat(
    [0, 1, 2].map((index) => ({
      level: "project" as const,
      file: `/workspace/skctl/skctl.agent.${index}.jsonc`,
      pointer: `/skills/extra-${index}`,
    })),
  );
  const review = narrowUninstallReview("narrow-overflow", {
    directMemberships: [0, 1, 2].map((index) => ({
      level: "project" as const,
      file: "/workspace/skctl/skctl.jsonc",
      pointer: `/collections/team-${index}/members/guide`,
    })),
    blockers: owners.map((owner) => ({ reason: "use" as const, owner })),
  });
  const setup = await renderNarrowReview(review);
  try {
    const scroll = findScrollbox(setup.renderer.root);
    expect(scroll).toBeDefined();
    // The body genuinely overflows at 43x13, so scrolling is exercised for real.
    expect(scroll!.scrollHeight).toBeGreaterThan(scroll!.viewport.height);
    // First entry: at the top of the scrollback its blocker line straddles the
    // initial viewport edge (the file name wraps one line below the fold), so
    // a small scroll of real rows brings the alias and its complete file into
    // one viewport — verified as a pair.
    const initial = setup.captureCharFrame();
    expect(initial).toContain(":review");
    scroll!.scrollBy(2);
    await setup.waitForFrame((frame) =>
      hasEntryPair(frame, ":review", "/workspace/skctl/skctl.agent.jsonc"),
    );
    // Last entry: off-screen in the initial viewport, reachable at the bottom,
    // paired with its own registering file. Each entry is verified in the
    // viewport where it lives; non-adjacent entries are never required on one
    // screen.
    expect(hasEntryPair(initial, ":extra-2", "/workspace/skctl/skctl.agent.2.jsonc")).toBe(false);
    scroll!.scrollBy(scroll!.scrollHeight);
    await setup.waitForFrame((frame) =>
      hasEntryPair(frame, ":extra-2", "/workspace/skctl/skctl.agent.2.jsonc"),
    );
    expect(
      hasEntryPair(setup.captureCharFrame(), ":extra-2", "/workspace/skctl/skctl.agent.2.jsonc"),
    ).toBe(true);
  } finally {
    setup.renderer.destroy();
  }
});

/**
 * Record-scoped pair verification under real line wrapping. One blocker
 * entry is a single logical line introduced by `Used by standalone entry`
 * whose alias and file path wrap mid-token across consecutive visual rows,
 * so no contiguous substring of the frame holds either in full.
 *
 * Rows are grouped into records: a record starts at the row containing
 * `Used by standalone entry` and ends before the next row that starts
 * another record (or at the frame end). Inside one record, spaces and row
 * breaks are layout artifacts only — aliases, pointers and file paths
 * contain no spaces — so removing both reassembles every wrapped token
 * exactly, and the complete file path must match in full. The boundary
 * scope makes cross-entry recombination impossible: tokens from other
 * entries live in their own records and never enter this one.
 */
function hasEntryPair(frame: string, alias: string, file: string): boolean {
  const rows = frame.split("\n");
  const records: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length) records.push(current.join(""));
    current = [];
  };
  for (const row of rows) {
    if (row.includes("Used by standalone entry")) flush();
    if (current.length || row.includes("Used by standalone entry")) current.push(row);
  }
  flush();
  return records.some((record) => {
    const normalized = record.replace(/[ \n]/gu, "");
    return normalized.includes(alias) && normalized.includes(file);
  });
}

function findScrollbox(node: BaseRenderable): ScrollBoxRenderable | undefined {
  if (node instanceof ScrollBoxRenderable) return node;
  for (const child of node.getChildren()) {
    const found = findScrollbox(child);
    if (found) return found;
  }
  return undefined;
}
