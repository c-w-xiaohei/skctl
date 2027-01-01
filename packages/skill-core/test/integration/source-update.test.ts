import * as api from "../../src/index";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateCoordinator } from "../../src/storage/state";
import { Cause, Effect, Exit } from "effect";
import * as service from "../../src/source/service";
import { failure, failureValue, run, runExit } from "../effect-kit";
let cacheRoot: string;
beforeEach(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), "skctl-update-cache-"));
  process.env.SKCTL_SOURCE_CACHE_DIR = cacheRoot;
});
afterEach(async () => {
  delete process.env.SKCTL_SOURCE_CACHE_DIR;
  await rm(cacheRoot, { recursive: true, force: true });
});
async function expireRef() {
  for (const key of await readdir(join(cacheRoot, "origins"))) {
    const path = join(cacheRoot, "origins", key, "cache.json"),
      index = JSON.parse(await readFile(path, "utf8"));
    for (const ref of Object.values(index.refs) as { observedAt: number }[])
      ref.observedAt -= 31_000;
    await writeFile(path, JSON.stringify(index));
  }
}
async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  if (await child.exited) throw new Error(await new Response(child.stderr).text());
  return output.trim();
}
async function initBare(cwd: string, path: string) {
  await git(cwd, "init", "--bare", path);
  await git(cwd, `--git-dir=${path}`, "config", "uploadpack.allowFilter", "true");
  await git(cwd, `--git-dir=${path}`, "config", "uploadpack.allowReachableSHA1InWant", "true");
}
test("remote update and installed reading accept quoted ampersands; invalid metadata identifies its Root and rejects before publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-update-frontmatter-"));
  const work = join(root, "work"),
    bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    for (const name of ["one", "placement"]) {
      await mkdir(join(work, "skills", name), { recursive: true });
      await writeFile(
        join(work, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Original\n---\n`,
      );
    }
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await git(work, "init", "-b", "main");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "original");
    await initBare(root, bare);
    await git(work, "remote", "add", "origin", bare);
    await git(work, "push", "origin", "HEAD:main");
    const core = { cwd: root, sourceTransport: () => bare };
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
        paths: ["one", "placement"],
        exactRevision: initial.value.exactRevision,
      }),
      core,
    );
    const description = "Build a content-suitability & sensitive-topic block list.";
    for (const name of ["one", "placement"])
      await writeFile(
        join(work, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: '${description}'\n---\n# ${name}\n`,
      );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "ordinary punctuation");
    await git(work, "push", "origin", "HEAD:main");
    await expireRef();
    const valid = await run(api.checkUpdate({ source: "remote" }), core);
    await run(
      api.updateSkills({
        source: "remote",
        paths: ["one", "placement"],
        exactRevision: valid.value.exactRevision,
        expectedBaseline: valid.value.baseline,
      }),
      core,
    );
    const content = await run(
      api.loadInstalledSkill({
        address: { source: "remote", path: "placement" },
      }),
      core,
    );
    expect(content.description).toBe(description);
    expect(content.markdownText).toBe("# placement\n");
    const before = await Bun.file(join(root, "state", "state.json")).text();
    await writeFile(
      join(work, "skills", "one", "SKILL.md"),
      "---\nname: one\ndescription: Valid newer content\n---\n",
    );
    await writeFile(
      join(work, "skills", "placement", "SKILL.md"),
      "---\nname: placement\ndescription: []\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "invalid required field");
    await git(work, "push", "origin", "HEAD:main");
    await expireRef();
    const invalid = await run(api.checkUpdate({ source: "remote" }), core);
    const publication = spyOn(StateCoordinator.prototype, "write");
    try {
      const rejected = await runExit(
        api.updateSkills({
          source: "remote",
          paths: ["one", "placement"],
          exactRevision: invalid.value.exactRevision,
          expectedBaseline: invalid.value.baseline,
        }),
        core,
      );
      // Diagnostics live on the typed failure; the host projection carries only code and message.
      expect(failure(rejected)).toMatchObject({
        code: "CONFIG_INVALID",
        message: expect.stringContaining("placement/SKILL.md"),
      });
      expect(failureValue(rejected)).toMatchObject({
        diagnostics: [
          expect.objectContaining({
            code: "UPDATE_NOT_APPLIED",
            subject: { kind: "installed-skill", address: { source: "remote", path: "placement" } },
            suggestion: expect.stringContaining("recheck"),
          }),
        ],
      });
      expect(publication).not.toHaveBeenCalled();
    } finally {
      publication.mockRestore();
    }
    expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
    expect(
      (await run(api.loadInstalledSkill({ address: { source: "remote", path: "one" } }), core))
        .description,
    ).toBe(description);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-007 classifies Changed New Removed and unchanged while selecting only Changed for update", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-update-"));
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    await mkdir(join(root, "skills", "review"), { recursive: true });
    await mkdir(join(root, "skills", "removed"), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await writeFile(
      join(root, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: First\n---\n",
    );
    await writeFile(
      join(root, "skills", "removed", "SKILL.md"),
      "---\nname: removed\ndescription: Removed\n---\n",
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
    await run(api.installSkills({ source: "local", paths: ["review", "removed"] }), core);
    await writeFile(
      join(root, "skills", "review", "SKILL.md"),
      "---\nname: renamed\ndescription: Second\n---\n",
    );
    await rm(join(root, "skills", "removed"), { recursive: true, force: true });
    await mkdir(join(root, "skills", "new"));
    await writeFile(
      join(root, "skills", "new", "SKILL.md"),
      "---\nname: new\ndescription: New\n---\n",
    );
    expect((await run(api.checkUpdate({ source: "local" }), core)).value).toMatchObject({
      source: "local",
      kind: "local",
      changed: [{ path: "review", name: "renamed", description: "Second" }],
      added: [],
      removed: [{ path: "removed", name: "removed", description: "Removed" }],
      unchanged: [],
    });
    expect(
      failure(await runExit(api.updateSkills({ source: "local", paths: ["new"] }), core)),
    ).toMatchObject({
      code: "SKILL_NOT_FOUND",
    });
    expect(
      failure(await runExit(api.updateSkills({ source: "local", paths: ["removed"] }), core)),
    ).toMatchObject({ code: "SKILL_NOT_FOUND" });
    await run(api.updateSkills({ source: "local", paths: ["review"], remove: ["removed"] }), core);
    expect(
      (await run(api.getWorkspace(), core)).value.installedSkills.map((item) => item.address.path),
    ).toEqual(["review"]);
    expect((await run(api.getWorkspace(), core)).value.installedSkills).toEqual([
      expect.objectContaining({
        address: { source: "local", path: "review" },
        name: "renamed",
        description: "Second",
      }),
    ]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-029 update rejects a Source removed after observation without publishing state", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-update-binding-barrier-"));
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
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
    const before = await Bun.file(join(root, "state", "state.json")).text();
    await writeFile(
      join(root, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Changed\n---\n",
    );
    const prepare = service.withPreparedSkills;
    const inspection = spyOn(service, "withPreparedSkills").mockImplementation(function <A, E, R>(
      context: service.SourceContext,
      paths: readonly string[],
      revision: string | undefined,
      operation: (skills: readonly service.PreparedSkill[]) => Effect.Effect<A, E, R>,
    ) {
      return prepare(context, paths, revision, (skills) =>
        Effect.andThen(
          Effect.promise(() => writeFile(join(root, "skctl.jsonc"), "{}\n")),
          operation(skills),
        ),
      );
    });
    try {
      expect(
        failure(await runExit(api.updateSkills({ source: "local", paths: ["review"] }), core)),
      ).toMatchObject({
        code: "CONFIG_CONFLICT",
      });
    } finally {
      inspection.mockRestore();
    }
    expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-008 selected update is atomic when one root fails validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-update-atomic-"));
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    for (const name of ["one", "two"]) {
      await mkdir(join(root, "skills", name), { recursive: true });
      await writeFile(
        join(root, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: First\n---\n`,
      );
    }
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const core = { cwd: root };
    await run(
      api.registerSource({
        level: "project",
        id: "local",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      core,
    );
    await run(api.installSkills({ source: "local", paths: ["one", "two"] }), core);
    const before = await Bun.file(join(root, "state", "state.json")).text();
    await writeFile(
      join(root, "skills", "one", "SKILL.md"),
      "---\nname: one\ndescription: Changed\n---\n",
    );
    await writeFile(join(root, "skills", "two", "SKILL.md"), "not frontmatter\n");
    expect(
      failure(await runExit(api.updateSkills({ source: "local", paths: ["one", "two"] }), core)),
    ).toMatchObject({
      code: "SKILL_NOT_FOUND",
    });
    expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-008 reports installed metadata, applies the reviewed revision after ref movement, and preserves bytes on publication failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-remote-update-"));
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    for (const name of ["alpha", "beta", "removed"])
      await mkdir(join(work, "skills", name), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await git(work, "init");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    for (const name of ["alpha", "beta", "removed"])
      await writeFile(
        join(work, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: One\n---\n`,
      );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "one");
    await initBare(root, bare);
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
        paths: ["alpha", "beta", "removed"],
        exactRevision: initial.value.exactRevision,
      }),
      core,
    );
    await writeFile(
      join(work, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Two\n---\n",
    );
    await writeFile(
      join(work, "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Two\n---\n",
    );
    await rm(join(work, "skills", "removed"), { recursive: true, force: true });
    await mkdir(join(work, "skills", "added"));
    await writeFile(
      join(work, "skills", "added", "SKILL.md"),
      "---\nname: added\ndescription: Two\n---\n",
    );
    await git(work, "add", "-A");
    await git(work, "commit", "-m", "two");
    const second = await git(work, "rev-parse", "HEAD");
    await git(work, "push", "origin", "HEAD:main");
    await expireRef();
    const update = await run(api.checkUpdate({ source: "remote" }), core);
    expect(update.value).toMatchObject({
      source: "remote",
      kind: "git",
      exactRevision: second,
      changed: [
        { path: "alpha", name: "alpha", description: "One" },
        { path: "beta", name: "beta", description: "One" },
      ],
      added: [],
      removed: [{ path: "removed", name: "removed", description: "One" }],
      unchanged: [],
    });
    await writeFile(
      join(work, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Three\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "move after observation");
    await git(work, "push", "origin", "HEAD:main");
    await run(
      api.updateSkills({
        source: "remote",
        paths: ["alpha", "beta"],
        exactRevision: update.value.exactRevision,
      }),
      core,
    );
    let state = JSON.parse(await Bun.file(join(root, "state", "state.json")).text());
    expect(
      state.installed
        .filter((item: { path: string }) => ["alpha", "beta"].includes(item.path))
        .map((item: { adoptedRevision: string }) => item.adoptedRevision),
    ).toEqual([second, second]);
    expect(state.installed.map((item: { path: string }) => item.path).sort()).toEqual([
      "alpha",
      "beta",
      "removed",
    ]);
    const alpha = state.installed.find((item: { path: string }) => item.path === "alpha");
    expect(
      await Bun.file(join(root, "state", "snapshots", alpha.snapshotId, "root", "SKILL.md")).text(),
    ).toContain("description: Two");
    expect(alpha).toMatchObject({ name: "alpha", description: "Two" });
    await writeFile(
      join(work, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Four\n---\n",
    );
    await writeFile(
      join(work, "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Four\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "four");
    await git(work, "push", "origin", "HEAD:main");
    const before = await Bun.file(join(root, "state", "state.json")).text();
    const snapshots = await readdir(join(root, "state", "snapshots"));
    let publications = 0;
    const publish = StateCoordinator.prototype.publishSnapshot;
    const publication = spyOn(StateCoordinator.prototype, "publishSnapshot").mockImplementation(
      function (this: StateCoordinator, ...args) {
        // An arbitrary mid-publication error is a defect: HEAD propagated the
        // same injected Error untyped, and typed IO failures are a separate path.
        if (++publications === 2)
          return Effect.die(new Error("second Snapshot publication failed"));
        return publish.apply(this, args);
      },
    );
    await expireRef();
    try {
      const exactRevision = (await run(api.checkUpdate({ source: "remote" }), core)).value
        .exactRevision;
      const exit = await runExit(
        api.updateSkills({
          source: "remote",
          paths: ["alpha", "beta"],
          exactRevision,
        }),
        core,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(Cause.pretty(exit.cause)).toContain("second Snapshot publication failed");
      }
    } finally {
      publication.mockRestore();
    }
    expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
    expect(await readdir(join(root, "state", "snapshots"))).toEqual(
      expect.arrayContaining(snapshots),
    );
    await run(api.gc(), core);
    const remaining = await readdir(join(root, "state", "snapshots"));
    const referenced = JSON.parse(await Bun.file(join(root, "state", "state.json")).text())
      .installed.map((item: { snapshotId: string }) => item.snapshotId)
      .sort();
    expect(remaining.sort()).toEqual(referenced);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-007 checks exact Git and GitHub revisions using installed metadata only", async () => {
  for (const kind of ["git", "github"] as const) {
    const root = await mkdtemp(join(tmpdir(), `skctl-${kind}-update-categories-`));
    const work = join(root, "work");
    const bare = join(root, "remote.git");
    process.env.SKCTL_STATE_DIR = join(root, "state");
    try {
      await mkdir(join(work, "skills", "review"), { recursive: true });
      await writeFile(join(root, "skctl.jsonc"), "{}\n");
      await git(work, "init", "-b", "main");
      await git(work, "config", "user.email", "test@skctl.invalid");
      await git(work, "config", "user.name", "Skill CLI");
      await writeFile(
        join(work, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: One\n---\n",
      );
      await git(work, "add", ".");
      await git(work, "commit", "-m", "one");
      await initBare(root, bare);
      await git(work, "remote", "add", "origin", bare);
      await git(work, "push", "origin", "HEAD:main");
      const origin = `https://example.test/${kind}.git`;
      const core = { cwd: root, sourceTransport: () => bare };
      await run(
        api.registerSource({
          level: "project",
          id: kind,
          binding: { kind, origin, root: "skills", ref: "main" },
        }),
        core,
      );
      const initial = await run(api.discoverSkills({ source: kind }), core);
      await run(
        api.installSkills({
          source: kind,
          paths: ["review"],
          exactRevision: initial.value.exactRevision,
        }),
        core,
      );
      await writeFile(
        join(work, "skills", "review", "SKILL.md"),
        "---\nname: renamed\ndescription: Two\n---\n",
      );
      await git(work, "add", ".");
      await git(work, "commit", "-m", "two");
      const revision = await git(work, "rev-parse", "HEAD");
      await git(work, "push", "origin", "HEAD:main");
      await expireRef();
      expect((await run(api.checkUpdate({ source: kind }), core)).value).toMatchObject({
        source: kind,
        kind,
        exactRevision: revision,
        changed: [{ path: "review", name: "review", description: "One" }],
        added: [],
        removed: [],
        unchanged: [],
      });
    } finally {
      delete process.env.SKCTL_STATE_DIR;
      await rm(root, { recursive: true, force: true });
    }
  }
});
test("MGMT-034 update rejects foreign or duplicate paths, unavailable commits, and binding drift without publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-update-integrity-"));
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  process.env.SKCTL_STATE_DIR = join(root, "state");
  try {
    await mkdir(join(work, "skills", "review"), { recursive: true });
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await git(work, "init", "-b", "main");
    await git(work, "config", "user.email", "test@skctl.invalid");
    await git(work, "config", "user.name", "Skill CLI");
    await writeFile(
      join(work, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: One\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "one");
    await initBare(root, bare);
    await git(work, "remote", "add", "origin", bare);
    await git(work, "push", "origin", "HEAD:main");
    const core = { cwd: root, sourceTransport: () => bare };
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
    await writeFile(
      join(work, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Two\n---\n",
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", "two");
    await git(work, "push", "origin", "HEAD:main");
    await expireRef();
    const observed = await run(api.checkUpdate({ source: "remote" }), core);
    const before = await Bun.file(join(root, "state", "state.json")).text();
    for (const paths of [["foreign"], ["review", "review"]] as readonly (readonly string[])[]) {
      expect(
        failure(
          await runExit(
            api.updateSkills({
              source: "remote",
              paths,
              exactRevision: observed.value.exactRevision,
            }),
            core,
          ),
        ),
      ).toMatchObject({ code: paths.length > 1 ? "INVALID_ARGUMENT" : "SKILL_NOT_FOUND" });
      expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
    }
    expect(
      failure(
        await runExit(
          api.updateSkills({
            source: "remote",
            paths: ["review"],
            exactRevision: "f".repeat(40),
          }),
          core,
        ),
      ),
    ).toMatchObject({ code: "PINNED_COMMIT_UNAVAILABLE" });
    expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
    const prepare = service.withPreparedSkills;
    const acquisition = spyOn(service, "withPreparedSkills").mockImplementation(function <A, E, R>(
      context: service.SourceContext,
      paths: readonly string[],
      revision: string | undefined,
      operation: (skills: readonly service.PreparedSkill[]) => Effect.Effect<A, E, R>,
    ) {
      return prepare(context, paths, revision, (skills) =>
        Effect.andThen(
          Effect.promise(() =>
            writeFile(
              join(root, "skctl.jsonc"),
              '{ "sources": { "remote": { "kind": "git", "origin": "https://example.test/skills.git", "root": "other", "ref": "main" } } }\n',
            ),
          ),
          operation(skills),
        ),
      );
    });
    try {
      expect(
        failure(
          await runExit(
            api.updateSkills({
              source: "remote",
              paths: ["review"],
              exactRevision: observed.value.exactRevision,
            }),
            core,
          ),
        ),
      ).toMatchObject({ code: "CONFIG_CONFLICT" });
    } finally {
      acquisition.mockRestore();
    }
    expect(await Bun.file(join(root, "state", "state.json")).text()).toBe(before);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
