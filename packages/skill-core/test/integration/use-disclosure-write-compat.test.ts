/**
 * Integration tests for configuration and scope merging.
 *
 * This file uses only existing public entry points (getWorkspace, addUse,
 * removeUse, setUse, previewCollectionUse) and on-disk bytes as assertion
 * subjects. Every failure is a real behavior difference (a file not read,
 * a write not validated, an input not re-checked), never a placeholder.
 */
import * as api from "../../src/index";
import { expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failure, run, runExit } from "../effect-kit";

const test = bunTest.serial;

type CoreEnv = { cwd: string; userConfigPath: string };

async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const state = join(root, "state");
  const globalHome = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(project, "skctl.jsonc"), "{}\n");
  await writeFile(join(globalHome, "config.jsonc"), "{}\n");
  const previousState = process.env.SKCTL_STATE_DIR;
  process.env.SKCTL_STATE_DIR = state;
  const files = {
    projectConfig: join(project, "skctl.jsonc"),
    projectAgent: join(project, "skctl.agent.jsonc"),
    localConfig: join(project, "skctl.local.jsonc"),
    localAgent: join(project, "skctl.agent.local.jsonc"),
    globalConfig: join(globalHome, "config.jsonc"),
    globalAgent: join(globalHome, "agent.jsonc"),
  };
  const core: CoreEnv = { cwd: project, userConfigPath: files.globalConfig };
  const cleanup = async () => {
    try {
      if (previousState === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previousState;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  return { root, project, state, files, core, cleanup };
}

async function text(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

async function json(path: string): Promise<Record<string, unknown> | undefined> {
  const value = await text(path);
  return value === undefined ? undefined : (JSON.parse(value) as Record<string, unknown>);
}

/** The diagnostic attributed to one concrete configuration file. */
const diagnosticFor = (
  workspace: { diagnostics: readonly { message: string; location?: { file?: string } }[] },
  file: string,
) => workspace.diagnostics.find((item) => item.location?.file === file);

// ---------------------------------------------------------------------------
// 1. Auxiliary file discovery and strict validation
// ---------------------------------------------------------------------------

test("missing auxiliary files do not affect workspace reads or project root resolution", async () => {
  // Compatibility baseline guard: a failure means the implementation broke existing behavior.
  const fx = await fixture("skctl-agent-missing-");
  try {
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(workspace.project).toEqual({ root: fx.project, resolution: "nearest-config" });
    expect(workspace.effective.status).toBe("complete");
  } finally {
    await fx.cleanup();
  }
});

test("a directory with only an auxiliary file and no skctl.jsonc is not a project root", async () => {
  // Compatibility baseline guard: an auxiliary file alone never resolves a
  // project root; a failure means root resolution is polluted by it.
  const fx = await fixture("skctl-agent-root-");
  try {
    await rm(fx.files.projectConfig);
    await writeFile(fx.files.projectAgent, '{ "bogus": true }\n');
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    // After the upward lookup fails the read degrades to global-only, so the
    // project-scope auxiliary file is outside the read set.
    expect(workspace.project.resolution).not.toBe("nearest-config");
    expect(diagnosticFor(workspace, fx.files.projectAgent)).toBeUndefined();
    expect(await text(fx.files.projectAgent)).toBe('{ "bogus": true }\n');
  } finally {
    await fx.cleanup();
  }
});

test("auxiliary files are validated on their own schema: invalid content is diagnosed with file attribution, valid content produces none", async () => {
  const fx = await fixture("skctl-agent-invalid-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    for (const content of [
      // An extension file is not the host configuration: use, agents,
      // sources and network never belong to it.
      '{ "unknown": true }\n',
      '{ "use": ["team"] }\n',
      '{ "collections": { "team": { "disclose": "full" } } }\n',
      '{ "collections": { "team": { "disclose": 42 } } }\n',
      '{ "collections": { "team": { "unknown": true } } }\n',
      '{ "collections": [] }\n',
      '{ "skills": { "review": { "path": "review" } } }\n',
      '{ "skills": { "review": "review" } }\n',
      "{ invalid\n",
    ] as const) {
      await writeFile(fx.files.projectAgent, content);
      const workspace = (await run(api.getWorkspace(), fx.core)).value;
      const diagnostic = diagnosticFor(workspace, fx.files.projectAgent);
      expect(
        diagnostic,
        `expected a diagnostic attributed to ${fx.files.projectAgent} for ${content.trim()}`,
      ).toBeDefined();
    }
    // A valid extension file: collection settings matching a use
    // declaration produce no diagnostic for the file.
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} }, "use": ["team"] }\n');
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "team": { "disclose": "body", "description": "Web automation" } } }\n',
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(diagnosticFor(workspace, fx.files.projectAgent)).toBeUndefined();
    expect(workspace.effective.status).toBe("complete");
  } finally {
    await fx.cleanup();
  }
});

