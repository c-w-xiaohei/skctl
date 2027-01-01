import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import {
  directSourceCore,
  testEffects as createTuiEffects,
  workspaceProjection,
} from "./direct-source.fixture";

/** Mirror of Core's state-lock tag, which @skctl/core does not export as a class.
 *  A rebind preview is a locked local read: its genuine transient failure is
 *  the lock race, never a provider network error. */
class LockTimeout extends Schema.TaggedError<LockTimeout>()("LOCK_TIMEOUT", {
  message: Schema.String,
}) {}

const address = { source: "team-main", path: "guide" };
// The hook's static contract is the production function's inferred success shape,
// whose arrays are mutable; the exported schema type carries ReadonlyArray instead.
type PreviewedRebindImpact = Effect.Success<
  ReturnType<typeof import("@skctl/core").previewRebind>
>["value"];
test("Rebind rejects absolute and traversal replacement paths before previewing Core", async () => {
  let previews = 0;
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () =>
        Effect.suspend(() => {
          previews++;
          return Effect.die(new Error("must not call Core"));
        }),
    }),
  );
  expect(
    await effects.reviewInstalled({
      kind: "rebind",
      address,
      owner: "replacement",
      ownerPath: "/absolute/guide",
    }),
  ).toBeUndefined();
  expect(
    await effects.reviewInstalled({
      kind: "rebind",
      address,
      owner: "replacement",
      ownerPath: "other/../guide",
    }),
  ).toBeUndefined();
  expect(previews).toBe(0);
});
test("Rebind rejects a stale preview whose structural request no longer matches", async () => {
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: () =>
        Effect.succeed({
          value: {
            kind: "rebind" as const,
            address,
            owner: "replacement",
            ownerPath: "different/root",
            proof: "proven" as const,
            scope: "captured-workspace" as const,
            limitation: "External projects are not inspected",
            baseline: "baseline",
            directMemberships: [],
            blockers: [],
            allowed: true,
          },
          diagnostics: [],
        }),
    }),
  );
  expect(
    await effects.reviewInstalled({
      kind: "rebind",
      address,
      owner: "replacement",
      ownerPath: "alternate/guide",
    }),
  ).toBeUndefined();
  expect(effects.operation.problem()).toEqual({
    code: "TRANSACTION_CONFLICT",
    severity: "warning",
    message: "Rebind preview no longer matches the selected structural address",
  });
});
test("Uninstall rejects a stale preview whose installed structural address differs", async () => {
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      previewUninstall: () =>
        Effect.succeed({
          value: {
            kind: "uninstall" as const,
            installed: [{ source: "team-main", path: "other" }],
            directMemberships: [],
            disappearingSelectors: [],
            retainedSelectors: [],
            blockers: [],
            allowed: true,
          },
          diagnostics: [],
        }),
    }),
  );
  expect(await effects.reviewInstalled({ kind: "uninstall", address })).toBeUndefined();
  expect(effects.operation.problem()).toEqual({
    code: "TRANSACTION_CONFLICT",
    severity: "warning",
    message: "Uninstall preview no longer matches the selected structural address",
  });
});
test("Installed Skill execution is duplicate-safe and cancellation settles the current review", async () => {
  let aborts = 0;
  let executions = 0;
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      uninstallSkills: () =>
        Effect.suspend(() => {
          executions++;
          // Mutations run on an uninterruptible fiber: the wait itself is the
          // provider's interruptible region where cancellation lands. The
          // interruption propagates as-is, exactly like a provider whose work
          // stops at the abort — the boundary projects it as the cancellation.
          return Effect.interruptible(
            Effect.callback<never>((_resume, signal) => {
              signal.addEventListener("abort", () => aborts++);
            }),
          );
        }),
    }),
  );
  const review = await effects.reviewInstalled({ kind: "uninstall", address });
  expect(review).toBeDefined();
  const pending = effects.confirmInstalled(review!);
  expect(await effects.confirmInstalled(review!)).toBe(false);
  effects.cancel();
  expect(await pending).toBe(false);
  expect(executions).toBe(1);
  expect(aborts).toBe(1);
  expect(effects.operation.problem()).toEqual({
    code: "CANCELLED",
    severity: "warning",
    message: "Operation cancelled",
  });
});
test("Rebind settles only after the one coherent refresh succeeds", async () => {
  const rebound = workspaceProjection({ includeDirect: false, includeContribution: false });
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      getWorkspace: () => Effect.succeed({ value: rebound, diagnostics: [] }),
      previewRebind: () => {
        const impact: PreviewedRebindImpact = {
          kind: "rebind",
          address,
          owner: "replacement",
          ownerPath: "alternate/guide",
          proof: "proven",
          scope: "captured-workspace",
          limitation: "External projects are not inspected",
          baseline: "baseline",
          directMemberships: [],
          blockers: [],
          allowed: true,
        };
        return Effect.succeed({ value: impact, diagnostics: [] });
      },
    }),
  );
  const review = await effects.reviewInstalled({
    kind: "rebind",
    address,
    owner: "replacement",
    ownerPath: "alternate/guide",
  });
  expect(await effects.confirmInstalled(review!)).toBe(true);
  expect(effects.operation.notice()).toBe("Skill rebound");
});
test("Rebind preview retry repeats one exact structural request after a failure", async () => {
  const calls: unknown[] = [];
  let attempt = 0;
  const request = {
    kind: "rebind" as const,
    address,
    owner: "replacement",
    ownerPath: "alternate/guide",
  };
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: (value) =>
        Effect.suspend(() => {
          calls.push(value);
          if (attempt++ === 0) return Effect.fail(new LockTimeout({ message: "offline" }));
          const impact: PreviewedRebindImpact = {
            kind: "rebind",
            address,
            owner: "replacement",
            ownerPath: "alternate/guide",
            proof: "proven",
            scope: "captured-workspace",
            limitation: "External projects are not inspected",
            baseline: "baseline",
            directMemberships: [],
            blockers: [],
            allowed: true,
          };
          return Effect.succeed({ value: impact, diagnostics: [] });
        }),
    }),
  );
  expect(await effects.reviewInstalled(request)).toBeUndefined();
  const review = await effects.reviewInstalled(request);
  expect(review?.kind).toBe("rebind");
  if (review?.kind === "rebind") expect(review.impact.proof).toBe("proven");
  expect(calls).toEqual([
    { source: "team-main", path: "guide", owner: "replacement", ownerPath: "alternate/guide" },
    { source: "team-main", path: "guide", owner: "replacement", ownerPath: "alternate/guide" },
  ]);
});
test("Cancelled Installed Skill preview suppresses a late successful review", async () => {
  type Reply = Effect.Success<ReturnType<typeof import("@skctl/core").previewUninstall>>;
  let resolve!: (value: Reply) => void;
  const effects = createTuiEffects(
    directSourceCore(workspaceProjection(), {
      previewUninstall: () =>
        Effect.callback<Reply>((resume) => {
          resolve = (value) => resume(Effect.succeed(value));
        }),
    }),
  );
  const pending = effects.reviewInstalled({ kind: "uninstall", address });
  effects.cancel();
  resolve({
    value: {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [],
      allowed: true,
    },
    diagnostics: [],
  });
  expect(await pending).toBeUndefined();
});
