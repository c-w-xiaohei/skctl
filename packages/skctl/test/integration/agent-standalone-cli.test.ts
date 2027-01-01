/**
 * Behavioral tests for standalone addresses on the remaining agent commands:
 * download and run accept `:name` exactly like member selectors, and the
 * legacy member forms keep working unchanged.
 *
 * Real piped subprocesses against real isolated environments — no injected
 * API, no fake TTY.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cliEntry = resolve(import.meta.dir, "../../src/main.ts");

const reviewText = "---\nname: review\ndescription: Review skill\n---\n# Review\n";
const memberText = "---\nname: member\ndescription: Member skill\n---\n# Member\n";
const checklistText = "Check only authorized changes.\n";

interface Fixture {
  readonly root: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

async function fixture(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  for (const [name, text] of [
    ["review", reviewText],
    ["member", memberText],
  ] as const) {
    const directory = join(root, "skills", name);
    await mkdir(join(directory, "references"), { recursive: true });
    await writeFile(join(directory, "SKILL.md"), text);
    await writeFile(join(directory, "references", "checklist.md"), checklistText);
  }
  await writeFile(
    join(root, "skctl.jsonc"),
    `${JSON.stringify({
      sources: { s: { kind: "local", path: "./skills", root: "" } },
      collections: {
        engineering: { members: { member: { source: "s", path: "member" } } },
      },
      use: ["engineering"],
      agents: { opencode: "managed" },
    })}\n`,
  );
  await writeFile(
    join(root, "skctl.agent.jsonc"),
    `${JSON.stringify({ skills: { review: { source: "s", path: "review" } } })}\n`,
  );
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
  return { root, env, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function cli(f: Fixture, args: readonly string[]) {
  const child = Bun.spawn([process.execPath, cliEntry, ...args], {
    cwd: f.root,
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

const agent = (f: Fixture, args: readonly string[]) => cli(f, ["agent", ...args]);

async function install(f: Fixture) {
  const result = await cli(f, ["install", "s", "review", "member"]);
  if (result.exitCode !== 0)
    throw new Error(`fixture install failed: rc=${result.exitCode} stderr=${result.stderr}`);
}

test.serial(
  "agent download accepts a standalone address and keeps the member form working",
  async () => {
    const f = await fixture("skctl-agentdl-");
    try {
      await install(f);
      for (const selector of [":review", "engineering:member"]) {
        const output = join(f.root, `out-${selector.replaceAll(":", "_")}.md`);
        const result = await agent(f, [
          "download",
          selector,
          "references/checklist.md",
          "--output",
          output,
        ]);
        expect({ selector, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
          selector,
          exitCode: 0,
          stderr: "",
        });
        expect(JSON.parse(result.stdout)).toEqual({ output });
        expect(await readFile(output, "utf8")).toBe(checklistText);
      }
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "agent download refuses a standalone address without an entry",
  async () => {
    const f = await fixture("skctl-agentdl-missing-");
    try {
      await install(f);
      const result = await agent(f, [
        "download",
        ":absent",
        "references/checklist.md",
        "--output",
        join(f.root, "never.md"),
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(":absent");
      expect(await Bun.file(join(f.root, "never.md")).exists()).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "agent run accepts a standalone address, propagating child output and exit status",
  async () => {
    const f = await fixture("skctl-agentrun-");
    try {
      await install(f);
      const result = await agent(f, [
        "run",
        ":review",
        "--",
        process.execPath,
        "-e",
        "process.stdout.write('child-out'); process.exit(3)",
      ]);
      expect(result.exitCode).toBe(3);
      expect(result.stdout).toContain("child-out");
      // The member form keeps working unchanged: same propagation contract.
      const member = await agent(f, [
        "run",
        "engineering:member",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ]);
      expect(member.exitCode).toBe(0);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "agent run refuses a standalone address without an entry",
  async () => {
    const f = await fixture("skctl-agentrun-missing-");
    try {
      await install(f);
      const result = await agent(f, [
        "run",
        ":absent",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(":absent");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);
