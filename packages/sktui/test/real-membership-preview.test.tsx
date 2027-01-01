/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as core from "@skctl/core";
import { Effect } from "effect";
import { App } from "../src/app";
import { testEffects } from "./direct-source.fixture";
import { enterLive, focusLive } from "./reader-test-controls";
import { openMainPage } from "./main-page-controls";
import { testCoreRuntime } from "./test-core-runtime";
for (const entry of ["single", "checked", "stale-address"] as const) {
  test(`real Core ${entry} Membership preview resolves member origin to declaration owner without writes`, async () => {
    const root = await mkdtemp(join(tmpdir(), "real-membership-preview-"));
    const priorState = process.env.SKCTL_STATE_DIR;
    const priorCache = process.env.SKTUI_UPDATE_SCHEDULE_DIR;
    process.env.SKCTL_STATE_DIR = join(root, "state");
    process.env.SKTUI_UPDATE_SCHEDULE_DIR = join(root, "update-schedule");
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      await writeFile(join(root, "skctl.jsonc"), "{}\n");
      const local = join(root, "local");
      await mkdir(join(local, "guide"), { recursive: true });
      await writeFile(
        join(local, "guide", "SKILL.md"),
        "---\nname: guide\ndescription: Isolated membership preview\n---\n# Guide\n",
      );
      const environment = { cwd: root, userConfigPath: join(root, "user.jsonc") };
      // Seed the fixture through the same environment-bound runtime the App
      // will use: the legacy `core.op(environment, request)` calls are exactly
      // one mutation evaluation of each new Effect operation.
      const host = testCoreRuntime(environment);
      await host.boundary.runMutation(
        core.registerSource({
          level: "project",
          id: "local-team",
          binding: { kind: "local", path: local, root: "" },
        }),
      );
      await host.boundary.runMutation(
        core.installSkills({ source: "local-team", paths: ["guide"] }),
      );
      await host.boundary.runMutation(
        core.createCollection({ level: "project", collection: "team" }),
      );
      await host.boundary.runMutation(
        core.addMember({
          level: "project",
          collection: "team",
          name: "guide",
          address: { source: "local-team", path: "guide" },
        }),
      );
      const workspace = (await host.boundary.runCore(core.getWorkspace())).value;
      if (workspace.effective.status !== "complete")
        throw new Error("Expected complete real fixture");
      const collection = workspace.effective.collectionsView.find((item) => item.id === "team")!;
      const origin = collection.members[0]!.paths.find((path) => path.kind === "direct")!;
      expect(origin.kind === "direct" && origin.owner?.pointer).toBe(
        "/collections/team/members/guide",
      );
      expect(collection.declared[0]!.pointer).toBe("/collections/team");
      let config = await readFile(join(root, "skctl.jsonc"));
      const state = await readFile(join(root, "state", "state.json"));
      const requests: unknown[] = [];
      const allowed: boolean[] = [];
      let previewFinished!: () => void;
      const previewDone = new Promise<void>((resolve) => {
        previewFinished = resolve;
      });
      let writes = 0;
      let workspaceFinished!: () => void;
      const workspaceDone = new Promise<void>((resolve) => {
        workspaceFinished = resolve;
      });
      const traced: import("../src/session").TuiCore = {
        ...core,
        getWorkspace: (...args: Parameters<typeof core.getWorkspace>) =>
          core.getWorkspace(...args).pipe(Effect.ensuring(Effect.sync(() => workspaceFinished()))),
        setUse: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        removeSource: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        uninstallSkills: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        removeConfig: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        createCollection: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        removeCollection: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        editMembers: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        addMember: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        removeMember: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        importMembers: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        addReference: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        removeReference: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        setLink: () =>
          // The count is part of the effect, not its construction: an operation
          // the host never runs must stay uncounted, exactly the cancellation
          // refusal the guard exists to prove.
          Effect.suspend(() => {
            writes++;
            return Effect.die(new Error("Preview/cancel must not mutate the real fixture"));
          }),
        previewMembershipBatch: (...args: Parameters<typeof core.previewMembershipBatch>) => {
          requests.push(args[0]);
          return core.previewMembershipBatch(...args).pipe(
            Effect.tap((receipt) => Effect.sync(() => allowed.push(receipt.value.allowed))),
            Effect.ensuring(Effect.sync(() => previewFinished())),
          );
        },
      };
      setup = await testRender(() => <App core={traced} {...host} exit={() => {}} />, {
        width: 144,
        height: 40,
      });
      await workspaceDone;
      await setup.flush();
      await openMainPage(setup, "collections");
      await setup.waitFor(() => setup!.captureCharFrame().includes("C team"));
      await enterLive(setup, "collection-browser");
      await setup.waitFor(
        () => !!setup!.renderer.root.findDescendantById("collection-relationships"),
      );
      await setup.flush();
      if (entry !== "checked") {
        if (entry === "stale-address") {
          // An isolated competing edit after display, not a TUI write.
          await host.boundary.runMutation(
            core.removeMember({
              level: "project",
              collection: "team",
              name: "guide",
              expectedAddress: { source: "local-team", path: "guide" },
            }),
          );
          await host.boundary.runMutation(
            core.addMember({
              level: "project",
              collection: "team",
              name: "guide",
              address: { source: "local-team", path: "replacement" },
            }),
          );
          config = await readFile(join(root, "skctl.jsonc"));
        }
        await enterLive(setup, "collection-more");
        await enterLive(setup, "collection-current-membership.remove");
      } else {
        await focusLive(setup, "collection-relationships");
        await setup.mockInput.typeText(" ");
        await setup.flush();
        await enterLive(setup, "remove-from-collection");
      }
      await previewDone;
      await setup.flush();
      await setup.waitFor(
        () => !!setup!.renderer.root.findDescendantById("membership-removal-plan"),
      );
      await setup.flush();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        level: "project",
        collection: "team",
        additions: [],
        removals: [{ name: "guide", expectedAddress: { source: "local-team", path: "guide" } }],
        expectedOwner: collection.declared[0],
      });
      expect(allowed).toEqual([entry !== "stale-address"]);
      if (entry === "stale-address") {
        expect(setup.renderer.root.findDescendantById("collection-review-confirm")).toBeUndefined();
        expect(setup.captureCharFrame()).toContain("Operation is blocked");
      } else
        expect(setup.renderer.root.findDescendantById("collection-review-confirm")).toBeDefined();
      expect(setup.captureCharFrame()).toContain("Remove: guide");
      expect(setup.captureCharFrame()).toContain("local-team/guide");
      expect(setup.captureCharFrame()).toContain("/collections/team");
      await enterLive(setup, "membership-removal-plan");
      await setup.flush();
      expect(setup.renderer.root.findDescendantById("collection-review-confirm")).toBeUndefined();
      if (entry !== "checked") {
        expect(setup.renderer.currentFocusedRenderable?.id).toBe("collection-more");
        expect(!!setup.renderer.root.findDescendantById("collection-membership-inspector")).toBe(
          false,
        );
      } else {
        expect(
          setup.renderer.root.findDescendantById("collection-relationships-row-guide%3A0"),
        ).toBeDefined();
        expect(setup.captureCharFrame()).toContain("1 items checked");
      }
      expect(writes).toBe(0);
      expect((await readFile(join(root, "skctl.jsonc"))).equals(config)).toBe(true);
      expect((await readFile(join(root, "state", "state.json"))).equals(state)).toBe(true);
    } catch (error) {
      if (setup) console.error(setup.captureCharFrame());
      throw error;
    } finally {
      setup?.renderer.destroy();
      if (priorState === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = priorState;
      if (priorCache === undefined) delete process.env.SKTUI_UPDATE_SCHEDULE_DIR;
      else process.env.SKTUI_UPDATE_SCHEDULE_DIR = priorCache;
    }
  });
}
test("real Core batch preview and confirm accept NFC-equivalent names and write the canonical name", async () => {
  const root = await mkdtemp(join(tmpdir(), "real-membership-nfc-"));
  const priorState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const local = join(root, "local");
    await mkdir(join(local, "guide"), { recursive: true });
    await writeFile(
      join(local, "guide", "SKILL.md"),
      "---\nname: guide\ndescription: NFC test\n---\n# Guide\n",
    );
    const environment = { cwd: root, userConfigPath: join(root, "user.jsonc") };
    const host = testCoreRuntime(environment);
    await host.boundary.runMutation(
      core.registerSource({
        level: "project",
        id: "local-team",
        binding: { kind: "local", path: local, root: "" },
      }),
    );
    await host.boundary.runMutation(core.installSkills({ source: "local-team", paths: ["guide"] }));
    await host.boundary.runMutation(
      core.createCollection({ level: "project", collection: "team" }),
    );
    const decomposed = "cafe\u0301";
    const canonical = decomposed.normalize("NFC");
    const effects = testEffects(core, environment);
    try {
      const review = await effects.previewCollection({
        kind: "membership-batch",
        level: "project",
        collection: "team",
        additions: [{ name: decomposed, address: { source: "local-team", path: "guide" } }],
        removals: [],
      });
      expect(review?.kind).toBe("membership-batch");
      if (review?.kind !== "membership-batch") throw new Error("Expected batch membership review");
      expect(review.impact.allowed).toBe(true);
      expect(await effects.confirmCollection(review)).toBe(true);
      const workspace = (await host.boundary.runCore(core.getWorkspace())).value;
      const collection =
        workspace.effective.status === "complete"
          ? workspace.effective.collectionsView.find((item) => item.id === "team")
          : undefined;
      expect(collection?.members).toContainEqual(expect.objectContaining({ name: canonical }));
      expect(collection?.members).not.toContainEqual(expect.objectContaining({ name: decomposed }));
    } finally {
      effects.teardown();
    }
  } finally {
    if (priorState === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = priorState;
  }
});
