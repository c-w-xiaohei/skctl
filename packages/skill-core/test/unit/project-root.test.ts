import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit } from "effect";

import { getWorkspace } from "../../src/workspace/query";
import { resolveProjectRoot } from "../../src/config/inputs";
import { failure, runExit } from "../effect-kit";

async function git(cwd: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  await child.exited;
  if (child.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

test("resolves explicit directories and nearest ordinary project config", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-root-"));
  const nested = join(root, "project", "nested");
  await mkdir(nested, { recursive: true });
  await writeFile(join(root, "project", "skctl.jsonc"), "{}");
  const nearest = await runExit(resolveProjectRoot(), { cwd: nested });
  expect(Exit.isSuccess(nearest) && nearest.value).toEqual({
    root: join(root, "project"),
    resolution: "nearest-config",
  });
  const explicit = await runExit(resolveProjectRoot(root), { cwd: nested });
  expect(Exit.isSuccess(explicit) && explicit.value).toEqual({ root, resolution: "explicit" });
});

test("rejects symlink project config and reports absent project", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-root-"));
  await writeFile(join(root, "actual.jsonc"), "{}");
  await symlink(join(root, "actual.jsonc"), join(root, "skctl.jsonc"));
  expect(failure(await runExit(resolveProjectRoot(), { cwd: root })).code).toBe(
    "PROJECT_NOT_FOUND",
  );
  expect(failure(await runExit(resolveProjectRoot(), { cwd: join(root, "missing") })).code).toBe(
    "PROJECT_NOT_FOUND",
  );
});

test("uses the Git worktree root when no project config exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-git-root-"));
  const nested = join(root, "nested", "child");
  await mkdir(nested, { recursive: true });
  await git(root, "init");
  const exit = await runExit(resolveProjectRoot(), { cwd: nested });
  expect(Exit.isSuccess(exit) && exit.value).toEqual({ root, resolution: "git-root" });
});

test("prefers the nearest project config over the Git worktree root", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-git-config-"));
  const project = join(root, "project");
  const nested = join(project, "nested");
  await mkdir(nested, { recursive: true });
  await git(root, "init");
  await writeFile(join(project, "skctl.jsonc"), "{}");
  const exit = await runExit(resolveProjectRoot(), { cwd: nested });
  expect(Exit.isSuccess(exit) && exit.value).toEqual({
    root: project,
    resolution: "nearest-config",
  });
});

test("returns PROJECT_NOT_FOUND outside a Git worktree without a config", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-no-project-"));
  expect(failure(await runExit(resolveProjectRoot(), { cwd: root })).code).toBe(
    "PROJECT_NOT_FOUND",
  );
});

test("PROJECT_NOT_FOUND keeps its error code and explains the cwd, skctl init and --project", async () => {
  // The error keeps its exact PROJECT_NOT_FOUND code — hosts and tests depend on the code,
  // never on message wording — while the message gains the three pieces of
  // actionable information: the directory the lookup started from, the
  // `skctl init` remedy and the explicit `--project` alternative.
  const root = await mkdtemp(join(tmpdir(), "skctl-no-project-message-"));
  try {
    const exit = await runExit(resolveProjectRoot(), { cwd: root });
    const failureResult = failure(exit);
    expect(failureResult.code).toBe("PROJECT_NOT_FOUND");
    // The current directory: the user must know where the lookup started,
    // verbatim as an absolute path.
    expect(failureResult.message).toContain(root);
    // Both remedies, by their exact command spellings.
    expect(failureResult.message).toContain("skctl init");
    expect(failureResult.message).toContain("--project");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.serial("an inaccessible ancestor degrades the implicit walk to global-only", async () => {
  if (typeof process.getuid === "function" && process.getuid() === 0)
    throw new Error("permission regression cases require a non-root user");
  const base = await mkdtemp(join(tmpdir(), "skctl-root-permission-"));
  const hidden = join(base, "hidden");
  const project = join(hidden, "project");
  const nested = join(project, "nested");
  try {
    await mkdir(nested, { recursive: true });
    await writeFile(join(project, "skctl.jsonc"), "{}");
    const readable = await runExit(resolveProjectRoot(), { cwd: nested });
    expect(Exit.isSuccess(readable) && readable.value).toEqual({
      root: project,
      resolution: "nearest-config",
    });
    await chmod(hidden, 0o000);
    // Fixture evidence: traversal into `hidden` is genuinely denied. Anything
    // less than 0o000 (even 0o500) still grants the owner execute permission
    // and the walk would pass through, so the fixture proves itself here.
    const probe = await lstat(join(hidden, "project")).then(
      () => undefined,
      (error: NodeJS.ErrnoException) => error,
    );
    expect(probe?.code).toMatch(/^(EACCES|EPERM)$/);
    // The implicit walk cannot stat anything inside `hidden`: every candidate
    // decodes to absent exactly like the legacy probe, so no project is found.
    expect(failure(await runExit(resolveProjectRoot(), { cwd: nested })).code).toBe(
      "PROJECT_NOT_FOUND",
    );
    // The workspace read degrades to the global-only resolution rather than
    // failing on the inaccessible ancestor, and the cwd stays the host's.
    const workspace = await runExit(getWorkspace(), {
      cwd: nested,
      userConfigPath: join(base, "config.jsonc"),
    });
    expect(Exit.isSuccess(workspace)).toBe(true);
    if (Exit.isSuccess(workspace))
      expect(workspace.value.value.project.resolution).toBe("global-only");
    await chmod(hidden, 0o700);
    // Restoration evidence: traversal succeeds again before the walk is retried.
    expect((await lstat(join(hidden, "project"))).isDirectory()).toBe(true);
    // Restoration is part of the contract: the same walk finds the project again.
    const restored = await runExit(resolveProjectRoot(), { cwd: nested });
    expect(Exit.isSuccess(restored) && restored.value).toEqual({
      root: project,
      resolution: "nearest-config",
    });
  } finally {
    try {
      await chmod(hidden, 0o700);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }
});
