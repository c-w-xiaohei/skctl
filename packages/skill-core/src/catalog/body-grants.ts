import { constants } from "node:fs";
import { lstat, open, readFile, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import type { CollectionView } from "../collection/domain.schema";
import { sameSkillAddress } from "../collection/graph";
import { ConfigConflict, ConfigInvalid, type ConfigSymlink } from "../config/errors";
import { userConfigFile } from "../config/inputs";
import type { ConfigDeclarationOwner, DeclarationProvenance } from "../config/schema";
import { WorkspaceEnv } from "../runtime/environment";
import { bindingDigest, type InternalSourceBinding } from "../source/identity";
import { assertPath, within, writeAtomic } from "../storage/files";
import { digestSchema, type InstalledMaterialization } from "../storage/schema";
import { State } from "../storage/state";
import {
  LockLost,
  LockTimeout,
  ReadFailed,
  TransactionConflict,
  WriteFailed,
} from "../storage/errors";
import { contentHash } from "../storage/transaction";
import { decodeStrictText, textLimit } from "../content/text";
import { readWorkspaceUnlocked } from "../workspace/capture";
import { SkillNotFound } from "../installed/errors";
import { InvalidArgument, TextTooLarge } from "../errors";
import type { WorkspaceView } from "../workspace/domain.schema";

/**
 * Trust model: a fully user-controlled global chain expands directly;
 * everything else fails closed unless the private ledger (never in the
 * repository) holds a grant bound item-by-item to the current evidence.
 */

export interface Target {
  readonly item: InstalledMaterialization;
  readonly binding: InternalSourceBinding;
}

/** Resolved by Core from one workspace capture, never decoded from a declaration. */
export type BodyCandidate = {
  readonly project: WorkspaceView["project"];
  readonly address: string;
  readonly disclose: "body" | "description";
  readonly requestedBy: ConfigDeclarationOwner;
  readonly declarations: readonly ConfigDeclarationOwner[];
  readonly body: string;
} & (
  | { readonly kind: "skill"; readonly target: Target }
  | {
      readonly kind: "collection";
      readonly collection: CollectionView;
      readonly targets: readonly Target[];
    }
);

type Entry = Pick<BodyCandidate, "project" | "kind" | "address">;

export type BodyDecision =
  | { readonly disclose: "body"; readonly reason: "global" | "approved"; readonly body: string }
  | {
      readonly disclose: "description";
      readonly reason: "requested" | "unconfirmed" | "changed" | "unsafe";
    };

const unsafe = () => new ConfigInvalid({ message: "Cannot verify automatic disclosure evidence" });

const hash = (fields: readonly unknown[]) => contentHash(Buffer.from(JSON.stringify(fields)));

const ledgerSchema = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), grants: Schema.Record(digestSchema, digestSchema) }),
);
const decodeLedger = Schema.decodeUnknownEffect(ledgerSchema, { onExcessProperty: "error" });

/** dev/ino/birthtime triple: replacing the directory invalidates every evidence item bound to it. */
const projectIdentity = Effect.fnUntraced(function* ({ project, kind, address }: Entry) {
  if (project.resolution === "global-only") return undefined;
  if (!isAbsolute(project.root) || project.root !== resolve(project.root)) return yield* unsafe();
  yield* assertPath(project.root, "directory");
  const root = yield* Effect.tryPromise({ try: () => realpath(project.root), catch: unsafe });
  const stat = yield* Effect.tryPromise({
    try: () => lstat(root, { bigint: true }),
    catch: unsafe,
  });
  if (!stat.isDirectory() || stat.ino === 0n) return yield* unsafe();
  const key = hash([
    root,
    String(stat.dev),
    String(stat.ino),
    String(stat.birthtimeNs),
    kind,
    address,
  ]);
  return { root, key };
});

