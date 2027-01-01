import { Cause, type Effect, Exit, type Layer, ManagedRuntime } from "effect";
import {
  coreLayer,
  publicFailure,
  type CoreDomainError,
  type CoreEnvironment,
  type Diagnostic,
} from "@skctl/core";

/** Every service coreLayer provides; operations declare subsets of it in their environment. */
export type CoreServices = Layer.Success<ReturnType<typeof coreLayer>>;

/** coreLayer construction can fail with InvalidArgument when the state root input is invalid. */
export type CoreLayerError = Layer.Error<ReturnType<typeof coreLayer>>;

/**
 * Host-side representation of a failed Core call. `code` and `message` come from
 * Core's `publicFailure` projection only; `diagnostics` is harvested from the typed
 * failure whose tag matches the projection, which is the host channel for evidence
 * such as UPDATE_NOT_APPLIED. TUI structural guards construct the same shape with
 * the baseline error codes, so one type covers every operation failure the UI shows.
 */
export class CoreFailure extends Error {
  readonly diagnostics: readonly Diagnostic[];
  constructor(
    readonly code: string,
    message: string,
    diagnostics: readonly Diagnostic[] = [],
  ) {
    super(message);
    this.name = "CoreFailure";
    this.diagnostics = diagnostics;
  }
  static fromCause(cause: Cause.Cause<CoreDomainError>): CoreFailure {
    const projection = publicFailure(cause);
    for (const reason of cause.reasons) {
      if (!Cause.isFailReason(reason) || reason.error._tag !== projection.code) continue;
      return new CoreFailure(projection.code, projection.message, reason.error.diagnostics ?? []);
    }
    return new CoreFailure(projection.code, projection.message);
  }
}

export interface CoreBoundary {
  readonly runCore: <A, E extends CoreDomainError, R extends CoreServices>(
    effect: Effect.Effect<A, E, R>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<A>;
  /** Mutations cannot discard an outcome the way a read can. The fiber starts
   *  uninterruptible so a completion already past the operation's commit point
   *  survives as a real receipt instead of being replaced by the interruption;
   *  pre-commit cancellation belongs to interruptible regions and gates inside
   *  the operation itself, exactly where the mutation decides it is still safe
   *  to stop. The signal still reaches the fiber as an interruption request,
   *  which those regions honor. */
  readonly runMutation: <A, E extends CoreDomainError, R extends CoreServices>(
    effect: Effect.Effect<A, E, R>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<A>;
}

export function makeCoreBoundary(
  runtime: ManagedRuntime.ManagedRuntime<CoreServices, CoreLayerError>,
): CoreBoundary {
  const run = async <A, E extends CoreDomainError, R extends CoreServices>(
    effect: Effect.Effect<A, E, R>,
    options: { readonly signal?: AbortSignal } | undefined,
    uninterruptible: boolean,
  ): Promise<A> => {
    const signal = options?.signal;
    // First evaluation precedes the signal check in Effect 4.2.2, so a pre-cancelled
    // request is rejected here instead of starting work it can no longer interrupt.
    if (signal?.aborted) throw new CoreFailure("CANCELLED", "Operation cancelled");
    const exit = await runtime.runPromiseExit(effect, { signal, uninterruptible });
    if (Exit.isSuccess(exit)) return exit.value;
    throw CoreFailure.fromCause(exit.cause);
  };
  return {
    runCore: (effect, options) => run(effect, options, false),
    runMutation: (effect, options) => run(effect, options, true),
  };
}

/** One runtime can serve successive App mounts. Each unmount hands back its pending save. */
export async function withTuiCore(
  environment: CoreEnvironment,
  use: (props: {
    readonly boundary: CoreBoundary;
    readonly onSessionTeardown: (pending: Promise<void>) => void;
  }) => Promise<void>,
): Promise<void> {
  const runtime = ManagedRuntime.make(coreLayer(environment));
  const saves: Promise<void>[] = [];
  const props = {
    boundary: makeCoreBoundary(runtime),
    onSessionTeardown(pending: Promise<void>) {
      // Observe early rejections now. allSettled below reads the original outcome.
      void pending.catch(() => {});
      saves.push(pending);
    },
  };
  const [app] = await Promise.allSettled([Promise.try(use, props)]);
  // ManagedRuntime interrupts and joins its fibers before releasing the layer.
  const cleanup = await Promise.allSettled([Promise.try(() => runtime.dispose()), ...saves]);
  for (const result of [app, ...cleanup]) {
    if (result.status === "rejected") throw result.reason;
  }
}
