/**
 * Uninstall refusal completeness: when one installation is
 * both a direct collection member and the target of a standalone entry,
 * the refusal must name BOTH dependency kinds in one message — the user
 * clearing only the mentioned one would hit the hidden second refusal on
 * the next attempt. When only memberships block, the exact legacy sentence
 * is the whole message: no use-entry wording may appear.
 *
 * Fixture built entirely through real public Core write APIs (the
 * impact-preview suite's seed shape) — no handwritten state, no fabricated
 * installs, no mock of the implementation under test.
 */

import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { Exit } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, run, runExit } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const state = join(root, "state");
  const globalHome = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(project, "skctl.jsonc"), "{}\n");
  await writeFile(join(globalHome, "config.jsonc"), "{}\n");
  const previousState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = state;
  const files = {
    projectConfig: join(project, "skctl.jsonc"),
    projectAgent: join(project, "skctl.agent.jsonc"),
    globalConfig: join(globalHome, "config.jsonc"),
  };
  const core: CoreEnv = { cwd: project, userConfigPath: files.globalConfig };
  const cleanup = async () => {
    try {
      if (previousState === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previousState;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  return { root, project, state, files, core, cleanup };
}

type Fx = Awaited<ReturnType<typeof fixture>>;

/**
 * team provides review and extra; teamcol holds review as a direct member
 * and is declared in use. Everything through real Core write commands.
 */
async function seed(fx: Fx) {
  for (const name of ["review", "extra"]) {
    const skill = join(fx.project, "skills", name);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
  await run(
    api.registerSource({
      level: "project",
      id: "team",
      binding: { kind: "local", path: "./skills", root: "" },
    }),
    fx.core,
  );
  await run(api.installSkills({ source: "team", paths: ["review", "extra"] }), fx.core);
  await run(api.createCollection({ level: "project", collection: "teamcol" }), fx.core);
  await run(
    api.addMember({
      level: "project",
      collection: "teamcol",
      name: "review",
      address: { source: "team", path: "review" },
    }),
    fx.core,
  );
  await run(api.addUse({ level: "project", collection: "teamcol" }), fx.core);
}

/** Byte snapshot of configs and state: any write on a refusal path is a violation. */
async function snapshotWrites(fx: Fx) {
  const read = (path: string) => readFile(path, "utf8").catch(() => undefined);
  return {
    projectConfig: await read(fx.files.projectConfig),
    projectAgent: await read(fx.files.projectAgent),
    globalConfig: await read(fx.files.globalConfig),
    state: await read(join(fx.state, "state.json")),
  };
}

test("uninstall refusal with both membership and standalone dependencies names both kinds in one message, zero writes", async () => {
  // review is a direct member of teamcol AND the target of standalone
  // entry :audit. The refusal must list the standalone entry with its
  // registering file AND the membership dependency — a message naming only
  // one kind sends the user into a second surprise refusal after clearing
  // the first.
  const fx = await fixture("skctl-uninstall-both-");
  try {
    await seed(fx);
    await run(
      api.addSkillUse({
        level: "project",
        address: { source: "team", path: "review" },
        alias: "audit",
      }),
      fx.core,
    );
    const before = await snapshotWrites(fx);
    const exit = await runExit(api.uninstallSkills({ source: "team", paths: ["review"] }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
      const message = failure(exit).message;
      // The standalone side: the entry's selector and its registering file.
      expect(message).toContain(":audit");
      expect(message).toContain(fx.files.projectAgent);
      // The membership side: direct Membership dependencies are part of the
      // same refusal, named by the legacy wording for that kind.
      expect(message).toContain("Membership");
    }
    // A refusal is never a half-priced removal: every byte survives.
    expect(await snapshotWrites(fx)).toEqual(before);
    // The install is still present.
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "review",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});

test("uninstall refusal with only membership dependencies keeps the exact legacy sentence as the whole message, zero writes", async () => {
  // review is a direct member of teamcol and no standalone entry targets
  // it: the refusal must be exactly the legacy sentence with nothing
  // appended — the completeness fix must never leak use-entry wording into
  // a pure membership refusal.
  const fx = await fixture("skctl-uninstall-member-only-");
  try {
    await seed(fx);
    const before = await snapshotWrites(fx);
    const exit = await runExit(api.uninstallSkills({ source: "team", paths: ["review"] }), fx.core);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(failure(exit).code).toBe("CONFIG_CONFLICT");
      // Byte-exact legacy wording, and it is the WHOLE message: no
      // standalone-entry clause may leak into a pure membership refusal.
      expect(failure(exit).message).toBe("Installed Skill has direct Membership dependencies");
    }
    expect(await snapshotWrites(fx)).toEqual(before);
    expect(
      (await run(api.getWorkspace(), fx.core)).value.installedSkills.some(
        (item) => item.address.source === "team" && item.address.path === "review",
      ),
    ).toBe(true);
  } finally {
    await fx.cleanup();
  }
});
