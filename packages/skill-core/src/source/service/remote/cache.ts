import { lstat, readdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import envPaths from "env-paths";
import {
  Cache,
  Clock,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Request,
  RequestResolver,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CleanupFailed, findCleanupFailure, InvalidArgument, raiseCleanup } from "../../../errors";
import { SourceEnv } from "../../../runtime/environment";
import { LockTimeout, readFailed, writeFailed } from "../../../storage/errors";
import { withFileLock } from "../../../storage/file-lock";
import { assertPath, ensureDirectory, statOptional, writeAtomic } from "../../../storage/files";
import { GitHubUnavailable, ProviderIntegrityFailed, ProviderUnavailable } from "../../errors";
import { canonicalRemoteOrigin } from "../../identity";
import { gitObjectIdSchema } from "../../schema";
import { GitTransfer } from "./git";
import { GitHubTransfer } from "./github";
import {
  makeSourceOperation,
  makeTransportActivity,
  singleFailure,
  sourceNetworkError,
  withinDeadline,
  type SourceOperation,
} from "./network";
import { GitObjects, isOid } from "./objects";
import type {
  OnlineRevision,
  RemoteRequest,
  Repository,
  RepositoryReader,
  Revision,
  RevisionError,
  RevisionTarget,
} from "./types";

const REF_TTL = 30_000,
  IDLE_TTL = 24 * 60 * 60 * 1_000,
  TOUCH_INTERVAL = 60_000;

const time = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const cacheIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  canonicalOrigin: Schema.String,
  lastUsedAt: time,
  refs: Schema.Record(
    Schema.String,
    Schema.Struct({ commit: gitObjectIdSchema, observedAt: time }),
  ),
  revisions: Schema.Record(gitObjectIdSchema, gitObjectIdSchema),
});
type CacheIndex = typeof cacheIndexSchema.Type;
const decodeIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(cacheIndexSchema), {
  onExcessProperty: "error",
});
const integrity = (message: string) => new ProviderIntegrityFailed({ message });
const originKey = (origin: string) => new Bun.CryptoHasher("sha256").update(origin).digest("hex");

export const sourceCacheRoot = Effect.fnUntraced(function* () {
  const override = process.env.SKCTL_SOURCE_CACHE_DIR;
  if (override !== undefined && !isAbsolute(override))
    return yield* new InvalidArgument({ message: "SKCTL_SOURCE_CACHE_DIR must be absolute" });
  return override ?? join(envPaths("skctl", { suffix: "" }).cache, "sources-v1");
});

const readIndex = Effect.fnUntraced(function* (path: string) {
  yield* assertPath(path, "file", true);
  const file = Bun.file(path);
  if (!(yield* Effect.tryPromise({ try: () => file.exists(), catch: readFailed(path) })))
    return undefined;
  const text = yield* Effect.tryPromise({
    try: () => file.text(),
    catch: () => integrity("Invalid remote cache index"),
  });
  return yield* decodeIndex(text).pipe(
    Effect.mapError(() => integrity("Invalid remote cache index")),
  );
});

const flushIndex = Effect.fnUntraced(function* (
  path: string,
  initial: CacheIndex,
  index: CacheIndex,
  succeeded: boolean,
) {
  const now = yield* Clock.currentTimeMillis;
  const touch = now - index.lastUsedAt >= TOUCH_INTERVAL || index.lastUsedAt > now;
  const changed = initial !== index;
  if (!changed && (!touch || !succeeded)) return;
  const write = Effect.suspend(() =>
    writeAtomic(path, JSON.stringify(touch ? { ...index, lastUsedAt: now } : index)),
  );
  // A new fact must be durable before reporting success. A touch or an already
  // failed operation must keep its original outcome if publication also fails.
  yield* changed && succeeded ? write : Effect.ignoreCause(write);
});

type ProcessService = ChildProcessSpawner.ChildProcessSpawner;
type Provider = GitTransfer | GitHubTransfer;
type Transfer<A> = (
  provider: Provider,
) => Effect.Effect<A, RevisionError | GitHubUnavailable, ProcessService>;

