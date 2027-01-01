import { expect, test } from "bun:test";
import { Command } from "commander";
import { Effect } from "effect";
import { ResourceNotFound } from "@skctl/core";
import type * as api from "@skctl/core";
import { runMain } from "../src/main";
import { agentFailure, createCommandContext } from "../src/command-context";
import { unavailableCatalogPrompt } from "../src/agent-prompt";
async function command(argv: string[], core?: Partial<typeof api>, signal?: AbortSignal) {
  let stdout = "",
    stderr = "";
  const code = await runMain(["agent", ...argv], {
    cwd: "/project",
    api: core,
    signal,
    stdout: { write: (value) => (stdout += value) },
    stderr: { write: (value) => (stderr += value) },
  });
  return { code, stdout, stderr };
}
test("search bounds results and only discloses truncation when it actually occurs", async () => {
  let requested: number | undefined;
  const results = Array.from({ length: 10 }, (_, index) => ({
    selector: `team:s${index}`,
    name: `s${index}`,
    description: "Review",
  }));
  const core: Partial<typeof api> = {
    searchSkills: (request) =>
      Effect.sync(() => {
        requested = request.limit;
        return {
          value: { results, truncated: request.limit === 10 },
          diagnostics: [],
        };
      }),
  };
  const response = await command(["search", "review"], core);
  expect(requested).toBe(10);
  expect(JSON.parse(response.stdout)).toEqual({
    results: results.map(({ selector, name, description }) => ({ selector, name, description })),
    truncated: true,
  });
  const bounded = await command(["search", "review", "--limit=20"], core);
  expect(JSON.parse(bounded.stdout)).not.toHaveProperty("truncated");
});
const skill: api.LoadedSkill = {
  selector: "team:quoted",
  name: "quoted",
  description: "Review",
  path: "SKILL.md",
  text: '---\nname: quoted\ndescription: "Review"\n---\nNo final newline',
  provenance: { source: "team", origin: "local", stability: "mutable-local" },
};
test("content reads preserve bytes without metadata, wrapping, or added newlines", async () => {
  const { text, provenance } = skill;
  const content: Partial<typeof api> = {
    loadSkill: () => Effect.succeed(skill),
    readResource: (request) => Effect.succeed({ ...request, text, provenance }),
  };
  for (const argv of [
    ["load", "team:quoted"],
    ["read", "team:quoted", "references/a.md"],
  ]) {
    expect(await command(argv, content)).toEqual({ code: 0, stdout: text, stderr: "" });
  }
});
test("batch loading escapes Skill content and returns no partial output on failure", async () => {
  const content: Partial<typeof api> = {
    loadSkill: ({ selector }) =>
      selector === "team:missing"
        ? Effect.fail(new ResourceNotFound({ message: "missing" }))
        : Effect.succeed({ ...skill, selector, text: `text <tag> & ${selector}` }),
  };
  expect(await command(["load", "team:a", "team:b"], content)).toEqual({
    code: 0,
    stdout:
      '<skill selector="team:a">\ntext &lt;tag&gt; &amp; team:a\n</skill>\n' +
      '<skill selector="team:b">\ntext &lt;tag&gt; &amp; team:b\n</skill>\n',
    stderr: "",
  });
  const failed = await command(["load", "team:a", "team:missing"], content);
  expect(failed.code).toBe(1);
  expect(failed.stdout).toBe("");
  expect(failed.stderr).toBe("missing\n");
});
test("load validates the entire batch before reading any Skill", async () => {
  const requested: string[] = [];
  const response = await command(["load", "team:a", "bad"], {
    loadSkill: ({ selector }) => {
      requested.push(selector);
      return Effect.succeed(skill);
    },
  });
  expect(response.code).toBe(1);
  expect(response.stdout).toBe("");
  expect(response.stderr).toContain(
    "Expected Skill Selector in <collection-id>:<entry-name> format",
  );
  expect(requested).toEqual([]);
});
test("a tagged defect never discloses its message as an agent failure", async () => {
  const defect = Object.assign(new Error("private provider details"), { _tag: "INVALID_ARGUMENT" });
  expect(await command(["load", "team:a"], { loadSkill: () => Effect.die(defect) })).toEqual({
    code: 1,
    stdout: "",
    stderr: "Internal error\n",
  });
});
test("unavailable browse provides fallback instructions for system injection", async () => {
  const catalog: Partial<typeof api> = {
    browseCatalog: () =>
      Effect.succeed({
        value: { status: "unavailable" as const, reason: "Collection Use is incomplete" },
        diagnostics: [],
      }),
  };
  expect(await command(["browse"], catalog)).toEqual({
    code: 0,
    stdout: `${unavailableCatalogPrompt}\n`,
    stderr: "",
  });
});
test("run propagates child status and cleans up its own signal listeners without a JSON suffix", async () => {
  const before = process.listenerCount("SIGTERM");
  const argv: api.RunSkillRequest["argv"] = [
    "command",
    "agent",
    "--help",
    "--project",
    "child-path",
    "--",
    "-x",
  ];
  const content: Partial<typeof api> = {
    runSkill: (request) => {
      expect(request.argv).toEqual(argv);
      return Effect.succeed({ selector: "team:run", exitCode: 7, signal: null, cancelled: false });
    },
  };
  expect(await command(["run", "team:run", "--", ...argv], content)).toEqual({
    code: 7,
    stdout: "",
    stderr: "",
  });
  expect(process.listenerCount("SIGTERM")).toBe(before);
});
test("run distinguishes cancellation during cleanup from a child killed by SIGTERM", async () => {
  if (process.platform === "win32") return;
  const run = (cancelled: boolean) =>
    command(["run", "team:run", "--", "child"], {
      runSkill: ({ selector }) =>
        Effect.succeed({ selector, exitCode: 143, signal: "SIGTERM", cancelled }),
    });
  expect(await run(true)).toEqual({ code: 1, stdout: "", stderr: "Operation cancelled\n" });
  expect(await run(false)).toEqual({ code: 143, stdout: "", stderr: "" });
});
test("an abort without an OS termination signal stays a visible cancellation, not 143", async () => {
  let started!: () => void;
  const begun = new Promise<void>((resolve) => (started = resolve));
  const content: Partial<typeof api> = {
    runSkill: () => Effect.andThen(Effect.sync(started), Effect.never),
  };
  const controller = new AbortController();
  const pending = command(["run", "team:run", "--", "child"], content, controller.signal);
  await begun;
  controller.abort("SIGTERM");
  const response = await pending;
  expect(response.code).toBe(1);
  expect(response.stdout).toBe("");
  expect(response.stderr).toBe("Operation cancelled\n");
});
test("a real OS termination signal exits silently with 128+n", async () => {
  if (process.platform === "win32") return;
  let started!: () => void;
  const begun = new Promise<void>((resolve) => (started = resolve));
  const content: Partial<typeof api> = {
    runSkill: () => Effect.andThen(Effect.sync(started), Effect.never),
  };
  const pending = command(["run", "team:run", "--", "child"], content);
  await begun;
  process.kill(process.pid, "SIGTERM");
  const response = await pending;
  expect(response.code).toBe(143);
  expect(response.stdout).toBe("");
  expect(response.stderr).toBe("");
});
test("a cleanup failure takes precedence over a termination signal", async () => {
  if (process.platform === "win32") return;
  const before = process.listenerCount("SIGTERM");
  let code = 0;
  const errors: string[] = [];
  const context = createCommandContext(
    { cwd: "/project", stderr: { write: (message) => errors.push(message) } },
    (status) => {
      code = status;
    },
  );
  const program = Effect.acquireUseRelease(
    Effect.void,
    () =>
      Effect.andThen(
        Effect.sync(() => process.kill(process.pid, "SIGTERM")),
        Effect.never,
      ),
    () => Effect.fail({ _tag: "CLEANUP_FAILED" as const, message: "Child did not exit" }),
  );
  await context.execute(new Command("run"), agentFailure, program, { interactive: true });
  expect(code).toBe(1);
  expect(errors).toEqual(["Child did not exit\n"]);
  expect(process.listenerCount("SIGTERM")).toBe(before);
});
test("a pre-cancelled agent request is rejected without running Core", async () => {
  const before = process.listenerCount("SIGTERM");
  let invoked = false;
  const unexpected = () => {
    invoked = true;
    return Effect.die(new Error("Core ran despite pre-cancellation"));
  };
  for (const argv of [["browse"], ["run", "team:run", "--", "child"]]) {
    const response = await command(
      argv,
      { browseCatalog: unexpected, runSkill: unexpected },
      AbortSignal.abort("SIGTERM"),
    );
    expect(response).toEqual({ code: 1, stdout: "", stderr: "Operation cancelled\n" });
  }
  expect(invoked).toBe(false);
  expect(process.listenerCount("SIGTERM")).toBe(before);
});
test("help aliases and argument positions do not consume child help", async () => {
  for (const argv of [
    [],
    ["-h"],
    ["--help"],
    ["search", "-h"],
    ["load", "team:x", "--help"],
    ["run", "--help"],
  ]) {
    const response = await command(argv);
    expect(response.code).toBe(0);
    expect(response.stdout).toContain("Usage:");
    expect(response.stderr).toBe("");
  }
});
