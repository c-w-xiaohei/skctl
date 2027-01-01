/**
 * `use add --skill` must reject the `__proto__` alias with INVALID_ARGUMENT
 * and zero writes, whether given explicitly or derived as the default alias —
 * it can never exist as an own key of the settings object.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cliEntry = resolve(import.meta.dir, "../../src/main.ts");

const guideText = "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n";
const protoSkillText = "---\nname: __proto__\ndescription: Proto\n---\n\nProto body.\n";

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

async function fixture(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    SKCTL_STATE_DIR: join(root, "state"),
    SKCTL_SOURCE_CACHE_DIR: join(root, "source-cache"),
    TERM: "dumb",
    NO_COLOR: "1",
  };
  return { root, project, env, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function cli(f: Fixture, args: readonly string[]) {
  const child = Bun.spawn([process.execPath, cliEntry, "--project", f.project, ...args], {
    cwd: f.project,
    env: f.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

const agentFile = (f: Fixture) => join(f.project, "skctl.agent.jsonc");
const mainFile = (f: Fixture) => join(f.project, "skctl.jsonc");

test.serial(
  "use add --skill --as __proto__ is rejected with INVALID_ARGUMENT and zero writes",
  async () => {
    const f = await fixture("skctl-proto-explicit-");
    try {
      await mkdir(join(f.project, "skills", "guide"), { recursive: true });
      await writeFile(join(f.project, "skills", "guide", "SKILL.md"), guideText);
      await writeFile(
        mainFile(f),
        `${JSON.stringify({ sources: { team: { kind: "local", path: "./skills", root: "" } } })}\n`,
      );
      const installed = await cli(f, ["install", "team", "guide"]);
      if (installed.exitCode !== 0)
        throw new Error(
          `fixture install failed: rc=${installed.exitCode} stderr=${installed.stderr}`,
        );
      // A settings file that already exists is the stronger zero-writes
      // evidence: the refusal must preserve its bytes exactly, not only
      // avoid creating it.
      const seeded = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "keep"]);
      if (seeded.exitCode !== 0)
        throw new Error(`fixture seed failed: rc=${seeded.exitCode} stderr=${seeded.stderr}`);
      const mainBefore = await readFile(mainFile(f), "utf8");
      const agentBefore = await readFile(agentFile(f), "utf8");
      const result = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "__proto__"]);
      // Rejection is a human-surface INVALID_ARGUMENT failure: non-zero exit,
      // the error names the invalid input, and nothing is written anywhere.
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("INVALID_ARGUMENT");
      expect(result.stderr).toContain("__proto__");
      // Zero writes: the main configuration and the existing settings file
      // keep their exact bytes.
      expect(await readFile(mainFile(f), "utf8")).toBe(mainBefore);
      expect(await readFile(agentFile(f), "utf8")).toBe(agentBefore);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --skill of a Skill named __proto__ (default alias) is rejected with INVALID_ARGUMENT and zero writes",
  async () => {
    const f = await fixture("skctl-proto-default-");
    try {
      await mkdir(join(f.project, "skills", "protoskill"), { recursive: true });
      await writeFile(join(f.project, "skills", "protoskill", "SKILL.md"), protoSkillText);
      await writeFile(
        mainFile(f),
        `${JSON.stringify({ sources: { team: { kind: "local", path: "./skills", root: "" } } })}\n`,
      );
      // The Skill itself is legitimate content: it installs like any other.
      // Only its use as a standalone entry alias is rejected, because the
      // alias cannot exist as an own key of the settings object.
      const installed = await cli(f, ["install", "team", "protoskill"]);
      if (installed.exitCode !== 0)
        throw new Error(
          `fixture install failed: rc=${installed.exitCode} stderr=${installed.stderr}`,
        );
      const seeded = await cli(f, ["use", "add", "--skill", "team", "protoskill", "--as", "keep"]);
      if (seeded.exitCode !== 0)
        throw new Error(`fixture seed failed: rc=${seeded.exitCode} stderr=${seeded.stderr}`);
      const mainBefore = await readFile(mainFile(f), "utf8");
      const agentBefore = await readFile(agentFile(f), "utf8");
      // No --as: the alias defaults to the Skill name, which is __proto__.
      const result = await cli(f, ["use", "add", "--skill", "team", "protoskill"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("INVALID_ARGUMENT");
      expect(result.stderr).toContain("__proto__");
      expect(await readFile(mainFile(f), "utf8")).toBe(mainBefore);
      expect(await readFile(agentFile(f), "utf8")).toBe(agentBefore);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --skill of a Skill named __proto__ with an explicit ordinary alias still registers normally",
  async () => {
    // Control test: the rejection must be about the alias, not about the
    // Skill content. An explicit ordinary alias sidesteps the unrepresentable
    // default and the registration succeeds exactly like any other.
    const f = await fixture("skctl-proto-aliased-");
    try {
      await mkdir(join(f.project, "skills", "protoskill"), { recursive: true });
      await writeFile(join(f.project, "skills", "protoskill", "SKILL.md"), protoSkillText);
      await writeFile(
        mainFile(f),
        `${JSON.stringify({ sources: { team: { kind: "local", path: "./skills", root: "" } } })}\n`,
      );
      const installed = await cli(f, ["install", "team", "protoskill"]);
      if (installed.exitCode !== 0)
        throw new Error(
          `fixture install failed: rc=${installed.exitCode} stderr=${installed.stderr}`,
        );
      const result = await cli(f, ["use", "add", "--skill", "team", "protoskill", "--as", "proto"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);
