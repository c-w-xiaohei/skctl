import { afterEach, aroundAll, aroundEach, mock } from "bun:test";
import * as testing from "@opentui/core/testing";
import { withTestCore } from "./test-core-runtime";
import { destroyTrackedRenderers, trackTestRenderer } from "./test-renderer-lifecycle";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Track acquisition before Solid mounts. A failed mount never returns a testRender setup.
const create = testing.createTestRenderer;
mock.module("@opentui/core/testing", () => ({
  ...testing,
  createTestRenderer: async (options: testing.TestRendererOptions) =>
    trackTestRenderer(await create(options)),
}));

// The serial TUI suite changes process-wide paths. Restore even missing variables exactly.
async function isolatedPaths(
  paths: Record<string, string>,
  run: (directory: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "sktui-test-"));
  const previous = new Map(Object.keys(paths).map((key) => [key, process.env[key]]));
  try {
    for (const [key, path] of Object.entries(paths)) process.env[key] = join(directory, path);
    await run(directory);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

// OpenTUI caches its parser data path across files, so it outlives individual renderers.
aroundAll((runSuite) => isolatedPaths({ XDG_DATA_HOME: "data" }, () => runSuite()));

aroundEach((runTest) =>
  isolatedPaths(
    {
      HOME: ".",
      XDG_CONFIG_HOME: "config",
      XDG_CACHE_HOME: "cache",
      CODEX_HOME: "codex",
      OPENCODE_CONFIG_DIR: "opencode",
      SKCTL_STATE_DIR: "state",
      SKCTL_SOURCE_CACHE_DIR: "sources",
      SKTUI_UPDATE_SCHEDULE_DIR: "schedule",
    },
    (directory) => withTestCore(directory, runTest),
  ),
);

afterEach(destroyTrackedRenderers);