test("the three scope auxiliary files are read as agent.jsonc, skctl.agent.jsonc and skctl.agent.local.jsonc respectively", async () => {
  const fx = await fixture("skctl-agent-scopes-");
  try {
    const agentFiles = [fx.files.globalAgent, fx.files.projectAgent, fx.files.localAgent];
    for (const file of agentFiles) {
      for (const target of agentFiles) await rm(target, { force: true });
      await writeFile(file, '{ "bogus": true }\n');
      const workspace = (await run(api.getWorkspace(), fx.core)).value;
      expect(
        diagnosticFor(workspace, file),
        `expected a diagnostic attributed to ${file}`,
      ).toBeDefined();
    }
  } finally {
    await fx.cleanup();
  }
});

test("the global auxiliary file sits beside the user config.jsonc as agent.jsonc; other names are not global auxiliary files", async () => {
  const fx = await fixture("skctl-global-agent-name-");
  try {
    await writeFile(fx.files.globalAgent, '{ "bogus": true }\n');
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    expect(diagnosticFor(workspace, fx.files.globalAgent)).toBeDefined();
    await rm(fx.files.globalAgent);
    // The global scope does not use the skctl.agent.jsonc name.
    const impostor = join(fx.root, "home", "skctl.agent.jsonc");
    await writeFile(impostor, '{ "bogus": true }\n');
    const after = (await run(api.getWorkspace(), fx.core)).value;
    expect(diagnosticFor(after, impostor)).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Orphan settings diagnostics
// ---------------------------------------------------------------------------

test("collection settings without a corresponding use declaration are ignored and reported with entry and source file", async () => {
  // Requirement: settings apply only when the same scope declares the use;
  // settings that lost their declaration are ignored and reported with
  // their source.
  const fx = await fixture("skctl-orphan-collection-");
  try {
    // The collection exists but this scope has no use declaration: the
    // setting is an orphan.
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "team": { "disclose": "body" } } }\n',
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    const diagnostic = diagnosticFor(workspace, fx.files.projectAgent);
    expect(diagnostic).toBeDefined();
    expect(diagnostic!.message).toContain("team");
  } finally {
    await fx.cleanup();
  }
});

test("a use declaration in a lower scope does not activate same-name settings in a higher scope", async () => {
  // Requirement: settings apply only with a use declaration at the same
  // scope — the use is global, project has no declaration, so project's
  // body setting is an orphan.
  const fx = await fixture("skctl-same-scope-activation-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    await writeFile(fx.files.globalConfig, '{ "use": ["team"] }\n');
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "team": { "disclose": "body" } } }\n',
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    const diagnostic = diagnosticFor(workspace, fx.files.projectAgent);
    expect(diagnostic).toBeDefined();
    expect(diagnostic!.message).toContain("team");
  } finally {
    await fx.cleanup();
  }
});

