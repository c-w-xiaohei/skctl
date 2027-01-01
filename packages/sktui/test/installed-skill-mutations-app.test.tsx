import { expect, test } from "bun:test";
import { TextBufferRenderable } from "@opentui/core";
import { mkdir, writeFile } from "node:fs/promises";
import { testRender } from "@opentui/solid";
import { Cause, Effect, Schema } from "effect";
import type { WorkspaceView, OperationResult } from "@skctl/core";
import { App } from "../src/app";
import { directSourceCore, openReaderFromInspector } from "./direct-source.fixture";
import { testCoreRuntime } from "./test-core-runtime";
import { enterLive, openAllInstalledSkills, parsedEnter } from "./reader-test-controls";

/** Mirror of Core's state-lock tag, which @skctl/core does not export as a class.
 *  A locked preview read can genuinely lose the lock race while writing nothing. */
class LockTimeout extends Schema.TaggedError<LockTimeout>()("LOCK_TIMEOUT", {
  message: Schema.String,
}) {}

// The hooks' static contracts are the production functions' inferred success shapes,
// whose arrays are mutable; the exported schema types carry ReadonlyArray instead.
type PreviewedUninstallImpact = Effect.Success<
  ReturnType<typeof import("@skctl/core").previewUninstall>
>["value"];
type PreviewedRebindImpact = Effect.Success<
  ReturnType<typeof import("@skctl/core").previewRebind>
