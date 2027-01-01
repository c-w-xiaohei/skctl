import { expect, test } from "bun:test";
import {
  ConfigConflict,
  type OperationResult,
  type RebindImpact,
  type RegisterSourceRequest,
} from "@skctl/core";
import { Effect } from "effect";
import {
  directOwner,
  directSourceCore,
  testEffects,
  workspaceProjection,
} from "./direct-source.fixture";

// The hooks' static contracts are the production functions' inferred success shapes,
// whose arrays are mutable; the exported schema types carry ReadonlyArray instead.
type PreviewedRebindImpact = Effect.Success<
  ReturnType<typeof import("@skctl/core").previewRebind>
>["value"];
type PreviewedRenameImpact = Effect.Success<
  ReturnType<typeof import("@skctl/core").previewCollectionRename>
>["value"];

const address = { source: "team-main", path: "guide" };
const replacement = { source: "replacement", path: "alternate/guide" };
const rebind: PreviewedRebindImpact = {
  kind: "rebind",
  address,
  owner: replacement.source,
  ownerPath: replacement.path,
  scope: "captured-workspace",
  limitation: "External projects are not inspected",
  baseline: "opaque-rebind",
  proof: "proven",
  directMemberships: [
    { collection: "team", name: "guide", owner: directOwner, before: address, after: replacement },
  ],
  blockers: [],
  allowed: true,
};
const rename: PreviewedRenameImpact = {
  kind: "collection-rename",
  collection: "team",
  target: "new-team",
  scope: "captured-workspace",
  limitation: "External projects are not inspected",
  baseline: "opaque-rename",
  declarations: [directOwner],
  references: [{ kind: "use", owner: directOwner }],
  addresses: [{ before: "team:guide", after: "new-team:guide" }],
  blockers: [],
  allowed: true,
};
const rebindRequest = {
  kind: "rebind" as const,
  address,
  owner: replacement.source,
  ownerPath: replacement.path,
};
const renameRequest = {
  kind: "collection-rename" as const,
  collection: "team",
  target: "new-team",
};
const registration: RegisterSourceRequest = {
  level: "project",
  id: "replacement",
  binding: { kind: "local", path: "/replacement", root: "." },
};
const result = <T>(value: T): Effect.Effect<OperationResult<T>> =>
  Effect.succeed({ value, diagnostics: [] });

test("rebind confirmation forwards the exact displayed impact without another preview", async () => {
  let previews = 0;
  const submitted: unknown[] = [];
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () =>
        Effect.suspend(() => {
          previews++;
          return result(rebind);
        }),
      rebindSkill: (request) =>
        Effect.suspend(() => {
          submitted.push(request);
          return result(undefined);
        }),
    }),
  );
  const review = await effects.reviewInstalled(rebindRequest);
  expect(review?.kind).toBe("rebind");
  if (review?.kind !== "rebind") throw new Error("Expected rebind review");
  expect(await effects.confirmInstalled(review!)).toBe(true);
  expect(previews).toBe(1);
  expect(submitted).toEqual([
    { ...address, owner: replacement.source, ownerPath: replacement.path, reviewedImpact: rebind },
  ]);
  // The submission boundary carries the session's schema-typed impact: the
  // hook's mutable inference is one static view of the same value, and the
  // review identity comparison belongs to the forwarded shape.
  expect((submitted[0] as { reviewedImpact: RebindImpact }).reviewedImpact).toBe(review!.impact);
});

test("rebind conflict consumes stale evidence; a fresh explicit preview is required", async () => {
  let previews = 0;
  let submissions = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () =>
        Effect.suspend(() => {
          previews++;
          return result(rebind);
        }),
      rebindSkill: () =>
        Effect.suspend(() => {
          submissions++;
          return Effect.fail(new ConfigConflict({ message: "stale review" }));
        }),
    }),
  );
  const review = await effects.reviewInstalled(rebindRequest);
  expect(await effects.confirmInstalled(review!)).toBe(false);
  expect(await effects.confirmInstalled(review!)).toBe(false);
  expect(submissions).toBe(1);
  expect(previews).toBe(1);
  expect((await effects.reviewInstalled(rebindRequest))?.kind).toBe("rebind");
  expect(previews).toBe(2);
});