/** Only host-owned paths can establish global trust or hold positive evidence. */
const checkHostDirectory = (
  directory: string,
  project: string | undefined,
  purpose: "grants" | "global",
) =>
  Effect.tryPromise({
    try: async () => {
      const uid = process.geteuid?.();
      if (
        uid === undefined ||
        !isAbsolute(directory) ||
        directory !== resolve(directory) ||
        (project && within(project, directory))
      )
        throw unsafe();
      const ancestors: string[] = [];
      for (let path = directory; ; path = dirname(path)) {
        ancestors.push(path);
        if (dirname(path) === path) break;
      }
      for (const path of ancestors.reverse()) {
        const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" && purpose === "grants") return undefined;
          throw error;
        });
        if (!stat) break;
        if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0)) throw unsafe();
        if (path === directory && (stat.uid !== uid || (purpose === "grants" && stat.mode & 0o077)))
          throw unsafe();
        // A root-owned sticky temporary directory cannot replace a user's private child.
        if (stat.mode & 0o022 && !(stat.uid === 0 && stat.mode & 0o1000 && path !== directory))
          throw unsafe();
        const git = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (git) throw unsafe();
      }
      return uid;
    },
    catch: unsafe,
  });

/** Ledger read, fail closed at every step; an absent ledger is an empty ledger, not a defect. */
const readGrants = Effect.fnUntraced(function* (directory: string, project: string) {
  const uid = yield* checkHostDirectory(directory, project, "grants");
  const path = join(directory, "body-grants.json");
  yield* assertPath(path, "file", true);
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          },
        ),
      catch: unsafe,
    }),
    Effect.fnUntraced(function* (
      file: FileHandle | undefined,
    ): Effect.fn.Return<Readonly<Record<string, string>>, ConfigInvalid> {
      if (!file) return {};
      const text = yield* Effect.tryPromise({
        try: async () => {
          const stat = await file.stat();
          if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.mode & 0o077)
            throw unsafe();
          const bytes = await file.readFile();
          const current = await lstat(path);
          if (
            current.dev !== stat.dev ||
            current.ino !== stat.ino ||
            current.uid !== uid ||
            current.nlink !== 1 ||
            current.mode & 0o077
          )
            throw unsafe();
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        },
        catch: unsafe,
      }).pipe(Effect.uninterruptible);
      return (yield* decodeLedger(text).pipe(Effect.mapError(unsafe))).grants;
    }),
    (file) => (file ? Effect.tryPromise({ try: () => file.close(), catch: unsafe }) : Effect.void),
  );
});

/** Uninterruptible: a partially written ledger is worse than none. */
const saveGrant = Effect.fnUntraced(function* (
  directory: string,
  project: string,
  key: string,
  digest?: string,
) {
  const current = yield* readGrants(directory, project);
  if (current[key] === digest) return;
  const grants = { ...current };
  if (digest === undefined) delete grants[key];
  else grants[key] = digest;
  const text = yield* Schema.encodeEffect(ledgerSchema)({ version: 1, grants }).pipe(
    Effect.mapError(unsafe),
  );
  yield* Effect.uninterruptible(writeAtomic(join(directory, "body-grants.json"), `${text}\n`));
});

