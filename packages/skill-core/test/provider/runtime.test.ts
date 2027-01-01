import * as api from "../../src/index";
import { coreLayer } from "../../src/index";
import { expect, test } from "bun:test";
import { Cause, Effect, Option } from "effect";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The first typed failure's tag in a Cause, for assertions that were `.rejects code` before. */
const failureTag = <E>(cause: Cause.Cause<E>): string | undefined =>
  (Option.getOrUndefined(Cause.findErrorOption(cause)) as { _tag?: string } | undefined)?._tag;

test("Agent content has no source-provider dependency", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-provider-runtime-"));
  const global = join(root, "global.jsonc");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    await writeFile(global, "{}\n");
    await writeFile(join(root, "skctl.jsonc"), '{ "agents": { "opencode": "managed" } }\n');
    const layer = coreLayer({
      cwd: root,
      userConfigPath: global,
      sourceTransport: () => {
        throw new Error("provider access");
      },
    });
    const exit = await Effect.runPromiseExit(
      Effect.provide(api.loadSkill({ selector: "missing:skill" }), layer),
    );
    expect(exit._tag).toBe("Failure");
    // Complete configuration with an empty Use is a normal empty catalog (the
    // legacy agents.opencode gate no longer exists), so resolution of a skill
    // outside every collection fails here — before any source transport.
    if (exit._tag === "Failure") expect(failureTag(exit.cause)).toBe("SKILL_NOT_FOUND");
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
