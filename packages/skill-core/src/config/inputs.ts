import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { ConfigLevel } from "./schema";
import { WorkspaceEnv } from "../runtime/environment";
import { ProjectNotFound } from "./errors";
import { runProcess } from "../runtime/process";
import { ReadFailed } from "../storage/errors";
import { statLenient } from "../storage/files";

export interface ProjectRoot {
  readonly root: string;
  readonly resolution: "explicit" | "nearest-config" | "git-root";
}

// An inaccessible ancestor is skipped instead of failing the lookup; the
// explicit --project path surfaces a typed read failure instead.
const statProbe = (path: string) => Effect.promise(() => lstat(path).catch(() => undefined));

const statExplicit = statLenient;

/**
 * Explicit directories must exist and be directories. An implicit lookup
 * checks the nearest ordinary `skctl.jsonc` first, then the Git worktree root.
 * Any failure of the git subprocess itself (spawn error, pipe failure) and
 * any non-zero exit degrades to "no Git root"; interruption stays interruption.
 */
export const resolveProjectRoot: (
  explicit?: string,
) => Effect.Effect<
  ProjectRoot,
  ProjectNotFound | ReadFailed,
  WorkspaceEnv | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fnUntraced(function* (explicit?: string) {
  const { cwd, project } = yield* WorkspaceEnv;
  const input = explicit ?? project;
  if (input) {
    const root = resolve(cwd, input);
    const stat = yield* statExplicit(root);
    if (stat?.isDirectory()) return { root, resolution: "explicit" } satisfies ProjectRoot;
    return yield* new ProjectNotFound({ message: "Project directory must exist" });
  }
  let current = resolve(cwd);
  while (true) {
    const config = yield* statProbe(join(current, "skctl.jsonc"));
    if (config?.isFile() && !config.isSymbolicLink())
      return { root: current, resolution: "nearest-config" } satisfies ProjectRoot;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const git = yield* runProcess({ cmd: ["git", "rev-parse", "--show-toplevel"], cwd }).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const output = git ? new TextDecoder().decode(git.stdout).trim() : "";
  if (git?.status === 0 && output)
    return { root: output, resolution: "git-root" } satisfies ProjectRoot;
  return yield* new ProjectNotFound({
    message:
      `Project not found from ${cwd}. ` +
      "Run skctl init to create one here, or pass --project <path> to use another directory.",
  });
});

export function userConfigFile(input: { readonly userConfigPath?: string }): string {
  return (
    input.userConfigPath ??
    join(
      process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? "", ".config"),
      "skctl",
      "config.jsonc",
    )
  );
}

export function configFile(
  input: { readonly userConfigPath?: string },
  level: ConfigLevel,
  project: string,
): string {
  return level === "global"
    ? userConfigFile(input)
    : join(project, level === "project" ? "skctl.jsonc" : "skctl.local.jsonc");
}

/** Never influences project-root discovery. */
export function agentConfigFile(
  input: { readonly userConfigPath?: string },
  level: ConfigLevel,
  project: string,
): string {
  return level === "global"
    ? join(dirname(userConfigFile(input)), "agent.jsonc")
    : join(project, level === "project" ? "skctl.agent.jsonc" : "skctl.agent.local.jsonc");
}

export interface ConfigInput {
  readonly level: ConfigLevel;
  readonly file: string;
}

export function configInputs(
  input: { readonly userConfigPath?: string },
  project?: string,
): readonly ConfigInput[] {
  return [
    { level: "global", file: userConfigFile(input) },
    ...(project
      ? (["project", "local"] as const).map((level) => ({
          level,
          file: configFile(input, level, project),
        }))
      : []),
  ];
}