/** undefined means the global chain held; an evidence object binds every link item-by-item. Any unverifiable link fails unsafe. */
const evidence = Effect.fnUntraced(function* (input: BodyCandidate) {
  if (input.disclose !== "body" || !input.address || !input.declarations.length)
    return yield* unsafe();
  const project = yield* projectIdentity(input);
  const user = userConfigFile(yield* WorkspaceEnv);
  const agent = join(dirname(user), "agent.jsonc");
  const files = new Set<string>();
  let global = input.requestedBy.file === agent;
  function origin(
    owner: DeclarationProvenance & Pick<ConfigDeclarationOwner, "contribution">,
  ): readonly unknown[] {
    const { level, file, pointer, namespace, contribution } = owner;
    if (
      level !== "global" ||
      !file ||
      (file !== user && file !== agent) ||
      contribution ||
      namespace
    )
      global = false;
    else files.add(file);
    return [
      level,
      file,
      pointer,
      namespace,
      contribution && [origin(contribution.configSource), origin(contribution.declaration)],
    ];
  }

  const fields: unknown[] = [
    input.kind,
    input.address,
    input.body,
    origin(input.requestedBy),
    input.declarations.map(origin),
  ];
  const targets = input.kind === "skill" ? [input.target] : input.targets;
  if (input.kind === "skill") {
    if (!input.address.startsWith(":") || input.address.length === 1) return yield* unsafe();
  } else {
    const { id, description, instructions, declared, members, links, references, repository } =
      input.collection;
    if (id !== input.address || members.length !== targets.length) return yield* unsafe();
    if (!declared.length && !repository.derived) return yield* unsafe();
    for (const [index, member] of members.entries()) {
      const target = targets[index];
      if (!target || !sameSkillAddress(member.address, target.item)) return yield* unsafe();
      if (!member.paths.length) global = false;
      const paths = member.paths.map((path) => {
        if (path.kind === "repository-derived")
          return [path.kind, path.repository, path.source, path.path];
        if (path.kind === "direct") {
          if (!path.owner) global = false;
          return [path.kind, path.collection, path.entryName, path.owner && origin(path.owner)];
        }
        const steps = path.links.map((link) => {
          if (!link.owner) global = false;
          return [link.collection, link.linkedCollection, link.owner && origin(link.owner)];
        });
        return [path.kind, steps];
      });
      fields.push([member.name, paths]);
    }
    fields.push([
      id,
      description,
      instructions,
      declared.map(origin),
      repository.derived,
      repository.producers.map(({ source, path }) => [source, path]),
      links.map((link) => [link.collection, origin(link.owner)]),
      references.map((ref) => [ref.name, ref.description, ref.collection, origin(ref.owner)]),
    ]);
  }
  for (const { item, binding } of targets) {
    const identity = item.identityEvidence;
    const digest = bindingDigest({
      kind: binding.kind,
      origin: binding.origin,
      root: binding.root,
      ...(binding.kind === "local" ? { path: binding.origin } : { ref: binding.ref }),
    });
    if (
      item.source !== binding.id ||
      item.bindingDigest !== digest ||
      digest !== binding.bindingDigest ||
      (item.kind === "local") !== (binding.kind === "local") ||
      identity.status !== "known" ||
      identity.canonicalOrigin !== binding.origin ||
      identity.originRelativeSkillRoot !== [binding.root, item.path].filter(Boolean).join("/")
    )
      return yield* unsafe();
    if (item.kind === "local") {
      if (item.root !== resolve(binding.origin, binding.root, item.path)) return yield* unsafe();
      yield* assertPath(item.root, "directory");
      if (project && within(project.root, item.root)) global = false;
    } else if (!item.adoptedRevision) return yield* unsafe();
    if (binding.contribution) global = false;
    fields.push([
      item.source,
      item.path,
      item.name,
      item.description,
      item.bindingDigest,
      binding.kind,
      binding.origin,
      binding.root,
      binding.ref,
      origin(binding.provenance),
      binding.contribution && [
        origin(binding.contribution.configSource),
        origin(binding.contribution.declaration),
      ],
      item.kind === "local"
        ? item.root
        : [item.snapshotId, item.adoptedRevision, item.treeIdentity?.objectId],
    ]);
  }
  if (global) {
    const uid = yield* checkHostDirectory(dirname(user), project?.root, "global");
    for (const file of files) {
      const stat = yield* Effect.tryPromise({ try: () => lstat(file), catch: unsafe });
      if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.mode & 0o022)
        return yield* unsafe();
    }
    return undefined;
  }
  if (!project) return yield* unsafe();
  return { ...project, digest: hash([project.key, ...fields]) };
});

