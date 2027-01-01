import { Clock, Context, Effect, Schema } from "effect";
import { link, lstat, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { processIdentity, processStatus } from "../runtime/process";
import { LockLost, LockTimeout, readFailed, writeFailed } from "./errors";
import { assertPath, ensureDirectory, readOptional, statOptional, writeSynced } from "./files";
import { lockOwnerSchema, type LockOwner } from "./schema";

type Owner = LockOwner;
export interface FileLockOptions {
  readonly timeoutMs?: number;
}

interface HeldEntry {
  active: boolean;
  readonly fiberId: number;
}
type HeldLocks = ReadonlyMap<string, HeldEntry> | undefined;
/**
 * Fiber-local ownership registry. Forked fibers inherit the map snapshot, but
 * the fiber id in each entry means only the acquiring fiber itself may reenter;
 * inherited entries lose authority once `active` flips false.
 */
const HeldFileLocks: Context.Reference<HeldLocks> = Context.Reference<HeldLocks>(
  "@skctl/core/storage/HeldFileLocks",
  { defaultValue: () => undefined },
);

export const isFileLockHeld = Effect.fnUntraced(function* (path: string) {
  const held = yield* HeldFileLocks;
  const fiberId = yield* Effect.fiberId;
  const entry = held?.get(resolve(path));
  return entry !== undefined && entry.active && entry.fiberId === fiberId;
});

const sameInode = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) =>
  a.dev === b.dev && a.ino === b.ino;

/**
 * Hard links and owner removal are evidence-bearing mutations: their failures
 * are typed writes. `node:fs/promises` stays in use because neither hard links,
 * inode comparison nor the fsync discipline exist on the platform FileSystem.
 */
const readOwner = Effect.fnUntraced(function* (path: string) {
  yield* assertPath(path, "file", true);
  const bytes = yield* readOptional(path);
  if (!bytes) return undefined;
  const value = yield* Effect.sync(() => {
    try {
      return JSON.parse(bytes.toString()) as unknown;
    } catch {
      return undefined;
    }
  });
  return Schema.is(lockOwnerSchema)(value) ? value : undefined;
});

const isErrno = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code;

/** The fence pins the exact owner inode; an unknown/live owner is never stolen. */
const removeOwner = Effect.fnUntraced(function* (path: string, owner: Owner, ticket: string) {
  // Election, fencing and removal are one atomic decision. An interruption must
  // not strand a half-finished fence, so the whole sequence runs masked.
  return yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const election = `${path}.election`;
      let elected = false;
      const attempt = Effect.gen(function* () {
        const created = yield* Effect.tryPromise({
          try: () =>
            link(ticket, election).then(
              () => true,
              (error) => {
                if (isErrno(error, "EEXIST")) return false;
                throw error;
              },
            ),
          catch: writeFailed(election),
        });
        if (!created) {
          const stale = yield* readOwner(election);
          if (stale && (yield* processStatus(stale)) === "dead") {
            const fence = `${ticket}.election-fence`;
            yield* Effect.gen(function* () {
              const linked = yield* Effect.tryPromise({
                try: () =>
                  link(election, fence).then(
                    () => true,
                    (error) => {
                      if (isErrno(error, "ENOENT")) return false;
                      throw error;
                    },
                  ),
                catch: writeFailed(fence),
              });
              if (linked) {
                const pinned = yield* readOwner(fence);
                const current = yield* statOptional(election);
                const fenceStat = yield* Effect.tryPromise({
                  try: () => lstat(fence),
                  catch: readFailed(fence),
                });
                if (pinned?.nonce === stale.nonce && current && sameInode(current, fenceStat))
                  yield* Effect.tryPromise({
                    try: () => rm(election),
                    catch: writeFailed(election),
                  });
              }
            }).pipe(Effect.ensuring(Effect.promise(() => rm(fence, { force: true }))));
          }
          return false;
        }
        elected = true;
        const fence = `${ticket}.fence`;
        return yield* Effect.gen(function* () {
          const linked = yield* Effect.tryPromise({
            try: () =>
              link(path, fence).then(
                () => true,
                (error) => {
                  if (isErrno(error, "ENOENT")) return false;
                  throw error;
                },
              ),
            catch: writeFailed(fence),
          });
          if (!linked) return true;
          const pinned = yield* readOwner(fence);
          const current = yield* statOptional(path);
          const fenceStat = yield* Effect.tryPromise({
            try: () => lstat(fence),
            catch: readFailed(fence),
          });
          if (
            pinned?.nonce !== owner.nonce ||
            pinned.pid !== owner.pid ||
            !current ||
            !sameInode(current, fenceStat)
          )
            return false;
          yield* Effect.tryPromise({
            try: () => rm(path),
            catch: writeFailed(path),
          });
          return true;
        }).pipe(Effect.ensuring(Effect.promise(() => rm(fence, { force: true }))));
      });
      return yield* attempt.pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            elected ? Effect.promise(() => rm(election, { force: true })) : Effect.void,
          ),
        ),
      );
    }),
  );
});

