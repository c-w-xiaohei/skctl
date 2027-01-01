import * as api from "../../src/index";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as service from "../../src/source/service";
import { failure, run, runExit } from "../effect-kit";
import { Effect } from "effect";
afterEach(() => {
  delete process.env.SKCTL_SOURCE_CACHE_DIR;
});
async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  if (await child.exited) throw new Error(await new Response(child.stderr).text());
  return output.trim();
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-update-baseline-"));
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  await mkdir(join(root, "skills", "review"), { recursive: true });
  await writeFile(join(root, "skctl.jsonc"), "{}\n");
  await writeFile(
    join(root, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: First\n---\n",
  );
  const core = { cwd: root };
  await run(
    api.registerSource({
      level: "project",
      id: "local",
      binding: { kind: "local", path: "./skills", root: "" },
    }),
    core,
  );
  await run(api.installSkills({ source: "local", paths: ["review"] }), core);
  return { root, core };
}
test("update baselines persist across Core instances and invalidate for local content or installed state", async () => {
  const value = await fixture();
  try {
    const initial = await run(api.getUpdateBaseline({ source: "local" }), value.core);
    const restarted = { cwd: value.root };
    expect((await run(api.getUpdateBaseline({ source: "local" }), restarted)).value).toBe(
      initial.value,
    );
    await writeFile(
      join(value.root, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    const afterLocalEdit = await run(api.getUpdateBaseline({ source: "local" }), restarted);
    expect(afterLocalEdit.value).not.toBe(initial.value);
    await run(api.uninstallSkills({ source: "local", paths: ["review"] }), restarted);
    expect((await run(api.getUpdateBaseline({ source: "local" }), restarted)).value).not.toBe(
      afterLocalEdit.value,
    );
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("identical bindings in isolated installation storage never share an update baseline", async () => {
  const value = await fixture();
  try {
    const firstBaseline = await run(api.getUpdateBaseline({ source: "local" }), value.core);
    process.env.SKCTL_STATE_DIR = join(value.root, "other-state");
    const isolated = { cwd: value.root };
    await run(api.installSkills({ source: "local", paths: ["review"] }), isolated);
    const secondBaseline = await run(api.getUpdateBaseline({ source: "local" }), isolated);
    expect(secondBaseline.value).not.toBe(firstBaseline.value);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("update baseline rejects an installed source whose binding changed across restart", async () => {
  const value = await fixture();
  try {
    const baseline = await run(api.getUpdateBaseline({ source: "local" }), value.core);
    await mkdir(join(value.root, "other-skills"));
    await writeFile(
      join(value.root, "skctl.jsonc"),
      '{ "sources": { "local": { "kind": "local", "path": "./other-skills", "root": "" } } }\n',
    );
    const restarted = { cwd: value.root };
    expect(
      failure(await runExit(api.getUpdateBaseline({ source: "local" }), restarted)),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(baseline.value).toBeDefined();
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("update baseline changes after a remote skill is re-materialized across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-remote-update-baseline-"));
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  try {
    await mkdir(join(work, "skills", "review"), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await writeFile(
      join(work, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: First\n---\n",
    );
    await git(work, "init", "-b", "main");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "first");
    await git(root, "init", "--bare", bare);
    await git(root, `--git-dir=${bare}`, "config", "uploadpack.allowFilter", "true");
    await git(root, `--git-dir=${bare}`, "config", "uploadpack.allowReachableSHA1InWant", "true");
    await git(work, "remote", "add", "origin", bare);
    await git(work, "push", "origin", "HEAD:main");
    const core = {
      cwd: root,
      sourceTransport: (url: string) =>
        url === "https://example.test/skills.git" ? bare : undefined,
    };
    await run(
      api.registerSource({
        level: "project",
        id: "remote",
        binding: {
          kind: "git",
          origin: "https://example.test/skills.git",
          root: "skills",
          ref: "main",
        },
      }),
      core,
    );
    const initial = await run(api.discoverSkills({ source: "remote" }), core);
    await run(
      api.installSkills({
        source: "remote",
        paths: ["review"],
        exactRevision: initial.value.exactRevision,
      }),
      core,
    );
    const before = await run(api.getUpdateBaseline({ source: "remote" }), core);
    process.env.SKCTL_STATE_DIR = join(root, "other-state");
    const isolated = {
      cwd: root,
      sourceTransport: (url: string) =>
        url === "https://example.test/skills.git" ? bare : undefined,
    };
    await run(
      api.installSkills({
        source: "remote",
        paths: ["review"],
        exactRevision: initial.value.exactRevision,
      }),
      isolated,
    );
    expect((await run(api.getUpdateBaseline({ source: "remote" }), isolated)).value).not.toBe(
      before.value,
    );
    process.env.SKCTL_STATE_DIR = join(root, "state");
    await writeFile(
      join(work, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Second\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "second");
    const revision = await git(work, "rev-parse", "HEAD");
    await git(work, "push", "origin", "HEAD:main");
    await run(
      api.updateSkills({ source: "remote", paths: ["review"], exactRevision: revision }),
      core,
    );
    const restarted = { cwd: root };
    expect((await run(api.getUpdateBaseline({ source: "remote" }), restarted)).value).not.toBe(
      before.value,
    );
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("reviewed baselines guard updates; an unreviewed invocation captures its own current baseline", async () => {
  const value = await fixture();
  try {
    await writeFile(
      join(value.root, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Second\n---\n",
    );
    const observation = await run(api.checkUpdate({ source: "local" }), value.core);
    const baseline = observation.value.baseline;
    expect(baseline).toBeDefined();
    if (!baseline) throw new Error("checkUpdate must return an update baseline");
    expect((await run(api.getUpdateBaseline({ source: "local" }), value.core)).value).toBe(
      baseline,
    );
    await writeFile(
      join(value.root, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Third\n---\n",
    );
    expect(
      failure(
        await runExit(
          api.updateSkills({
            source: "local",
            paths: ["review"],
            expectedBaseline: baseline,
          }),
          value.core,
        ),
      ),
    ).toMatchObject({ code: "TRANSACTION_CONFLICT" });
    await run(api.updateSkills({ source: "local", paths: ["review"] }), value.core);
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills[0]).toMatchObject({
      description: "Third",
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
test("checkUpdate rejects a local change after candidate capture instead of returning mixed metadata and baseline", async () => {
  const value = await fixture();
  const compare = service.compareSource;
  const inspection = spyOn(service, "compareSource").mockImplementation(
    (...args: Parameters<typeof service.compareSource>) =>
      Effect.gen(function* () {
        const result = yield* compare(...args);
        yield* Effect.promise(() =>
          writeFile(
            join(value.root, "skills", "review", "SKILL.md"),
            "---\nname: review\ndescription: Unseen\n---\n",
          ),
        );
        // An online comparison never yields undefined; that branch is retained-only.
        if (result === undefined)
          return yield* Effect.die(new Error("Unexpected undefined comparison"));
        return result;
      }),
  );
  try {
    expect(failure(await runExit(api.checkUpdate({ source: "local" }), value.core))).toMatchObject({
      code: "TRANSACTION_CONFLICT",
    });
    expect((await run(api.getWorkspace(), value.core)).value.installedSkills[0]).toMatchObject({
      description: "First",
    });
  } finally {
    inspection.mockRestore();
    delete process.env.SKCTL_STATE_DIR;
    await rm(value.root, { recursive: true, force: true });
  }
});
