import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { readWorkspace } from "../../src/workspace/capture";
import { run } from "../effect-kit";
import { resolveCollectionUse, resolveCollections } from "../../src/collection/graph";

test("rejects legacy declarations rather than importing or shadowing them", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-selection-"));
  const config = join(root, "skctl.jsonc");
  try {
    await writeFile(config, '{ "profiles": { "old": [] } }');
    const workspace = (await run(readWorkspace(), { cwd: root })).view;
    expect(workspace.configs.find((view) => view.level === "project")?.file).toMatchObject({
      status: "invalid",
    });
    expect(workspace.configs.find((view) => view.level === "project")?.file.problem).toMatchObject({
      code: "CONFIG_INVALID",
      message: expect.stringContaining("Invalid key"),
      location: { file: config },
    });
    expect(workspace.effective).toMatchObject({ status: "unavailable" });
    expect(await readFile(config, "utf8")).toBe('{ "profiles": { "old": [] } }');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("empty Collection Use is complete; nonempty Use requires installed roots", () => {
  const resolved = Effect.runSync(
    resolveCollections(
      [
        {
          id: "engineering",
          declaration: { members: { review: { source: "local", path: "review" } } },
        },
      ],
      [{ source: "local", path: "review", name: "review" }],
    ),
  );
  expect(resolveCollectionUse(resolved, [])).toMatchObject({ complete: true });
  expect(resolveCollectionUse(resolved, ["missing"])).toMatchObject({ complete: false });
  expect(resolveCollectionUse(resolved, ["engineering"])).toMatchObject({ complete: true });
});