interface FetchBlobs extends Request.Request<void, RevisionError> {
  readonly _tag: "FetchBlobs";
  readonly ids: readonly string[];
  readonly maxBytes: number | undefined;
}
const FetchBlobs = Request.tagged<FetchBlobs>("FetchBlobs");

const runRepositorySession = Effect.fnUntraced(function* <A, E, R>(
  request: RemoteRequest,
  directory: string,
  network: SourceOperation,
  use: (repository: Repository) => Effect.Effect<A, E, R>,
) {
  const path = join(directory, "cache.json");
  const { sourceTransport, githubApiBaseUrl } = yield* SourceEnv;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.uninterruptible(ensureDirectory(directory));
  const initial: CacheIndex = (yield* Effect.uninterruptible(readIndex(path))) ?? {
    version: 1,
    canonicalOrigin: network.source,
    lastUsedAt: yield* Clock.currentTimeMillis,
    refs: {},
    revisions: {},
  };
  if (initial.canonicalOrigin !== network.source)
    return yield* integrity("Invalid remote cache index");
  let index = initial;
  const objects = new GitObjects(join(directory, "objects.git"));
  const transfers = yield* Semaphore.make(1);
  // Attribution of the transfer in flight for the shared deadline: commands
  // report their exact legacy label, and warm or cache work with no active
  // transfer falls back to the generic read phase.
  const activity = makeTransportActivity("Source read");
  let provider: Provider | undefined;
  const gitTransfer = () =>
    new GitTransfer(
      sourceTransport?.(network.source) ?? network.source,
      objects,
      network,
      activity,
    );

  // Interrupting a Cache waiter or a resolver does not surface the exit of the
  // interrupted worker. Preserve a failed process cleanup across that boundary.
  let cleanup: CleanupFailed | undefined;
  const rememberCleanup = <T, Failure>(exit: Exit.Exit<T, Failure>) => {
    if (Exit.isFailure(exit)) cleanup ??= findCleanupFailure(exit.cause);
    return Effect.void;
  };

  // The caller holds the transfer permit from the missing-object check through
  // GitHub fallback. Do not even resolve a transport for offline or warm reads.
  const transfer = <T>(send: Transfer<T>): Effect.Effect<T, RevisionError, ProcessService> =>
    Effect.gen(function* () {
      if (!provider) {
        if (request.kind === "github")
          provider = yield* GitHubTransfer.create(
            network.source,
            objects,
            network,
            githubApiBaseUrl,
          );
        provider ??= gitTransfer();
      }
      return yield* send(provider);
    }).pipe(
      Effect.catchCause((cause) => {
        const unavailable = singleFailure(cause);
        if (!(unavailable instanceof GitHubUnavailable)) return Effect.failCause(cause);
        provider = gitTransfer();
        const phase = `${unavailable.message}. GitHub fallback`;
        return send(provider).pipe(
          Effect.mapError((error) => {
            switch (error._tag) {
              case "CLEANUP_FAILED":
              case "WRITE_FAILED":
              case "READ_FAILED":
              case "CONFIG_INVALID":
              case "CONFIG_SYMLINK":
                return error;
              case "GITHUB_PROVIDER_UNAVAILABLE":
              case "SPAWN_FAILED":
              case "INVALID_ARGUMENT":
              case "TEXT_TOO_LARGE":
                return sourceNetworkError(network, phase);
              default:
                return sourceNetworkError(network, phase, error._tag);
            }
          }),
        );
      }),
      Effect.mapError((error) =>
        error instanceof GitHubUnavailable
          ? new ProviderUnavailable({ message: error.message })
          : error,
      ),
    );

  const session = Effect.scopedWith((scope) =>
    Effect.gen(function* () {
      yield* Effect.onExit(objects.initialize(), rememberCleanup);
      const tasks = yield* Scope.provide(scope)(FiberSet.make());
      let open = true;
      const provideProcess = Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        spawner,
      );
      const repairs = yield* Cache.make({
        capacity: Infinity,
        lookup: (commit: string) =>
          Effect.gen(function* () {
            const tree = yield* transfers.withPermit(transfer((p) => p.metadata(commit)));
            const expected = index.revisions[commit];
            if (expected && tree !== expected)
              return yield* integrity("Cached revision tree changed");
            yield* objects.verifyTree(tree);
            if (!expected) index = { ...index, revisions: { ...index.revisions, [commit]: tree } };
            return { commit, tree };
          }).pipe(Effect.onExit((exit) => rememberCleanup(exit))),
      });

      const resolver = RequestResolver.makeGrouped<FetchBlobs, number | undefined>({
        key: ({ request }) => request.maxBytes,
        resolver: (entries, limit) =>
          Effect.gen(function* () {
            // Effect.request runs a started batch independently of its waiters.
            // Register that very fiber before admitting any repository I/O.
            yield* FiberSet.add(tasks, yield* Effect.fiber);
            if (scope.state._tag === "Closed") return yield* Effect.interrupt;
            yield* transfers.withPermit(
              Effect.gen(function* () {
                const missing = new Set<string>();
                const admitted: Request.Entry<FetchBlobs>[] = [];
                for (const entry of entries) {
                  const result = yield* Effect.exit(objects.missingBlobs(entry.request.ids, limit));
                  if (Exit.isFailure(result)) {
                    const failure = singleFailure(result.cause);
                    if (
                      failure?._tag !== "TEXT_TOO_LARGE" &&
                      failure?._tag !== "PROVIDER_INTEGRITY_FAILED"
                    )
                      return yield* Effect.failCause(result.cause);
                    entry.completeUnsafe(Exit.failCause(result.cause));
                    continue;
                  }
                  if (!result.value.length) {
                    entry.completeUnsafe(Exit.void);
                    continue;
                  }
                  admitted.push(entry);
                  for (const id of result.value) missing.add(id);
                }
                if (missing.size) yield* transfer((p) => p.blobs([...missing]));
                // A failed resolver completes outstanding entries with its Cause.
                for (const entry of admitted) entry.completeUnsafe(Exit.void);
              }),
            );
          }).pipe(
            provideProcess,
            Effect.onExit((exit) => rememberCleanup(exit)),
          ),
      });

      const own = <T>(read: Effect.Effect<T, RevisionError, ProcessService>) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => {
            if (!open) return Effect.die(new Error("Repository reader escaped its lifetime"));
            return FiberSet.run(tasks, Effect.onExit(provideProcess(read), rememberCleanup), {
              startImmediately: false,
            });
          }),
          (fiber) => Fiber.join(fiber),
          (fiber, exit) => (Exit.hasInterrupts(exit) ? Fiber.interrupt(fiber) : Effect.void),
        );

      const warm = Effect.fnUntraced(function* (commit: string) {
        if (!isOid(commit))
          return yield* new InvalidArgument({ message: "Expected exact remote commit" });
        const tree = index.revisions[commit];
        if (!tree) return undefined;
        const result = yield* Effect.exit(objects.tree(tree));
        if (Exit.isSuccess(result)) return { commit, tree };
        if (singleFailure(result.cause) instanceof ProviderIntegrityFailed) return undefined;
        return yield* Effect.failCause(result.cause);
      });
      const exact = Effect.fnUntraced(function* (commit: string) {
        return (yield* warm(commit)) ?? (yield* Cache.get(repairs, commit));
      });
      const retained = Effect.fnUntraced(function* (previous?: CacheIndex["refs"][string]) {
        if (!previous) return undefined;
        const version = yield* warm(previous.commit);
        return version && { ...version, observedAt: previous.observedAt };
      });
      const refresh = Effect.fnUntraced(function* () {
        const commit = isOid(request.ref)
          ? request.ref
          : yield* transfers.withPermit(transfer((p) => p.resolve(request.ref)));
        const observedAt = yield* Clock.currentTimeMillis;
        const version = yield* exact(commit);
        index = { ...index, refs: { ...index.refs, [request.ref]: { commit, observedAt } } };
        return { ...version, observedAt };
      });

      function view(version: Revision, offline: boolean): RepositoryReader {
        return {
          version: Object.freeze(version),
          readTree: (id) =>
            own(
              Effect.gen(function* () {
                const result = yield* Effect.exit(objects.tree(id));
                if (Exit.isSuccess(result)) return result.value;
                if (offline || !(singleFailure(result.cause) instanceof ProviderIntegrityFailed))
                  return yield* Effect.failCause(result.cause);
                yield* Cache.get(repairs, version.commit);
                return yield* objects.tree(id);
              }),
            ),
          blobSize(id) {
            if (!open) throw new Error("Repository reader escaped its lifetime");
            return objects.blobSize(id);
          },
          blobs: (ids, maxBytes) =>
            own(
              Effect.gen(function* () {
                if (!offline && ids.length)
                  yield* Effect.request(FetchBlobs({ ids, maxBytes }), resolver);
                return yield* objects.blobs(ids, maxBytes);
              }),
            ),
        };
      }

      const resolve = Effect.fnUntraced(function* (target: RevisionTarget) {
        if ("commit" in target) {
          if (!target.offline) return view(yield* exact(target.commit), false);
          const version = yield* warm(target.commit);
          return version && view(version, true);
        }
        const previous = Object.hasOwn(index.refs, request.ref)
          ? index.refs[request.ref]
          : undefined;
        if ("retained" in target) {
          const version = yield* retained(previous);
          return version && view(version, true);
        }
        const now = yield* Clock.currentTimeMillis;
        if (previous && previous.observedAt <= now && now - previous.observedAt < REF_TTL)
          return view(
            { ...(yield* exact(previous.commit)), observedAt: previous.observedAt },
            false,
          );
        const result = yield* Effect.exit(refresh());
        if (Exit.isSuccess(result)) return view(result.value, false);
        const failure = singleFailure(result.cause);
        if (!failure || failure instanceof CleanupFailed)
          return yield* Effect.failCause(result.cause);
        const fallback = yield* retained(previous);
        if (!fallback) return yield* Effect.failCause(result.cause);
        return view({ ...fallback, refreshError: failure.message }, true);
      });
      function revision(target: OnlineRevision): Effect.Effect<RepositoryReader, RevisionError>;
      function revision(
        target: RevisionTarget,
      ): Effect.Effect<RepositoryReader | undefined, RevisionError>;
      function revision(target: RevisionTarget) {
        return own(resolve(target));
      }

      return yield* Effect.suspend(() => use({ revision })).pipe(
        Effect.onExit((exit) => {
          open = false;
          // Drain admitted reads on normal return or business failure. On
          // interruption, scope closure cancels and awaits all tracked workers.
          // The drain is interruptible only for genuinely interruptible fibers:
          // on an uninterruptible fiber it inherits the outer region instead,
          // so a committed mutation's receipt is not discarded by re-delivering
          // a pending interruption after the mutation already published.
          return Exit.hasInterrupts(exit)
            ? Effect.void
            : Effect.interruptibleMask((restore) => restore(FiberSet.awaitEmpty(tasks)));
        }),
      );
    }),
  );

  // The timer includes warm reads. It cannot interrupt publication or release
  // the origin lock until the entire session scope has closed. The phase is
  // snapshotted inside the timer fiber when the deadline fires, so an
  // in-flight transfer is named with its exact command label while warm and
  // cache work keeps the generic read phase.
  return yield* session.pipe(
    withinDeadline(network, () => activity.phase()),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        yield* flushIndex(path, initial, index, Exit.isSuccess(exit) && !cleanup);
        if (!cleanup) return;
        if (Exit.isFailure(exit) && findCleanupFailure(exit.cause) === cleanup) return;
        return yield* raiseCleanup(cleanup);
      }),
    ),
  );
});

