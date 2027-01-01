import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CLI-002 process agent browse writes an agent-ready root catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-process-"));
  const state = join(root, "state");
  const configHome = join(root, "config");
  try {
    const skill = join(root, "skills", "review");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        sources: { source: { kind: "local", path: "./skills", root: "" } },
        collections: {
          c: {
            description: "Code review workflows",
            members: { review: { source: "source", path: "review" } },
          },
        },
        use: ["c"],
      }),
    );
    await mkdir(join(configHome, "skctl"), { recursive: true });
    await writeFile(
      join(configHome, "skctl", "config.jsonc"),
      JSON.stringify({ agents: { opencode: "managed" } }),
    );
    // The setup runs through the CLI host entrypoint, like every other consumer.
    const setup = Bun.spawn({
      cmd: [
        process.execPath,
        "--eval",
        `import { runMain } from ${JSON.stringify(join(import.meta.dir, "../../../skctl/src/main.ts"))}; const code = await runMain(["install", "source", "review"], { cwd: ${JSON.stringify(root)} }); if (code) process.exit(code);`,
      ],
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, SKCTL_STATE_DIR: state, XDG_CONFIG_HOME: configHome },
    });
    expect(await setup.exited).toBe(0);
    const command = Bun.spawn({
      cmd: [
        process.execPath,
        join(import.meta.dir, "../../../skctl/src/main.ts"),
        "agent",
        "browse",
      ],
      cwd: root,
      env: {
        ...process.env,
        SKCTL_STATE_DIR: state,
        XDG_CONFIG_HOME: configHome,
        SKCTL_AGENT_VERSION: "1.18.4",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await command.exited).toBe(0);
    expect(await new Response(command.stderr).text()).toBe("");
    const stdout = await new Response(command.stdout).text();
    expect(stdout).toContain('<managed_skill_catalog scope="root">');
    expect(stdout).toContain("<id>c</id>");
    expect(stdout).toContain("<description>Code review workflows</description>");
    expect(stdout).toContain("skctl agent browse <collection-id>");
    expect(stdout).toContain("skctl agent load <selector>");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI-002 process agent browse rejects an inapplicable output option without an error envelope", async () => {
  const command = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, "../../../skctl/src/main.ts"),
      "agent",
      "browse",
      "--output",
      "/tmp/out",
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await command.exited).toBe(1);
  expect(await new Response(command.stdout).text()).toBe("");
  expect(await new Response(command.stderr).text()).toContain("unknown option '--output'");
});
