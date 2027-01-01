import * as api from "../../src/index";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { runProcess } from "../../src/runtime/process";
import { failure, run, runExit } from "../effect-kit";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-operations-")),
    global = join(root, "global.jsonc");
  const previous = {
    state: process.env.SKCTL_STATE_DIR,
    cache: process.env.SKCTL_SOURCE_CACHE_DIR,
  };
  process.env.SKCTL_STATE_DIR = join(root, "state");
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
  await writeFile(global, "{}");
  await writeFile(join(root, "skctl.jsonc"), "{}");
  return {
    root,
    options: { cwd: root, userConfigPath: global },
    dispose: async () => {
      if (previous.state === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previous.state;
      if (previous.cache === undefined) delete process.env.SKCTL_SOURCE_CACHE_DIR;
      else process.env.SKCTL_SOURCE_CACHE_DIR = previous.cache;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("Local checks use live metadata; rebind, uninstall and removal independently enforce identity and Memberships", async () => {
  const value = await fixture();
  try {
    const skills = join(value.root, "skills");
    await mkdir(join(skills, "guide"), { recursive: true });
    await writeFile(
      join(skills, "guide", "SKILL.md"),
      "---\nname: guide\ndescription: Guide\n---\n",
    );
    for (const id of ["first", "next"])
      await run(
        api.registerSource({
          level: "project",
          id,
          binding: { kind: "local", path: skills, root: "" },
        }),
        value.options,
      );
    await run(api.installSkills({ source: "first", paths: ["guide"] }), value.options);
    expect(
      failure(await runExit(api.installSkills({ source: "next", paths: ["guide"] }), value.options))
        .code,
    ).toBe("CONFIG_CONFLICT");
    await writeFile(
      join(skills, "guide", "SKILL.md"),
      "---\nname: renamed\ndescription: New description\n---\n",
    );
    const checked = (await run(api.checkUpdate({ source: "first" }), value.options)).value;
    expect(checked.changed).toEqual([
      { path: "guide", name: "renamed", description: "New description" },
    ]);
    await run(
      api.updateSkills({
        source: "first",
        paths: ["guide"],
        expectedBaseline: checked.baseline,
      }),
      value.options,
    );
    const rebind = { source: "first", path: "guide", owner: "next" };
    const reviewedImpact = (await run(api.previewRebind(rebind), value.options)).value;
    await run(api.rebindSkill({ ...rebind, reviewedImpact }), value.options);
    expect(
      (await run(api.getWorkspace(), value.options)).value.installedSkills[0]!.address.source,
    ).toBe("next");
    await run(api.removeSource({ source: "first" }), value.options);
    const host = join(value.root, "skctl.jsonc"),
      config = JSON.parse(await readFile(host, "utf8"));
    config.collections = { daily: { members: { guide: { source: "next", path: "guide" } } } };
    await writeFile(host, JSON.stringify(config));
    expect(
      (await run(api.previewUninstall({ source: "next", paths: ["guide"] }), value.options)).value
        .allowed,
    ).toBe(false);
    expect(
      failure(
        await runExit(api.uninstallSkills({ source: "next", paths: ["guide"] }), value.options),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    delete config.collections;
    await writeFile(host, JSON.stringify(config));
    await run(api.uninstallSkills({ source: "next", paths: ["guide"] }), value.options);
    await run(api.removeSource({ source: "next" }), value.options);
  } finally {
    await value.dispose();
  }
});

test("Config observe → preview → adopt reuses exact bytes offline and rechecks installed owners", async () => {
  const value = await fixture();
  try {
    const work = join(value.root, "work"),
      bare = join(value.root, "remote.git");
    await mkdir(join(work, "skills", "guide"), { recursive: true });
    await writeFile(
      join(work, "config.jsonc"),
      JSON.stringify({
        sources: { shared: { kind: "local", path: "./skills", root: "" } },
        collections: { daily: {} },
      }),
    );
    await writeFile(
      join(work, "skills", "guide", "SKILL.md"),
      "---\nname: guide\ndescription: Guide\n---\n",
    );
    const git = async (...args: string[]) => {
      const result = await Effect.runPromise(
        Effect.provide(
          runProcess({ cmd: ["/usr/bin/git", ...args], cwd: work }),
          BunServices.layer,
        ),
      );
      if (result.status) throw Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    await git("init", "-b", "main");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "test@example.test");
    await git("add", ".");
    await git("commit", "-m", "first");
    await git("clone", "--bare", work, bare);
    await git("--git-dir", bare, "config", "uploadpack.allowFilter", "true");
    await git("--git-dir", bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    const options = { ...value.options, sourceTransport: () => `file://${bare}` };
    await run(
      api.registerConfigSource({
        level: "project",
        id: "shared",
        binding: { kind: "git", origin: "https://example.test/config.git", root: "", ref: "main" },
      }),
      options,
    );
    const observation = (await run(api.observeConfigSource({ id: "shared" }), options)).value;
    const offline = { ...options, sourceTransport: () => "file:///unavailable" };
    const request = { id: "shared", exactRevision: observation.exactRevision!, observation };
    expect((await run(api.previewConfigAdoption(request), offline)).value.allowed).toBe(true);
    await run(api.adoptConfigSource(request), offline);
    expect(
      (await run(api.getWorkspace(), options)).value.effective.sources.map((item) => item.id),
    ).toEqual(["shared/shared"]);
    // The relative Source shares the Config repository and fixed revision.
    await run(
      api.installSkills({
        source: "shared/shared",
        paths: ["guide"],
        exactRevision: observation.exactRevision,
      }),
      options,
    );
    expect(failure(await runExit(api.forgetConfig({ id: "shared" }), options)).code).toBe(
      "CONFIG_CONFLICT",
    );
    await writeFile(join(work, "config.jsonc"), "{}");
    await git("add", ".");
    await git("commit", "-m", "remove owner");
    await git("push", bare, "HEAD:main");
    const revision = await git("rev-parse", "HEAD");
    expect(
      (await run(api.previewConfigAdoption({ id: "shared", exactRevision: revision }), options))
        .value.allowed,
    ).toBe(false);
    expect(
      failure(
        await runExit(api.adoptConfigSource({ id: "shared", exactRevision: revision }), options),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    await run(api.uninstallSkills({ source: "shared/shared", paths: ["guide"] }), options);
    await run(api.forgetConfig({ id: "shared" }), options);
    await run(api.removeConfig({ id: "shared" }), options);
  } finally {
    await value.dispose();
  }
});
