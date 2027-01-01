import { Context, Layer } from "effect";

export class WorkspaceEnv extends Context.Service<
  WorkspaceEnv,
  {
    readonly cwd: string;
    readonly project?: string;
    readonly userConfigPath?: string;
  }
>()("@skctl/core/runtime/WorkspaceEnv") {}

export class SourceEnv extends Context.Service<
  SourceEnv,
  {
    readonly sourceTransport?: (url: string) => string | undefined;
    readonly githubApiBaseUrl?: string;
  }
>()("@skctl/core/runtime/SourceEnv") {}

export type CoreEnvironment = WorkspaceEnv["Service"] & SourceEnv["Service"];

/** Only stable host inputs belong here. Each operation captures its own user network policy. */
export function environmentLayer(env: CoreEnvironment) {
  const { cwd, project, userConfigPath, sourceTransport, githubApiBaseUrl } = env;
  return Layer.merge(
    Layer.succeed(WorkspaceEnv, { cwd, project, userConfigPath }),
    Layer.succeed(SourceEnv, { sourceTransport, githubApiBaseUrl }),
  );
}
