import * as api from "../../src/index";
import { expect, spyOn, test as bunTest } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { State, StateCoordinator } from "../../src/storage/state";
import { getWorkspace } from "../../src/workspace/query";
import { readWorkspaceUnlocked } from "../../src/workspace/capture";
import { validateConfigBytes } from "../../src/config/document";
import { ConfigInvalid } from "../../src/config/errors";
import { failure, run, runExit } from "../effect-kit";
const test = bunTest.serial;
test("Collection creation publishes its description with the declaration", async () => {
  const { root, cleanup } = await configResources("skctl-create-description-");
  const file = join(root, "config.jsonc");
  try {
    const core = { cwd: root, userConfigPath: file };
    await run(
      api.createCollection({
        level: "global",
        collection: "team",
        description: "Team workflows",
      }),
      core,
    );
    expect(JSON.parse(await readFile(file, "utf8")).collections).toEqual({
      team: { description: "Team workflows" },
    });
    const before = await readFile(file, "utf8");
    expect(
      failure(
        await runExit(
          api.createCollection({
            level: "global",
            collection: "team",
            description: "Replacement",
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});

test("invalid creation content leaves the configuration untouched", async () => {
  const { root, cleanup } = await configResources("skctl-create-invalid-description-");
  const file = join(root, "config.jsonc");
  try {
    await writeFile(file, '{ "collections": { "existing": {} } }');
    const before = await readFile(file, "utf8");
    expect(
      failure(
        await runExit(
          api.createCollection({ level: "global", collection: "team", description: "" }),
          { cwd: root, userConfigPath: file },
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(await readFile(file, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});

test("reviewed global Source removal works outside a project", async () => {
  const { root, cleanup } = await configResources("skctl-global-source-owner-");
  const file = join(root, "config.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({ sources: { local: { kind: "local", path: "./skills", root: "" } } }),
    );
    const core = { cwd: root, userConfigPath: file };
    const preview = await run(api.previewSourceRemoval({ source: "local" }), core);
    expect(preview.value.allowed).toBe(true);
    await run(
      api.removeSource({
        source: "local",
        level: "global",
        expectedOwner: preview.value.owner,
      }),
      core,
    );
    expect(JSON.parse(await readFile(file, "utf8")).sources).toEqual({});
  } finally {
    await cleanup();
  }
});
test("relation edits enforce the selected collection declaration at preview and publication", async () => {
  const { root, cleanup } = await configResources("skctl-relation-owner-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          team: {
            references: { docs: { collection: "target", description: "Docs" } },
            links: ["target"],
          },
          target: {},
        },
      }),
    );
    const core = { cwd: root };
    const expectedOwner = {
      level: "project" as const,
      file: join(root, "other.jsonc"),
      pointer: "/collections/team",
    };
    const reference = {
      level: "project" as const,
      collection: "team",
      name: "docs",
      expected: { collection: "target", description: "Docs" },
      expectedOwner,
    };
    const link = {
      level: "project" as const,
      collection: "team",
      target: "target",
      linked: false,
      expectedOwner,
    };
    const before = await readFile(file, "utf8");
    expect(failure(await runExit(api.previewRemoveReference(reference), core)).code).toBe(
      "CONFIG_CONFLICT",
    );
    expect(failure(await runExit(api.removeReference(reference), core)).code).toBe(
      "CONFIG_CONFLICT",
    );
    expect(failure(await runExit(api.previewLinkChange(link), core)).code).toBe("CONFIG_CONFLICT");
    expect(failure(await runExit(api.setLink(link), core)).code).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
    const owner = { ...expectedOwner, file };
    await run(api.removeReference({ ...reference, expectedOwner: owner }), core);
    await run(api.setLink({ ...link, expectedOwner: owner }), core);
    expect(JSON.parse(await readFile(file, "utf8")).collections.team).toEqual({
      references: {},
      links: [],
    });
  } finally {
    await cleanup();
  }
});
test("global Link preview and publication work outside a project", async () => {
  const { root, cleanup } = await configResources("skctl-global-link-");
  const file = join(root, "config.jsonc");
  try {
    await writeFile(file, JSON.stringify({ collections: { source: {}, target: {} } }));
    const core = { cwd: root, userConfigPath: file };
    const request = {
      level: "global" as const,
      collection: "source",
      target: "target",
      linked: true,
    };
    expect((await run(api.previewLinkChange(request), core)).value.allowed).toBe(true);
    await run(api.setLink(request), core);
    expect(JSON.parse(await readFile(file, "utf8")).collections.source.links).toEqual(["target"]);
  } finally {
    await cleanup();
  }
});
test("cancellation during configuration validation prevents publication", async () => {
  const { root, cleanup } = await configResources("skctl-cancel-edit-");
  const file = join(root, "skctl.jsonc");
  const controller = new AbortController();
  const originalRead = StateCoordinator.prototype.read;
  const read = spyOn(StateCoordinator.prototype, "read").mockImplementation(
    function (this: StateCoordinator) {
      return Effect.suspend(() => {
        controller.abort();
        return originalRead.call(this);
      });
    },
  );
  try {
    await writeFile(file, "{}\n");
    const exit = await runExit(
      api.createCollection({ level: "project", collection: "team" }),
      { cwd: root },
      controller.signal,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(await readFile(file, "utf8")).toBe("{}\n");
  } finally {
    read.mockRestore();
    await cleanup();
  }
});
test("single member preview uses the same strict name input as execution", async () => {
  const { root, cleanup } = await configResources("skctl-member-name-");
  try {
    const file = join(root, "skctl.jsonc");
    await writeFile(file, JSON.stringify({ collections: { team: {} } }));
    const core = { cwd: root };
    const request = {
      level: "project" as const,
      collection: "team",
      name: " review ",
      address: { source: "local", path: "review" },
    };
    expect(failure(await runExit(api.previewAddToCollection(request), core)).code).toBe(
      "INVALID_ARGUMENT",
    );
    expect(failure(await runExit(api.addMember(request), core)).code).toBe("INVALID_ARGUMENT");
    expect(JSON.parse(await readFile(file, "utf8")).collections.team).toEqual({});
  } finally {
    await cleanup();
  }
});
test("qualified Collection IDs do not change declaration owner interpretation", async () => {
  const { root, cleanup } = await configResources("skctl-qualified-owner-");
  const file = join(root, "skctl.jsonc");
  const collection = "team/members/docs";
  try {
    await writeFile(file, JSON.stringify({ collections: { [collection]: {}, target: {} } }));
    const core = { cwd: root };
    const expectedOwner = {
      level: "project" as const,
      file,
      pointer: `/collections/${collection}`,
    };
    await run(
      api.addMember({
        level: "project",
        collection,
        name: "review",
        address: { source: "local", path: "review" },
        expectedOwner,
      }),
      core,
    );
    await run(
      api.addReference({
        level: "project",
        collection,
        name: "docs",
        target: "target",
        description: "Docs",
        expectedOwner,
      }),
      core,
    );
    const declaration = JSON.parse(await readFile(file, "utf8")).collections[collection];
    expect(declaration.members.review).toEqual({ source: "local", path: "review" });
    expect(declaration.references.docs).toEqual({ collection: "target", description: "Docs" });
  } finally {
    await cleanup();
  }
});
test("successful configuration publication does not depend on a later projection read", async () => {
  const { root, cleanup } = await configResources("skctl-committed-result-");
  const file = join(root, "skctl.jsonc");
  let published = false;
  const originalPublish = StateCoordinator.prototype.publish,
    originalRead = StateCoordinator.prototype.read;
  const publish = spyOn(StateCoordinator.prototype, "publish").mockImplementation(function (
    this: StateCoordinator,
    ...args
  ) {
    return Effect.tap(
      Effect.suspend(() => originalPublish.apply(this, args)),
      () =>
        Effect.sync(() => {
          published = true;
        }),
    );
  });
  const read = spyOn(StateCoordinator.prototype, "read").mockImplementation(
    function (this: StateCoordinator) {
      if (published)
        return Effect.fail(new ConfigInvalid({ message: "post-commit projection unavailable" }));
      return originalRead.call(this);
    },
  );
  try {
    await writeFile(file, "{}\n");
    const result = await run(
      api.createCollection({
        level: "project",
        collection: "team",
      }),
      { cwd: root },
    );
    expect(published).toBe(true);
    expect(result.value).toEqual({ level: "project", file, changed: true });
    expect(result.diagnostics).toMatchObject([
      { code: "WORKSPACE_REFRESH_FAILED", severity: "warning" },
    ]);
    expect(JSON.parse(await readFile(file, "utf8")).collections).toEqual({ team: {} });
  } finally {
    publish.mockRestore();
    read.mockRestore();
    await cleanup();
  }
});
test("empty Use preview distinguishes a valid edit from an unavailable catalog", async () => {
  const { root, cleanup } = await configResources("skctl-empty-use-");
  try {
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({ collections: { team: {} }, use: ["team"] }),
    );
    const core = { cwd: root };
    expect(
      (await run(api.previewCollectionUse({ level: "project", collections: [] }), core)).value,
    ).toMatchObject({
      allowed: true,
      proposedComplete: false,
      blockers: [],
    });
    expect((await run(api.setUse({ level: "project", collections: [] }), core)).value.use).toEqual({
      before: ["team"],
      after: [],
    });
  } finally {
    await cleanup();
  }
});
test("import preview reports adding direct members even when an equal Link already exposes them", async () => {
  const { root, cleanup } = await configResources("skctl-direct-import-");
  const file = join(root, "skctl.jsonc");
  try {
    const address = { source: "local", path: "review" };
    await writeFile(
      file,
      JSON.stringify({
        collections: { source: { members: { review: address } }, target: { links: ["source"] } },
      }),
    );
    const core = { cwd: root };
    const request = { level: "project" as const, from: "source", into: "target" };
    expect((await run(api.previewImport(request), core)).value).toMatchObject({
      allowed: true,
      additions: [{ name: "review", address }],
      skipped: [],
    });
    await run(api.importMembers(request), core);
    expect(JSON.parse(await readFile(file, "utf8")).collections.target).toEqual({
      links: ["source"],
      members: { review: address },
    });
  } finally {
    await cleanup();
  }
});
test("reviewed declaration locations are checked at publication without changing bytes", async () => {
  const { root, cleanup } = await configResources("skctl-reviewed-owner-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({
        sources: { local: { kind: "local", path: "./skills", root: "" } },
        collections: { team: { members: { review: { source: "local", path: "review" } } } },
      }),
    );
    const core = { cwd: root };
    const before = await readFile(file, "utf8");
    const expectedOwner = { level: "project" as const, file, pointer: "/collections/team" };
    expect(
      (
        await run(
          api.previewMembershipRemoval({
            level: "project",
            collection: "team",
            name: "review",
            expectedOwner,
          }),
          core,
        )
      ).value.allowed,
    ).toBe(true);
    expect(
      failure(
        await runExit(
          api.removeMember({
            level: "project",
            collection: "team",
            name: "review",
            expectedOwner: {
              level: "project",
              file: join(root, "other.jsonc"),
              pointer: "/collections/team/members/review",
            },
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(
      failure(
        await runExit(
          api.removeSource({
            source: "local",
            level: "project",
            expectedOwner: { level: "project", file, pointer: "/sources/other" },
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
    await run(
      api.removeMember({
        level: "project",
        collection: "team",
        name: "review",
        expectedOwner: { level: "project", file, pointer: "/collections/team/members/review" },
      }),
      core,
    );
    expect(JSON.parse(await readFile(file, "utf8")).collections.team.members).toEqual({});
  } finally {
    await cleanup();
  }
});
async function configResources(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.SKCTL_STATE_DIR;
  const state = join(root, "state");
  const cleanup = async () => {
    try {
      if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previous;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    process.env.SKCTL_STATE_DIR = state;
    return { root, state, cleanup };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Config resource setup and cleanup failed");
    }
    throw error;
  }
}
test("config resources restore state and remove their root after a thrown operation", async () => {
  const previous = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = "outer-state";
  const failureError = new Error("operation failed");
  let root: string | undefined;
  try {
    const resources = await configResources("skctl-cleanup-proof-");
    root = resources.root;
    try {
      throw failureError;
    } finally {
      await resources.cleanup();
    }
  } catch (error) {
    expect(error).toBe(failureError);
  } finally {
    try {
      expect(process.env.SKCTL_STATE_DIR).toBe("outer-state");
      await expect(lstat(root!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previous;
    }
  }
});
test("network is rejected by actual Project Local and reusable readers", async () => {
  const { root, cleanup } = await configResources("skctl-network-scopes-");
  const text = '{"network":{"proxy":"http://proxy.test:7890"}}';
  try {
    expect(
      Exit.isFailure(await Effect.runPromiseExit(validateConfigBytes(Buffer.from(text)))),
    ).toBe(true);
    for (const name of ["skctl.jsonc", "skctl.local.jsonc"]) {
      await writeFile(join(root, "skctl.jsonc"), "{}");
      await writeFile(join(root, name), text);
      expect(
        (await run(getWorkspace(), { cwd: root, userConfigPath: join(root, "absent") })).value
          .effective.status,
      ).toBe("unavailable");
      await rm(join(root, name));
    }
    await mkdir(join(root, "module"));
    await writeFile(join(root, "module", "config.jsonc"), text);
    await writeFile(
      join(root, "skctl.jsonc"),
      '{"configSources":{"module":{"kind":"local","path":"./module","root":""}}}',
    );
    expect(
      (await run(getWorkspace(), { cwd: root, userConfigPath: join(root, "absent") })).value
        .effective.status,
    ).toBe("unavailable");
    await writeFile(
      join(root, "skctl.jsonc"),
      '{"configSources":{"module":{"kind":"git","origin":"https://example.test/module.git","root":"","ref":"main"}}}',
    );
    const override = { id: "module", commit: "a".repeat(40), value: JSON.parse(text) };
    const preview = await run(
      Effect.gen(function* () {
        const state = yield* State;
        return yield* state.withLock(readWorkspaceUnlocked({ remoteConfigOverride: override }));
      }),
      { cwd: root, userConfigPath: join(root, "absent") },
    );
    expect(preview.view.effective.status).toBe("unavailable");
  } finally {
    await cleanup();
  }
});
test("both manual Config state writers emit v4 and retain unrelated Remote tree evidence", async () => {
  const { root, cleanup } = await configResources("skctl-config-state-v3-");
  try {
    await writeFile(
      join(root, "skctl.jsonc"),
      '{"configSources":{"one":{"kind":"git","origin":"https://example.test/one.git","root":"","ref":"main"},"two":{"kind":"git","origin":"https://example.test/two.git","root":"","ref":"main"}}}',
    );
    const options = { cwd: root, userConfigPath: join(root, "missing") };
    const coordinator = new StateCoordinator();
    const digest = new Bun.CryptoHasher("sha256").update("{}").digest("hex");
    await Effect.runPromise(coordinator.publishConfig(Buffer.from("{}")));
    const item = {
      kind: "remote" as const,
      source: "retained",
      path: "review",
      name: "review",
      description: "Review",
      snapshotId: "b".repeat(64),
      bindingDigest: "c".repeat(64),
      adoptedRevision: "a".repeat(40),
      identityEvidence: {
        status: "known" as const,
        canonicalOrigin: "https://example.test/retained.git",
        originRelativeSkillRoot: "skills/review",
      },
      treeIdentity: { objectFormat: "sha1" as const, objectId: "d".repeat(40) },
    };
    await Effect.runPromise(
      coordinator.withLock(
        coordinator.write(
          {
            installed: [item],
            configs: {
              one: { commit: "a".repeat(40), digest },
              two: { commit: "a".repeat(40), digest },
            },
          },
          0,
        ),
      ),
    );
    await run(api.forgetConfig({ id: "one" }), options);
    expect(await Effect.runPromise(coordinator.read())).toMatchObject({
      version: 4,
      generation: 2,
      installed: [item],
    });
    await run(api.removeConfig({ id: "two" }), options);
    expect(await Effect.runPromise(coordinator.read())).toEqual({
      version: 4,
      generation: 3,
      installed: [item],
      configs: {},
    });
  } finally {
    await cleanup();
  }
});
test("missing user document inherits but inaccessible user parent fails closed", async () => {
  const { root, cleanup } = await configResources("skctl-network-permissions-");
  const parent = join(root, "private");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    await mkdir(parent);
    const options = { cwd: root, userConfigPath: join(parent, "policy.jsonc") };
    expect((await run(getWorkspace(), options)).value.effective.status).toBe("complete");
    await writeFile(options.userConfigPath, '{"network":{"proxy":"http://proxy.test:7890"}}');
    await chmod(parent, 0);
    const unavailable = (await run(getWorkspace(), options)).value;
    expect(unavailable.effective.status).toBe("unavailable");
    expect(unavailable.configs.find((item) => item.level === "global")?.file.status).not.toBe(
      "missing",
    );
  } finally {
    try {
      await chmod(parent, 0o700);
    } finally {
      await cleanup();
    }
  }
});
test("user proxy survives JSONC declaration edits and never enters Workspace or binding facts", async () => {
  const { root, cleanup } = await configResources("skctl-user-network-");
  const global = join(root, "user", "config.jsonc");
  try {
    await mkdir(join(root, "user"));
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const proxy = "http://user:secret@proxy.test:7890";
    await writeFile(
      global,
      `{\n // keep network comment\n "network": { "proxy": "${proxy}" }\n}\n`,
    );
    const core = { cwd: root, userConfigPath: global };
    await run(
      api.registerSource({
        level: "global",
        id: "team",
        binding: {
          kind: "git",
          origin: "https://example.test/repo.git",
          root: "skills",
          ref: "main",
        },
      }),
      core,
    );
    const before = (await run(api.getWorkspace(), core)).value;
    expect(before.effective.status).toBe("complete");
    const baseline = await run(api.getUpdateBaseline({ source: "team" }), core);
    expect(JSON.stringify(before)).not.toContain("secret");
    expect(await readFile(global, "utf8")).toContain("// keep network comment");
    await run(api.createCollection({ level: "global", collection: "team" }), core);
    expect(await readFile(global, "utf8")).toContain(proxy);
    await writeFile(
      global,
      (await readFile(global, "utf8")).replace(proxy, "https://other.test:8443"),
    );
    expect((await run(api.getWorkspace(), core)).value.effective.sources).toEqual(
      before.effective.sources,
    );
    expect(await run(api.getUpdateBaseline({ source: "team" }), core)).toEqual(baseline);
  } finally {
    await cleanup();
  }
});
test("MGMT-001 creates only the selected Global Project or Local Source target with exact bindings", async () => {
  const { root, cleanup } = await configResources("skctl-source-targets-");
  const global = join(root, "global", "config.jsonc");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const core = { cwd: root, userConfigPath: global };
    const cases = [
      {
        level: "global" as const,
        id: "global",
        file: global,
        binding: { kind: "local" as const, path: "./skills", root: "" },
      },
      {
        level: "project" as const,
        id: "project",
        file: join(root, "skctl.jsonc"),
        binding: {
          kind: "git" as const,
          origin: "https://example.test/project.git",
          root: "skills",
          ref: "main",
        },
      },
      {
        level: "local" as const,
        id: "local",
        file: join(root, "skctl.local.jsonc"),
        binding: {
          kind: "github" as const,
          origin: "https://github.com/acme/local",
          root: "",
          ref: "stable",
        },
      },
    ];
    for (const item of cases) {
      const before = await Promise.all(
        cases.map((candidate) =>
          Bun.file(candidate.file)
            .text()
            .catch(() => undefined),
        ),
      );
      await run(
        api.registerSource({ level: item.level, id: item.id, binding: item.binding }),
        core,
      );
      expect(JSON.parse(await readFile(item.file, "utf8")).sources[item.id]).toEqual(item.binding);
      for (const [index, candidate] of cases.entries())
        if (candidate.file !== item.file && before[index] !== undefined)
          expect(await readFile(candidate.file, "utf8")).toBe(before[index]);
    }
    expect(await lstat(global)).toMatchObject({});
  } finally {
    await cleanup();
  }
});
test("GitHub Source shorthand remains readable after registration", async () => {
  const { root, cleanup } = await configResources("skctl-github-source-");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const core = { cwd: root };
    await run(
      api.registerSource({
        level: "project",
        id: "example",
        binding: { kind: "github", origin: "acme/example", root: "skills", ref: "main" },
      }),
      core,
    );
    expect((await run(api.getWorkspace(), core)).value.effective.sources).toContainEqual(
      expect.objectContaining({
        id: "example",
        kind: "github",
        origin: "https://github.com/acme/example",
        root: "skills",
        ref: "main",
      }),
    );
  } finally {
    await cleanup();
  }
});
test("Use changes are atomic, report their locked delta, and reject duplicate set entries", async () => {
  const { root, cleanup } = await configResources("skctl-use-changes-");
  try {
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({ collections: { alpha: {}, beta: {} }, use: [] }),
    );
    const core = { cwd: root, userConfigPath: join(root, "global.jsonc") };
    const [alpha, beta] = await Promise.all([
      run(api.addUse({ level: "project", collection: "alpha" }), core),
      run(api.addUse({ level: "project", collection: "beta" }), core),
    ]);
    expect(JSON.parse(await readFile(join(root, "skctl.jsonc"), "utf8")).use.sort()).toEqual([
      "alpha",
      "beta",
    ]);
    expect(alpha.value.use).toMatchObject({ after: expect.any(Array) });
    expect(beta.value.use).toMatchObject({ after: expect.any(Array) });
    const removedAlpha = await run(api.removeUse({ level: "project", collection: "alpha" }), core);
    const removedBeta = await run(api.removeUse({ level: "project", collection: "beta" }), core);
    expect([...(removedAlpha.value.use?.before ?? [])].sort()).toEqual(["alpha", "beta"]);
    expect(removedAlpha.value.use?.after).toEqual(["beta"]);
    expect(removedBeta.value.use).toEqual({ before: ["beta"], after: [] });
    expect(JSON.parse(await readFile(join(root, "skctl.jsonc"), "utf8")).use).toEqual([]);
    expect(
      failure(
        await runExit(api.setUse({ level: "project", collections: ["alpha", "alpha"] }), core),
      ).code,
    ).toBe("INVALID_ARGUMENT");
  } finally {
    await cleanup();
  }
});
test("global mutations work without a project but project targets remain strict", async () => {
  const { root, cleanup } = await configResources("skctl-global-only-edit-");
  const cwd = join(root, "outside-project");
  const global = join(root, "global", "config.jsonc");
  try {
    await mkdir(cwd);
    await run(
      api.createCollection({
        level: "global",
        collection: "team",
      }),
      { cwd, userConfigPath: global },
    );
    expect(JSON.parse(await readFile(global, "utf8")).collections.team).toEqual({});
    expect(
      failure(
        await runExit(
          api.createCollection({
            level: "project",
            collection: "project-team",
          }),
          { cwd, userConfigPath: global },
        ),
      ).code,
    ).toBe("PROJECT_NOT_FOUND");
    expect(
      failure(
        await runExit(api.createCollection({ level: "global", collection: "other-team" }), {
          cwd,
          project: join(root, "missing"),
          userConfigPath: global,
        }),
      ).code,
    ).toBe("PROJECT_NOT_FOUND");
  } finally {
    await cleanup();
  }
});
test("global mutations without an explicit project do not start Git", async () => {
  const { root, cleanup } = await configResources("skctl-global-no-git-");
  const cwd = join(root, "outside-project");
  const global = join(root, "global", "config.jsonc");
  const bin = join(root, "bin");
  const gitCalled = join(root, "git-called");
  const previousPath = process.env.PATH;
  try {
    await mkdir(cwd);
    await mkdir(bin);
    await writeFile(join(bin, "git"), `#!/bin/sh\n: > "${gitCalled}"\nexit 1\n`, {
      mode: 0o755,
    });
    process.env.PATH = `${bin}:${previousPath}`;
    await run(
      api.createCollection({
        level: "global",
        collection: "team",
      }),
      { cwd, userConfigPath: global },
    );
    expect(await lstat(gitCalled).catch(() => undefined)).toBeUndefined();
    expect(JSON.parse(await readFile(global, "utf8")).collections.team).toEqual({});
  } finally {
    try {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    } finally {
      await cleanup();
    }
  }
});
test("global mutations ignore an invalid project config", async () => {
  const { root, cleanup } = await configResources("skctl-global-only-project-config-");
  const global = join(root, "global", "config.jsonc");
  try {
    await writeFile(join(root, "skctl.jsonc"), '{ "unknown": true }\n');
    await run(
      api.createCollection({
        level: "global",
        collection: "team",
      }),
      { cwd: root, userConfigPath: global },
    );
    expect(JSON.parse(await readFile(global, "utf8")).collections.team).toEqual({});
  } finally {
    await cleanup();
  }
});
test("collection declaration errors identify the collection, scope, and target config", async () => {
  const { root, cleanup } = await configResources("skctl-collection-declaration-error-");
  const global = join(root, "global", "config.jsonc");
  try {
    const exit = await runExit(
      api.addMember({
        level: "global",
        collection: "team",
        name: "review",
        address: { source: "source", path: "review" },
      }),
      { cwd: root, userConfigPath: global },
    );
    expect(failure(exit).message).toContain(
      `Collection "team" is not directly declared at global scope in ${global}`,
    );
  } finally {
    await cleanup();
  }
});
test("member removal distinguishes a missing Collection from a missing membership", async () => {
  const { root, cleanup } = await configResources("skctl-member-removal-error-");
  const global = join(root, "global", "config.jsonc");
  try {
    await mkdir(join(root, "global"));
    await writeFile(global, '{ "collections": { "team": {} } }\n');
    const missingCollection = await runExit(
      api.removeMember({
        level: "global",
        collection: "missing",
        name: "review",
      }),
      { cwd: root, userConfigPath: global },
    );
    expect(failure(missingCollection).message).toContain(
      `Collection "missing" is not directly declared at global scope in ${global}`,
    );
    const missingMembership = await runExit(
      api.removeMember({
        level: "global",
        collection: "team",
        name: "review",
      }),
      { cwd: root, userConfigPath: global },
    );
    expect(failure(missingMembership).message).toContain(
      `Membership "review" is not directly declared in Collection "team" at global scope in ${global}`,
    );
  } finally {
    await cleanup();
  }
});
test("local mutations remain strict without a project", async () => {
  const { root, cleanup } = await configResources("skctl-local-no-project-");
  const cwd = join(root, "outside-project");
  try {
    await mkdir(cwd);
    expect(
      failure(await runExit(api.createCollection({ level: "local", collection: "team" }), { cwd }))
        .code,
    ).toBe("PROJECT_NOT_FOUND");
  } finally {
    await cleanup();
  }
});
test("global mutations respect global Config Source contributions", async () => {
  const { root, cleanup } = await configResources("skctl-global-contribution-owner-");
  const cwd = join(root, "outside-project");
  const global = join(root, "global", "config.jsonc");
  const module = join(root, "module");
  try {
    await mkdir(cwd);
    await mkdir(module);
    await mkdir(join(root, "global"));
    await writeFile(
      join(module, "config.jsonc"),
      '{ "sources": { "core": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    await writeFile(
      global,
      '{ "configSources": { "team": { "kind": "local", "path": "../module", "root": "" } } }\n',
    );
    expect(
      failure(
        await runExit(
          api.registerSource({
            level: "global",
            id: "team/core",
            binding: { kind: "local", path: "./other", root: "" },
          }),
          { cwd, userConfigPath: global },
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
  } finally {
    await cleanup();
  }
});
test("global mutations respect adopted Remote Config Source contributions", async () => {
  const { root, state, cleanup } = await configResources("skctl-global-remote-contribution-owner-");
  const cwd = join(root, "outside-project");
  const global = join(root, "global", "config.jsonc");
  try {
    await mkdir(cwd);
    await mkdir(join(root, "global"));
    await writeFile(
      global,
      '{ "configSources": { "remote": { "kind": "git", "origin": "https://example.test/config.git", "root": "", "ref": "main" } } }\n',
    );
    const coordinator = new StateCoordinator(state);
    const digest = await Effect.runPromise(
      coordinator.publishConfig(
        Buffer.from(
          '{ "sources": { "core": { "kind": "local", "path": "./skills", "root": "" } } }\n',
        ),
      ),
    );
    await Effect.runPromise(
      coordinator.write(
        { installed: [], configs: { remote: { commit: "a".repeat(40), digest } } },
        0,
      ),
    );
    expect(
      failure(
        await runExit(
          api.registerSource({
            level: "global",
            id: "remote/core",
            binding: { kind: "local", path: "./other", root: "" },
          }),
          { cwd, userConfigPath: global },
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
  } finally {
    await cleanup();
  }
});
async function privateTree(root: string) {
  const output: Record<string, string> = {};
  async function collect(path: string, prefix = "") {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const child = join(path, entry.name);
      const key = join(prefix, entry.name);
      // The empty coordinator-owned tombstone parent is persistent infrastructure.
      if (key === "locks") continue;
      if (entry.isDirectory()) {
        output[`${key}/`] = "directory";
        await collect(child, key);
      } else output[key] = await readFile(child, "utf8");
    }
  }
  await collect(root);
  return output;
}
test("selected-target declaration edits preserve unrelated JSONC comments", async () => {
  const { root, cleanup } = await configResources("skctl-edit-");
  const config = join(root, "skctl.jsonc");
  try {
    const initial = '{\n  // retain me\n  "collections": {}\n}\n';
    await writeFile(config, initial);
    await run(
      api.registerSource({
        level: "project",
        id: "local",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      { cwd: root },
    );
    const changed = await readFile(config, "utf8");
    expect(changed).toContain("// retain me");
    expect(changed.slice(0, changed.indexOf('"collections"'))).toBe(
      initial.slice(0, initial.indexOf('"collections"')),
    );
  } finally {
    await cleanup();
  }
});
test("direct qualified Source IDs remain editable while actual Config Source contributions are immutable", async () => {
  const { root, cleanup } = await configResources("skctl-config-owner-");
  const config = join(root, "skctl.jsonc");
  try {
    await writeFile(config, "{}\n");
    await run(
      api.registerSource({
        level: "project",
        id: "team/core",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      { cwd: root },
    );
    expect(await readFile(config, "utf8")).toContain('"team/core"');
    const reusable = join(root, "reusable");
    await mkdir(reusable);
    await writeFile(
      join(reusable, "config.jsonc"),
      '{ "sources": { "core": { "kind": "local", "path": "./skills", "root": "" } } }\n',
    );
    const host =
      '{ "configSources": { "team": { "kind": "local", "path": "./reusable", "root": "" } } }\n';
    await writeFile(config, host);
    expect(
      failure(
        await runExit(
          api.registerSource({
            level: "project",
            id: "team/core",
            binding: { kind: "local", path: "./other", root: "" },
          }),
          { cwd: root },
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(await readFile(config, "utf8")).toBe(host);
  } finally {
    await cleanup();
  }
});
test("Source Roots reject absolute, empty-interior, and escaping paths before publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-root-validation-"));
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    for (const sourceRoot of ["/outside", "../outside", "one//two", "one/./two", ".", "one\\two"]) {
      expect(
        failure(
          await runExit(
            api.registerSource({
              level: "project",
              id: "local",
              binding: { kind: "local", path: "./skills", root: sourceRoot },
            }),
            { cwd: root },
          ),
        ).code,
      ).toBe("CONFIG_INVALID");
      expect(await readFile(join(root, "skctl.jsonc"), "utf8")).toBe("{}\n");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("Config Source Roots reject invalid paths before publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-config-source-root-validation-"));
  const config = join(root, "skctl.jsonc");
  try {
    await writeFile(config, "{}\n");
    for (const sourceRoot of ["/outside", "../outside", "one//two", "one/./two", ".", "one\\two"]) {
      expect(
        failure(
          await runExit(
            api.registerConfigSource({
              level: "project",
              id: "shared",
              binding: {
                kind: "git",
                origin: "https://example.test/config.git",
                root: sourceRoot,
                ref: "main",
              },
            }),
            { cwd: root },
          ),
        ).code,
      ).toBe("CONFIG_INVALID");
      expect(await readFile(config, "utf8")).toBe("{}\n");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("invalid pre-existing host Config Source Roots block unrelated mutations", async () => {
  const { root, cleanup } = await configResources("skctl-existing-config-source-root-");
  const config = join(root, "skctl.jsonc");
  try {
    for (const binding of [
      { kind: "local" as const, path: "./module", root: "." },
      {
        kind: "github" as const,
        origin: "acme/module",
        root: "one\\two",
        ref: "main",
      },
    ]) {
      const initial = JSON.stringify({ configSources: { shared: binding } });
      await writeFile(config, `${initial}\n`);
      expect(
        failure(
          await runExit(
            api.createCollection({
              level: "project",
              collection: "team",
            }),
            { cwd: root },
          ),
        ).code,
      ).toBe("CONFIG_INVALID");
      expect(await readFile(config, "utf8")).toBe(`${initial}\n`);
    }
  } finally {
    await cleanup();
  }
});
test("rejected configuration reads and edits leave declaration bytes untouched", async () => {
  const { root, state, cleanup } = await configResources("skctl-edit-reject-");
  const config = join(root, "skctl.jsonc");
  try {
    await mkdir(join(state, "snapshots"), { recursive: true });
    await mkdir(join(state, "configs"));
    await mkdir(join(state, "transactions"));
    await mkdir(join(state, "staging"));
    const initial = '{ "unknown": true }\n';
    await writeFile(config, initial);
    const before = await privateTree(state);
    expect(
      failure(await runExit(api.setUse({ level: "project", collections: ["team"] }), { cwd: root }))
        .code,
    ).toBe("CONFIG_INVALID");
    expect(await readFile(config, "utf8")).toBe(initial);
    expect(await privateTree(state)).toEqual(before);
    const linked = join(root, "linked.jsonc");
    await symlink(config, linked);
    expect(
      failure(
        await runExit(
          api.registerSource({
            level: "global",
            id: "team",
            binding: { kind: "local", path: "./skills", root: "" },
          }),
          { cwd: root, userConfigPath: linked },
        ),
      ).code,
    ).toBe("CONFIG_SYMLINK");
    expect((await lstat(linked)).isSymbolicLink()).toBe(true);
    expect(await privateTree(state)).toEqual(before);
  } finally {
    await cleanup();
  }
});
test("invalid UTF-8 and oversized declarations are rejected without rewriting them", async () => {
  const { root, state, cleanup } = await configResources("skctl-config-text-");
  const config = join(root, "skctl.jsonc");
  try {
    await mkdir(join(state, "snapshots"), { recursive: true });
    await mkdir(join(state, "configs"));
    await mkdir(join(state, "transactions"));
    await mkdir(join(state, "staging"));
    const invalid = Buffer.from([0xff, 0xfe]);
    await writeFile(config, invalid);
    const beforeInvalid = await privateTree(state);
    const invalidProjection = (await run(getWorkspace(), { cwd: root })).value;
    expect(invalidProjection.configs.find((view) => view.level === "project")?.file.status).toBe(
      "invalid",
    );
    expect(invalidProjection.effective.status).toBe("unavailable");
    expect(await readFile(config)).toEqual(invalid);
    expect(await privateTree(state)).toEqual(beforeInvalid);
    const oversized = Buffer.alloc(1048577, 0x20);
    await writeFile(config, oversized);
    const beforeOversized = await privateTree(state);
    const oversizedProjection = (await run(getWorkspace(), { cwd: root })).value;
    expect(oversizedProjection.configs.find((view) => view.level === "project")?.file.status).toBe(
      "invalid",
    );
    expect(oversizedProjection.effective.status).toBe("unavailable");
    expect((await readFile(config)).byteLength).toBe(oversized.byteLength);
    expect(await privateTree(state)).toEqual(beforeOversized);
  } finally {
    await cleanup();
  }
});
test("MGMT-014 creates a real empty Collection and rejects duplicate creation atomically", async () => {
  const { root, cleanup } = await configResources("skctl-collection-edit-");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const core = { cwd: root };
    await run(api.createCollection({ level: "project", collection: "source" }), core);
    await run(api.createCollection({ level: "project", collection: "target" }), core);
    const parsed = JSON.parse(await readFile(join(root, "skctl.jsonc"), "utf8"));
    expect(parsed.collections.source).toEqual({});
    expect(parsed.collections.source.members).toBeUndefined();
    const duplicateBytes = await readFile(join(root, "skctl.jsonc"), "utf8");
    expect(
      failure(await runExit(api.createCollection({ level: "project", collection: "source" }), core))
        .code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(join(root, "skctl.jsonc"), "utf8")).toBe(duplicateBytes);
    await run(
      api.addReference({
        level: "project",
        collection: "source",
        name: "target",
        target: "target",
        description: "Target",
      }),
      core,
    );
    const impact = await run(
      api.previewCollectionRemoval({
        level: "project",
        collection: "target",
      }),
      core,
    );
    expect(impact.value).toMatchObject({
      allowed: false,
      blockers: [
        { reason: "reference", owner: { pointer: "/collections/source/references/target" } },
      ],
    });
    expect(
      failure(await runExit(api.removeCollection({ level: "project", collection: "target" }), core))
        .code,
    ).toBe("CONFIG_CONFLICT");
    await run(
      api.removeReference({
        level: "project",
        collection: "source",
        name: "target",
      }),
      core,
    );
    await run(api.removeCollection({ level: "project", collection: "target" }), core);
    expect(
      JSON.parse(await readFile(join(root, "skctl.jsonc"), "utf8")).collections.target,
    ).toBeUndefined();
  } finally {
    await cleanup();
  }
});
test("MGMT-014 creates empty Collections only at selected Global Project and Local levels", async () => {
  const { root, cleanup } = await configResources("skctl-collection-levels-");
  const global = join(root, "global", "config.jsonc");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const core = { cwd: root, userConfigPath: global };
    for (const [level, collection, file] of [
      ["global", "global", global],
      ["project", "project", join(root, "skctl.jsonc")],
      ["local", "local", join(root, "skctl.local.jsonc")],
    ] as const) {
      await run(api.createCollection({ level, collection }), core);
      expect(JSON.parse(await readFile(file, "utf8")).collections[collection]).toEqual({});
    }
  } finally {
    await cleanup();
  }
});
test("MGMT-017 adds and removes a named direct Reference with zero member exposure", async () => {
  const { root, cleanup } = await configResources("skctl-reference-edit-");
  try {
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({ collections: { source: {}, target: {} } }),
    );
    const core = { cwd: root };
    const preview = await run(
      api.previewAddReference({
        level: "project",
        collection: "source",
        name: "docs",
        target: "target",
        description: "Docs",
      }),
      core,
    );
    expect(preview.value).toMatchObject({
      allowed: true,
      owner: { pointer: "/collections/source" },
    });
    await run(
      api.addReference({
        level: "project",
        collection: "source",
        name: "docs",
        target: "target",
        description: "Docs",
      }),
      core,
    );
    await run(
      api.removeReference({
        level: "project",
        collection: "source",
        name: "docs",
        expected: { collection: "target", description: "Docs" },
      }),
      core,
    );
    expect(
      JSON.parse(await readFile(join(root, "skctl.jsonc"), "utf8")).collections.source.references,
    ).toEqual({});
    const module = join(root, "module");
    await mkdir(module);
    await writeFile(
      join(module, "config.jsonc"),
      JSON.stringify({
        collections: {
          contributed: {
            references: { docs: { collection: "target", description: "Docs" } },
          },
          target: {},
        },
      }),
    );
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        configSources: { shared: { kind: "local", path: "./module", root: "" } },
        collections: { target: {} },
      }),
    );
    const contributed = await run(
      api.previewRemoveReference({
        level: "project",
        collection: "shared/contributed",
        name: "docs",
        expected: { collection: "target", description: "Docs" },
      }),
      core,
    );
    expect(contributed.value).toMatchObject({ decision: { kind: "contributed" }, allowed: false });
    const contributedTarget = await run(
      api.previewAddReference({
        level: "project",
        collection: "target",
        name: "shared",
        target: "shared/contributed",
        description: "Shared",
      }),
      core,
    );
    expect(contributedTarget.value).toMatchObject({
      referencedCollection: "shared/contributed",
      allowed: true,
    });
    const hostBytes = await readFile(join(root, "skctl.jsonc"), "utf8");
    expect(
      failure(
        await runExit(
          api.removeReference({
            level: "project",
            collection: "shared/contributed",
            name: "docs",
          }),
          core,
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(await readFile(join(root, "skctl.jsonc"), "utf8")).toBe(hostBytes);
  } finally {
    await cleanup();
  }
});
test("legacy managed declarations remain readable but do not gate the catalog", async () => {
  const { root, cleanup } = await configResources("skctl-managed-levels-");
  const global = join(root, "global", "config.jsonc");
  try {
    await mkdir(join(root, "global"));
    await writeFile(global, "{}\n");
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({ collections: { team: {} }, use: ["team"] }),
    );
    const core = { cwd: root, userConfigPath: global };
    for (const [level, file] of [
      ["global", global],
      ["project", join(root, "skctl.jsonc")],
      ["local", join(root, "skctl.local.jsonc")],
    ] as const) {
      await writeFile(file, JSON.stringify({ agents: { opencode: "managed" } }));
      expect(JSON.parse(await readFile(file, "utf8")).agents).toEqual({ opencode: "managed" });
      const projection = (await run(api.getWorkspace(), core)).value;
      expect(
        projection.configs.find((config) => config.level === level)!.direct.integrations,
      ).toHaveLength(1);
      expect(projection.effective.agent.status).toBe("available");
      expect(projection.diagnostics).toContainEqual(
        expect.objectContaining({ code: "LEGACY_MANAGED_IGNORED" }),
      );
      expect(JSON.stringify(projection.effective.agent)).not.toMatch(/native|hybrid/u);
      await writeFile(file, "{}\n");
      expect(JSON.parse(await readFile(file, "utf8")).agents).toBeUndefined();
      expect((await run(api.getWorkspace(), core)).value.effective.agent.status).toBe("available");
    }
  } finally {
    await cleanup();
  }
});
test("MGMT-028 blocks invalid target and sibling graph edits while preserving unknown bytes and state", async () => {
  const { root, cleanup } = await configResources("skctl-invalid-mutation-");
  const project = join(root, "skctl.jsonc");
  const local = join(root, "skctl.local.jsonc");
  try {
    const unknown = Buffer.from([0xff, 0xfe, 0xfd]);
    await writeFile(project, "{ invalid\n");
    await writeFile(local, unknown);
    const beforeState = await privateTree(join(root, "state"));
    expect(
      failure(
        await runExit(
          api.createCollection({
            level: "project",
            collection: "team",
          }),
          { cwd: root },
        ),
      ).code,
    ).toBe("CONFIG_INVALID");
    expect(await readFile(project, "utf8")).toBe("{ invalid\n");
    expect(await readFile(local)).toEqual(unknown);
    expect(await privateTree(join(root, "state"))).toEqual(beforeState);
    await writeFile(project, "{}\n");
    await rm(local);
    await symlink(project, local);
    const validTarget = await readFile(project, "utf8");
    expect(
      failure(
        await runExit(
          api.createCollection({
            level: "project",
            collection: "team",
          }),
          { cwd: root },
        ),
      ).code,
    ).toBe("CONFIG_SYMLINK");
    expect(await readFile(project, "utf8")).toBe(validTarget);
    expect((await lstat(local)).isSymbolicLink()).toBe(true);
  } finally {
    await cleanup();
  }
});
test("MGMT-032 configuration mutations return focused facts and never embed Workspace", async () => {
  const { root, cleanup } = await configResources("skctl-focused-result-");
  try {
    await writeFile(join(root, "skctl.jsonc"), "{}\n");
    const result = await run(
      api.createCollection({
        level: "project",
        collection: "team",
      }),
      { cwd: root },
    );
    expect(result.value).toEqual({
      level: "project",
      file: join(root, "skctl.jsonc"),
      changed: true,
    });
    expect("workspace" in result.value).toBe(false);
  } finally {
    await cleanup();
  }
});
test("MGMT-015/018/020/021 revalidate direct ownership and dependencies under the mutation lock", async () => {
  const { root, cleanup } = await configResources("skctl-collection-stale-");
  try {
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        collections: {
          source: {},
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    const core = { cwd: root };
    const beforeMember = await readFile(join(root, "skctl.jsonc"), "utf8");
    expect(
      failure(
        await runExit(
          api.removeMember({ level: "project", collection: "source", name: "review" }),
          core,
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(await readFile(join(root, "skctl.jsonc"), "utf8")).toBe(beforeMember);
    await run(
      api.addReference({
        level: "project",
        collection: "source",
        name: "target",
        target: "target",
        description: "late dependency",
      }),
      core,
    );
    const beforeRemoval = await readFile(join(root, "skctl.jsonc"), "utf8");
    expect(
      failure(await runExit(api.removeCollection({ level: "project", collection: "target" }), core))
        .code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(join(root, "skctl.jsonc"), "utf8")).toBe(beforeRemoval);
  } finally {
    await cleanup();
  }
});
test("MGMT-015/016/017 reject stale member, import, and Reference definitions without publishing bytes", async () => {
  const { root, cleanup } = await configResources("skctl-operation-stale-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          source: { members: { review: { source: "local", path: "review" } } },
          target: {
            members: { review: { source: "local", path: "review" } },
            references: { docs: { collection: "source", description: "Docs" } },
          },
        },
      }),
    );
    const core = { cwd: root };
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          source: { members: { review: { source: "local", path: "review" } } },
          target: {
            members: { review: { source: "other", path: "review" } },
            references: { docs: { collection: "source", description: "Changed" } },
          },
        },
      }),
    );
    const before = await readFile(file, "utf8");
    expect(
      failure(
        await runExit(
          api.removeMember({
            level: "project",
            collection: "target",
            name: "review",
            expectedAddress: { source: "local", path: "review" },
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(
      failure(
        await runExit(
          api.removeReference({
            level: "project",
            collection: "target",
            name: "docs",
            expected: { collection: "source", description: "Docs" },
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});
test("MGMT-016 import validates all current source members atomically", async () => {
  const { root, cleanup } = await configResources("skctl-import-stale-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          source: { members: { review: { source: "local", path: "review" } } },
          target: {},
        },
      }),
    );
    const core = { cwd: root };
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          source: {
            members: {
              review: { source: "local", path: "review" },
              keep: { source: "local", path: "keep" },
            },
          },
          target: { members: { keep: { source: "other", path: "keep" } } },
        },
      }),
    );
    const before = await readFile(file, "utf8");
    expect(
      failure(
        await runExit(
          api.importMembers({ level: "project", from: "source", into: "target" }),
          core,
        ),
      ).code,
    ).toBe("EXPOSURE_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});
test("MGMT-019 Link execution revalidates a stale preview without publishing conflicting bytes", async () => {
  const { root, cleanup } = await configResources("skctl-link-stale-");
  const config = join(root, "skctl.jsonc");
  try {
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: {},
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    const core = { cwd: root };
    expect(
      (
        await run(
          api.previewLinkChange({
            level: "project",
            collection: "source",
            target: "target",
            linked: true,
          }),
          core,
        )
      ).value.allowed,
    ).toBe(true);
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: { members: { review: { source: "other", path: "review" } } },
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    const before = await readFile(config, "utf8");
    expect(
      failure(
        await runExit(
          api.setLink({
            level: "project",
            collection: "source",
            target: "target",
            linked: true,
          }),
          core,
        ),
      ).code,
    ).toBe("EXPOSURE_CONFLICT");
    expect(await readFile(config, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});
test("MGMT-019 Link removal revalidates current alternatives and exact Link ownership", async () => {
  const { root, cleanup } = await configResources("skctl-link-remove-stale-");
  const config = join(root, "skctl.jsonc");
  try {
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: { links: ["target"] },
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    const core = { cwd: root };
    expect(
      (
        await run(
          api.previewLinkChange({
            level: "project",
            collection: "source",
            target: "target",
            linked: false,
          }),
          core,
        )
      ).value.disappearingSelectors,
    ).toMatchObject([{ selector: "source:review" }]);
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: {
            members: { review: { source: "local", path: "review" } },
            links: ["target"],
          },
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    await run(
      api.setLink({
        level: "project",
        collection: "source",
        target: "target",
        linked: false,
      }),
      core,
    );
    expect(JSON.parse(await readFile(config, "utf8")).collections.source).toEqual({
      members: { review: { source: "local", path: "review" } },
      links: [],
    });
    const before = await readFile(config, "utf8");
    expect(
      failure(
        await runExit(
          api.setLink({
            level: "project",
            collection: "source",
            target: "target",
            linked: false,
          }),
          core,
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(await readFile(config, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});
test("MGMT-019 Link execution uses current graph facts after a preview is blocked or becomes cyclic", async () => {
  const { root, cleanup } = await configResources("skctl-link-current-");
  const config = join(root, "skctl.jsonc");
  try {
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: { members: { review: { source: "other", path: "review" } } },
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    const core = { cwd: root };
    expect(
      (
        await run(
          api.previewLinkChange({
            level: "project",
            collection: "source",
            target: "target",
            linked: true,
          }),
          core,
        )
      ).value,
    ).toMatchObject({
      allowed: false,
      blockers: [
        {
          reason: "conflict",
          name: "review",
          existing: { address: { source: "other", path: "review" } },
          proposed: { address: { source: "local", path: "review" } },
        },
      ],
    });
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: {},
          target: { members: { review: { source: "local", path: "review" } } },
        },
      }),
    );
    await run(
      api.setLink({
        level: "project",
        collection: "source",
        target: "target",
        linked: true,
      }),
      core,
    );
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: {},
          target: {},
        },
      }),
    );
    expect(
      (
        await run(
          api.previewLinkChange({
            level: "project",
            collection: "source",
            target: "target",
            linked: true,
          }),
          core,
        )
      ).value.allowed,
    ).toBe(true);
    await writeFile(
      config,
      JSON.stringify({
        collections: {
          source: {},
          target: { links: ["source"] },
        },
      }),
    );
    const before = await readFile(config, "utf8");
    expect(
      failure(
        await runExit(
          api.setLink({
            level: "project",
            collection: "source",
            target: "target",
            linked: true,
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(config, "utf8")).toBe(before);
  } finally {
    await cleanup();
  }
});
test("MGMT-029 Collection Use rejects a newly incomplete graph unchanged then succeeds from current repaired facts", async () => {
  const { root, cleanup } = await configResources("skctl-use-stale-");
  const file = join(root, "skctl.jsonc");
  try {
    const complete = JSON.stringify({ collections: { team: {} } });
    await writeFile(file, complete);
    const core = { cwd: root };
    expect(
      (
        await run(
          api.previewCollectionUse({
            level: "project",
            collections: ["team"],
          }),
          core,
        )
      ).value.allowed,
    ).toBe(true);
    const incomplete = JSON.stringify({ collections: {} });
    await writeFile(file, incomplete);
    expect(
      failure(await runExit(api.setUse({ level: "project", collections: ["team"] }), core)).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(incomplete);
    await writeFile(file, complete);
    await run(api.setUse({ level: "project", collections: ["team"] }), core);
    expect(JSON.parse(await readFile(file, "utf8")).use).toEqual(["team"]);
  } finally {
    await cleanup();
  }
});
test("MGMT-029 Collection removal rejects a newly introduced dependency unchanged then succeeds after removal", async () => {
  const { root, cleanup } = await configResources("skctl-collection-remove-stale-");
  const file = join(root, "skctl.jsonc");
  try {
    const independent = JSON.stringify({ collections: { source: {}, target: {} } });
    await writeFile(file, independent);
    const core = { cwd: root };
    expect(
      (
        await run(
          api.previewCollectionRemoval({
            level: "project",
            collection: "target",
          }),
          core,
        )
      ).value.allowed,
    ).toBe(true);
    const dependent = JSON.stringify({
      collections: {
        source: { references: { target: { collection: "target", description: "Target" } } },
        target: {},
      },
    });
    await writeFile(file, dependent);
    expect(
      failure(await runExit(api.removeCollection({ level: "project", collection: "target" }), core))
        .code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(dependent);
    await writeFile(file, independent);
    await run(api.removeCollection({ level: "project", collection: "target" }), core);
    expect(JSON.parse(await readFile(file, "utf8")).collections.target).toBeUndefined();
  } finally {
    await cleanup();
  }
});
test("membership batches preview and publish one direct Collection delta atomically", async () => {
  const { root, cleanup } = await configResources("skctl-membership-batch-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          team: {
            members: {
              old: { source: "local", path: "old" },
              keep: { source: "local", path: "keep" },
            },
          },
        },
      }),
    );
    const core = { cwd: root };
    const additions = [
      { name: "review", address: { source: "local", path: "review" } },
      { name: "docs", address: { source: "local", path: "docs" } },
    ];
    const removals = [{ name: "old", expectedAddress: { source: "local", path: "old" } }];
    const preview = await run(
      api.previewMembershipBatch({
        level: "project",
        collection: "team",
        additions,
        removals,
      }),
      core,
    );
    expect(preview.value).toMatchObject({
      decision: { kind: "direct", owner: { pointer: "/collections/team" } },
      additions,
      removals,
      affected: [
        { selector: "team:docs", address: additions[1]!.address },
        { selector: "team:old", address: removals[0]!.expectedAddress },
        { selector: "team:review", address: additions[0]!.address },
      ],
      blockers: [],
      allowed: true,
    });
    await run(
      api.editMembers({
        level: "project",
        collection: "team",
        additions,
        removals,
        reviewedAffected: preview.value.affected,
      }),
      core,
    );
    expect(JSON.parse(await readFile(file, "utf8")).collections.team.members).toEqual({
      keep: { source: "local", path: "keep" },
      review: { source: "local", path: "review" },
      docs: { source: "local", path: "docs" },
    });
    const removalPreview = await run(
      api.previewMembershipBatch({
        level: "project",
        collection: "team",
        additions: [],
        removals: [
          { name: "review", expectedAddress: { source: "local", path: "review" } },
          { name: "docs", expectedAddress: { source: "local", path: "docs" } },
        ],
      }),
      core,
    );
    await run(
      api.editMembers({
        level: "project",
        collection: "team",
        additions: [],
        removals: [
          { name: "review", expectedAddress: { source: "local", path: "review" } },
          { name: "docs", expectedAddress: { source: "local", path: "docs" } },
        ],
        reviewedAffected: removalPreview.value.affected,
      }),
      core,
    );
    expect(JSON.parse(await readFile(file, "utf8")).collections.team.members).toEqual({
      keep: { source: "local", path: "keep" },
    });
    const before = await readFile(file, "utf8");
    for (const [request, code] of [
      [
        { additions: [{ name: "keep", address: { source: "local", path: "one" } }], removals: [] },
        "CONFIG_CONFLICT",
      ],
      [
        {
          additions: [],
          removals: [{ name: "keep", expectedAddress: { source: "local", path: "changed" } }],
        },
        "CONFIG_CONFLICT",
      ],
      [
        {
          additions: [{ name: "same", address: { source: "local", path: "same" } }],
          removals: [{ name: "same", expectedAddress: { source: "local", path: "same" } }],
        },
        "INVALID_ARGUMENT",
      ],
    ] as const) {
      expect(
        failure(
          await runExit(
            api.editMembers({
              level: "project",
              collection: "team",
              ...request,
              reviewedAffected: [],
            }),
            core,
          ),
        ).code,
      ).toBe(code);
      expect(await readFile(file, "utf8")).toBe(before);
    }
  } finally {
    await cleanup();
  }
});
test("membership batches reject duplicate request names and contributed Collection ownership", async () => {
  const { root, cleanup } = await configResources("skctl-membership-batch-blocked-");
  const module = join(root, "module");
  try {
    await mkdir(module);
    await writeFile(join(module, "config.jsonc"), '{ "collections": { "team": {} } }\n');
    await writeFile(
      join(root, "skctl.jsonc"),
      '{ "configSources": { "shared": { "kind": "local", "path": "./module", "root": "" } } }\n',
    );
    const core = { cwd: root };
    const request = {
      level: "project" as const,
      collection: "shared/team",
      additions: [{ name: "review", address: { source: "local", path: "review" } }],
      removals: [],
    };
    expect((await run(api.previewMembershipBatch(request), core)).value).toMatchObject({
      decision: { kind: "contributed" },
      allowed: false,
    });
    const before = await readFile(join(root, "skctl.jsonc"), "utf8");
    expect(
      failure(await runExit(api.editMembers({ ...request, reviewedAffected: [] }), core)).code,
    ).toBe("INVALID_ARGUMENT");
    expect(await readFile(join(root, "skctl.jsonc"), "utf8")).toBe(before);
    expect(
      failure(
        await runExit(
          api.previewMembershipBatch({
            ...request,
            collection: "shared/team",
            additions: [
              { name: "review", address: { source: "local", path: "review" } },
              { name: "review", address: { source: "local", path: "docs" } },
            ],
          }),
          core,
        ),
      ).code,
    ).toBe("INVALID_ARGUMENT");
  } finally {
    await cleanup();
  }
});
test("membership batch preview includes direct and incoming Link selector deltas", async () => {
  const { root, cleanup } = await configResources("skctl-membership-batch-links-");
  try {
    await writeFile(
      join(root, "skctl.jsonc"),
      JSON.stringify({
        collections: {
          parent: { links: ["team"] },
          referenceParent: { references: { team: { collection: "team", description: "Team" } } },
          team: {},
        },
      }),
    );
    const preview = await run(
      api.previewMembershipBatch({
        level: "project",
        collection: "team",
        additions: [{ name: "review", address: { source: "local", path: "review" } }],
        removals: [],
      }),
      { cwd: root },
    );
    expect(preview.value.affected).toMatchObject([
      { selector: "parent:review", address: { source: "local", path: "review" } },
      { selector: "team:review", address: { source: "local", path: "review" } },
    ]);
    expect(preview.value.affected.find((item) => item.selector === "parent:review")?.paths).toEqual(
      [expect.objectContaining({ kind: "via-link" })],
    );
    expect(preview.value.affected.some((item) => item.selector === "referenceParent:review")).toBe(
      false,
    );
  } finally {
    await cleanup();
  }
});
test("membership batch rejects a Link introduced after review without publishing bytes or state", async () => {
  const { root, state, cleanup } = await configResources("skctl-membership-batch-reviewed-impact-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(file, JSON.stringify({ collections: { parent: {}, team: {} } }));
    const core = { cwd: root };
    const request = {
      level: "project" as const,
      collection: "team",
      additions: [{ name: "review", address: { source: "local", path: "review" } }],
      removals: [],
    };
    const preview = await run(api.previewMembershipBatch(request), core);
    expect(preview.value.affected).toMatchObject([
      { selector: "team:review", address: { source: "local", path: "review" } },
    ]);
    await run(
      api.setLink({
        level: "project",
        collection: "parent",
        target: "team",
        linked: true,
      }),
      core,
    );
    const before = await readFile(file, "utf8");
    const beforeState = await readFile(join(state, "state.json"), "utf8").catch(() => undefined);
    expect(
      failure(
        await runExit(
          api.editMembers({ ...request, reviewedAffected: preview.value.affected }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await readFile(join(state, "state.json"), "utf8").catch(() => undefined)).toBe(
      beforeState,
    );
  } finally {
    await cleanup();
  }
});
test("membership batch accepts an unrelated graph change after review", async () => {
  const { root, cleanup } = await configResources("skctl-membership-batch-unrelated-impact-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(file, JSON.stringify({ collections: { other: {}, parent: {}, team: {} } }));
    const core = { cwd: root };
    const request = {
      level: "project" as const,
      collection: "team",
      additions: [{ name: "review", address: { source: "local", path: "review" } }],
      removals: [],
    };
    const preview = await run(api.previewMembershipBatch(request), core);
    await run(
      api.setLink({
        level: "project",
        collection: "parent",
        target: "other",
        linked: true,
      }),
      core,
    );
    const result = await run(
      api.editMembers({ ...request, reviewedAffected: preview.value.affected }),
      core,
    );
    expect(result).toMatchObject({ value: { changed: true } });
  } finally {
    await cleanup();
  }
});
test("membership batch preview blocks unavailable effective management despite a direct owner", async () => {
  const { root, cleanup } = await configResources("skctl-membership-batch-unavailable-");
  try {
    await writeFile(join(root, "skctl.jsonc"), '{ "collections": { "team": {} } }\n');
    await writeFile(join(root, "skctl.local.jsonc"), "{ invalid\n");
    const preview = await run(
      api.previewMembershipBatch({
        level: "project",
        collection: "team",
        additions: [{ name: "review", address: { source: "local", path: "review" } }],
        removals: [],
      }),
      { cwd: root },
    );
    expect(preview.value).toMatchObject({
      decision: { kind: "direct", owner: { pointer: "/collections/team" } },
      blockers: [{ reason: "incomplete" }],
      allowed: false,
    });
  } finally {
    await cleanup();
  }
});
test("membership batches normalize names and leave effectless deltas unpublished", async () => {
  const { root, state, cleanup } = await configResources("skctl-membership-batch-noop-");
  const file = join(root, "skctl.jsonc");
  try {
    const normalized = "café";
    const decomposed = "café";
    await writeFile(
      file,
      JSON.stringify({
        collections: { team: { members: { [normalized]: { source: "local", path: "cafe" } } } },
      }),
    );
    const core = { cwd: root };
    const preview = await run(
      api.previewMembershipBatch({
        level: "project",
        collection: "team",
        additions: [{ name: decomposed, address: { source: "local", path: "cafe" } }],
        removals: [],
      }),
      core,
    );
    expect(preview.value).toMatchObject({
      additions: [{ name: normalized, address: { source: "local", path: "cafe" } }],
      affected: [],
      effectful: false,
      allowed: true,
    });
    const before = await readFile(file, "utf8");
    const generation = (await Effect.runPromise(new StateCoordinator(state).read())).generation;
    expect(
      (
        await run(
          api.editMembers({
            level: "project",
            collection: "team",
            additions: [{ name: decomposed, address: { source: "local", path: "cafe" } }],
            removals: [],
            reviewedAffected: preview.value.affected,
          }),
          core,
        )
      ).value.changed,
    ).toBe(false);
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await Effect.runPromise(new StateCoordinator(state).read())).generation).toBe(
      generation,
    );
  } finally {
    await cleanup();
  }
});
test("membership batches preserve all bytes for mixed valid and invalid changes", async () => {
  const { root, cleanup } = await configResources("skctl-membership-batch-mixed-failure-");
  const file = join(root, "skctl.jsonc");
  try {
    await writeFile(
      file,
      JSON.stringify({
        collections: { team: { members: { old: { source: "local", path: "old" } } } },
      }),
    );
    const core = { cwd: root };
    const before = await readFile(file, "utf8");
    expect(
      failure(
        await runExit(
          api.editMembers({
            level: "project",
            collection: "team",
            additions: [{ name: "new", address: { source: "local", path: "new" } }],
            removals: [{ name: "old", expectedAddress: { source: "local", path: "changed" } }],
            reviewedAffected: [],
          }),
          core,
        ),
      ).code,
    ).toBe("CONFIG_CONFLICT");
    expect(await readFile(file, "utf8")).toBe(before);
    expect(JSON.parse(await readFile(file, "utf8")).collections.team.members).toEqual({
      old: { source: "local", path: "old" },
    });
  } finally {
    await cleanup();
  }
});
