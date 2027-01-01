import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { decodeConfig, parseDocument, rejectDuplicates } from "./document";
import { agentConfigFile } from "./inputs";
import type { ConfigDocument } from "./schema";
import type { WorkspaceView } from "../workspace/domain.schema";
import type { PrivateState } from "../storage/schema";
import { InvalidArgument, TextTooLarge } from "../errors";
import { canonicalLocalOrigin } from "../source/identity";
import { contentHash, parseState } from "../storage/transaction";
import { assertPath, readOptional, statOptional } from "../storage/files";
import { ReadFailed, readFailed } from "../storage/errors";
import { ConfigConflict, ConfigInvalid, ConfigSymlink, InvalidUtf8 } from "./errors";

export const identityLimitation =
  "Only the captured workspace is inspected; other projects and external consumers are not rewritten.";

export interface IdentityDocument {
  readonly level: WorkspaceView["configs"][number]["level"];
  readonly file: string;
  readonly text: string;
  readonly exists: boolean;
  readonly hash: string | null;
  readonly value: ConfigDocument;
}

type IdentityFailure =
  | ConfigInvalid
  | ConfigSymlink
  | ConfigConflict
  | InvalidUtf8
  | TextTooLarge
  | InvalidArgument
  | ReadFailed;

// Byte evidence probes: ENOENT is absence, and any other stat/read failure is
// a typed read failure carrying the errno pair — it must never degrade into a
// review baseline nor surface as a defect. Nothing here overwrites files.
const readEvidenceBytes = (path: string) =>
  Effect.tryPromise({ try: () => readFile(path), catch: readFailed(path) });

/**
 * Byte-exact review evidence for every host document, every local reusable
 * contribution and the private state. Runs inside the caller's mutation lock.
 */
export const identityDocuments: (
  workspace: WorkspaceView,
  state: PrivateState,
  stateRoot: string,
) => Effect.Effect<
  {
    readonly documents: readonly IdentityDocument[];
    readonly baseline: string;
    readonly readSet: readonly { readonly path: string; readonly hash: string | null }[];
    readonly agentDocuments: readonly {
      readonly level: string;
      readonly file: string;
      readonly text: string;
    }[];
  },
  IdentityFailure
> = Effect.fnUntraced(function* (workspace, state, stateRoot) {
  const documents = yield* Effect.all(
    workspace.configs.map(({ level, file }) =>
      Effect.gen(function* () {
        const stat = yield* statOptional(file.file);
        if (stat && (!stat.isFile() || stat.isSymbolicLink()))
          return yield* new ConfigSymlink({
            message: `Configuration file is not an ordinary file: ${file.file}`,
          });
        const bytes = stat ? yield* readEvidenceBytes(file.file) : undefined;
        const text = bytes ? yield* decodeConfig(bytes, file.file) : "{}\n";
        yield* rejectDuplicates(text, file.file);
        return {
          level,
          file: file.file,
          text,
          exists: !!stat,
          hash: bytes ? contentHash(bytes) : null,
          value: yield* parseDocument(text, file.file, level),
        };
      }),
    ),
  );
  const contributions = new Map<string, string | null>();
  for (const doc of documents)
    for (const binding of Object.values(doc.value.configSources ?? {})) {
      if (binding.kind !== "local") continue;
      const file = join(
        yield* canonicalLocalOrigin(binding.path, dirname(doc.file)),
        binding.root,
        "config.jsonc",
      );
      yield* assertPath(file, "file", true);
      const bytes = yield* readOptional(file);
      const text = bytes ? yield* decodeConfig(bytes, file) : "{}\n";
      yield* rejectDuplicates(text, file);
      yield* parseDocument(text, file, "reusable");
      contributions.set(file, bytes ? contentHash(bytes) : null);
    }
  // A missing file hashes to null: creation between preview and commit is
  // a captured-input change. The decoded text never enters the baseline input.
  const agents: { file: string; hash: string | null }[] = [];
  const agentDocuments: { readonly level: string; readonly file: string; readonly text: string }[] =
    [];
  const userConfigPath = workspace.configs.find(({ level }) => level === "global")?.file.file;
  for (const { level } of workspace.configs) {
    const agent = agentConfigFile({ userConfigPath }, level, workspace.project.root);
    const stat = yield* statOptional(agent);
    if (stat && (!stat.isFile() || stat.isSymbolicLink()))
      return yield* new ConfigSymlink({
        message: `Configuration file is not an ordinary file: ${agent}`,
      });
    const bytes = stat ? yield* readEvidenceBytes(agent) : undefined;
    agents.push({ file: agent, hash: bytes ? contentHash(bytes) : null });
    if (bytes) agentDocuments.push({ level, file: agent, text: yield* decodeConfig(bytes, agent) });
  }
  const stateFile = join(stateRoot, "state.json");
  yield* assertPath(stateFile, "file", true);
  const stateBytes = yield* readOptional(stateFile);
  if (!sameReview(yield* parseState(stateBytes), state))
    return yield* new ConfigConflict({ message: "State changed during capture" });
  const readSet = [
    ...documents.map((doc) => ({
      path: doc.file,
      hash: doc.hash,
    })),
    ...agents.map(({ file, hash }) => ({ path: file, hash })),
    ...[...contributions].map(([path, hash]) => ({ path, hash })),
    { path: stateFile, hash: stateBytes ? contentHash(stateBytes) : null },
  ];
  // `useEntries` is a deterministic projection of inputs already hashed, so
  // it stays out; the agents evidence joins only when at least one settings
  // file exists — when all are absent the input is byte-identical to the
  // pre-disclosure object. Key order is significant evidence: hashed as-is.
  let evidenceEffective: object;
  if (workspace.effective.status === "complete") {
    const { useEntries: _projection, ...rest } = workspace.effective;
    evidenceEffective = rest;
  } else evidenceEffective = workspace.effective;
  const evidence = {
    project: workspace.project,
    documents,
    ...(agents.some((agent) => agent.hash !== null) ? { agents } : {}),
    contributions: [...contributions],
    effective: evidenceEffective,
    state,
  };
  const baseline = new Bun.CryptoHasher("sha256").update(JSON.stringify(evidence)).digest("hex");
  return { documents, baseline, readSet, agentDocuments };
});

export function sameReview(left: unknown, right: unknown) {
  // Key order is not semantically relevant when evidence travels through a review file.
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, canonical(item)]),
          )
        : value;
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}
