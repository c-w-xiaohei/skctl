import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const memberText = "---\nname: member\ndescription: Member skill\n---\n# Member\n";
const reviewText =
  "---\nname: review\ndescription: Review skill\n---\n# Review\nRead references/checklist.md first.\n";
const specialistText = "---\nname: specialist\ndescription: Specialist skill\n---\n";
const internalText = "---\nname: internal\ndescription: Internal skill\n---\n";
const checklistText = "Check only authorized changes.\n";

type Result = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};
type SearchOutput = {
  results: { selector: string; name: string; description: string }[];
  truncated?: boolean;
};

function parseSearch(stdout: string): SearchOutput {
  return JSON.parse(stdout) as SearchOutput;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-agent-read-search-"));
  const state = join(root, "state");
  const config = join(root, "config");
  const texts: Record<string, string> = {
    member: memberText,
    review: reviewText,
    specialist: specialistText,
    internal: internalText,
  };
  for (const [name, text] of Object.entries(texts)) {
    const directory = join(root, "skills", name);
    await mkdir(join(directory, "references"), { recursive: true });
    await writeFile(join(directory, "SKILL.md"), text);
    await writeFile(join(directory, "references", "checklist.md"), checklistText);
  }
  await mkdir(join(config, "skctl"), { recursive: true });
  await writeFile(join(config, "skctl", "config.jsonc"), "{}\n");
  await writeFile(
    join(root, "skctl.jsonc"),
    JSON.stringify({
      sources: { s: { kind: "local", path: "./skills", root: "" } },
      collections: {
        engineering: {
          description: "Engineering entry points",
          instructions: "Load only what the task needs.",
          members: { member: { source: "s", path: "member" } },
          references: {
            spec: { collection: "specialty", description: "Specialists" },
            specAgain: { collection: "specialty", description: "Specialists again" },
          },
        },
        specialty: {
          instructions: "Check the specialist evidence.",
          members: {
            member: { source: "s", path: "member" },
            specialist: { source: "s", path: "specialist" },
          },
          references: { back: { collection: "engineering", description: "Back to engineering" } },
        },
        hidden: { members: { internal: { source: "s", path: "internal" } } },
      },
      use: ["engineering"],
      agents: { opencode: "managed" },
    }),
  );
  await writeFile(
    join(root, "skctl.agent.jsonc"),
    JSON.stringify({
      skills: { review: { source: "s", path: "review" } },
    }),
  );
  const cli = async (argv: string[]): Promise<Result> => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../../skctl/src/main.ts"), ...argv],
      {
        cwd: root,
        env: { ...process.env, HOME: root, XDG_CONFIG_HOME: config, SKCTL_STATE_DIR: state },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };
  const install = await cli(["install", "s", "member", "review", "specialist", "internal"]);
  if (install.code !== 0) throw new Error(`fixture install failed: ${install.stderr}`);
  return { root, agent: (argv: string[]) => cli(["agent", ...argv]) };
}

