import type { Command } from "commander";
import { constants } from "node:os";
import { Cause, Effect, Exit, type Layer } from "effect";
import * as api from "@skctl/core";
import { IntegrationError } from "@skctl/integrations";

export const humanFailure = 2;
export const agentFailure = 1;
export type FailureCode = typeof humanFailure | typeof agentFailure;
type CoreServices = Layer.Success<ReturnType<typeof api.coreLayer>>;
type Output = { write(value: string): unknown };

export interface CommandOptions {
  readonly cwd?: string;
  readonly stdout?: Output;
  readonly stderr?: Output;
  readonly api?: Partial<typeof api>;
  readonly environment?: Partial<api.CoreEnvironment>;
  readonly signal?: AbortSignal;
  readonly stdinIsTTY?: boolean;
  readonly stdoutIsTTY?: boolean;
}

const terminationSignals: readonly NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
const signalNumbers: Readonly<Record<string, number>> = constants.signals;
const signalStatus = (signal: string) => 128 + (signalNumbers[signal] ?? 1);

export function createCommandContext(host: CommandOptions, setExitCode: (code: number) => void) {
  const cwd = host.cwd ?? process.cwd();
  const stdout = host.stdout ?? process.stdout;
  const stderr = host.stderr ?? process.stderr;
  const stdinIsTTY = host.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = host.stdoutIsTTY ?? process.stdout.isTTY === true;
  function fail(status: FailureCode, reason: Cause.Cause<api.CoreDomainError> | IntegrationError) {
    const { code, message } =
      reason instanceof IntegrationError ? reason : api.publicFailure(reason);
    stderr.write(status === humanFailure ? `${code}: ${message}\n` : `${message}\n`);
    setExitCode(status);
  }

  async function execute(
    action: Command,
    failure: FailureCode,
    program: Effect.Effect<void | api.RunSkillResult, api.CoreDomainError, CoreServices>,
    options?: { readonly interactive?: boolean },
  ) {
    const interactive = options?.interactive === true;
    const status = failure;
    // Effect evaluates the first synchronous steps before checking the supplied signal.
    if (host.signal?.aborted) return fail(status, Cause.interrupt());

    const controller = interactive ? new AbortController() : undefined;
    let terminated: NodeJS.Signals | undefined;
    const handlers = controller
      ? terminationSignals.map((signal) => {
          const handler = () => {
            terminated ??= signal;
            controller.abort();
          };
          process.on(signal, handler);
          return { signal, handler };
        })
      : [];
    try {
      const signal =
        controller && host.signal
          ? AbortSignal.any([controller.signal, host.signal])
          : (controller?.signal ?? host.signal);
      const layer = api.coreLayer({
        ...host.environment,
        cwd,
        project: action.optsWithGlobals().project,
      });
      const exit = await Effect.runPromiseExit(Effect.provide(program, layer), { signal });
      // Only a signal received by this host can turn a child cancellation into a silent 128+n exit.
      if (terminated && (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)))
        return setExitCode(signalStatus(terminated));
      if (Exit.isFailure(exit)) return fail(status, exit.cause);
      const child = exit.value;
      if (!child) return setExitCode(0);
      if (child.cancelled) return fail(status, Cause.interrupt());
      setExitCode(child.signal ? signalStatus(child.signal) : (child.exitCode ?? 1));
    } finally {
      for (const { signal, handler } of handlers) process.removeListener(signal, handler);
    }
  }

  return {
    cwd,
    stdout,
    stderr,
    stdinIsTTY,
    stdoutIsTTY,
    api: { ...api, ...host.api },
    execute,
    fail,
  };
}

export type CommandContext = ReturnType<typeof createCommandContext>;