/** Automatic disclosure only: manual reads never consult the grant store. Every defect can only tighten to description/unsafe. */
export const decideBody = Effect.fnUntraced(
  function* (
    candidate: BodyCandidate | { readonly disclose: "description" },
  ): Effect.fn.Return<
    BodyDecision,
    ConfigInvalid | ConfigSymlink | ReadFailed,
    State | WorkspaceEnv
  > {
    if (candidate.disclose === "description")
      return { disclose: "description", reason: "requested" };
    const input = structuredClone(candidate);
    const body = input.body;
    const proof = yield* evidence(input);
    if (!proof) return { disclose: "body", reason: "global", body };
    const grants = yield* readGrants((yield* State).root, proof.root);
    const actual = grants[proof.key];
    if (actual === proof.digest) return { disclose: "body", reason: "approved", body };
    return { disclose: "description", reason: actual ? "changed" : "unconfirmed" };
  },
  Effect.catchDefect((error) =>
    error instanceof Error && "code" in error ? Effect.fail(unsafe()) : Effect.die(error),
  ),
  Effect.catch(() => Effect.succeed<BodyDecision>({ disclose: "description", reason: "unsafe" })),
);

export interface BodyReview<E = never, R = never> {
  readonly project: string;
  readonly kind: BodyCandidate["kind"];
  readonly address: string;
  readonly body: string;
  /** Nothing to approve and nothing to write: confirm is a deliberate no-op. */
  readonly global?: true;
  /** Binding ids of the exact targets in the reviewed snapshot — callers must not re-evaluate the capture. */
  readonly sources: readonly string[];
  /** Re-runs the capture inside the mutation lock; only an item-by-item match writes the ledger. */
  readonly confirm: Effect.Effect<
    void,
    | E
    | ConfigInvalid
    | ConfigConflict
    | ConfigSymlink
    | ReadFailed
    | WriteFailed
    | LockLost
    | LockTimeout
    | TransactionConflict,
    State | WorkspaceEnv | R
  >;
}

/** Evidence is re-verified inside the write's mutation lock: the world can change in between, so only the second result authorizes. */
export const reviewBody = Effect.fnUntraced(function* <E, R>(
  capture: Effect.Effect<BodyCandidate, E, R>,
) {
  const input = structuredClone(yield* capture);
  const reviewed = yield* evidence(input);
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const target of input.kind === "skill" ? [input.target] : input.targets)
    if (!seen.has(target.binding.id)) {
      seen.add(target.binding.id);
      sources.push(target.binding.id);
    }
  if (!reviewed) {
    return Object.freeze({
      project: input.project.root,
      kind: input.kind,
      address: input.address,
      body: input.body,
      sources: Object.freeze(sources),
      global: true as const,
      confirm: Effect.void,
    });
  }
  const confirm = Effect.gen(function* () {
    const state = yield* State;
    yield* checkHostDirectory(state.root, reviewed.root, "grants");
    yield* state.withLock(
      Effect.gen(function* () {
        const current = yield* evidence(structuredClone(yield* capture));
        if (!current || current.key !== reviewed.key || current.digest !== reviewed.digest)
          return yield* new ConfigConflict({ message: "Disclosure changed after review" });
        yield* saveGrant(state.root, current.root, current.key, current.digest);
      }),
    );
  });
  const review: BodyReview<E, R> = Object.freeze({
    project: reviewed.root,
    kind: input.kind,
    address: input.address,
    body: input.body,
    sources: Object.freeze(sources),
    confirm,
  });
  return review;
});

/** The original target may already be gone; project and entry address are sufficient. */
export const revokeBody = Effect.fnUntraced(function* (entry: Entry) {
  const state = yield* State;
  const project = yield* projectIdentity(entry);
  if (!project) return yield* unsafe();
  yield* checkHostDirectory(state.root, project.root, "grants");
  return yield* state.withLock(
    Effect.gen(function* () {
      const existed = (yield* readGrants(state.root, project.root))[project.key] !== undefined;
      yield* saveGrant(state.root, project.root, project.key);
      return existed;
    }),
  );
});

