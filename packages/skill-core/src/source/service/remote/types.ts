import type { Effect } from "effect";
import type { ConfigInvalid, ConfigSymlink } from "../../../config/errors";
import type { CleanupFailed, InvalidArgument, TextTooLarge } from "../../../errors";
import type { SpawnFailed } from "../../../runtime/process";
import type { ReadFailed, WriteFailed } from "../../../storage/errors";
import type { ProviderError, ResourceNotFound, SourceNotFound } from "../../errors";
import type { TreeObject } from "isomorphic-git";

/**
 * transport and githubApiBaseUrl are read once from SourceEnv at the remote
 * boundary; proxy is the user network policy captured for this operation.
 * Cancellation is fiber interruption, so no request carries a signal.
 */
export interface RemoteRequest {
  readonly origin: string;
  readonly kind: "git" | "github";
  readonly ref: string;
  readonly proxy?: string;
  readonly budgetMs?: number;
}

export interface Revision {
  readonly commit: string;
  readonly tree: string;
  readonly observedAt?: number;
  readonly refreshError?: string;
}

export type RevisionError =
  | InvalidArgument
  | ProviderError
  | SourceNotFound
  | ResourceNotFound
  | ConfigInvalid
  | ConfigSymlink
  | WriteFailed
  | ReadFailed
  | SpawnFailed
  | TextTooLarge
  | CleanupFailed;

export type OnlineRevision =
  | { readonly current: true }
  | { readonly commit: string; readonly offline?: false };
export type RevisionTarget =
  | OnlineRevision
  | { readonly retained: true }
  | { readonly commit: string; readonly offline?: boolean };

export interface Repository {
  /** An online exact commit or current resolution always yields a reader. */
  revision(target: OnlineRevision): Effect.Effect<RepositoryReader, RevisionError>;
  revision(target: RevisionTarget): Effect.Effect<RepositoryReader | undefined, RevisionError>;
}

/**
 * One fixed revision and access policy; another view cannot grant it network
 * access. Valid only inside the owning `withRepository` use region; calls
 * escaping that lifetime die as defects (INTERNAL at the host boundary).
 * The owning session supplies its process service, including for resolver batches.
 */
export interface RepositoryReader {
  readonly version: Revision;
  readTree(oid: string): Effect.Effect<TreeObject, RevisionError>;
  blobSize(oid: string): number | undefined;
  blobs(
    ids: readonly string[],
    maxBytes?: number,
  ): Effect.Effect<ReadonlyMap<string, Uint8Array>, RevisionError>;
}