export const withRepository = Effect.fnUntraced(function* <A, E, R>(
  request: RemoteRequest,
  use: (repository: Repository) => Effect.Effect<A, E, R>,
) {
  const source = yield* canonicalRemoteOrigin(request.origin);
  const root = yield* sourceCacheRoot();
  const key = originKey(source);
  const network = yield* makeSourceOperation({
    source,
    proxy: request.proxy,
    budgetMs: request.budgetMs,
  });
  let waiting = true;
  const result = yield* withFileLock(
    join(root, "locks", key),
    Effect.gen(function* () {
      waiting = false;
      if ((yield* Clock.currentTimeMillis) >= network.deadlineAt)
        return yield* sourceNetworkError(network, "Source read", "PROVIDER_TIMEOUT");
      return yield* runRepositorySession(request, join(root, "origins", key), network, use);
    }),
    { timeoutMs: network.budgetMs },
  ).pipe(
    Effect.mapError((error) =>
      waiting && error instanceof LockTimeout
        ? sourceNetworkError(network, "Source read", "PROVIDER_TIMEOUT")
        : error,
    ),
  );
  yield* Effect.ignoreCause(maintainSources(root));
  return result;
});

/** Cross-process maintenance admission, independent of origin freshness. */
const maintainSources = Effect.fnUntraced(function* (root: string) {
  const stamp = join(root, "maintained");
  const due = Effect.gen(function* () {
    yield* assertPath(stamp, "file", true);
    const stat = yield* statOptional(stamp);
    const now = yield* Clock.currentTimeMillis;
    return !stat || stat.mtimeMs > now || now - stat.mtimeMs >= 60 * 60 * 1_000;
  });
  if (!(yield* due)) return;
  yield* withFileLock(
    join(root, "locks", "maintenance"),
    Effect.gen(function* () {
      if (!(yield* due)) return;
      yield* reclaimSources(root);
      yield* Effect.uninterruptible(writeAtomic(stamp, ""));
    }),
    { timeoutMs: 50 },
  );
});