/** A body is the exact content of this object alone — no member bodies, no recursion. */
export const captureBodyCandidateIn = Effect.fnUntraced(function* (
  workspace: Effect.Success<ReturnType<typeof readWorkspaceUnlocked>>,
  address: string,
) {
  const effective = workspace.view.effective;
  if (effective.status !== "complete")
    return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
  const capture = workspace.capture;
  const state = yield* State;
  const healthyTarget = (target: { readonly source: string; readonly path: string }) => {
    const item = capture.state.installed.find(
      (candidate) => candidate.source === target.source && candidate.path === target.path,
    );
    if (!item) return undefined;
    const binding = capture.sources.get(item.source);
    if (!binding || binding.bindingDigest !== item.bindingDigest) return undefined;
    return { item, binding } as const;
  };
  if (address.startsWith(":")) {
    const alias = address.slice(1);
    if (!alias || alias.includes(":"))
      return yield* new InvalidArgument({ message: "Invalid disclosure address" });
    const entry = effective.useEntries.skills.find((item) => item.alias === alias);
    if (!entry) return yield* new SkillNotFound({ message: `Entry is not exposed: ${address}` });
    if (entry.disclose !== "body")
      return yield* new InvalidArgument({ message: "Entry does not request body disclosure" });
    const target = healthyTarget(entry.target);
    if (!target)
      return yield* new ConfigInvalid({ message: "Cannot verify automatic disclosure evidence" });
    const requestedBy = entry.sources.disclose;
    if (!requestedBy)
      return yield* new ConfigInvalid({ message: "Cannot verify automatic disclosure evidence" });
    const body = yield* state.withInstalledRoot(entry.target, ({ root }) =>
      Effect.gen(function* () {
        const file = join(root, "SKILL.md");
        const stat = yield* Effect.tryPromise({ try: () => lstat(file), catch: unsafe });
        if (!stat.isFile() || stat.isSymbolicLink()) return yield* unsafe();
        if (stat.size > textLimit)
          return yield* new TextTooLarge({ message: "Text exceeds limit" });
        return yield* decodeStrictText(
          yield* Effect.tryPromise({ try: () => readFile(file), catch: unsafe }),
        ).pipe(Effect.mapError(() => unsafe()));
      }),
    );
    return {
      project: workspace.view.project,
      kind: "skill" as const,
      address,
      disclose: entry.disclose,
      requestedBy,
      declarations: entry.declared,
      body,
      target,
    } satisfies BodyCandidate;
  }
  if (address.includes(":"))
    return yield* new InvalidArgument({ message: "Invalid disclosure address" });
  const entry = effective.useEntries.collections.find((item) => item.id === address);
  if (!entry) return yield* new SkillNotFound({ message: `Entry is not exposed: ${address}` });
  if (entry.disclose !== "body")
    return yield* new InvalidArgument({ message: "Entry does not request body disclosure" });
  const collection = effective.collectionsView.find((item) => item.id === address);
  if (!collection) return yield* new SkillNotFound({ message: `Entry is not exposed: ${address}` });
  const requestedBy = entry.sources.disclose;
  if (!requestedBy)
    return yield* new ConfigInvalid({ message: "Cannot verify automatic disclosure evidence" });
  // The approved bytes must cover every member the collection exposes.
  const targets: Target[] = [];
  const lines: string[] = [];
  if (collection.instructions) lines.push(collection.instructions, "");
  lines.push("## Members", "");
  for (const member of collection.members) {
    const target = healthyTarget(member.address);
    if (!target)
      return yield* new ConfigInvalid({ message: "Cannot verify automatic disclosure evidence" });
    targets.push(target);
    lines.push(`- ${collection.id}:${member.name} — ${target.item.description}`);
  }
  if (collection.references.length) {
    lines.push("", "## References", "");
    for (const reference of collection.references)
      lines.push(
        `- ${reference.name} → ${reference.collection}${reference.description !== undefined ? ` — ${reference.description}` : ""}`,
      );
  }
  const body = `${lines.join("\n")}\n`;
  return {
    project: workspace.view.project,
    kind: "collection" as const,
    address,
    disclose: entry.disclose,
    requestedBy,
    declarations: entry.declared,
    body,
    collection,
    targets,
  } satisfies BodyCandidate;
});

export const captureBodyCandidate = Effect.fnUntraced(function* (address: string) {
  const workspace = yield* readWorkspaceUnlocked();
  return yield* captureBodyCandidateIn(workspace, address);
});