async function withAgentFixture(
  run: (agent: (argv: string[]) => Promise<Result>) => Promise<void>,
) {
  const { root, agent } = await fixture();
  try {
    await run(agent);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("agent read of a Collection ID returns exactly what browse returns", async () => {
  await withAgentFixture(async (agent) => {
    const browseRoot = await agent(["browse", "engineering"]);
    expect(browseRoot.code).toBe(0);
    expect(browseRoot.stderr).toBe("");
    expect(browseRoot.stdout).toContain(
      '<managed_skill_catalog scope="collection" id="engineering">',
    );
    expect(browseRoot.stdout).toContain(
      "<instructions>Load only what the task needs.</instructions>",
    );
    expect(browseRoot.stdout).toContain("<selector>engineering:member</selector>");
    expect(await agent(["read", "engineering"])).toEqual(browseRoot);
    const browseChild = await agent(["browse", "specialty"]);
    expect(browseChild.code).toBe(0);
    expect(browseChild.stderr).toBe("");
    expect(browseChild.stdout).toContain(
      '<managed_skill_catalog scope="collection" id="specialty">',
    );
    expect(await agent(["read", "specialty"])).toEqual(browseChild);
    const inaccessible = await agent(["read", "hidden"]);
    expect(inaccessible.code).toBe(1);
    expect(inaccessible.stdout).toBe("");
    const resourceOnCollection = await agent(["read", "engineering", "references/checklist.md"]);
    expect(resourceOnCollection.code).toBe(1);
    expect(resourceOnCollection.stdout).toBe("");
  });
}, 20000);

test("agent read of a member address returns the same raw text as load", async () => {
  await withAgentFixture(async (agent) => {
    expect(await agent(["load", "engineering:member"])).toEqual({
      code: 0,
      stdout: memberText,
      stderr: "",
    });
    expect(await agent(["read", "engineering:member"])).toEqual({
      code: 0,
      stdout: memberText,
      stderr: "",
    });
  });
}, 20000);

test("agent read with a resource path stays compatible for member and standalone entries", async () => {
  await withAgentFixture(async (agent) => {
    for (const address of ["engineering:member", ":review"])
      expect(await agent(["read", address, "references/checklist.md"])).toEqual({
        code: 0,
        stdout: checklistText,
        stderr: "",
      });
  });
}, 20000);

test("agent read and ls expose a standalone Skill that belongs to no Collection", async () => {
  await withAgentFixture(async (agent) => {
    expect(await agent(["read", ":review"])).toEqual({
      code: 0,
      stdout: reviewText,
      stderr: "",
    });
    expect(await agent(["ls", ":review"])).toEqual({
      code: 0,
      stdout: "SKILL.md\nreferences/\n",
      stderr: "",
    });
    expect(await agent(["ls", ":review", "references"])).toEqual({
      code: 0,
      stdout: "references/checklist.md\n",
      stderr: "",
    });
    const fabricated = await agent(["read", "engineering:review"]);
    expect(fabricated.code).toBe(1);
    expect(fabricated.stdout).toBe("");
  });
}, 20000);

test("a same-source sibling without a disclosed entry stays unreachable to read and ls", async () => {
  await withAgentFixture(async (agent) => {
    for (const result of [await agent(["read", ":internal"]), await agent(["ls", ":internal"])]) {
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(":internal");
    }
    for (const selector of ["hidden:internal", "s:internal"]) {
      const result = await agent(["read", selector]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(selector);
    }
  });
}, 20000);

test("agent load reports invalid input on stderr and never writes partial batch output", async () => {
  await withAgentFixture(async (agent) => {
    const malformed = await agent(["load", "bad"]);
    expect(malformed.code).toBe(1);
    expect(malformed.stdout).toBe("");
    expect(malformed.stderr).toContain("bad");
    const batch = await agent(["load", "engineering:member", "hidden:internal"]);
    expect(batch.code).toBe(1);
    expect(batch.stdout).toBe("");
    expect(batch.stderr).toContain("hidden:internal");
    const malformedBatch = await agent(["load", "engineering:member", "bad"]);
    expect(malformedBatch.code).toBe(1);
    expect(malformedBatch.stdout).toBe("");
    expect(malformedBatch.stderr).toContain("bad");
  });
}, 20000);

test("agent search exposes the standalone Skill without any Collection membership", async () => {
  await withAgentFixture(async (agent) => {
    const result = await agent(["search", "review"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(parseSearch(result.stdout)).toEqual({
      results: [{ selector: ":review", name: "review", description: "Review skill" }],
    });
  });
}, 20000);

test("agent search does not traverse References without --recursive", async () => {
  await withAgentFixture(async (agent) => {
    expect(parseSearch((await agent(["search", "specialist"])).stdout)).toEqual({ results: [] });
    expect(parseSearch((await agent(["search", "member"])).stdout).results.length).toBeGreaterThan(
      0,
    );
  });
}, 20000);

test("agent search --recursive follows References once per reachable address despite diamonds and cycles", async () => {
  await withAgentFixture(async (agent) => {
    const specialist = {
      selector: "specialty:specialist",
      name: "specialist",
      description: "Specialist skill",
    };
    const recursive = await agent(["search", "specialist", "--recursive"]);
    expect(recursive.code).toBe(0);
    expect(recursive.stderr).toBe("");
    expect(parseSearch(recursive.stdout)).toEqual({ results: [specialist] });
    const scoped = await agent(["search", "specialist", "--in", "engineering", "--recursive"]);
    expect(scoped.code).toBe(0);
    expect(parseSearch(scoped.stdout)).toEqual({ results: [specialist] });
    const bothAddresses = await agent(["search", "member", "--recursive"]);
    expect(bothAddresses.code).toBe(0);
    expect(
      parseSearch(bothAddresses.stdout)
        .results.map((entry) => entry.selector)
        .sort(),
    ).toEqual(["engineering:member", "specialty:member"]);
  });
}, 20000);

test("agent search never surfaces a same-source sibling without a disclosed entry", async () => {
  await withAgentFixture(async (agent) => {
    expect(parseSearch((await agent(["search", "internal"])).stdout)).toEqual({ results: [] });
    expect(parseSearch((await agent(["search", "internal", "--recursive"])).stdout)).toEqual({
      results: [],
    });
    const control = await agent(["search", "review"]);
    expect(control.code).toBe(0);
    expect(parseSearch(control.stdout).results.length).toBeGreaterThan(0);
  });
}, 20000);