test("rename confirmation forwards the displayed impact and rejects reuse after conflict", async () => {
  let previews = 0;
  const submitted: unknown[] = [];
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewCollectionRename: () =>
        Effect.suspend(() => {
          previews++;
          return result(rename);
        }),
      renameCollection: (request) =>
        Effect.suspend(() => {
          submitted.push(request);
          return Effect.fail(new ConfigConflict({ message: "stale review" }));
        }),
    }),
  );
  const review = await effects.previewCollection(renameRequest);
  expect(review?.kind).toBe("collection-rename");
  if (review?.kind !== "collection-rename") throw new Error("Expected rename review");
  expect(await effects.confirmCollection(review!)).toBe(false);
  expect(await effects.confirmCollection(review!)).toBe(false);
  expect(submitted).toEqual([{ collection: "team", target: "new-team", reviewedImpact: rename }]);
  expect((submitted[0] as { reviewedImpact: PreviewedRenameImpact }).reviewedImpact).toBe(
    review!.impact,
  );
  expect(previews).toBe(1);
});

test("rename rejects mismatched preview and does not submit blocked impact", async () => {
  let submissions = 0;
  let impact: PreviewedRenameImpact = { ...rename, target: "other" };
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewCollectionRename: () => Effect.suspend(() => result(impact)),
      renameCollection: () =>
        Effect.suspend(() => {
          submissions++;
          return result(rename);
        }),
    }),
  );
  expect(await effects.previewCollection(renameRequest)).toBeUndefined();
  expect(effects.operation.problem()?.code).toBe("TRANSACTION_CONFLICT");
  impact = { ...rename, allowed: false, blockers: [{ reason: "collision", owner: directOwner }] };
  const blocked = await effects.previewCollection(renameRequest);
  expect(blocked).toBeDefined();
  expect(await effects.confirmCollection(blocked!)).toBe(false);
  expect(submissions).toBe(0);
});

test("identity receipt preserves applied outcome when workspace refresh fails", async () => {
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () => result(rebind),
      rebindSkill: () => result(undefined),
      // Legacy rejections were untyped internal failures; a defect carries the
      // same public projection without pretending to be a typed host failure.
      getWorkspace: () => Effect.die(new Error("offline")),
    }),
  );
  const review = await effects.reviewInstalled(rebindRequest);
  expect(await effects.applyRebind(review!)).toEqual({ status: "applied", workspace: "stale" });
});

test("identity receipt distinguishes stale evidence and uncertain publication", async () => {
  let failure: Effect.Effect<never, ConfigConflict> | undefined = Effect.fail(
    new ConfigConflict({ message: "stale review" }),
  );
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () => result(rebind),
      rebindSkill: () => Effect.suspend(() => failure ?? Effect.die(new Error("unknown outcome"))),
    }),
  );
  const first = await effects.reviewInstalled(rebindRequest);
  expect(await effects.applyRebind(first!)).toMatchObject({ status: "stale" });
  expect(await effects.applyRebind(first!)).toMatchObject({ status: "blocked" });
  failure = undefined;
  const second = await effects.reviewInstalled(rebindRequest);
  expect(await effects.applyRebind(second!)).toMatchObject({ status: "uncertain" });
  expect(await effects.applyRebind(second!)).toMatchObject({ status: "blocked" });
});