const entries = (path: string) =>
  Effect.tryPromise({
    try: () =>
      readdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }),
    catch: readFailed(path),
  });

const reclaimOrigin = Effect.fnUntraced(function* (directory: string, key: string, trash: string) {
  if (!(yield* Effect.promise(() => lstat(directory).catch(() => undefined)))) return;
  yield* assertPath(directory, "directory");
  const index = yield* readIndex(join(directory, "cache.json")).pipe(
    Effect.catchTag("PROVIDER_INTEGRITY_FAILED", () => Effect.succeed(undefined)),
  );
  if (!index || originKey(index.canonicalOrigin) !== key) return;
  if ((yield* Clock.currentTimeMillis) - index.lastUsedAt < IDLE_TTL) return;
  yield* ensureDirectory(trash);
  const tombstone = join(trash, crypto.randomUUID());
  yield* Effect.tryPromise({
    try: () => rename(directory, tombstone),
    catch: writeFailed(tombstone),
  });
});

/** Reclamation uses the same origin lock and only deletes irreversible tombstones. */
export const reclaimSources = Effect.fnUntraced(function* (rootInput?: string) {
  const root = rootInput ?? (yield* sourceCacheRoot());
  const origins = join(root, "origins");
  const trash = join(root, "trash");
  yield* assertPath(origins, "directory", true);
  for (const key of yield* entries(origins)) {
    if (!/^[a-f0-9]{64}$/.test(key)) continue;
    const reclaimed = yield* Effect.exit(
      withFileLock(
        join(root, "locks", key),
        Effect.uninterruptible(reclaimOrigin(join(origins, key), key, trash)),
        { timeoutMs: 50 },
      ),
    );
    if (Exit.isFailure(reclaimed) && !(singleFailure(reclaimed.cause) instanceof LockTimeout))
      return yield* Effect.failCause(reclaimed.cause);
  }
  yield* assertPath(trash, "directory", true);
  for (const name of yield* entries(trash)) {
    if (!/^[a-f0-9-]{36}$/.test(name)) continue;
    const path = join(trash, name);
    yield* assertPath(path, "directory", true);
    yield* Effect.uninterruptible(Effect.promise(() => rm(path, { recursive: true, force: true })));
  }
});