>["value"];
const address = { source: "team-main", path: "guide" };
const membershipOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/collections/engineering/members/guide",
};
const secondMembershipOwner = {
  level: "global" as const,
  file: "/home/user/.config/skctl.jsonc",
  pointer: "/collections/documentation/members/guide-copy",
};
function projection(): WorkspaceView {
  const source = {
    id: "team-main",
    kind: "github" as const,
    origin: "https://github.com/acme/main",
    root: "skills",
    ref: "main",
    provenance: { level: "project" as const },
    selectors: [],
  };
  const replacement = {
    id: "replacement",
    kind: "github" as const,
    origin: "https://github.com/acme/replacement",
    root: "skills",
    ref: "main",
    provenance: { level: "project" as const },
    selectors: [],
  };
  return {
    project: { root: "/workspace/skctl", resolution: "explicit" },
    configs: [
      {
        level: "project",
        file: { status: "valid", file: membershipOwner.file },
        direct: {
          sources: [
            { ...source, ref: { id: source.id, owner: membershipOwner } },
            { ...replacement, ref: { id: replacement.id, owner: membershipOwner } },
          ],
          configSources: [],
          collections: [{ id: "engineering", owner: membershipOwner }],
          collectionUse: [],
          integrations: [],
        },
        contributed: { sources: [], collections: [] },
      },
    ],
    effective: {
      status: "complete",
      sources: [source, replacement],
      collections: ["engineering"],
      use: [],
      useEntries: { collections: [], skills: [] },
      managed: false,
      collectionsView: [
        {
          id: "engineering",
          declared: [membershipOwner],
          repository: { derived: false, producers: [] },
          members: [],
          references: [],
          links: [],
        },
      ],
      agent: { status: "unavailable", integration: [], use: [], reasons: [], catalog: [] },
    },
    installedSkills: [
      {
        address,
        name: "guide",
        description: "Guide",
        owner: { source: "team-main", health: "healthy", relevantRemoteRevision: "abcdef" },
        source,
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" },
        aliases: [],
        problems: [],
      },
    ],
    diagnostics: [],
  };
}
const result = <T,>(value: T): OperationResult<T> => ({ value, diagnostics: [] });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function textIn(renderable: { getChildren(): readonly unknown[] }): string {
  return (
    renderable.getChildren() as {
      getChildren?: () => readonly unknown[];
      plainText?: string;
    }[]
  )
    .flatMap((child) =>
      child instanceof TextBufferRenderable
        ? [child.plainText]
        : child.getChildren
          ? [
              textIn(
                child as {
                  getChildren(): readonly unknown[];
                },
              ),
            ]
          : [],
    )
    .join("\n");
}
async function openDetailsActions(setup: Awaited<ReturnType<typeof testRender>>) {
  await openAllInstalledSkills(setup);
  await openReaderFromInspector(setup);
  await enterLive(setup, "reader-more");
}
async function chooseAction(
  setup: Awaited<ReturnType<typeof testRender>>,
  id: "skill-uninstall" | "skill-rebind",
) {
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById(`reader-menu-${id}`));
  await enterLive(setup, `reader-menu-${id}`);
}
async function parsedEscape(setup: Awaited<ReturnType<typeof testRender>>) {
  await new Promise<void>((resolve) => {
    const listener = (event: { readonly name: string }) => {
      if (event.name === "escape" || event.name === "esc") {
        setup.renderer.keyInput.off("keypress", listener);
        resolve();
      }
    };
    setup.renderer.keyInput.prependListener("keypress", listener);
    setup.mockInput.pressKey("ESCAPE");
  });
  await setup.renderOnce();
}
test.each([[120, 40, "Tab controls  Esc close"]] as const)(
  "App gives the executing review overlay Esc cancel at %ix%i",
  async (width, height, expectedHelp) => {
    let executions = 0;
    let aborted = 0;
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore(projection(), {
            previewUninstall: (request) => {
              const impact: PreviewedUninstallImpact = {
                kind: "uninstall",
                installed: request.paths.map((path) => ({ source: request.source, path })),
                directMemberships: [],
                disappearingSelectors: [],
                retainedSelectors: [],
                blockers: [],
                allowed: true,
              };
              return Effect.succeed(result(impact));
            },
            uninstallSkills: () =>
              Effect.suspend(() => {
                executions++;
                // Mutations run on an uninterruptible fiber: the wait itself is the
                // provider's interruptible region where cancellation lands. The
                // interruption propagates as-is, exactly like a provider whose work
                // stops at the abort — the boundary projects it as the cancellation.
                return Effect.interruptible(
                  Effect.callback<never>((_resume, signal) => {
                    signal.addEventListener("abort", () => {
                      aborted++;
                    });
                  }),
                );
              }),
          })}
          exit={() => {}}
        />
      ),
      { width, height },
    );
    try {
      await openDetailsActions(setup);
      await chooseAction(setup, "skill-uninstall");
      await setup.waitFor(() => setup.captureCharFrame().includes("Uninstall Skill"));
      await enterLive(setup, "installed-skill-review-confirm");
      await setup.renderOnce();
      await parsedEnter(setup);
      await setup.renderOnce();
      expect(executions).toBe(1);
      expect(aborted).toBe(0);
      expect(setup.captureCharFrame()).toContain("Uninstall Skill");
      expect(textIn(setup.renderer.root)).toContain(expectedHelp);
      await parsedEscape(setup);
      await setup.waitFor(
        () => setup.renderer.root.findDescendantById("installed-skill-review-cancel") === undefined,
      );
      expect(aborted).toBe(1);
    } finally {
      setup.renderer.destroy();
    }
  },
);
test("App returns an Installed Skill execution failure to its live review and can retry", async () => {
  let executions = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(projection(), {
          previewUninstall: (request) => {
            const impact: PreviewedUninstallImpact = {
              kind: "uninstall",
              installed: request.paths.map((path) => ({ source: request.source, path })),
              directMemberships: [],
              disappearingSelectors: [],
              retainedSelectors: [],
              blockers: [],
              allowed: true,
            };
            return Effect.succeed(result(impact));
          },
          uninstallSkills: () =>
            Effect.suspend(() => {
              executions++;
              if (executions === 1) return Effect.die(new Error("disk full"));
              return Effect.succeed(result(undefined));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup);
    await chooseAction(setup, "skill-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await enterLive(setup, "installed-skill-review-confirm");
    await setup.waitForFrame((frame) => frame.includes("INTERNAL: Internal error"));
    expect(setup.captureCharFrame()).toContain("Uninstall Skill");
    expect(textIn(setup.renderer.root)).toContain("Tab controls  Esc close");
    await enterLive(setup, "installed-skill-review-confirm");
    await setup.waitFor(() => executions === 2);
  } finally {
    setup.renderer.destroy();
  }
});
test("App mounts operation-specific preview surfaces and suppresses stale success after cancellation", async () => {
  const pending = deferred<OperationResult<PreviewedUninstallImpact>>();
  let previews = 0;
  let aborted = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(projection(), {
          previewUninstall: () =>
            Effect.suspend(() => {
              previews++;
              if (previews === 1)
                // Real Core cannot end an operation in the middle of its
                // uninterruptible cleanup. Interruption is unrecoverable inside
                // interruptible regions: the failure propagation scans past every
                // recovery handler while the fiber is still interruptible, so the
                // conversion has to sit behind an uninterruptible boundary. Inside
                // it the interruptible wait is where the cancellation lands and
                // the only moment an interrupt request is observable — a region
                // that is uninterruptible outright defers both the abort signal
                // and every finalizer until it exits — the answer then continues
                // in the uninterruptible remainder until the pending release
                // arrives, and the interruption already requested dominates the
                // late success exactly as the runtime's own redelivery would.
                return Effect.uninterruptible(
                  Effect.interruptible(
                    Effect.callback<OperationResult<PreviewedUninstallImpact>>((resume, signal) => {
                      signal.addEventListener("abort", () => aborted++);
                      void pending.promise.then((value) => resume(Effect.succeed(value)));
                    }),
                  ).pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterrupts(cause)
                        ? Effect.callback<OperationResult<PreviewedUninstallImpact>>((resume) => {
                            void pending.promise.then((value) => resume(Effect.succeed(value)));
                          }).pipe(Effect.flatMap(() => Effect.interrupt))
                        : Effect.failCause(cause),
                    ),
                  ),
                );
              return Effect.die(new Error("offline"));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup);
    await chooseAction(setup, "skill-uninstall");
    await setup.waitForFrame((frame) => frame.includes("Uninstall Skill preview"));
    expect(setup.captureCharFrame()).toContain("Installed Skill: team-main/guide");
    expect(setup.captureCharFrame()).not.toContain("Reviewing Source removal impact");
    await parsedEscape(setup);
    expect(aborted).toBe(1);
    expect(setup.captureCharFrame()).toContain("Cancelling preview");
    const lateImpact: PreviewedUninstallImpact = {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [],
      allowed: true,
    };
    pending.resolve(result(lateImpact));
    await setup.waitForFrame((frame) => !frame.includes("Cancelling preview"));
    expect(setup.captureCharFrame()).not.toContain("Reviewing Source removal impact");
  } finally {
    setup.renderer.destroy();
  }
});
test("App retries an operation-specific Installed Skill preview failure", async () => {
  const retry = deferred<OperationResult<PreviewedUninstallImpact>>();
  let previews = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(projection(), {
          previewUninstall: () =>
            Effect.suspend(() => {
              previews++;
              if (previews === 1) return Effect.fail(new LockTimeout({ message: "offline" }));
              return Effect.callback<OperationResult<PreviewedUninstallImpact>>((resume) => {
                void retry.promise.then((value) => resume(Effect.succeed(value)));
              });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup);
    await chooseAction(setup, "skill-uninstall");
    await setup.waitForFrame((frame) => frame.includes("Uninstall Skill preview failed"));
    expect(textIn(setup.renderer.root)).toContain("Tab controls  Esc close");
    await enterLive(setup, "installed-skill-preview-failure-retry");
    await setup.waitForFrame((frame) => frame.includes("Uninstall Skill preview"));
    const retriedImpact: PreviewedUninstallImpact = {
      kind: "uninstall",
      installed: [address],
      directMemberships: [],
      disappearingSelectors: [],
      retainedSelectors: [],
      blockers: [],
      allowed: true,
    };
    retry.resolve(result(retriedImpact));
    await setup.waitForFrame((frame) => frame.includes("Uninstall Skill"));
    expect(textIn(setup.renderer.root)).toContain("Tab controls  Esc close");
  } finally {
    setup.renderer.destroy();
  }
});
test.each([120, 43])(
  "App Change Source form shows its target and submits only a valid request at %i columns",
  async (width) => {
    const requests: unknown[] = [];
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore(projection(), {
            previewRebind: (request) =>
              Effect.suspend(() => {
                requests.push(request);
                const impact: PreviewedRebindImpact = {
                  kind: "rebind",
                  address,
                  owner: request.owner,
                  ownerPath: request.ownerPath ?? request.path,
                  proof: "proven",
                  scope: "captured-workspace",
                  limitation: "External projects are not observed",
                  baseline: "fixture-baseline",
                  directMemberships: [],
                  blockers: [],
                  allowed: true,
                };
                return Effect.succeed(result(impact));
              }),
          })}
          exit={() => {}}
        />
      ),
      { width, height: width === 43 ? 13 : 40 },
    );
    try {
      await openDetailsActions(setup);
      await chooseAction(setup, "skill-rebind");
      await setup.waitFor(
        () => setup.renderer.currentFocusedRenderable?.id === "rebind-source-choice",
      );
      await setup.flush();
      const source = setup.renderer.root.findDescendantById("rebind-source-choice")!;
      expect(source.height).toBeGreaterThan(0);
      expect(source.width).toBeGreaterThan(10);
      expect(setup.captureCharFrame()).toContain("replacement");
      expect(setup.captureCharFrame()).toContain("team-main/guide");
      expect(setup.captureCharFrame()).toContain("Review change");
      expect(setup.captureCharFrame()).toContain("Cancel");
      expect(textIn(setup.renderer.root)).not.toContain("Use a relative path without ..");
      await mkdir("out/reader-redesign", { recursive: true });
      await writeFile(`out/reader-redesign/change-source-${width}.txt`, setup.captureCharFrame());
      await parsedEnter(setup);
      await setup.renderOnce();
      setup.mockInput.pressKey("TAB");
      await setup.renderOnce();
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("rebind-owner-path");
      await setup.mockInput.pressKeys(["/", "b", "a", "d"]);
      setup.mockInput.pressKey("TAB");
      await setup.renderOnce();
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("rebind-cancel");
      await setup.renderOnce();
      expect(requests).toEqual([]);
      setup.mockInput.pressKey("TAB", { shift: true });
      await setup.renderOnce();
      await setup.mockInput.pressKeys(["BACKSPACE", "BACKSPACE", "BACKSPACE", "BACKSPACE"]);
      await setup.mockInput.pressKeys(["a", "l", "t", "/", "g", "u", "i", "d", "e"]);
      setup.mockInput.pressKey("TAB");
      await parsedEnter(setup);
      await setup.renderOnce();
      await setup.waitForFrame((frame) => frame.includes("Rebind Skill"));
      expect(requests).toEqual([
        { source: "team-main", path: "guide", owner: "replacement", ownerPath: "alt/guide" },
      ]);
    } finally {
      setup.renderer.destroy();
    }
  },
);
test("App routes blocked Uninstall reference resolution by Collection ID with exact owner handoff", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(projection(), {
          previewUninstall: () => {
            const impact: PreviewedUninstallImpact = {
              kind: "uninstall",
              installed: [address],
              directMemberships: [membershipOwner],
              disappearingSelectors: [
                {
                  selector: "engineering:guide",
                  address,
                  paths: [
                    {
                      kind: "direct",
                      collection: "engineering",
                      entryName: "guide",
                      owner: membershipOwner,
                    },
                  ],
                },
              ],
              retainedSelectors: [],
              blockers: [{ reason: "membership", owner: membershipOwner }],
              allowed: false,
            };
            return Effect.succeed(result(impact));
          },
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup);
    await chooseAction(setup, "skill-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await enterLive(setup, "installed-skill-review-resolve-0");
    await setup.renderOnce();
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "config-collection-browser",
    );
    const frame = setup.captureCharFrame();
    expect(frame).toContain("uninstall-membership");
    expect(frame).toContain("team-main/guide");
    expect(frame).toContain("/workspace/skctl/skctl.jsonc");
    expect(textIn(setup.renderer.root)).toContain("/collections/engineering/members/guide");
    expect(frame).toContain("engineering");
    await parsedEscape(setup);
  } finally {
    setup.renderer.destroy();
  }
});
test("App routes the selected blocked Uninstall owner to its exact selector Membership", async () => {
  const base = projection();
  const effective = base.effective;
  if (effective.status !== "complete") throw new Error("Missing effective Collections");
  const twoOwnerProjection: WorkspaceView = {
    ...base,
    configs: [
      ...base.configs,
      {
        ...base.configs[0]!,
        level: "global",
        file: { status: "valid", file: secondMembershipOwner.file },
        direct: {
          ...base.configs[0]!.direct,
          collections: [{ id: "documentation", owner: secondMembershipOwner }],
        },
      },
    ],
    effective: {
      ...effective,
      collections: ["engineering", "documentation"],
      collectionsView: [
        ...effective.collectionsView,
        {
          id: "documentation",
          declared: [secondMembershipOwner],
          repository: { derived: false, producers: [] },
          members: [],
          references: [],
          links: [],
        },
      ],
    },
  };
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(twoOwnerProjection, {
          previewUninstall: () => {
            const impact: PreviewedUninstallImpact = {
              kind: "uninstall",
              installed: [address],
              directMemberships: [membershipOwner, secondMembershipOwner],
              disappearingSelectors: [
                {
                  selector: "engineering:guide",
                  address,
                  paths: [
                    {
                      kind: "direct",
                      collection: "engineering",
                      entryName: "guide",
                      owner: membershipOwner,
                    },
                  ],
                },
                {
                  selector: "documentation:guide-copy",
                  address,
                  paths: [
                    {
                      kind: "direct",
                      collection: "documentation",
                      entryName: "guide-copy",
                      owner: secondMembershipOwner,
                    },
                  ],
                },
              ],
              retainedSelectors: [],
              blockers: [
                { reason: "membership", owner: membershipOwner },
                { reason: "membership", owner: secondMembershipOwner },
              ],
              allowed: false,
            };
            return Effect.succeed(result(impact));
          },
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup);
    await chooseAction(setup, "skill-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await enterLive(setup, "installed-skill-review-resolve-1");
    await setup.renderOnce();
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "config-collection-browser",
    );
    const frame = setup.captureCharFrame();
    expect(frame).toContain("uninstall-membership");
    expect(frame).toContain("team-main/guide");
    expect(frame).toContain("documentation");
    expect(frame).toContain("guide-copy");
    expect(frame).toContain("/home/user/.config/skctl.jsonc");
    expect(textIn(setup.renderer.root)).toContain("/collections/documentation/members/guide-copy");
    expect(frame).toContain("documentation/members/guide-copy");
    expect(frame).not.toContain("Collection  engineering");
  } finally {
    setup.renderer.destroy();
  }
});