test("successful publication after cancellation keeps its applied receipt", async () => {
  let finish!: () => void;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () => result(rebind),
      // A mutation past its commit point owns whether interruption can still
      // stop it. The host runs mutations on an uninterruptible fiber, so the
      // callback signal never aborts and the fulfilled completion keeps its
      // receipt, exactly like the original promise that ignored cancellation.
      rebindSkill: () =>
        Effect.callback<OperationResult<undefined>>((resume) => {
          finish = () => resume(Effect.succeed({ value: undefined, diagnostics: [] }));
        }),
    }),
  );
  const review = await effects.reviewInstalled(rebindRequest);
  const pending = effects.applyRebind(review!);
  effects.cancel();
  finish();
  expect(await pending).toMatchObject({ status: "applied" });
});

test("concurrent identity apply cannot submit the same review twice", async () => {
  let finish!: () => void;
  let calls = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () => result(rebind),
      rebindSkill: () =>
        Effect.callback<OperationResult<undefined>>((resume) => {
          calls++;
          finish = () => resume(Effect.succeed({ value: undefined, diagnostics: [] }));
        }),
    }),
  );
  const review = await effects.reviewInstalled(rebindRequest);
  const pending = effects.applyRebind(review!);
  expect(await effects.applyRebind(review!)).toEqual({ status: "blocked" });
  expect(calls).toBe(1);
  finish();
  expect(await pending).toMatchObject({ status: "applied" });
});

test("rejected cancellation remains uncertain and consumes reviewed evidence", async () => {
  let calls = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () => result(rebind),
      // Cancellation in production is fiber interruption of in-flight work;
      // the boundary projects it as CANCELLED exactly like the legacy
      // signal-rejected promise did.
      rebindSkill: () =>
        Effect.suspend(() => {
          calls++;
          // Explicitly interruptible: on the uninterruptible mutation fiber a
          // bare never would ignore cancellation entirely, while the cancelled
          // operation must terminate as CANCELLED.
          return Effect.interruptible(Effect.never);
        }),
    }),
  );
  const review = await effects.reviewInstalled(rebindRequest);
  const pending = effects.applyRebind(review!);
  effects.cancel();
  expect(await pending).toMatchObject({ status: "uncertain", diagnostic: { code: "CANCELLED" } });
  expect(await effects.applyRebind(review!)).toEqual({ status: "blocked" });
  expect(calls).toBe(1);
});

test("replacement Source registration retains applied receipt when refresh fails", async () => {
  const calls: RegisterSourceRequest[] = [];
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      registerSource: (request) =>
        Effect.suspend(() => {
          calls.push(request);
          return result({ level: "project" as const, file: directOwner.file, changed: true });
        }),
      getWorkspace: () => Effect.die(new Error("refresh unavailable")),
    }),
  );
  expect(await effects.registerReplacementSource(registration)).toEqual({
    status: "applied",
    workspace: "stale",
  });
  expect(calls).toEqual([registration]);
});

test("replacement Source registration reports rejected cancellation as uncertain without retry", async () => {
  let calls = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      registerSource: () =>
        Effect.suspend(() => {
          calls++;
          // Same interruptible cancellation as the rebind cancellation case.
          return Effect.interruptible(Effect.never);
        }),
    }),
  );
  const pending = effects.registerReplacementSource(registration);
  effects.cancel();
  expect(await pending).toMatchObject({ status: "uncertain", diagnostic: { code: "CANCELLED" } });
  expect(calls).toBe(1);
});

test("replacement Source registration retains applied receipt when cancellation races publication", async () => {
  let finish!: () => void;
  let calls = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      registerSource: () =>
        Effect.callback<OperationResult<{ level: "project"; file: string; changed: true }>>(
          (resume) => {
            calls++;
            finish = () =>
              resume(
                Effect.succeed({
                  value: { level: "project" as const, file: directOwner.file, changed: true },
                  diagnostics: [],
                }),
              );
          },
        ),
    }),
  );
  const pending = effects.registerReplacementSource(registration);
  effects.cancel();
  finish();
  expect(await pending).toMatchObject({ status: "applied" });
  expect(calls).toBe(1);
});
