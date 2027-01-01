/**
 * Physical Agent access flows for standalone Skill entries: the entry is
 * visible under its own `:alias` next to Use collections, and activating it
 * reads the real installed target — never through a fabricated Collection.
 *
 * The fixture carries a real Use Collection so Agent access renders its
 * normal tree; a failure here therefore means the missing standalone
 * row, never an absent surface.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { Effect } from "effect";
import type { WorkspaceView } from "@skctl/core";
import { App } from "../src/app";
import { deriveAgentAccessTree } from "../src/collections/agent-access-tree";
import { directSourceCore } from "./direct-source.fixture";
import { readerProjection } from "./installed-reader.fixture";
import { openAgentAccess, press, selected } from "./agent-access-test-controls";
import { focusLive } from "./reader-test-controls";
import { testCoreRuntime } from "./test-core-runtime";

const owner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/collections/root",
};
const agentOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.agent.jsonc",
  pointer: "/skills/review",
};

function standaloneProjection(): WorkspaceView {
  const base = readerProjection();
  if (base.effective.status !== "complete") throw new Error("expected complete projection");
  return {
    ...base,
    effective: {
      ...base.effective,
      status: "complete",
      managed: true,
      use: ["root"],
      useEntries: {
        collections: [],
        skills: [
          {
            alias: "review",
            target: { source: "team-main", path: "guide" },
            disclose: "description" as const,
            declared: [agentOwner],
            sources: { disclose: null, description: null },
          },
        ],
      },
      agent: { ...base.effective.agent, status: "available" },
      collectionsView: [
        {
          id: "root",
          description: "Root Collection description",
          declared: [owner],
          repository: { derived: false, producers: [] },
          members: [
            { name: "guide", address: { source: "team-main", path: "reference" }, paths: [] },
          ],
          references: [],
          links: [],
        },
      ],
    },
  };
}

test("a standalone entry is directly visible in Agent access under its alias, next to real Use rows", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(standaloneProjection())} exit={() => {}} />
    ),
    { width: 100, height: 24 },
  );
  try {
    await openAgentAccess(setup);
    await setup.waitForFrame((frame) => frame.includes("root"));
    // The ordinary Use surface is up; the failure must be the missing entry.
    expect(setup.captureCharFrame()).toContain("root");
    await setup.waitForFrame((frame) => frame.includes(":review"));
    const frame = setup.captureCharFrame();
    // The entry addresses itself by alias; no fabricated Collection wrapper.
    expect(frame).toContain(":review");
    expect(frame).not.toContain("review Collection");
  } finally {
    setup.renderer.destroy();
  }
});

test("activating a standalone entry reads the real installed target", async () => {
  const loads: { readonly source: string; readonly path: string }[] = [];
  const base = directSourceCore(standaloneProjection());
  const core = {
    ...base,
    loadInstalledSkill: ({
      address,
    }: {
      readonly address: { readonly source: string; readonly path: string };
    }) =>
      Effect.suspend(() => {
        loads.push(address);
        return Effect.succeed({
          address,
          name: address.path,
          description: "A rich Installed Skill",
          rawText: "# Guide\n\nneedle in prose",
          markdownText: "# Guide\n\nneedle in prose",
        });
      }),
  };
  const setup = await testRender(() => <App {...testCoreRuntime()} core={core} exit={() => {}} />, {
    width: 100,
    height: 24,
  });
  try {
    await openAgentAccess(setup);
    await setup.waitForFrame((frame) => frame.includes("root"));
    const projection = standaloneProjection();
    const tree = deriveAgentAccessTree(projection);
    if (tree.status !== "available") throw new Error("expected available tree");
    const standalone = tree.rows.find(
      (row) => row.kind === "skill" && row.depth === 0 && row.name === ":review",
    );
    expect(standalone, "Agent access must expose the standalone entry as a row").toBeDefined();
    await focusLive(setup, "current-exposure-browser");
    for (let step = 0; step < tree.rows.length && !selected(setup, standalone!.key); step++)
      await press(setup, "ARROW_DOWN");
    expect(selected(setup, standalone!.key)).toBe(true);
    await press(setup, "RETURN");
    await setup.waitFor(() =>
      loads.some((load) => load.source === "team-main" && load.path === "guide"),
    );
    expect(loads).toEqual([{ source: "team-main", path: "guide" }]);
  } finally {
    setup.renderer.destroy();
  }
});

test("the standalone entry stays visible across the narrow and wide layouts", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(standaloneProjection())} exit={() => {}} />
    ),
    { width: 43, height: 13 },
  );
  try {
    await openAgentAccess(setup);
    await setup.waitForFrame((frame) => frame.includes("root"));
    await setup.waitForFrame((frame) => frame.includes(":review"));
    setup.resize(144, 24);
    await setup.flush();
    await setup.waitForFrame((frame) => frame.includes(":review"));
    expect(setup.captureCharFrame()).toContain(":review");
  } finally {
    setup.renderer.destroy();
  }
});