const releaseOwner = Effect.fnUntraced(function* (path: string, owner: Owner, ticket: string) {
  const deadline = (yield* Clock.currentTimeMillis) + 5_000;
  while (!(yield* removeOwner(path, owner, ticket))) {
    if ((yield* Clock.currentTimeMillis) >= deadline)
      return yield* new LockLost({ message: `Could not release owned lock: ${path}` });
    yield* Effect.sleep(10);
  }
});

/**
 * The ticket outlives every link attempt. Restore the caller's interruptibility
 * while waiting: normal waiters can cancel, an already-running finalizer can
 * finish unregistering a snapshot even if it must wait for another writer.
 */
export const withFileLock = <A, E, R>(
  lockPath: string,
  effect: Effect.Effect<A, E, R>,
  options: FileLockOptions = {},
) =>
  Effect.gen(function* () {
    const path = resolve(lockPath);
    const inherited = yield* HeldFileLocks;
    const fiberId = yield* Effect.fiberId;
    const entry = inherited?.get(path);
    if (entry?.active && entry.fiberId === fiberId) return yield* effect;
    return yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        yield* ensureDirectory(dirname(path));
        const identity = yield* processIdentity();
        const owner: Owner = { ...identity, nonce: crypto.randomUUID() };
        const ticket = `${path}.${owner.nonce}.owner`;
        yield* writeSynced(ticket, JSON.stringify(owner), true);
        return { owner, ticket };
      }),
      ({ owner, ticket }) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const deadline = (yield* Clock.currentTimeMillis) + (options.timeoutMs ?? 5_000);
            for (;;) {
              if ((yield* Clock.currentTimeMillis) >= deadline)
                return yield* new LockTimeout({ message: `Lock is held: ${path}` });
              const acquired = yield* Effect.tryPromise({
                try: () =>
                  link(ticket, path).then(
                    () => true,
                    (error) => {
                      if (isErrno(error, "EEXIST")) return false;
                      throw error;
                    },
                  ),
                catch: writeFailed(path),
              });
              if (acquired) break;
              yield* restore(
                Effect.gen(function* () {
                  const observed = yield* readOwner(path);
                  if (observed && (yield* processStatus(observed)) === "dead")
                    yield* removeOwner(path, observed, ticket);
                  yield* Effect.sleep(10);
                }),
              );
            }
            const lifetime: HeldEntry = { active: true, fiberId };
            const next: HeldLocks = new Map([...(inherited ?? []), [path, lifetime]]);
            return yield* restore(Effect.provideService(effect, HeldFileLocks, next)).pipe(
              Effect.onExit(() => {
                lifetime.active = false;
                return releaseOwner(path, owner, ticket);
              }),
            );
          }),
        ),
      ({ ticket }) => Effect.promise(() => rm(ticket, { force: true })),
    );
  });
