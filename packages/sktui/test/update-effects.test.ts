import { expect, onTestFinished, test } from "bun:test";
import {
  ProviderUnavailable,
  WriteFailed,
  type DiscoveryObservation,
  type WorkspaceView,
  type UpdateObservation,
} from "@skctl/core";
import { Effect } from "effect";
import { createTuiSession } from "../src/session";
import type { ProjectionOutcomes } from "../src/projection";
import { testCoreRuntime } from "./test-core-runtime";
import { testEffects, testProjection } from "./direct-source.fixture";
import { directOwner, directSourceCore } from "./direct-source.fixture";
import { deriveUpdateScope as buildUpdateScope } from "../src/updates/scope";
import { workspaceProjection } from "./direct-source.fixture";

/** Session wiring with publication evidence: the projection outcome hook records
 *  what the host would paint without weakening the session's own stale guards. */
function testEffectsWithPublication(
  core: ReturnType<typeof directSourceCore>,
  publish: (snapshot: WorkspaceView) => void,
) {
  const { projection, operation } = testProjection();
  const outcomes: ProjectionOutcomes = {
    ...projection.outcomes,
    applyProjection: (snapshot) => {
      projection.outcomes.applyProjection(snapshot);
      publish(snapshot);
    },
  };
  const host = testCoreRuntime();
  const session = createTuiSession(core, operation, outcomes, host.boundary, host.environment);
  onTestFinished(() => host.onSessionTeardown(Promise.try(session.teardown)));
  return { ...session, operation };
}

