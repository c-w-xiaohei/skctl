/**
 * Legacy journey coverage for the registration and Collection-search flows.
 * Each journey composes steps that exist individually elsewhere but were never
 * observed end to end: filling the Source registration form and cancelling
 * back out without a mutation, doing the same with a GitHub address, and
 * driving the Collections query input with the pointer before picking a row.
 */
import { expect, test } from "bun:test";
import { InputRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { Effect } from "effect";
import { App } from "../src/app";
import { openMainPage } from "./main-page-controls";
import { directSourceCore, workspaceProjection } from "./direct-source.fixture";
import { enterLive, focusLive, parsedEscape } from "./reader-test-controls";
import { testCoreRuntime } from "./test-core-runtime";

const emptyProjection = () =>
  workspaceProjection({ includeDirect: false, includeContribution: false });

function collectionProjection() {
  const base = workspaceProjection();
  if (base.effective.status !== "complete") throw new Error("expected complete fixture");
  const owner = {
    level: "project" as const,
    file: "/project.jsonc",
    pointer: "/collections/engineering",
  };
  return {
    ...base,
    effective: {
      ...base.effective,
      collectionsView: [
        {
          id: "engineering",
          declared: [owner],
          repository: { derived: false, producers: [] },
          members: [
            {
              name: "guide",
              address: { source: "team-main", path: "guide" },
              paths: [
                {
                  kind: "direct" as const,
                  collection: "engineering",
                  entryName: "guide",
                  owner,
                },
              ],
            },
          ],
          references: [],
          links: [],
        },
        {
          id: "operations",
          // Its owner must be genuinely independent: filterCollections matches
          // the query against owner facts too, so sharing engineering's owner
          // (pointer "/collections/engineering") would legitimately match any
          // "engine" query and make the exclusion assertion wrong by construction.
          declared: [
            {
              level: "project" as const,
              file: "/project.jsonc",
              pointer: "/collections/operations",
            },
          ],
          repository: { derived: false, producers: [] },
          members: [],
          references: [],
          links: [],
        },
      ],
    },
  };
}

test("Source registration form cancel returns to the origin without a mutation", async () => {
  const registrations: unknown[] = [];
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(emptyProjection(), {
          registerSource: (request) =>
            Effect.suspend(() => {
              registrations.push(request);
              return Effect.die(new Error("Cancelled registration must not mutate the Config"));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 30 },
  );
  try {
    await setup.waitForFrame((frame) => frame.includes("Add your first Source"));
    await enterLive(setup, "skills-setup-primary");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "source-register-origin",
    );
    // Fill enough of the form that an accidental submit would be observable.
    await setup.mockInput.typeText("/shared/skills");
    setup.mockInput.pressTab();
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "source-register-id");
    (setup.renderer.currentFocusedRenderable as InputRenderable).value = "team";
    await setup.renderOnce();
    await parsedEscape(setup);
    // The overlay closes back to the surface it came from and no mutation ran.
    await setup.waitForFrame((frame) => frame.includes("Add your first Source"));
    expect(!!setup.renderer.root.findDescendantById("source-register-origin")).toBe(false);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "skills-setup-primary",
    );
    expect(registrations).toEqual([]);
  } finally {
    setup.renderer.destroy();
  }
});

test("GitHub Source registration cancel after filling returns to the origin without a mutation", async () => {
  const registrations: unknown[] = [];
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(emptyProjection(), {
          registerSource: (request) =>
            Effect.suspend(() => {
              registrations.push(request);
              return Effect.die(new Error("Cancelled registration must not mutate the Config"));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 30 },
  );
  try {
    await setup.waitForFrame((frame) => frame.includes("Add your first Source"));
    await enterLive(setup, "skills-setup-primary");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "source-register-origin",
    );
    await setup.mockInput.typeText("https://github.com/acme/skills.git");
    const id = (await focusLive(setup, "source-register-id")) as InputRenderable;
    id.value = "team";
    await enterLive(setup, "source-register-advanced");
    const ref = (await focusLive(setup, "source-register-ref")) as InputRenderable;
    ref.value = "v1";
    await focusLive(setup, "source-register-root");
    await setup.mockInput.typeText("agents");
    await setup.renderOnce();
    await parsedEscape(setup);
    await setup.waitForFrame((frame) => frame.includes("Add your first Source"));
    expect(!!setup.renderer.root.findDescendantById("source-register-origin")).toBe(false);
    expect(registrations).toEqual([]);
  } finally {
    setup.renderer.destroy();
  }
});

test("pointer opens the Collections query input and selects the matching Collection", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(collectionProjection())} exit={() => {}} />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openMainPage(setup, "collections");
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("collection-browser"));
    await setup.flush();
    const query = setup.renderer.root.findDescendantById("collections-query") as InputRenderable;
    // The pointer click focuses the input: typed characters land in the query
    // without the "/" keyboard shortcut.
    await setup.mockMouse.click(query.screenX + 1, query.screenY);
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable === query);
    for (const character of "engine") {
      setup.mockInput.pressKey(character);
      await setup.renderOnce();
    }
    expect(query.value).toBe("engine");
    // "engineering" is already visible before filtering, so the wait must hold
    // out for the filtered frame itself: the target stays while the
    // non-matching sibling disappears. An unfiltered frame can never satisfy
    // this predicate, so it cannot pass trivially.
    await setup.waitForFrame(
      (frame) => frame.includes("engineering") && !frame.includes("operations"),
    );
    const frame = setup.captureCharFrame();
    expect(frame).toContain("engineering");
    expect(frame).not.toContain("operations");
    // Open the single visible match and land inside its workspace.
    await enterLive(setup, "collection-browser");
    await setup.waitForFrame((frame) => frame.includes("Contents"));
    expect(query.value).toBe("engine");
  } finally {
    setup.renderer.destroy();
  }
});
