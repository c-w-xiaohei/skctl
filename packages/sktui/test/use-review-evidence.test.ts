/**
 * Review evidence of a Collection Use change must survive into the commit:
 * the controller hands the exact reviewed impact object back to Core, which
 * alone can refuse stale evidence. Sessions reject non-live reviews without
 * touching the write path.
 */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { CollectionUseImpact } from "@skctl/core";

import { testEffects, directSourceCore, workspaceProjection } from "./direct-source.fixture";
import type { TuiCore } from "../src/session";

const owner = { level: "project" as const, file: "skctl.jsonc", pointer: "/use" };

function useCore(calls: unknown[]): TuiCore {
  const base = directSourceCore(workspaceProjection());
  return {
    ...base,
    previewCollectionUse: (request: Parameters<typeof base.previewCollectionUse>[0]) =>
      Effect.succeed({
        value: {
          kind: "collection-use",
          scope: "captured-workspace",
          limitation:
            "Only the captured workspace is inspected; other projects and external consumers are not rewritten.",
          baseline: "fixture-baseline",
          owner,
          oldCollections: [],
          newCollections: request.collections,
          affectedSelectors: [],
          newlyExposed: [],
          removedAtOwner: [],
          retained: [],
          alternateOwners: [],
          currentComplete: true,
          proposedComplete: true,
          blockers: [],
          allowed: true,
        } satisfies CollectionUseImpact,
        diagnostics: [],
      }),
    setUse: (request: Parameters<typeof base.setUse>[0]) =>
      Effect.suspend(() => {
        calls.push(request);
        return Effect.succeed({
          value: {
            level: "project" as const,
            file: owner.file,
            changed: true,
            use: { before: [], after: [...request.collections] },
          },
          diagnostics: [],
        });
      }),
  };
}

test("Use commit passes the reviewed impact verbatim so Core can revalidate the preview evidence", async () => {
  const calls: unknown[] = [];
  const effects = testEffects(useCore(calls));
  const review = await effects.previewCollection({
    kind: "collection-use",
    level: "project",
    collections: ["team"],
  });
  if (review?.kind !== "collection-use") throw new Error("Expected Use review");
  expect(await effects.confirmCollection(review)).toBe(true);
  expect(calls).toHaveLength(1);
  const request = calls[0] as {
    readonly level: string;
    readonly collections: readonly string[];
    readonly reviewedImpact?: CollectionUseImpact;
  };
  expect(request.level).toBe("project");
  expect(request.collections).toEqual(["team"]);
  // Verbatim: the very impact object the reviewer saw, not a re-derivation —
  // Core's preview-commit contract matches evidence by this snapshot.
  expect(request.reviewedImpact).toBe(review.impact);
  effects.teardown();
});

test("the controller refuses stale evidence: a non-live review never reaches setUse", async () => {
  const calls: unknown[] = [];
  const effects = testEffects(useCore(calls));
  const review = await effects.previewCollection({
    kind: "collection-use",
    level: "project",
    collections: ["team"],
  });
  if (review?.kind !== "collection-use") throw new Error("Expected Use review");
  // A structurally cloned review is stale evidence even when every byte matches.
  expect(await effects.confirmCollection({ ...review, impact: { ...review.impact } })).toBe(false);
  expect(calls).toEqual([]);
  effects.teardown();
});

test("a newer preview invalidates the older review: only the latest evidence commits", async () => {
  const calls: unknown[] = [];
  const effects = testEffects(useCore(calls));
  const first = await effects.previewCollection({
    kind: "collection-use",
    level: "project",
    collections: ["team"],
  });
  const second = await effects.previewCollection({
    kind: "collection-use",
    level: "project",
    collections: ["team", "docs"],
  });
  if (first?.kind !== "collection-use" || second?.kind !== "collection-use")
    throw new Error("Expected Use reviews");
  expect(await effects.confirmCollection(first)).toBe(false);
  expect(calls).toEqual([]);
  expect(await effects.confirmCollection(second)).toBe(true);
  expect(calls).toHaveLength(1);
  expect((calls[0] as { collections: readonly string[] }).collections).toEqual(["team", "docs"]);
  effects.teardown();
});

test("cancelling after confirmation leaves no second write: the executed target does not drift", async () => {
  const calls: unknown[] = [];
  const effects = testEffects(useCore(calls));
  const review = await effects.previewCollection({
    kind: "collection-use",
    level: "project",
    collections: ["team"],
  });
  if (review?.kind !== "collection-use") throw new Error("Expected Use review");
  expect(await effects.confirmCollection(review)).toBe(true);
  // Once the commit settled the review is no longer live: a repeat
  // confirmation of the same object must not re-enter the write path.
  expect(await effects.confirmCollection(review)).toBe(false);
  expect(calls).toHaveLength(1);
  effects.teardown();
});

test("a blocked preview never reaches the write path even as the live review", async () => {
  const calls: unknown[] = [];
  const core = useCore(calls);
  const blockedImpact: CollectionUseImpact = {
    kind: "collection-use",
    scope: "captured-workspace",
    limitation:
      "Only the captured workspace is inspected; other projects and external consumers are not rewritten.",
    baseline: "fixture-baseline",
    owner,
    oldCollections: [],
    newCollections: ["team"],
    affectedSelectors: [],
    newlyExposed: [],
    removedAtOwner: [],
    retained: [],
    alternateOwners: [],
    currentComplete: true,
    proposedComplete: false,
    blockers: [{ reason: "use", owner }],
    allowed: false,
  };
  core.previewCollectionUse = () => Effect.succeed({ value: blockedImpact, diagnostics: [] });
  const effects = testEffects(core);
  const review = await effects.previewCollection({
    kind: "collection-use",
    level: "project",
    collections: ["team"],
  });
  if (review?.kind !== "collection-use") throw new Error("Expected Use review");
  expect(await effects.confirmCollection(review)).toBe(false);
  expect(calls).toEqual([]);
  effects.teardown();
});