const observation = (source: string, paths: string[], exactRevision = "a".repeat(40)) => ({
  source,
  kind: "github" as const,
  baseline: `baseline:${source}`,
  exactRevision,
  changed: paths.map((path) => ({ path, name: path, description: path })),
  added: [],
  removed: [],
  unchanged: [],
});
for (const kind of ["github", "local"] as const) {
  test(`UPDATES Skill submission forwards each fresh opaque ${kind} baseline with its exact selection`, async () => {
    const snapshot = projection(["team-main"], ["guide", "reference"]);
    const core = directSourceCore(snapshot);
    let captured: UpdateObservation = {
      ...observation("team-main", ["guide", "reference"]),
      kind,
      exactRevision: kind === "local" ? undefined : "c".repeat(40),
      baseline: "opaque-reviewed-token",
    };
    const requests: unknown[] = [];
    const effects = testEffects({
      ...core,
      checkUpdate: () => Effect.suspend(() => Effect.succeed({ value: captured, diagnostics: [] })),
      updateSkills: (request) =>
        Effect.suspend(() => {
          requests.push(request);
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    });
    const address = { source: "team-main", path: "guide" };
    effects.selectUpdatesScope({ kind: "skill", address }, snapshot);
    expect(await effects.submitUpdates([{ ...address, path: "reference" }])).toBe(false);
    expect(await effects.submitUpdates([address, address])).toBe(false);
    expect(requests).toEqual([]);
    expect(await effects.submitUpdates([address])).toBe(true);
    expect(requests).toEqual([
      {
        source: "team-main",
        paths: ["guide"],
        ...(kind === "local" ? {} : { exactRevision: captured.exactRevision }),
        expectedBaseline: captured.baseline,
      },
    ]);
    captured = {
      ...captured,
      exactRevision: kind === "local" ? undefined : "d".repeat(40),
      baseline: "new-opaque-token",
    };
    expect(await effects.submitUpdates([address])).toBe(true);
    expect(requests[1]).toEqual({
      source: "team-main",
      paths: ["guide"],
      ...(kind === "local" ? {} : { exactRevision: "d".repeat(40) }),
      expectedBaseline: "new-opaque-token",
    });
    effects.teardown();
  });
}
test("UPDATES submission forwards Core's required installed-comparison baseline", async () => {
  const snapshot = projection();
  const core = directSourceCore(snapshot);
  const requests: unknown[] = [];
  const effects = testEffects({
    ...core,
    checkUpdate: () =>
      Effect.succeed({ value: observation("team-main", ["guide"]), diagnostics: [] }),
    updateSkills: (request) =>
      Effect.suspend(() => {
        requests.push(request);
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  effects.selectUpdatesScope({ kind: "source", source: "team-main" }, snapshot);
  expect(await effects.submitUpdates([{ source: "team-main", path: "guide" }])).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    source: "team-main",
    paths: ["guide"],
    exactRevision: "a".repeat(40),
  });
  expect(requests[0]).toHaveProperty("expectedBaseline", "baseline:team-main");
  effects.teardown();
});
test("MGMT-007/008 canonical Source submission updates only selected changed roots without install or removal", async () => {
  const snapshot = projection(["team-main"], ["guide", "reference", "old", "same"]);
  const calls: unknown[] = [];
  let unrelatedMutations = 0;
  const core = directSourceCore(snapshot, {
    checkUpdate: () =>
      Effect.succeed({
        value: {
          ...observation("team-main", ["guide", "reference"], "observed-commit"),
          added: [{ path: "new", name: "new", description: "New" }],
          removed: [{ path: "old", name: "old", description: "Removed" }],
          unchanged: [{ path: "same", name: "same", description: "Unchanged" }],
        },
        diagnostics: [],
      }),
    installSkills: () =>
      Effect.suspend(() => {
        unrelatedMutations++;
        return Effect.die(new Error("Updates must not install roots"));
      }),
    uninstallSkills: () =>
      Effect.suspend(() => {
        unrelatedMutations++;
        return Effect.die(new Error("Updates must retain removed roots"));
      }),
    updateSkills: (request) =>
      Effect.suspend(() => {
        calls.push(request);
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
    removeSource: () =>
      Effect.suspend(() => {
        unrelatedMutations++;
        return Effect.die(new Error("Updates must retain the Source"));
      }),
  });
  const effects = testEffects(core);
  const state = effects.selectUpdatesScope({ kind: "source", source: "team-main" }, snapshot)!;
  await effects.checkUpdates();
  expect(effects.updatesSubmittable()).toEqual([
    { source: "team-main", path: "guide" },
    { source: "team-main", path: "reference" },
  ]);
  expect(await effects.submitUpdates([])).toBe(false);
  expect(await effects.submitUpdates([{ source: "team-main", path: "new" }])).toBe(false);
  expect(calls).toEqual([]);
  expect(
    await effects.submitUpdates([
      { source: "team-main", path: "guide" },
      { source: "team-main", path: "old" },
      { source: "team-main", path: "same" },
    ]),
  ).toBe(false);
  expect(calls).toEqual([
    {
      source: "team-main",
      paths: ["guide"],
      exactRevision: "observed-commit",
      expectedBaseline: "baseline:team-main",
    },
  ]);
  expect(effects.updateRun()?.results.map((result) => result.status)).toEqual([
    "updated",
    "failed",
    "unchanged",
  ]);
  expect(state.scope.addresses).toEqual(snapshot.installedSkills.map((skill) => skill.address));
  expect(unrelatedMutations).toBe(0);
  effects.teardown();
});
function projection(sources = ["team-main"], paths = ["guide"]): WorkspaceView {
  const base = workspaceProjection({ includeContribution: false });
  return {
    ...base,
    installedSkills: sources.flatMap((source) =>
      paths.map((path) => ({
        address: { source, path },
        name: "guide",
        description: "Guide",
        owner: { source, health: "healthy" as const, relevantRemoteRevision: "b".repeat(40) },
        collections: [],
        selectors: [],
        selectorViews: { status: "complete" as const, values: [] },
        aliases: [],
        problems: [],
      })),
    ),
    effective: {
      ...base.effective,
      sources: sources.map((id) => ({ ...base.effective.sources[0]!, id })),
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  return {
    promise: new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    }),
    resolve,
    reject,
  };
}
test("UPDATES controller stops a read-only check without publishing its late result or checking later Sources", async () => {
  const initial = projection(["first", "second"]);
  type Reply = { value: UpdateObservation; diagnostics: [] };
  const check = deferred<Reply>();
  const checks: string[] = [];
  let signal: AbortSignal | undefined;
  let updates = 0;
  const controller = testEffects(
    directSourceCore(initial, {
      getWorkspace: () => Effect.succeed({ value: initial, diagnostics: [] }),
      checkUpdate: ({ source }) =>
        Effect.suspend(() => {
          checks.push(source);
          return Effect.callback<Reply>((resume, callbackSignal) => {
            signal = callbackSignal;
            void check.promise.then((value) => resume(Effect.succeed(value)));
          });
        }),
      updateSkills: () =>
        Effect.suspend(() => {
          updates++;
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    }),
  );
  const state = controller.selectUpdatesScope({ kind: "workspace" }, initial)!;
  const running = controller.checkUpdates();
  expect(checks).toEqual(["first"]);
  expect(state.group("first")?.status).toBe("checking");
  expect(controller.stopUpdateChecks()).toBe(true);
  expect(signal?.aborted).toBe(true);
  check.resolve({ value: observation("first", ["guide"]), diagnostics: [] });
  expect(await running).toBe(false);
  expect(state.group("first")?.observation).toBeUndefined();
  expect(state.group("second")?.status).toBe("cancelled");
  expect(state.eligible()).toEqual([]);
  expect(checks).toEqual(["first"]);
  expect(updates).toBe(0);
  expect(controller.checkingActive()).toBe(false);
});
test("UPDATES controller blocks stale public scope before update and never submits an unchecked source", async () => {
  const initial = projection(["first"]);
  const stale = projection([]);
  let updates = 0;
  const controller = testEffects(
    directSourceCore(initial, {
      getWorkspace: () => Effect.succeed({ value: stale, diagnostics: [] }),
      checkUpdate: () => Effect.succeed({ value: observation("first", []), diagnostics: [] }),
      updateSkills: () =>
        Effect.suspend(() => {
          updates++;
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    }),
  );
  const state = controller.selectUpdatesScope({ kind: "workspace" }, initial)!;
  state.observe(observation("first", ["guide"]));
  await controller.submitUpdates();
  expect(updates).toBe(0);
  expect(state.group("first")?.error).toContain("no longer installed");
  const second = testEffects(
    directSourceCore(initial, {
      getWorkspace: () => Effect.succeed({ value: initial, diagnostics: [] }),
      checkUpdate: () => Effect.succeed({ value: observation("first", []), diagnostics: [] }),
      updateSkills: () =>
        Effect.suspend(() => {
          updates++;
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    }),
  );
  second.selectUpdatesScope({ kind: "workspace" }, initial);
  await second.submitUpdates();
  expect(updates).toBe(0);
});
test("UPDATES failed rechecks revoke old observations without blocking another Source or a fresh submission", async () => {
  const initial = projection(["first", "second"]);
  let firstChecks = 0;
  const updates: unknown[] = [];
  const controller = testEffects(
    directSourceCore(initial, {
      getWorkspace: () => Effect.succeed({ value: initial, diagnostics: [] }),
      checkUpdate: ({ source }) =>
        Effect.suspend(() => {
          if (source === "first" && ++firstChecks === 2)
            return Effect.fail(new ProviderUnavailable({ message: "upstream unavailable" }));
          return Effect.succeed({ value: observation(source, ["guide"]), diagnostics: [] });
        }),
      updateSkills: (request) =>
        Effect.suspend(() => {
          updates.push(request);
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    }),
  );
  const state = controller.selectUpdatesScope({ kind: "workspace" }, initial)!;
  await controller.checkUpdates();
  expect(state.group("first")?.observation).toEqual(observation("first", ["guide"]));
  expect(state.eligible()).toEqual(initial.installedSkills.map((skill) => skill.address));
  await controller.checkUpdates();
  expect(state.group("first")?.status).toBe("failed");
  expect(state.group("first")?.failure).toBe("check");
  expect(state.group("first")?.stale).toBe(true);
  expect(state.group("second")?.status).toBe("changed");
  expect(state.eligible()).toEqual([{ source: "second", path: "guide" }]);
  expect(state.selected()).toEqual([]);
  expect(updates).toEqual([]);
  expect(await controller.submitUpdates([{ source: "first", path: "guide" }])).toBe(true);
  expect(firstChecks).toBe(3);
  expect(updates).toEqual([
    {
      source: "first",
      paths: ["guide"],
      exactRevision: "a".repeat(40),
      expectedBaseline: "baseline:first",
    },
  ]);
  expect(state.group("first")).toMatchObject({ status: "succeeded", committed: true });
});
test.each(["before-check", "after-check"] as const)(
  "UPDATES refuses installed revision drift %s without blocking another selected Source",
  async (timing) => {
    const initial = projection(["first", "second"]);
    const revised = {
      ...initial,
      installedSkills: initial.installedSkills.map((skill) =>
        skill.address.source === "first"
          ? { ...skill, owner: { ...skill.owner, relevantRemoteRevision: "c".repeat(40) } }
          : skill,
      ),
    };
    const checks: string[] = [];
    const updates: unknown[] = [];
    const published: WorkspaceView[] = [];
    let reads = 0;
    const controller = testEffectsWithPublication(
      directSourceCore(initial, {
        getWorkspace: () =>
          Effect.suspend(() =>
            Effect.succeed({
              value: ++reads >= (timing === "before-check" ? 1 : 2) ? revised : initial,
              diagnostics: [],
            }),
          ),
        checkUpdate: ({ source }) =>
          Effect.suspend(() => {
            checks.push(source);
            return Effect.succeed({ value: observation(source, ["guide"]), diagnostics: [] });
          }),
        updateSkills: (request) =>
          Effect.suspend(() => {
            expect(published).toEqual([]);
            updates.push(request);
            return Effect.succeed({ value: undefined, diagnostics: [] });
          }),
      }),
      (snapshot) => {
        published.push(snapshot);
      },
    );
    const state = controller.selectUpdatesScope({ kind: "workspace" }, initial)!;
    for (const skill of initial.installedSkills) state.toggle(skill.address);
    expect(await controller.submitUpdates()).toBe(false);
    expect(checks).toEqual(timing === "before-check" ? ["second"] : ["first", "second"]);
    expect(updates).toEqual([
      {
        source: "second",
        paths: ["guide"],
        exactRevision: "a".repeat(40),
        expectedBaseline: "baseline:second",
      },
    ]);
    expect(state.group("first")?.status).toBe("failed");
    expect(state.group("first")?.error).toContain("installed revision changed");
    expect(state.group("first")?.committed).toBeUndefined();
    expect(state.group("second")).toMatchObject({ status: "succeeded", committed: true });
    expect(controller.updateRun()?.results.map((result) => result.status)).toEqual([
      "failed",
      "updated",
    ]);
    expect(controller.updateRun()?.results[0]).toMatchObject({
      status: "failed",
      issue: { kind: "scope" },
    });
    expect(state.scope.addresses).toEqual(initial.installedSkills.map((skill) => skill.address));
    expect(state.selected()).toEqual([{ source: "first", path: "guide" }]);
    expect(state.eligible()).toEqual([]);
    expect(published).toEqual([revised]);
  },
);
test("UPDATES controller teardown never publishes a late fulfilled update", async () => {
  const initial = projection(["first"]);
  const pending = deferred<{
    value: undefined;
    diagnostics: [];
  }>();
  const started = deferred<void>();
  let signal: AbortSignal | undefined;
  let reads = 0;
  const published: WorkspaceView[] = [];
  const controller = testEffectsWithPublication(
    directSourceCore(initial, {
      getWorkspace: () =>
        Effect.suspend(() => {
          reads++;
          return Effect.succeed({ value: initial, diagnostics: [] });
        }),
      checkUpdate: () =>
        Effect.succeed({ value: observation("first", ["guide"]), diagnostics: [] }),
      updateSkills: () =>
        Effect.interruptible(
          Effect.callback<{ value: undefined; diagnostics: [] }>((resume, callbackSignal) => {
            signal = callbackSignal;
            started.resolve();
            void pending.promise.then((value) => resume(Effect.succeed(value)));
          }),
        ),
    }),
    (snapshot) => {
      published.push(snapshot);
    },
  );
  const state = controller.selectUpdatesScope({ kind: "workspace" }, initial)!;
  state.toggle({ source: "first", path: "guide" });
  const running = controller.submitUpdates();
  await started.promise;
  expect(controller.updatesActive()).toBe(true);
  expect(signal?.aborted).toBe(false);
  expect(reads).toBe(2);
  const before = {
    run: controller.updateRun(),
    groups: state.groups(),
    selected: state.selected(),
  };
  controller.teardown();
  expect(signal?.aborted).toBe(true);
  expect(controller.updatesActive()).toBe(false);
  pending.resolve({ value: undefined, diagnostics: [] });
  expect(await running).toBe(false);
  expect(reads).toBe(2);
  expect(published).toEqual([]);
  expect(controller.updateRun()).toBe(before.run);
  expect(state.groups()).toBe(before.groups);
  expect(state.selected()).toBe(before.selected);
  expect(state.group("first")?.committed).toBeUndefined();
  expect(controller.updatesActive()).toBe(false);
});
test("UPDATES effects own one persistent same-scope draft and do not check automatically", async () => {
  const snapshot = projection(["first"]);
  let checks = 0;
  const core = directSourceCore(snapshot);
  const effects = testEffects({
    ...core,
    checkUpdate: () =>
      Effect.suspend(() => {
        checks++;
        return Effect.succeed({ value: observation("first", ["guide"]), diagnostics: [] });
      }),
  });
  const first = effects.selectUpdatesScope({ kind: "workspace" }, snapshot)!;
  expect(checks).toBe(0);
  await effects.checkUpdates();
  expect(first.selected()).toEqual([]);
  first.toggle({ source: "first", path: "guide" });
  const same = effects.selectUpdatesScope({ kind: "workspace" }, snapshot)!;
  expect(same).toBe(first);
  expect(same.selected()).toEqual([{ source: "first", path: "guide" }]);
  expect(checks).toBe(1);
  effects.teardown();
});
test("UPDATES effects checks stay background and a late cancelled result cannot block foreground work", async () => {
  const snapshot = projection(["team-main"]);
  const core = directSourceCore(snapshot);
  const check = deferred<{
    value: UpdateObservation;
    diagnostics: [];
  }>();
  const discovery = deferred<{
    value: DiscoveryObservation;
    diagnostics: [];
  }>();
  let signal: AbortSignal | undefined;
  const effects = testEffects({
    ...core,
    checkUpdate: () =>
      Effect.callback<{ value: UpdateObservation; diagnostics: [] }>((resume) => {
        void check.promise.then((value) => resume(Effect.succeed(value)));
      }),
    discoverSkills: () =>
      Effect.callback<{ value: DiscoveryObservation; diagnostics: [] }>(
        (resume, callbackSignal) => {
          signal = callbackSignal;
          void discovery.promise.then(
            (value) => resume(Effect.succeed(value)),
            // A rejected discovery stands for the provider stopping at the abort:
            // the only honest settlement left is the interruption itself.
            () => resume(Effect.interrupt),
          );
        },
      ),
  });
  effects.selectUpdatesScope({ kind: "workspace" }, snapshot);
  const running = effects.checkUpdates();
  expect(effects.pending()).toBe(false);
  const foreground = effects.discover({ kind: "source-discovery", source: "team-main" });
  expect(effects.pending()).toBe(true);
  effects.cancel();
  expect(signal?.aborted).toBe(true);
  effects.stopUpdateChecks();
  check.resolve({ value: observation("team-main", ["guide"]), diagnostics: [] });
  discovery.reject();
  await Promise.all([running, foreground]);
  expect(effects.pending()).toBe(false);
  const source = effects.selectUpdatesScope({ kind: "workspace" }, snapshot)!;
  expect(source.group("team-main")?.observation).toBeUndefined();
  expect(effects.updatesSubmittable()).toEqual([]);
  expect(
    await effects.review({ kind: "source-removal", source: "team-main", owner: directOwner }),
  ).toBeDefined();
  expect(effects.pending()).toBe(false);
  effects.teardown();
});
test("UPDATES retained drafts do not revive changed work after an update attempt or public revision drift", async () => {
  const original = projection(["first"]);
  const drifted = {
    ...original,
    installedSkills: original.installedSkills.map((skill) => ({
      ...skill,
      owner: { ...skill.owner, relevantRemoteRevision: "c".repeat(40) },
    })),
  };
  const core = directSourceCore(original);
  let updates = 0;
  const effects = testEffects({
    ...core,
    getWorkspace: () => Effect.succeed({ value: original, diagnostics: [] }),
    checkUpdate: () => Effect.succeed({ value: observation("first", ["guide"]), diagnostics: [] }),
    updateSkills: () =>
      Effect.suspend(() => {
        updates++;
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  effects.selectUpdatesScope({ kind: "workspace" }, original);
  await effects.checkUpdates();
  await effects.submitUpdates();
  expect(updates).toBe(1);
  const afterAttempt = effects.selectUpdatesScope({ kind: "source", source: "first" }, original)!;
  expect(afterAttempt.group("first")?.observation).toBeUndefined();
  effects.selectUpdatesScope({ kind: "workspace" }, original);
  await effects.checkUpdates();
  const driftedScope = effects.selectUpdatesScope({ kind: "source", source: "first" }, drifted)!;
  expect(driftedScope.group("first")?.status).toBe("failed");
  expect(effects.updatesSubmittable()).toEqual([]);
});
test("UPDATES effects submit only an explicit current-group subset and preserve other selected sources", async () => {
  const snapshot = projection(["first", "second"], ["guide", "reference"]);
  const core = directSourceCore(snapshot);
  const updates: unknown[] = [];
  const effects = testEffects({
    ...core,
    getWorkspace: () => Effect.succeed({ value: snapshot, diagnostics: [] }),
    checkUpdate: ({ source }) =>
      Effect.succeed({
        value: observation(
          source,
          ["guide", "reference"],
          source === "first" ? "a".repeat(40) : "b".repeat(40),
        ),
        diagnostics: [],
      }),
    updateSkills: (request) =>
      Effect.suspend(() => {
        updates.push(request);
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  const state = effects.selectUpdatesScope({ kind: "workspace" }, snapshot)!;
  await effects.checkUpdates();
  expect(state.selected()).toEqual([]);
  for (const skill of snapshot.installedSkills) state.toggle(skill.address);
  expect(state.selected()).toHaveLength(4);
  expect(
    await effects.submitUpdates([
      { source: "first", path: "guide" },
      { source: "first", path: "reference" },
    ]),
  ).toBe(true);
  expect(updates).toEqual([
    {
      source: "first",
      paths: ["guide", "reference"],
      exactRevision: "a".repeat(40),
      expectedBaseline: "baseline:first",
    },
  ]);
  expect(state.selected()).toEqual([
    { source: "second", path: "guide" },
    { source: "second", path: "reference" },
  ]);
  expect(state.group("second")?.status).toBe("changed");
  effects.teardown();
});
test("UPDATES controller rejects requested addresses outside the bounded draft without widening", async () => {
  const snapshot = projection(["first"]);
  let updates = 0;
  const controller = testEffects(
    directSourceCore(snapshot, {
      getWorkspace: () => Effect.succeed({ value: snapshot, diagnostics: [] }),
      checkUpdate: () => Effect.succeed({ value: observation("first", []), diagnostics: [] }),
      updateSkills: () =>
        Effect.suspend(() => {
          updates++;
          return Effect.succeed({ value: undefined, diagnostics: [] });
        }),
    }),
  );
  const state = controller.selectUpdatesScope({ kind: "workspace" }, snapshot)!;
  state.observe(observation("first", ["guide"]));
  state.toggle({ source: "first", path: "guide" });
  expect(await controller.submitUpdates([{ source: "first", path: "outside-scope" }])).toBe(false);
  expect(updates).toBe(0);
  expect(state.selected()).toEqual([{ source: "first", path: "guide" }]);
});
test("UPDATES invalidates only attempted Source observations after an ambiguous failed subset submit", async () => {
  const snapshot = projection(["first", "second"]);
  const core = directSourceCore(snapshot);
  const effects = testEffects({
    ...core,
    getWorkspace: () => Effect.succeed({ value: snapshot, diagnostics: [] }),
    checkUpdate: ({ source }) =>
      Effect.succeed({
        value: observation(source, ["guide"]),
        diagnostics: [],
      }),
    updateSkills: ({ source }) =>
      Effect.suspend(() => {
        // A publish whose outcome cannot be confirmed is WriteFailed's real
        // meaning in updateSkills' own error union.
        if (source === "first")
          return Effect.fail(new WriteFailed({ message: "publication outcome unknown" }));
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  const state = effects.selectUpdatesScope({ kind: "workspace" }, snapshot)!;
  await effects.checkUpdates();
  await effects.submitUpdates([{ source: "first", path: "guide" }]);
  expect(state.group("first")?.status).toBe("partial");
  expect(state.group("second")?.status).toBe("changed");
  const secondScope = effects.selectUpdatesScope({ kind: "source", source: "second" }, snapshot)!;
  expect(secondScope.group("second")?.observation).toBeDefined();
  const firstScope = effects.selectUpdatesScope({ kind: "source", source: "first" }, snapshot)!;
  expect(firstScope.group("first")?.observation).toBeUndefined();
  expect(effects.updatesSubmittable()).toEqual([]);
});
test("UPDATES retains reviewed observations when a valid subset is refused before lane acquisition", async () => {
  const snapshot = projection(["first"]);
  const core = directSourceCore(snapshot);
  const competing = deferred<{
    value: DiscoveryObservation;
    diagnostics: [];
  }>();
  const effects = testEffects({
    ...core,
    getWorkspace: () => Effect.succeed({ value: snapshot, diagnostics: [] }),
    checkUpdate: () => Effect.succeed({ value: observation("first", ["guide"]), diagnostics: [] }),
    discoverSkills: () =>
      Effect.callback<{ value: DiscoveryObservation; diagnostics: [] }>((resume) => {
        void competing.promise.then((value) => resume(Effect.succeed(value)));
      }),
  });
  effects.selectUpdatesScope({ kind: "workspace" }, snapshot);
  await effects.checkUpdates();
  const foregroundRequest = effects.discover({ kind: "source-discovery", source: "first" });
  expect(effects.pending()).toBe(true);
  expect(await effects.submitUpdates([{ source: "first", path: "guide" }])).toBe(false);
  competing.resolve({
    value: { source: "first", kind: "github", candidates: [] },
    diagnostics: [],
  });
  await foregroundRequest;
  const reentered = effects.selectUpdatesScope({ kind: "source", source: "first" }, snapshot)!;
  expect(reentered.group("first")?.observation).toBeDefined();
  expect(effects.updatesSubmittable()).toEqual([{ source: "first", path: "guide" }]);
  effects.teardown();
});
test("UPDATES effects preserve a source exclusion across an intervening Skill scope and restore the exact prior draft", () => {
  const snapshot = projection(["first"], ["guide", "reference"]);
  const core = directSourceCore(snapshot);
  const effects = testEffects(core);
  const source = effects.selectUpdatesScope({ kind: "source", source: "first" }, snapshot)!;
  source.observe(observation("first", ["guide", "reference"]));
  source.toggle({ source: "first", path: "guide" });
  expect(source.selected()).toEqual([{ source: "first", path: "guide" }]);
  const skill = effects.selectUpdatesScope(
    { kind: "skill", address: { source: "first", path: "guide" } },
    snapshot,
  )!;
  expect(skill).not.toBe(source);
  const restored = effects.selectUpdatesScope({ kind: "source", source: "first" }, snapshot)!;
  expect(restored).toBe(source);
  expect(restored.selected()).toEqual([{ source: "first", path: "guide" }]);
});
test("UPDATES Effects restore rejects a retained draft whose checked public facts drift", () => {
  const snapshot = projection(["first"]);
  const drifted = {
    ...snapshot,
    installedSkills: snapshot.installedSkills.map((skill) => ({
      ...skill,
      owner: { ...skill.owner, relevantRemoteRevision: "d".repeat(40) },
    })),
  };
  const effects = testEffects(directSourceCore(snapshot));
  const source = effects.selectUpdatesScope({ kind: "source", source: "first" }, snapshot)!;
  source.observe(observation("first", ["guide"]));
  source.rebaseCheckedScope(buildUpdateScope(snapshot, source.scope.entry), "first");
  effects.selectUpdatesScope({ kind: "workspace" }, snapshot);
  const restored = effects.restoreUpdatesScope(source, drifted)!;
  expect(restored).toBe(source);
  expect(restored.group("first")?.status).toBe("failed");
  expect(restored.selected()).toEqual([]);
});
test("UPDATES Effects invalidate another retained scope after an actual source submission", async () => {
  const snapshot = projection(["first"]);
  const core = directSourceCore(snapshot);
  const effects = testEffects({
    ...core,
    getWorkspace: () => Effect.succeed({ value: snapshot, diagnostics: [] }),
    checkUpdate: () => Effect.succeed({ value: observation("first", ["guide"]), diagnostics: [] }),
    updateSkills: () => Effect.succeed({ value: undefined, diagnostics: [] }),
  });
  const source = effects.selectUpdatesScope({ kind: "source", source: "first" }, snapshot)!;
  await effects.checkUpdates();
  source.toggle({ source: "first", path: "guide" });
  const skill = effects.selectUpdatesScope(
    { kind: "skill", address: { source: "first", path: "guide" } },
    snapshot,
  )!;
  await effects.submitUpdates([{ source: "first", path: "guide" }]);
  expect(skill.group("first")?.status).toBe("succeeded");
  const restored = effects.restoreUpdatesScope(source, snapshot)!;
  expect(restored.group("first")?.observation).toBeUndefined();
  expect(restored.group("first")?.status).toBe("failed");
  expect(effects.updatesSubmittable()).toEqual([]);
});
test("UPDATES submit keeps its initiating workspace targets while baseline revalidation awaits navigation", async () => {
  const snapshot = projection(["first", "second"]);
  let baselineCalls = 0;
  let releaseBaseline!: () => void;
  let markBaselineStarted!: () => void;
  const baselineHeld = new Promise<void>((resolve) => (releaseBaseline = resolve));
  const baselineStarted = new Promise<void>((resolve) => (markBaselineStarted = resolve));
  const updates: unknown[] = [];
  const core = directSourceCore(snapshot);
  const effects = testEffects({
    ...core,
    getWorkspace: () => Effect.succeed({ value: snapshot, diagnostics: [] }),
    checkUpdate: ({ source }) =>
      Effect.succeed({
        value: {
          ...(source === "first" ? observation(source, ["guide"]) : observation(source, [])),
          baseline: "baseline",
        },
        diagnostics: [],
      }),
    getUpdateBaseline: () =>
      Effect.suspend(() => {
        if (++baselineCalls === 1) {
          markBaselineStarted();
          return Effect.callback<{ value: string; diagnostics: [] }>((resume) => {
            void baselineHeld.then(() =>
              resume(Effect.succeed({ value: "baseline", diagnostics: [] })),
            );
          });
        }
        return Effect.succeed({ value: "baseline", diagnostics: [] });
      }),
    updateSkills: (request) =>
      Effect.suspend(() => {
        updates.push(request);
        return Effect.succeed({ value: undefined, diagnostics: [] });
      }),
  });
  effects.selectUpdatesScope({ kind: "workspace" }, snapshot);
  await effects.checkUpdates();
  const submitting = effects.submitUpdates();
  await baselineStarted;
  const sourceB = effects.selectUpdatesScope({ kind: "source", source: "second" }, snapshot)!;
  sourceB.toggle({ source: "second", path: "guide" });
  releaseBaseline();
  await submitting;
  expect(updates).toEqual([
    {
      source: "first",
      paths: ["guide"],
      exactRevision: "a".repeat(40),
      expectedBaseline: "baseline",
    },
  ]);
});
