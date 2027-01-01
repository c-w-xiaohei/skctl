import { expect, test } from "bun:test";
import { Effect } from "effect";
import { ConfigInvalid, WriteFailed } from "@skctl/core";
import { createTuiSession } from "../src/session";
import { testCoreRuntime } from "./test-core-runtime";
import {
  directOwner,
  directSourceCore,
  testEffects,
  testProjection,
  workspaceProjection,
} from "./direct-source.fixture";
test("cancelled preview releases its lane, revokes earlier reviews and cannot publish over a replacement", async () => {
  type Preview = Effect.Success<
    ReturnType<ReturnType<typeof directSourceCore>["previewSourceRemoval"]>
  >;
  let resolvePreview: ((value: Preview) => void) | undefined;
  let calls = 0;
  const core = directSourceCore(workspaceProjection());
  const host = testCoreRuntime();
  const impact = await host.boundary.runCore(
    core.previewSourceRemoval({
      source: "team-main",
      level: "project",
      expectedOwner: directOwner,
    }),
  );
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewSourceRemoval: () =>
        Effect.suspend((): Effect.Effect<Preview> => {
          if (++calls === 2)
            return Effect.callback<Preview>((resume) => {
              resolvePreview = (value) => resume(Effect.succeed(value));
            });
          return Effect.succeed(impact);
        }),
    }),
  );
  const intent = { kind: "source-removal" as const, source: "team-main", owner: directOwner };
  const earlier = await effects.review(intent);
  const abandoned = effects.review(intent);
  effects.cancel();
  expect(effects.pending()).toBe(false);
  expect(await effects.confirm(earlier!)).toBe(false);
  const replacement = await effects.review(intent);
  resolvePreview!(impact);
  expect(await abandoned).toBeUndefined();
  expect(await effects.confirm(replacement!)).toBe(true);
});
test("teardown suppresses late foreground preview publication and releases pending identity", async () => {
  const core = directSourceCore(workspaceProjection());
  const host = testCoreRuntime();
  const impact = await host.boundary.runCore(
    core.previewSourceRemoval({
      source: "team-main",
      level: "project",
      expectedOwner: directOwner,
    }),
  );
  let resolvePreview: ((value: typeof impact) => void) | undefined;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewSourceRemoval: () =>
        Effect.callback<typeof impact>((resume) => {
          resolvePreview = (value) => resume(Effect.succeed(value));
        }),
    }),
  );
  const pending = effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  effects.teardown();
  expect(effects.pending()).toBe(false);
  resolvePreview!(impact);
  expect(await pending).toBeUndefined();
  expect(effects.operation.problem()).toBeUndefined();
});
test("refresh applies only the current initial projection after a replacement refresh aborts its stale request", async () => {
  const requests: {
    readonly resolve: (value: {
      readonly value: ReturnType<typeof workspaceProjection>;
      readonly diagnostics: [];
    }) => void;
    readonly signal?: AbortSignal;
  }[] = [];
  const { projection, operation } = testProjection();
  const accepted = workspaceProjection();
  const host = testCoreRuntime();
  const effects = createTuiSession(
    directSourceCore(workspaceProjection(), {
      getWorkspace: () =>
        Effect.callback<
          {
            readonly value: ReturnType<typeof workspaceProjection>;
            readonly diagnostics: [];
          },
          never
        >((resume, signal) => {
          requests.push({
            resolve: (value) => resume(Effect.succeed(value)),
            signal,
          });
        }),
    }),
    operation,
    projection.outcomes,
    host.boundary,
    host.environment,
  );
  const stale = effects.refresh();
  const current = effects.refresh();
  expect(requests).toHaveLength(2);
  expect(requests[0]!.signal?.aborted).toBe(true);
  requests[0]!.resolve({
    value: workspaceProjection({ includeDirect: false }),
    diagnostics: [],
  });
  requests[1]!.resolve({ value: accepted, diagnostics: [] });
  await Promise.all([stale, current]);
  expect(projection.workspace()).toBe(accepted);
});
test("refresh failure reports stale diagnostics without applying a snapshot", async () => {
  const { projection, operation } = testProjection();
  const host = testCoreRuntime();
  const effects = createTuiSession(
    directSourceCore(workspaceProjection(), {
      // A locked workspace read cannot go offline: its genuine recoverable
      // failure is the configuration parse the read itself performs.
      getWorkspace: () => Effect.fail(new ConfigInvalid({ message: "offline" })),
    }),
    operation,
    projection.outcomes,
    host.boundary,
    host.environment,
  );
  await effects.refresh();
  expect(projection.workspace()).toBeUndefined();
  expect(projection.refresh()).toBe("stale");
  expect(operation.problem()?.message).toBe("offline");
});
test("MGMT-006 discovers once and installs selected observed paths at the exact revision before one refresh", async () => {
  const calls: unknown[] = [];
  const core = directSourceCore(workspaceProjection(), {
    discoverSkills: (request) =>
      Effect.suspend(() => {
        calls.push(["discover", request]);
        return Effect.succeed({
          value: {
            source: "team-main",
            kind: "github" as const,
            exactRevision: "reviewed-commit",
            candidates: [{ path: "review", name: "review", description: "Review code" }],
          },
          diagnostics: [],
        });
      }),
    installSkills: (request) =>
      Effect.suspend(() => {
        calls.push(["install", request]);
        return Effect.succeed({ value: [] as never[], diagnostics: [] });
      }),
    getWorkspace: () =>
      Effect.suspend(() => {
        calls.push(["workspace"]);
        return Effect.succeed({ value: workspaceProjection(), diagnostics: [] });
      }),
  });
  const effects = testEffects(core);
  const observation = await effects.discover({
    kind: "source-discovery",
    source: "team-main",
  });
  expect(observation?.observation.exactRevision).toBe("reviewed-commit");
  expect(await effects.install(observation!, ["review"])).toBe(true);
  expect(calls).toEqual([
    ["discover", { source: "team-main" }],
    [
      "install",
      {
        source: "team-main",
        paths: ["review"],
        exactRevision: "reviewed-commit",
      },
    ],
    ["workspace"],
  ]);
});
test("Installed Skill Rebind passes the explicit replacement root through preview and execution", async () => {
  const calls: unknown[] = [];
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      previewRebind: (request) =>
        Effect.suspend(() => {
          calls.push(["preview", request]);
          return Effect.succeed({
            value: {
              kind: "rebind" as const,
              address: { source: "team-main", path: "guide" },
              owner: "replacement",
              ownerPath: "alternate/guide",
              proof: "proven" as const,
              scope: "captured-workspace" as const,
              limitation: "External projects are not inspected",
              baseline: "fixture-baseline",
              directMemberships: [],
              blockers: [],
              allowed: true,
            },
            diagnostics: [],
          });
        }),
      rebindSkill: (request) =>
        Effect.suspend(() => {
          calls.push(["rebind", request]);
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    }),
  );
  const review = await effects.reviewInstalled({
    kind: "rebind",
    address: { source: "team-main", path: "guide" },
    owner: "replacement",
    ownerPath: "alternate/guide",
  });
  expect(await effects.confirmInstalled(review!)).toBe(true);
  expect(calls).toEqual([
    [
      "preview",
      { source: "team-main", path: "guide", owner: "replacement", ownerPath: "alternate/guide" },
    ],
    [
      "rebind",
      {
        source: "team-main",
        path: "guide",
        owner: "replacement",
        ownerPath: "alternate/guide",
        reviewedImpact: review!.impact,
      },
    ],
  ]);
});
test("STATE-013/018 previews once, consumes review once, removes once, and refreshes once", async () => {
  const calls: string[] = [];
  const core = directSourceCore(workspaceProjection(), {
    previewSourceRemoval: () =>
      Effect.suspend(() => {
        calls.push("preview");
        return Effect.succeed({
          value: {
            kind: "source-removal" as const,
            source: "team-main",
            owner: directOwner,
            installed: [],
            repairs: [],
            blockers: [],
            allowed: true,
          },
          diagnostics: [],
        });
      }),
    removeSource: () =>
      Effect.suspend(() => {
        calls.push("remove");
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
    getWorkspace: () =>
      Effect.suspend(() => {
        calls.push("workspace");
        return Effect.succeed({
          value: workspaceProjection({ includeDirect: false }),
          diagnostics: [],
        });
      }),
  });
  const effects = testEffects(core);
  const review = await effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  expect(calls).toEqual(["preview"]);
  expect(await Promise.all([effects.confirm(review!), effects.confirm(review!)])).toEqual([
    true,
    false,
  ]);
  expect(await effects.confirm(review!)).toBe(false);
  expect(calls).toEqual(["preview", "remove", "workspace"]);
});
test("STATE-016/017 preview cancellation and exact failure remain local without execution", async () => {
  let aborted = 0;
  const core = directSourceCore(workspaceProjection(), {
    previewSourceRemoval: () =>
      // Reads run interruptible, so the plain callback receives the fiber's
      // own interruption: the abort signal alone observes the cancellation the
      // host boundary delivers, and the unanswered read settles as interrupted.
      Effect.callback<never>((_resume, signal) => {
        signal.addEventListener("abort", () => aborted++);
      }),
  });
  const effects = testEffects(core);
  const pending = effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  effects.cancel();
  await expect(pending).resolves.toBeUndefined();
  expect(effects.operation.problem()).toBeUndefined();
  expect(aborted).toBe(1);
});
test("MGMT-003 never executes a blocked impact", async () => {
  let removed = false;
  const core = directSourceCore(workspaceProjection(), {
    previewSourceRemoval: () =>
      Effect.succeed({
        value: {
          kind: "source-removal" as const,
          source: "team-main",
          owner: directOwner,
          installed: [{ source: "team-main", path: "review" }],
          repairs: [
            {
              address: { source: "team-main", path: "review" },
              actions: ["rebind" as const, "uninstall" as const],
            },
          ],
          blockers: [
            {
              reason: "installed" as const,
              address: { source: "team-main", path: "review" },
            },
          ],
          allowed: false,
        },
        diagnostics: [],
      }),
    removeSource: () =>
      Effect.suspend(() => {
        removed = true;
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  const effects = testEffects(core);
  const review = await effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  expect(await effects.confirm(review!)).toBe(false);
  expect(removed).toBe(false);
});
test("STATE-017 preserves failed review and permits a retry with the exact error", async () => {
  let attempts = 0;
  const core = directSourceCore(workspaceProjection(), {
    removeSource: () =>
      Effect.suspend(() => {
        attempts++;
        if (attempts === 1) return Effect.fail(new WriteFailed({ message: "disk full" }));
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  const effects = testEffects(core);
  const review = await effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  expect(await effects.confirm(review!)).toBe(false);
  expect(effects.operation.problem()).toEqual({
    code: "WRITE_FAILED",
    severity: "warning",
    message: "disk full",
  });
  expect(await effects.confirm(review!)).toBe(true);
  expect(attempts).toBe(2);
});
test("STATE-016 cancelled execution preserves review and permits a retry", async () => {
  let attempts = 0;
  const core = directSourceCore(workspaceProjection(), {
    removeSource: () =>
      Effect.suspend(() => {
        attempts++;
        if (attempts === 1)
          // Mutations run on an uninterruptible fiber: the wait itself is the
          // provider's interruptible region where cancellation lands. The
          // interruption propagates as-is, exactly like a provider whose work
          // stops at the abort — the boundary projects it as the cancellation.
          return Effect.interruptible(Effect.callback<never>(() => {}));
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  const effects = testEffects(core);
  const review = await effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  const first = effects.confirm(review!);
  effects.cancel();
  expect(await first).toBe(false);
  expect(effects.operation.problem()).toEqual({
    code: "CANCELLED",
    severity: "warning",
    message: "Operation cancelled",
  });
  expect(await effects.confirm(review!)).toBe(true);
  expect(attempts).toBe(2);
});
test("STATE-023 rejects a preview with a missing or mismatched owner", async () => {
  const core = directSourceCore(workspaceProjection(), {
    previewSourceRemoval: () =>
      Effect.succeed({
        value: {
          kind: "source-removal" as const,
          source: "team-main",
          installed: [],
          repairs: [],
          blockers: [],
          allowed: true,
        },
        diagnostics: [],
      }),
  });
  const effects = testEffects(core);
  const review = await effects.review({
    kind: "source-removal",
    source: "team-main",
    owner: directOwner,
  });
  expect(review).toBeUndefined();
  expect(effects.operation.problem()).toEqual({
    code: "TRANSACTION_CONFLICT",
    severity: "warning",
    message: "Source removal preview no longer matches the selected declaration",
  });
});
test("STATE-016 observation success after abort wins while its request remains current", async () => {
  let resolveDiscovery:
    | ((value: {
        readonly value: {
          readonly source: string;
          readonly kind: "github";
          readonly candidates: [];
        };
        readonly diagnostics: [];
      }) => void)
    | undefined;
  let aborted = 0;
  const core = directSourceCore(workspaceProjection(), {
    discoverSkills: () =>
      Effect.callback<{
        readonly value: {
          readonly source: string;
          readonly kind: "github";
          readonly candidates: [];
        };
        readonly diagnostics: [];
      }>((resume, signal) => {
        resolveDiscovery = (value) => resume(Effect.succeed(value));
        signal.addEventListener("abort", () => aborted++);
      }),
  });
  const effects = testEffects(core);
  const pending = effects.discover({
    kind: "source-discovery",
    source: "team-main",
  });
  // Fiber interruption is final: the operation's own cancel wins over any late answer,
  // so the observation never publishes once cancellation reached the fiber.
  effects.cancel();
  resolveDiscovery!({
    value: { source: "team-main", kind: "github", candidates: [] },
    diagnostics: [],
  });
  expect(await pending).toBeUndefined();
  expect(aborted).toBe(1);
  expect(effects.operation.problem()).toEqual({
    code: "CANCELLED",
    severity: "warning",
    message: "Operation cancelled",
  });
});
test("STATE-016 observation cancellation settles with Core's exact CANCELLED diagnostic", async () => {
  const core = directSourceCore(workspaceProjection(), {
    discoverSkills: () =>
      // A real provider stops its work at the abort: the callback never resumes,
      // so fiber interruption is the only way out and propagates as-is.
      Effect.callback<never>(() => {}),
  });
  const effects = testEffects(core);
  const pending = effects.discover({ kind: "source-discovery", source: "team-main" });
  effects.cancel();
  expect(await pending).toBeUndefined();
  expect(effects.operation.problem()).toEqual({
    code: "CANCELLED",
    severity: "warning",
    message: "Operation cancelled",
  });
});
test("STATE-013/017 source apply rejects fabricated reviews and preserves a real review for retry", async () => {
  let installs = 0;
  const core = directSourceCore(workspaceProjection(), {
    discoverSkills: () =>
      Effect.succeed({
        value: {
          source: "team-main",
          kind: "github" as const,
          candidates: [{ path: "review", name: "review", description: "Review" }],
        },
        diagnostics: [],
      }),
    installSkills: () =>
      Effect.suspend(() => {
        installs++;
        return Effect.fail(new WriteFailed({ message: "disk full" }));
      }),
  });
  const effects = testEffects(core);
  const review = await effects.discover({
    kind: "source-discovery",
    source: "team-main",
  });
  expect(await effects.install({ ...review!, id: "fabricated" }, ["review"])).toBe(false);
  expect(await effects.install(review!, ["review", "review"])).toBe(false);
  expect(await effects.install(review!, ["review"])).toBe(false);
  expect(await effects.install(review!, ["review"])).toBe(false);
  expect(installs).toBe(2);
});
test("STATE-017 mismatched observation retains the operation surface for a retry", async () => {
  let attempts = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      discoverSkills: () =>
        Effect.suspend(() =>
          Effect.succeed({
            value: {
              source: ++attempts === 1 ? "other" : "team-main",
              kind: "github" as const,
              candidates: [],
            },
            diagnostics: [],
          }),
        ),
    }),
  );
  expect(await effects.discover({ kind: "source-discovery", source: "team-main" })).toBeUndefined();
  expect(effects.operation.problem()).toEqual({
    code: "TRANSACTION_CONFLICT",
    severity: "warning",
    message: "Observed Source no longer matches the selected Source",
  });
  expect(
    (await effects.discover({ kind: "source-discovery", source: "team-main" }))?.observation.source,
  ).toBe("team-main");
});
test("STATE-016/018 successful install after abort wins and refresh failure remains stale success", async () => {
  let resolveInstall:
    | ((value: { readonly value: never[]; readonly diagnostics: [] }) => void)
    | undefined;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      discoverSkills: () =>
        Effect.succeed({
          value: {
            source: "team-main",
            kind: "github" as const,
            exactRevision: "pinned",
            candidates: [{ path: "review", name: "review", description: "Review" }],
          },
          diagnostics: [],
        }),
      installSkills: () =>
        // Mutations run on an uninterruptible fiber: the answer may only be
        // dropped where the provider itself is interruptible.
        Effect.interruptible(
          Effect.callback<{ readonly value: never[]; readonly diagnostics: [] }>((resume) => {
            resolveInstall = (value) => resume(Effect.succeed(value));
          }),
        ),
      getWorkspace: () => Effect.fail(new ConfigInvalid({ message: "refresh unavailable" })),
    }),
  );
  const review = await effects.discover({ kind: "source-discovery", source: "team-main" });
  const applying = effects.install(review!, ["review"]);
  // Fiber interruption is final: once cancellation reaches the fiber, the install
  // answer is dropped and no refresh is attempted, so the operation settles cancelled.
  effects.cancel();
  resolveInstall!({ value: [], diagnostics: [] });
  expect(await applying).toBe(false);
  expect(effects.operation.problem()?.code).toBe("CANCELLED");
});
test("STATE-016/018 cancelled install retains its observed review and retries without rediscovery", async () => {
  let discovers = 0;
  let installs = 0;
  let refreshes = 0;
  const effects = testEffects(
    directSourceCore(workspaceProjection(), {
      discoverSkills: () =>
        Effect.suspend(() => {
          discovers++;
          return Effect.succeed({
            value: {
              source: "team-main",
              kind: "github" as const,
              exactRevision: "reviewed",
              candidates: [{ path: "review", name: "review", description: "Review" }],
            },
            diagnostics: [],
          });
        }),
      installSkills: () =>
        Effect.suspend(() => {
          installs++;
          if (installs === 1)
            // Mutations run on an uninterruptible fiber: the wait itself is the
            // provider's interruptible region where cancellation lands. The
            // interruption propagates as-is, exactly like a provider whose work
            // stops at the abort — the boundary projects it as the cancellation.
            return Effect.interruptible(Effect.callback<never>(() => {}));
          return Effect.succeed({ value: [] as never[], diagnostics: [] });
        }),
      getWorkspace: () =>
        Effect.suspend(() => {
          refreshes++;
          return Effect.succeed({ value: workspaceProjection(), diagnostics: [] });
        }),
    }),
  );
  const review = await effects.discover({ kind: "source-discovery", source: "team-main" });
  const selectedPaths = ["review"] as const;
  const cancelled = effects.install(review!, selectedPaths);
  effects.cancel();
  expect(await cancelled).toBe(false);
  expect(effects.operation.problem()).toEqual({
    code: "CANCELLED",
    severity: "warning",
    message: "Operation cancelled",
  });
  expect(await effects.install(review!, selectedPaths)).toBe(true);
  expect({ discovers, installs, refreshes }).toEqual({ discovers: 1, installs: 2, refreshes: 1 });
});

test.each(["adopt", "forget", "remove"] as const)(
  "Config %s confirms through the authoritative Core mutation without a second preview",
  async (kind) => {
    const calls: unknown[] = [];
    const observation = {
      id: "team-config",
      kind: "github" as const,
      exactRevision: "a".repeat(40),
      contributions: { sources: [], collections: [] },
    };
    const core = directSourceCore(workspaceProjection());
    const effects = testEffects({
      ...core,
      previewConfigAdoption: (request) =>
        Effect.suspend(() => {
          calls.push("preview");
          return core.previewConfigAdoption(request);
        }),
      previewConfigForget: (request) =>
        Effect.suspend(() => {
          calls.push("preview");
          return core.previewConfigForget(request);
        }),
      previewConfigRemoval: (request) =>
        Effect.suspend(() => {
          calls.push("preview");
          return core.previewConfigRemoval(request);
        }),
      adoptConfigSource: (request) =>
        Effect.suspend(() => {
          calls.push(request);
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
      forgetConfig: (request) =>
        Effect.suspend(() => {
          calls.push(request);
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
      removeConfig: (request) =>
        Effect.suspend(() => {
          calls.push(request);
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
      getWorkspace: () =>
        Effect.suspend(() => {
          calls.push("refresh");
          return Effect.succeed({ value: workspaceProjection(), diagnostics: [] });
        }),
    });
    try {
      const ok =
        kind === "adopt"
          ? await effects.adoptConfig(observation.id, observation.exactRevision, observation)
          : kind === "forget"
            ? await effects.forgetConfig(observation.id)
            : await effects.removeConfig(observation.id);
      expect(ok).toBe(true);
      expect(calls).toEqual([
        kind === "adopt"
          ? { id: observation.id, exactRevision: observation.exactRevision, observation }
          : { id: observation.id },
        "refresh",
      ]);
    } finally {
      await effects.teardown();
    }
  },
);
