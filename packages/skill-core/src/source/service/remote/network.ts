import { Cause, Clock, Effect, Exit } from "effect";
import { CleanupFailed, InvalidArgument } from "../../../errors";
import {
  PinnedCommitUnavailable,
  ProviderAuthFailed,
  type ProviderError,
  ProviderIntegrityFailed,
  ProviderTimeout,
  ProviderUnavailable,
  ResourceNotFound,
  SourceNotFound,
} from "../../errors";
import type { SourceNetwork } from "../../domain.schema";

export const sourceCheckBudgetMs = 30_000;
export const sourceContentBudgetMs = 120_000;

/** Only a single expected failure can authorize a retry, repair or retained view. */
export function singleFailure<E>(cause: Cause.Cause<E>) {
  const [reason] = cause.reasons;
  return cause.reasons.length === 1 && reason && Cause.isFailReason(reason)
    ? reason.error
    : undefined;
}

/**
 * One frozen remote-preparation lifetime; providers and fallbacks share the
 * same absolute deadline, never renew it. Cancel semantics live in fiber
 * interruption instead of a composed AbortSignal; third-party I/O receives a
 * per-attempt signal at the boundary.
 */
export interface SourceOperation extends SourceNetwork {
  readonly source: string;
  readonly budgetMs: number;
  readonly deadlineAt: number;
}

export const makeSourceOperation = Effect.fnUntraced(function* (
  input: SourceNetwork & {
    readonly source: string;
    readonly budgetMs?: number;
  },
) {
  const budgetMs = input.budgetMs ?? sourceContentBudgetMs;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0)
    return yield* new InvalidArgument({ message: "Source operation budget must be positive" });
  const now = yield* Clock.currentTimeMillis;
  const operation: SourceOperation = Object.freeze({
    source: input.source,
    ...(input.proxy === undefined ? {} : { proxy: input.proxy }),
    budgetMs,
    deadlineAt: now + budgetMs,
  });
  return operation;
});

/**
 * Never start work if the shared budget expired while waiting for the lock.
 * A function phase is evaluated inside the timer fiber the moment the
 * deadline fires — before any interruption of the session can propagate —
 * so the reported phase reflects the work actually in flight, not the state
 * a clean or interrupted finalizer happens to leave behind.
 */
export const withinDeadline =
  (operation: SourceOperation, phase: string | (() => string)) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | ProviderTimeout, R> =>
    Effect.gen(function* () {
      const remaining = operation.deadlineAt - (yield* Clock.currentTimeMillis);
      const timeout = () =>
        Effect.fail(
          sourceNetworkError(
            operation,
            typeof phase === "string" ? phase : phase(),
            "PROVIDER_TIMEOUT",
          ),
        );
      if (remaining <= 0) return yield* timeout();
      return yield* Effect.raceFirst(
        Effect.map(effect, (value) => ({ value })),
        Effect.flatMap(Effect.sleep(remaining), timeout),
      ).pipe(Effect.map((done) => done.value));
    });

/**
 * Session-scoped attribution of the network transfer in flight, or undefined
 * when the session is doing local work only. Only one transfer command runs
 * at a time under the repository transfer semaphore, so the holder is
 * effectively single-writer. Attributed phases are exactly the legacy
 * command labels: a deadline hitting warm reads or local object work, with
 * no active transfer, keeps the generic read phase.
 */
export interface TransportActivity {
  /** The transfer label in flight, or undefined during local work. */
  readonly current: () => string | undefined;
  /** Attributed label snapshot: an in-flight transfer wins, otherwise the generic phase. */
  readonly phase: () => string;
  /** Attributes label for the duration of effect. */
  readonly track: (
    label: string,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}
export function makeTransportActivity(fallback: string): TransportActivity {
  let active: string | undefined;
  const track =
    (label: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          active = label;
        }),
        () => effect,
        (_acquired, exit) =>
          // An interrupted attribution was in flight when the interrupt
          // arrived; keep it so an already-fired deadline still attributes
          // the transfer. A clean exit restores the local-work fallback.
          Exit.hasInterrupts(exit)
            ? Effect.void
            : Effect.sync(() => {
                if (active === label) active = undefined;
              }),
      );
  return {
    current: () => active,
    phase: () => active ?? fallback,
    track,
  };
}

type NetworkFailure = ProviderError | CleanupFailed | SourceNotFound | ResourceNotFound;

/** Raw provider messages, response bodies and stderr never cross this boundary. */
export function sourceNetworkError(
  operation: Pick<SourceOperation, "source" | "proxy">,
  phase: string,
  code: "PROVIDER_TIMEOUT",
): ProviderTimeout;
export function sourceNetworkError(
  operation: Pick<SourceOperation, "source" | "proxy">,
  phase: string,
  code?: NetworkFailure["_tag"],
): NetworkFailure;
export function sourceNetworkError(
  operation: Pick<SourceOperation, "source" | "proxy">,
  phase: string,
  code: NetworkFailure["_tag"] = "PROVIDER_UNAVAILABLE",
) {
  const network =
    operation.proxy === undefined
      ? "environment/Git configuration"
      : `configured proxy ${new URL(operation.proxy).origin}`;
  const message = `Source ${operation.source}, ${phase}, ${network}: ${code}`;
  switch (code) {
    case "PROVIDER_AUTH_FAILED":
      return new ProviderAuthFailed({ message });
    case "PROVIDER_TIMEOUT":
      return new ProviderTimeout({ message });
    case "PINNED_COMMIT_UNAVAILABLE":
      return new PinnedCommitUnavailable({ message });
    case "PROVIDER_INTEGRITY_FAILED":
      return new ProviderIntegrityFailed({ message });
    case "SOURCE_NOT_FOUND":
      return new SourceNotFound({ message });
    case "RESOURCE_NOT_FOUND":
      return new ResourceNotFound({ message });
    case "CLEANUP_FAILED":
      return new CleanupFailed({ message });
    default:
      return new ProviderUnavailable({ message });
  }
}

export function sourceChildEnv(
  operation: SourceNetwork,
  inherited: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const env = { ...inherited };
  if (operation.proxy !== undefined) {
    for (const key of [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
    ])
      env[key] = operation.proxy;
    env.NO_PROXY = "";
    env.no_proxy = "";
  }
  return env;
}

/** Append after inherited command config. Provider supplies effective locally-read proxy keys. */
export function sourceProxyConfigArgs(
  operation: SourceNetwork,
  target: string,
  effectiveKeys: readonly string[],
): string[] {
  if (operation.proxy === undefined) return [];
  const keys = new Set([
    "http.proxy",
    ...effectiveKeys.filter(
      (key) => /^http(?:\..+)?\.proxy$/iu.test(key) || /^remote\..+\.proxy$/iu.test(key),
    ),
    `http.${target}.proxy`,
  ]);
  return [...keys].flatMap((key) => ["-c", `${key}=${operation.proxy}`]);
}
