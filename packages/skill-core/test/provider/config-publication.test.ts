import * as api from "../../src/index";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateCoordinator } from "../../src/storage/state";
import * as service from "../../src/source/service";
import { createExecutableFixture } from "../executable-fixture";
import { failure, run, runExit } from "../effect-kit";
import { Effect, Exit, Fiber } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
let cacheRoot: string;
beforeEach(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), "skctl-config-cache-"));
  process.env.SKCTL_SOURCE_CACHE_DIR = cacheRoot;
});
afterEach(async () => {
  delete process.env.SKCTL_SOURCE_CACHE_DIR;
  await rm(cacheRoot, { recursive: true, force: true });
});
function assertPublicConfigImpact(value: unknown) {
  const forbidden = new Set([
    "weight",
    "dialog",
    "task",
    "effects",
    "route",
    "label",
    "token",
    "generation",
    "digest",
    "cache",
    "state",
    "snapshot",
    "target",
    "editable",
    "writable",
  ]);
  const visit = (current: unknown): void => {
    if (!current || typeof current !== "object") return;
    for (const [key, child] of Object.entries(current)) {
      expect(forbidden.has(key.toLowerCase())).toBe(false);
      visit(child);
    }
  };
  visit(JSON.parse(JSON.stringify(value)));
}
const runState = <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(Effect.provide(effect, BunServices.layer));
async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  if (await child.exited) throw new Error(await new Response(child.stderr).text());
  return output.trim();
}
async function enableFiltering(remote: string) {
  await git(remote, "config", "uploadpack.allowFilter", "true");
  await git(remote, "config", "uploadpack.allowReachableSHA1InWant", "true");
}
test("MGMT-023 adopts the observed exact Remote Config commit after the tracked ref moves", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-publication-"));
  const state = join(root, "state");
  const global = join(root, "global.jsonc");
  const remote = join(root, "remote");
  const bytes = Buffer.from(
    '{ "sources": { "shared": { "kind": "local", "path": "./skills", "root": "" } } }\n',
  );
  try {
    await mkdir(remote, { recursive: true });
    await writeFile(global, "{}\n");
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(join(remote, "config.jsonc"), bytes);
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = {
      cwd: root,
      userConfigPath: global,
      sourceTransport: () => remote,
    };
    const observation = await run(api.observeConfigSource({ id: "remote" }), core);
    await writeFile(join(remote, "config.jsonc"), "{}\n");
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "move after observation");
    await run(
      api.adoptConfigSource({
        id: "remote",
        exactRevision: observation.value.exactRevision!,
      }),
      core,
    );
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    expect(await readFile(join(state, "configs", digest, "config.jsonc"))).toEqual(bytes);
    expect(
      (await run(api.getWorkspace(), core)).value.effective.sources.map((source) => source.id),
    ).toEqual(["remote/shared"]);
    const workspace = (await run(api.getWorkspace(), core)).value;
    expect(workspace.installedSkills).toEqual([]);
    expect(workspace.configs.flatMap((config) => config.direct.collectionUse)).toEqual([]);
    expect(workspace.configs.flatMap((config) => config.direct.integrations)).toEqual([]);
    await run(api.gc(), core);
    expect(await Bun.file(join(state, "configs", digest, "config.jsonc")).exists()).toBe(true);
    await run(api.forgetConfig({ id: "remote" }), core);
    await run(api.gc(), core);
    expect(await Bun.file(join(state, "configs", digest, "config.jsonc")).exists()).toBe(false);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT contains adopted reusable Config bindings that escape their remote host", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-contained-reusable-binding-"));
  const state = join(root, "state");
  const global = join(root, "global.jsonc");
  const remote = join(root, "remote");
  const host = join(root, "skctl.jsonc");
  try {
    await mkdir(join(remote, "host"), { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(
      join(remote, "host", "config.jsonc"),
      JSON.stringify({
        sources: {
          local: { kind: "local", path: "../escape", root: "" },
          remote: { kind: "git", origin: "../escape", root: "", ref: "main" },
        },
      }),
    );
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "escaping reusable source");
    const revision = await git(remote, "rev-parse", "HEAD");
    await writeFile(
      global,
      JSON.stringify({ sources: { valid: { kind: "local", path: "./skills", root: "" } } }),
    );
    await writeFile(
      host,
      JSON.stringify({
        configSources: {
          shared: {
            kind: "git",
            origin: "https://example.test/config",
            root: "host",
            ref: "main",
          },
        },
      }),
    );
    process.env.SKCTL_STATE_DIR = state;
    const bytes = await readFile(join(remote, "host", "config.jsonc"));
    const core = {
      cwd: root,
      userConfigPath: global,
      sourceTransport: () => remote,
    };
    expect(
      failure(
        await runExit(api.previewConfigAdoption({ id: "shared", exactRevision: revision }), core),
      ),
    ).toMatchObject({
      code: "CONFIG_INVALID",
      message: "Remote Config Source escapes its repository",
    });
    // Direct state planting is fixture setup, not the operation under test.
    const coordinator = new StateCoordinator(state),
      digest = await runState(coordinator.publishConfig(bytes));
    await runState(
      coordinator.write({ installed: [], configs: { shared: { commit: revision, digest } } }, 0),
    );
    const workspace = (await run(api.getWorkspace(), core)).value;
    const invalid = workspace.configs.find((config) => config.level === "project")!;
    expect(invalid.file).toMatchObject({
      status: "invalid",
      file: host,
      problem: {
        code: "CONFIG_INVALID",
        message: "Remote Config Source escapes its repository",
        location: { file: host, pointer: "/configSources/shared" },
        related: [
          expect.objectContaining({
            message: "Remote Config Source escapes its repository",
            pointer: "/sources/local/path",
          }),
        ],
      },
    });
    expect(workspace.configs.find((config) => config.level === "global")!.file.status).toBe(
      "valid",
    );
    expect(workspace.effective.status).toBe("unavailable");
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-029 Config Source Adopt rejects a declaration changed after preview without cache or state publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-adopt-barrier-"));
  const state = join(root, "state");
  const remote = join(root, "remote");
  const read = service.readSourceConfig;
  let change = false;
  const changedBytes =
    '{ "configSources": { "module": { "kind": "local", "path": "./module", "root": "changed" } } }\n';
  const acquisition = spyOn(service, "readSourceConfig").mockImplementation((...args) =>
    Effect.gen(function* () {
      const result = yield* read(...args);
      if (change) yield* Effect.promise(() => writeFile(join(root, "skctl.jsonc"), changedBytes));
      return result;
    }),
  );
  try {
    await mkdir(remote, { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(join(remote, "config.jsonc"), "{}\n");
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observation = await run(api.observeConfigSource({ id: "remote" }), core);
    expect(
      (
        await run(
          api.previewConfigAdoption({
            id: "remote",
            exactRevision: observation.value.exactRevision!,
          }),
          core,
        )
      ).value.allowed,
    ).toBe(true);
    change = true;
    expect(
      failure(
        await runExit(
          api.adoptConfigSource({
            id: "remote",
            exactRevision: observation.value.exactRevision!,
          }),
          core,
        ),
      ),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(await Bun.file(join(state, "state.json")).exists()).toBe(false);
    expect(await Bun.file(join(state, "configs")).exists()).toBe(false);
    expect(await Bun.file(join(root, "skctl.jsonc")).text()).toBe(changedBytes);
    change = false;
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    await run(
      api.adoptConfigSource({
        id: "remote",
        exactRevision: observation.value.exactRevision!,
      }),
      core,
    );
    expect(await Bun.file(join(state, "state.json")).text()).toContain(
      observation.value.exactRevision!,
    );
  } finally {
    acquisition.mockRestore();
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("Config adoption cancellation before publication preserves state and cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-adopt-cancel-"));
  const state = join(root, "state");
  const remote = join(root, "remote");
  // Cancellation is fiber interruption: the gate sits after the read, exactly
  // where the legacy signal-abort fired, so publication never starts.
  const read = service.readSourceConfig;
  let cancel = false;
  let entered = 0;
  const acquisition = spyOn(service, "readSourceConfig").mockImplementation((...args) =>
    Effect.gen(function* () {
      const result = yield* read(...args);
      if (cancel) {
        ++entered;
        yield* Effect.never;
      }
      return result;
    }),
  );
  try {
    await mkdir(remote, { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(join(remote, "config.jsonc"), "{}\n");
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observation = await run(api.observeConfigSource({ id: "remote" }), core);
    cancel = true;
    const fiber = Effect.runFork(
      Effect.provide(
        api.adoptConfigSource({ id: "remote", exactRevision: observation.value.exactRevision! }),
        api.coreLayer(core),
      ),
    );
    for (let attempt = 0; attempt < 200 && entered === 0; attempt++) await Bun.sleep(5);
    expect(entered).toBe(1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const adoptExit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(adoptExit)).toBe(true);
    if (Exit.isFailure(adoptExit))
      expect(api.publicFailure(adoptExit.cause)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    expect(await Bun.file(join(state, "state.json")).exists()).toBe(false);
    expect(await Bun.file(join(state, "configs")).exists()).toBe(false);
  } finally {
    acquisition.mockRestore();
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("Config observation cancels a blocked real Git child without publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-observe-cancel-"));
  const state = join(root, "state");
  const shimRoot = await createExecutableFixture();
  const bin = join(shimRoot, "bin");
  const ready = join(root, "ready");
  const pid = join(root, "pid");
  const previousPath = process.env.PATH;
  // The fiber keeps the operation's exact failure type so the host projection
  // sees Cause<CoreDomainError>, not a caller-widened unknown.
  type ObservedConfig = ReturnType<typeof api.observeConfigSource>;
  let fiber: Fiber.Fiber<Effect.Success<ObservedConfig>, Effect.Error<ObservedConfig>> | undefined;
  try {
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
command() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -c) shift 2 ;;
      --git-dir=*) shift ;;
      *) [ "$1" = "ls-remote" ]; return ;;
    esac
  done
  return 1
}
if command "$@"; then
  : > "${ready}"
  printf '%s' "$$" > "${pid}"
  trap '' TERM
  i=0; while [ "$i" -lt 8192 ]; do printf 'blocked stderr %s\\n' "$i" >&2; i=$((i + 1)); done
  while :; do sleep 1; done
fi
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${previousPath}`;
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    fiber = Effect.runFork(
      Effect.provide(api.observeConfigSource({ id: "remote" }), api.coreLayer({ cwd: root })),
    );
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await Bun.file(ready).exists()) break;
      await Bun.sleep(10);
    }
    expect(await Bun.file(ready).exists()).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit))
      expect(api.publicFailure(exit.cause)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    const blockedPid = Number(await readFile(pid, "utf8"));
    expect(() => process.kill(blockedPid, 0)).toThrow();
    expect(await Bun.file(join(state, "state.json")).exists()).toBe(false);
    expect(await Bun.file(join(state, "configs")).exists()).toBe(false);
  } finally {
    process.env.PATH = previousPath;
    delete process.env.SKCTL_STATE_DIR;
    if (fiber) await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
    await rm(shimRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-024 and MGMT-025 reject Config Source lifecycle changes that orphan an Installed owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-owner-"));
  const state = join(root, "state");
  const remote = join(root, "remote");
  try {
    await mkdir(remote, { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(
      join(remote, "config.jsonc"),
      '{ "sources": { "skill": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "initial");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observation = await run(api.observeConfigSource({ id: "remote" }), core);
    await run(
      api.adoptConfigSource({
        id: "remote",
        exactRevision: observation.value.exactRevision!,
      }),
      core,
    );
    const before = await Bun.file(join(state, "state.json")).text();
    const parsed = JSON.parse(before);
    parsed.installed = [
      {
        source: "remote/skill",
        path: "review",
        root: join(root, "skills", "review"),
        name: "review",
        description: "Review",
        kind: "local",
        bindingDigest: "a".repeat(64),
        identityEvidence: { status: "unavailable" },
      },
    ];
    parsed.generation += 1;
    await writeFile(join(state, "state.json"), JSON.stringify(parsed));
    expect(failure(await runExit(api.forgetConfig({ id: "remote" }), core))).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(await Bun.file(join(root, "skctl.jsonc")).text()).toContain('"remote"');
    await writeFile(join(remote, "config.jsonc"), "{}\n");
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "remove owner");
    const revision = await git(remote, "rev-parse", "HEAD");
    expect(
      failure(
        await runExit(api.adoptConfigSource({ id: "remote", exactRevision: revision }), core),
      ),
    ).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(await Bun.file(join(state, "state.json")).text()).toBe(JSON.stringify(parsed));
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-025 and MGMT-031 keep declaration removal management-owned for Local Config Sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-impact-"));
  const state = join(root, "state");
  const local = join(root, "module");
  try {
    await mkdir(local);
    await writeFile(join(local, "config.jsonc"), "{}\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "module": { "kind": "local", "path": "./module", "root": "" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root };
    const previews = await Promise.all([
      run(api.previewConfigForget({ id: "module" }), core),
      run(api.previewConfigRemoval({ id: "module" }), core),
    ]);
    for (const preview of previews) {
      expect(preview.value).toMatchObject({
        id: "module",
        allowed: true,
        owner: { pointer: "/configSources/module" },
      });
      expect(JSON.stringify(preview.value)).not.toContain("digest");
    }
    await run(api.removeConfig({ id: "module" }), core);
    expect(await Bun.file(join(root, "skctl.jsonc")).text()).not.toContain('"module"');
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-024 previews exact Forget consequences while retaining the declaration", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-impact-exact-"));
  const state = join(root, "state");
  const remote = join(root, "remote");
  try {
    await mkdir(remote, { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(
      join(remote, "config.jsonc"),
      JSON.stringify({
        sources: { shared: { kind: "local", path: "./skills", root: "" } },
        collections: { team: { members: { review: { source: "shared", path: "review" } } } },
      }),
    );
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observed = await run(api.observeConfigSource({ id: "remote" }), core);
    if (!observed.value.exactRevision)
      throw new Error("Remote observation must include an exact revision");
    const before = await run(api.previewConfigForget({ id: "remote" }), core);
    expect(before.value).toMatchObject({
      declarationRetained: true,
      contributions: { sources: [], collections: [] },
      allowed: true,
    });
    const adopt = await run(
      api.previewConfigAdoption({
        id: "remote",
        exactRevision: observed.value.exactRevision!,
      }),
      core,
    );
    expect(adopt.value).toMatchObject({
      exactRevision: observed.value.exactRevision!,
      binding: { kind: "git", origin: "https://example.test/config", root: "", ref: "main" },
      contributions: {
        sources: [{ id: "remote/shared", owner: { pointer: "/sources/shared" } }],
        collections: [{ id: "remote/team", owner: { pointer: "/collections/team" } }],
      },
      delta: { addedSources: [{ id: "remote/shared" }], addedCollections: [{ id: "remote/team" }] },
    });
    assertPublicConfigImpact(adopt.value);
    await run(
      api.adoptConfigSource({
        id: "remote",
        exactRevision: observed.value.exactRevision!,
      }),
      core,
    );
    const forget = await run(api.previewConfigForget({ id: "remote" }), core);
    expect(forget.value).toMatchObject({
      currentAppliedCommit: observed.value.exactRevision,
      declarationRetained: true,
      contributions: {
        sources: [{ id: "remote/shared" }],
        collections: [{ id: "remote/team" }],
      },
    });
    assertPublicConfigImpact(forget.value);
    assertPublicConfigImpact((await run(api.previewConfigRemoval({ id: "remote" }), core)).value);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-025 removes an adopted Remote Config declaration and state atomically", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-remove-remote-"));
  const remote = join(root, "remote");
  const host = join(root, "skctl.jsonc");
  const state = join(root, "state");
  try {
    await mkdir(remote);
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(join(remote, "config.jsonc"), "{}\n");
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    await writeFile(
      host,
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observed = await run(api.observeConfigSource({ id: "remote" }), core);
    await run(
      api.adoptConfigSource({
        id: "remote",
        exactRevision: observed.value.exactRevision!,
      }),
      core,
    );
    expect((await run(api.previewConfigRemoval({ id: "remote" }), core)).value).toMatchObject({
      declarationRetained: false,
      allowed: true,
    });
    await run(api.removeConfig({ id: "remote" }), core);
    expect(await readFile(host, "utf8")).not.toContain('"remote"');
    expect(await Bun.file(join(state, "state.json")).text()).not.toContain('"remote"');
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-034 rejects tampered foreign or unavailable Config observations without publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-observation-integrity-"));
  const remote = join(root, "remote");
  const state = join(root, "state");
  try {
    await mkdir(remote);
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(join(remote, "config.jsonc"), JSON.stringify({ collections: { team: {} } }));
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observed = (await run(api.observeConfigSource({ id: "remote" }), core)).value;
    for (const observation of [
      { ...observed, id: "foreign" },
      { ...observed, exactRevision: "f".repeat(40) },
      { ...observed, contributions: { sources: [], collections: [] } },
    ])
      expect(
        failure(
          await runExit(
            api.adoptConfigSource({
              id: "remote",
              exactRevision: observed.exactRevision!,
              observation,
            }),
            core,
          ),
        ),
      ).toMatchObject({ code: "CONFIG_CONFLICT" });
    expect(
      failure(
        await runExit(api.adoptConfigSource({ id: "remote", exactRevision: "f".repeat(40) }), core),
      ),
    ).toMatchObject({ code: "PINNED_COMMIT_UNAVAILABLE" });
    expect(await Bun.file(join(state, "state.json")).exists()).toBe(false);
    expect(await Bun.file(join(state, "configs")).exists()).toBe(false);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-029 declaration removal rejects stale host bytes and leaves execution-start bytes and state untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-remove-stale-"));
  const state = join(root, "state");
  const module = join(root, "module");
  const read = service.readSourceConfig;
  let change = true;
  const acquisition = spyOn(service, "readSourceConfig").mockImplementation((...args) =>
    Effect.gen(function* () {
      const result = yield* read(...args);
      if (change) yield* Effect.promise(() => writeFile(join(root, "skctl.jsonc"), "{}\n"));
      return result;
    }),
  );
  try {
    await mkdir(module);
    await writeFile(join(module, "config.jsonc"), "{}\n");
    const host =
      '{ "configSources": { "module": { "kind": "local", "path": "./module", "root": "" } } }\n';
    await writeFile(join(root, "skctl.jsonc"), host);
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root };
    change = false;
    await run(api.previewConfigRemoval({ id: "module" }), core);
    change = true;
    expect(failure(await runExit(api.removeConfig({ id: "module" }), core))).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(await Bun.file(join(root, "skctl.jsonc")).text()).toBe("{}\n");
    expect(await Bun.file(join(state, "state.json")).exists()).toBe(false);
    change = false;
    await writeFile(join(root, "skctl.jsonc"), host);
    await run(api.removeConfig({ id: "module" }), core);
    expect(await Bun.file(join(root, "skctl.jsonc")).text()).not.toContain('"module"');
  } finally {
    acquisition.mockRestore();
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-022 registers Local Git and GitHub Config Sources at exact G/P/L hosts with no adoption or disclosure side effects", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-register-"));
  const global = join(root, "global", "config.jsonc");
  const module = join(root, "module");
  try {
    await mkdir(join(root, "global"));
    await mkdir(module);
    await writeFile(join(module, "config.jsonc"), "{}\n");
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    process.env.SKCTL_STATE_DIR = join(root, "state");
    const core = { cwd: root, userConfigPath: global };
    const cases = [
      {
        level: "global" as const,
        id: "local",
        file: global,
        binding: { kind: "local" as const, path: "./../../module", root: "" },
      },
      {
        level: "project" as const,
        id: "git",
        file: join(root, "skctl.jsonc"),
        binding: {
          kind: "git" as const,
          origin: "https://example.test/config.git",
          root: "",
          ref: "main",
        },
      },
      {
        level: "local" as const,
        id: "github",
        file: join(root, "skctl.local.jsonc"),
        binding: {
          kind: "github" as const,
          origin: "https://github.com/acme/config",
          root: "config",
          ref: "stable",
        },
      },
    ];
    for (const item of cases)
      await run(
        api.registerConfigSource({
          level: item.level,
          id: item.id,
          binding: item.binding,
        }),
        core,
      );
    const workspace = (await run(api.getWorkspace(), core)).value;
    for (const item of cases) {
      expect(JSON.parse(await readFile(item.file, "utf8")).configSources[item.id]).toEqual(
        item.binding,
      );
      const view = workspace.configs
        .find((config) => config.level === item.level)!
        .direct.configSources.find((source) => source.id === item.id)!;
      expect(view.owner).toMatchObject({
        level: item.level,
        file: item.file,
        pointer: `/configSources/${item.id}`,
      });
      expect(view.adoption.status).toBe(item.binding.kind === "local" ? "live" : "not-adopted");
      expect(view.contributed).toEqual({ sources: [], collections: [] });
    }
    expect(workspace.installedSkills).toEqual([]);
    expect(await Bun.file(join(root, "state", "state.json")).exists()).toBe(false);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-023 observes and previews Remote Config contributions at their Global, Project, and Local hosts", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-host-level-"));
  const remote = join(root, "remote");
  const global = join(root, "global.jsonc");
  const state = join(root, "state");
  try {
    process.env.SKCTL_STATE_DIR = state;
    await mkdir(remote, { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(
      join(remote, "config.jsonc"),
      JSON.stringify({
        sources: { shared: { kind: "local", path: "./skills", root: "" } },
        collections: { team: {} },
      }),
    );
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    const binding = { kind: "git", origin: "https://example.test/config", root: "", ref: "main" };
    await writeFile(global, JSON.stringify({ configSources: { "global-source": binding } }));
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({ configSources: { "project-source": binding } }),
    );
    await writeFile(
      join(root, "skctl.local.jsonc"),
      JSON.stringify({ configSources: { "local-source": binding } }),
    );
    for (const [level, id] of [
      ["global", "global-source"],
      ["project", "project-source"],
      ["local", "local-source"],
    ] as const) {
      const core = {
        cwd: root,
        userConfigPath: global,
        sourceTransport: () => remote,
      };
      const observed = await run(api.observeConfigSource({ id }), core);
      const preview = await run(
        api.previewConfigAdoption({
          id,
          exactRevision: observed.value.exactRevision!,
        }),
        core,
      );
      for (const contribution of [
        ...observed.value.contributions.sources,
        ...observed.value.contributions.collections,
      ])
        expect(contribution.owner).toMatchObject({ level, pointer: expect.any(String) });
      for (const contribution of [
        ...preview.value.contributions.sources,
        ...preview.value.contributions.collections,
      ])
        expect(contribution.owner).toMatchObject({ level, pointer: expect.any(String) });
    }
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-023 re-adoption compares current immutable contributions with the proposed exact revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-readopt-delta-"));
  const remote = join(root, "remote");
  const state = join(root, "state");
  try {
    await mkdir(remote, { recursive: true });
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(
      join(remote, "config.jsonc"),
      JSON.stringify({
        sources: {
          changed: { kind: "local", path: "./one", root: "" },
          removed: { kind: "local", path: "./removed", root: "" },
        },
        collections: {
          changed: { members: { one: { source: "changed", path: "review" } } },
          removed: {},
        },
      }),
    );
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "first");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config", "root": "", "ref": "main" } } }\n',
    );
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const first = await run(api.observeConfigSource({ id: "remote" }), core);
    await run(
      api.adoptConfigSource({ id: "remote", exactRevision: first.value.exactRevision! }),
      core,
    );
    const stateBefore = await readFile(join(state, "state.json"), "utf8");
    await writeFile(
      join(remote, "config.jsonc"),
      JSON.stringify({
        sources: {
          changed: { kind: "local", path: "./two", root: "" },
          added: { kind: "local", path: "./added", root: "" },
        },
        collections: {
          changed: { members: { two: { source: "changed", path: "review" } } },
          added: {},
        },
      }),
    );
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "second");
    const key = new Bun.CryptoHasher("sha256").update("https://example.test/config").digest("hex");
    const indexPath = join(cacheRoot, "origins", key, "cache.json");
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    index.refs.main.observedAt -= 31_000;
    await writeFile(indexPath, JSON.stringify(index));
    const second = await run(api.observeConfigSource({ id: "remote" }), core);
    const preview = await run(
      api.previewConfigAdoption({
        id: "remote",
        exactRevision: second.value.exactRevision!,
      }),
      core,
    );
    expect(preview.value).toMatchObject({
      currentAppliedCommit: first.value.exactRevision,
      exactRevision: second.value.exactRevision,
      delta: {
        changedSources: [{ id: "remote/changed" }],
        removedSources: [{ id: "remote/removed" }],
        addedSources: [{ id: "remote/added" }],
        changedCollections: [{ id: "remote/changed" }],
        removedCollections: [{ id: "remote/removed" }],
        addedCollections: [{ id: "remote/added" }],
      },
    });
    expect(await readFile(join(state, "state.json"), "utf8")).toBe(stateBefore);
    const equal = await run(
      api.previewConfigAdoption({
        id: "remote",
        exactRevision: first.value.exactRevision!,
      }),
      core,
    );
    expect(equal.value.delta).toEqual({
      addedSources: [],
      changedSources: [],
      removedSources: [],
      addedCollections: [],
      changedCollections: [],
      removedCollections: [],
    });
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
test("MGMT-029 Forget uses current dependency facts, rejects a new blocker unchanged, then succeeds after blocker removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-forget-stale-"));
  const remote = join(root, "remote");
  const host = join(root, "skctl.jsonc");
  const state = join(root, "state");
  try {
    await mkdir(remote);
    await git(remote, "init", "-b", "main");
    await enableFiltering(remote);
    await git(remote, "config", "user.email", "test@skctl.invalid");
    await git(remote, "config", "user.name", "Skill CLI");
    await writeFile(join(remote, "config.jsonc"), JSON.stringify({ collections: { shared: {} } }));
    await git(remote, "add", ".");
    await git(remote, "commit", "-m", "config");
    const declaration = {
      configSources: {
        remote: {
          kind: "git",
          origin: "https://example.test/config",
          root: "",
          ref: "main",
        },
      },
    };
    await writeFile(host, JSON.stringify(declaration));
    process.env.SKCTL_STATE_DIR = state;
    const core = { cwd: root, sourceTransport: () => remote };
    const observed = await run(api.observeConfigSource({ id: "remote" }), core);
    await run(
      api.adoptConfigSource({
        id: "remote",
        exactRevision: observed.value.exactRevision!,
      }),
      core,
    );
    expect((await run(api.previewConfigForget({ id: "remote" }), core)).value.allowed).toBe(true);
    await writeFile(host, JSON.stringify({ ...declaration, use: ["remote/shared"] }));
    const executionBytes = await readFile(host, "utf8");
    const stateBytes = await readFile(join(state, "state.json"), "utf8");
    expect(failure(await runExit(api.forgetConfig({ id: "remote" }), core))).toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    expect(await readFile(host, "utf8")).toBe(executionBytes);
    expect(await readFile(join(state, "state.json"), "utf8")).toBe(stateBytes);
    await writeFile(host, JSON.stringify(declaration));
    await run(api.forgetConfig({ id: "remote" }), core);
    expect(await Bun.file(join(state, "state.json")).text()).not.toContain('"remote"');
    expect(await readFile(host, "utf8")).toContain('"remote"');
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