test("a standalone Skill entry pointing at a missing or mis-owned install reports the alias and source file", async () => {
  // Requirement: dead addresses left by legacy uninstalls, source changes
  // or renames must name the concrete entry — never substitute by guessing
  // a same-named target.
  const fx = await fixture("skctl-orphan-skill-");
  try {
    await writeFile(
      fx.files.projectAgent,
      '{ "skills": { "review": { "source": "team", "path": "review" } } }\n',
    );
    const workspace = (await run(api.getWorkspace(), fx.core)).value;
    const diagnostic = diagnosticFor(workspace, fx.files.projectAgent);
    expect(diagnostic).toBeDefined();
    expect(diagnostic!.message).toContain("review");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Pre-write validation: auxiliary files join same-scope change checks
// ---------------------------------------------------------------------------

test("a same-scope write is refused with every byte unchanged when the auxiliary file is a symlink", async () => {
  const fx = await fixture("skctl-write-symlink-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    const target = join(fx.root, "elsewhere.jsonc");
    await writeFile(target, "{}\n");
    await symlink(target, fx.files.projectAgent);
    const before = await readFile(fx.files.projectConfig, "utf8");
    const exit = await runExit(api.addUse({ level: "project", collection: "team" }), fx.core);
    expect(failure(exit).code).toBe("CONFIG_SYMLINK");
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(before);
  } finally {
    await fx.cleanup();
  }
});

test("an invalid auxiliary file blocks same-scope host configuration changes", async () => {
  const fx = await fixture("skctl-write-invalid-agent-");
  try {
    await writeFile(fx.files.projectConfig, '{ "collections": { "team": {} } }\n');
    await writeFile(fx.files.projectAgent, "{ invalid\n");
    const before = await readFile(fx.files.projectConfig, "utf8");
    const exit = await runExit(api.addUse({ level: "project", collection: "team" }), fx.core);
    expect(failure(exit).code).toBe("CONFIG_INVALID");
    expect(await readFile(fx.files.projectConfig, "utf8")).toBe(before);
    expect(await readFile(fx.files.projectAgent, "utf8")).toBe("{ invalid\n");
  } finally {
    await fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. The part of use write semantics expressible through existing entries
// ---------------------------------------------------------------------------

test("use remove withdraws the scope's declaration and its settings, preserving unrelated settings bytes", async () => {
  // Requirement: use remove withdraws the current scope's declaration and
  // the corresponding settings.
  const fx = await fixture("skctl-use-remove-settings-");
  try {
    await writeFile(
      fx.files.projectConfig,
      '{ "collections": { "team": {}, "other": {} }, "use": ["team", "other"] }\n',
    );
    await writeFile(
      fx.files.projectAgent,
      '{ "collections": { "team": { "disclose": "body" }, "other": { "description": "Keep" } } }\n',
    );
    await run(api.removeUse({ level: "project", collection: "team" }), fx.core);
    // The host configuration withdraws only team's declaration; use stays string[].
    expect(await json(fx.files.projectConfig)).toMatchObject({ use: ["other"] });
    // team's settings in the auxiliary file go with the declaration;
    // other's unrelated settings stay byte for byte.
    const agent = await json(fx.files.projectAgent);
    expect((agent?.collections as Record<string, unknown>)?.team).toBeUndefined();
    expect((agent?.collections as Record<string, unknown>)?.other).toEqual({
      description: "Keep",
    });
  } finally {
    await fx.cleanup();
  }
});

test("use set only replaces the collection list, preserving settings of surviving collections and every standalone Skill", async () => {
  // Requirement: use set only replaces the current scope's Collection list,
  // preserving the settings of collections that were not removed and every
  // standalone Skill. No assumption about the fate of removed settings the
  // requirement does not specify (team's settings are asserted neither
  // preserved nor deleted).
  const fx = await fixture("skctl-use-set-preserves-");
  try {
    await writeFile(
      fx.files.projectConfig,
      '{ "collections": { "team": {}, "other": {} }, "use": ["team", "other"] }\n',
    );
    const otherSettings = { disclose: "body" };
    const skillEntry = { source: "team", path: "review", description: "评审" };
    await writeFile(
      fx.files.projectAgent,
      JSON.stringify({
        collections: { team: { disclose: "body" }, other: otherSettings },
        skills: { review: skillEntry },
      }) + "\n",
    );
    // Remove team, keep other.
    await run(api.setUse({ level: "project", collections: ["other"] }), fx.core);
    expect(await json(fx.files.projectConfig)).toMatchObject({ use: ["other"] });
    const agent = await json(fx.files.projectAgent);
    // The surviving collection other's settings are present byte for byte.
    expect((agent?.collections as Record<string, unknown>)?.other).toEqual(otherSettings);
    // Every standalone Skill entry is preserved.
    expect((agent?.skills as Record<string, unknown>)?.review).toEqual(skillEntry);
  } finally {
    await fx.cleanup();
  }
});
