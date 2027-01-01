import { dirname, join } from "node:path";
import { Effect } from "effect";
import type { ConfigLevel, ConfigSourceContributionRef } from "./schema";
import type { SourceBinding } from "../source/schema";
import type { SourceBindingView } from "../source/domain.schema";
import type { InternalSourceBinding } from "../source/identity";
import { bindingDigest, canonicalLocalOrigin, canonicalRemoteOrigin } from "../source/identity";
import { parseQualifiedName } from "../collection/names";
import type { CollectionReference } from "../collection/schema";
import { InvalidArgument, TextTooLarge } from "../errors";
import { bindingProblemPointer, document, pointerSegment, validateSourceRoot } from "./document";
import type { ReusableConfigDocument } from "./schema";
import type { StateContents } from "../storage/schema";
import { State } from "../storage/state";
import { ConfigInvalid, ConfigSymlink, InvalidUtf8 } from "./errors";

/**
 * Builds the canonical internal binding for one declaration. Pure computation;
 * validation failures stay in the typed error channel. The canonical origin
 * helpers are already Effects owned by the source batch and compose directly.
 */
export const sourceView: (
  id: string,
  value: SourceBinding,
  file: string,
  level: ConfigLevel,
  inherited?: { readonly origin: string; readonly ref: string; readonly root: string },
  contribution?: ConfigSourceContributionRef,
) => Effect.Effect<InternalSourceBinding, InvalidArgument | ConfigInvalid> = Effect.fnUntraced(
  function* (
    id,
    value,
    file,
    level,
    inherited?: { readonly origin: string; readonly ref: string; readonly root: string },
    contribution?: ConfigSourceContributionRef,
  ) {
    yield* parseQualifiedName(id);
    yield* validateSourceRoot(value.root);
    const githubOrigin =
      value.kind === "github"
        ? value.owner && value.repository
          ? `https://github.com/${value.owner}/${value.repository}`
          : value.origin?.match(/^[^/]+\/[^/]+$/u)
            ? `https://github.com/${value.origin}`
            : value.origin
        : undefined;
    const remoteValue = value.kind === "local" ? value.path : (githubOrigin ?? value.origin);
    const remoteRelative =
      inherited &&
      (value.kind === "local" || (!remoteValue?.includes("://") && !remoteValue?.startsWith("/")));
    const remoteParts = [inherited?.root, remoteValue, value.root]
      .filter(Boolean)
      .flatMap((part) => part!.split("/").filter((segment) => segment && segment !== "."));
    const inheritedRoot = remoteRelative ? remoteParts.join("/") : undefined;
    if (remoteParts.some((part) => part === ".."))
      return yield* new ConfigInvalid({
        message: "Remote Config Source escapes its repository",
      });
    const kind = remoteRelative ? "git" : value.kind;
    const origin = remoteRelative
      ? inherited.origin
      : value.kind === "local"
        ? yield* canonicalLocalOrigin(value.path ?? "", dirname(file))
        : yield* canonicalRemoteOrigin(githubOrigin ?? value.origin ?? "");
    const root = inheritedRoot ?? value.root;
    const ref =
      kind === "local"
        ? undefined
        : remoteRelative
          ? inherited.ref
          : value.kind === "local"
            ? undefined
            : value.ref;
    const view: SourceBindingView = {
      id,
      kind,
      origin,
      root,
      ...(kind === "local" ? {} : { ref }),
      selectors: [],
      provenance: contribution?.declaration ?? { level, file, pointer: `/sources/${id}` },
      ...(contribution ? { contribution } : {}),
    } as const;
    return {
      ...view,
      bindingDigest: bindingDigest({
        kind,
        origin,
        root,
        ...(kind === "local" ? { path: origin } : { ref }),
      }),
    };
  },
);

export const contributedSourceBindings: (
  configId: string,
  binding: SourceBinding,
  file: string,
  reusable: ReusableConfigDocument,
  level: ConfigLevel,
  commit?: string,
) => Effect.Effect<ReadonlyMap<string, InternalSourceBinding>, InvalidArgument | ConfigInvalid> =
  Effect.fnUntraced(function* (configId, binding, file, reusable, level, commit?: string) {
    const declarationFile =
      binding.kind === "local"
        ? join(
            yield* canonicalLocalOrigin(binding.path, dirname(file)),
            binding.root,
            "config.jsonc",
          )
        : file;
    const entries: [string, InternalSourceBinding][] = [];
    for (const [id, item] of Object.entries(reusable.sources ?? {})) {
      const inherited =
        binding.kind === "local"
          ? undefined
          : {
              origin: yield* canonicalRemoteOrigin(
                binding.kind === "github" && binding.owner && binding.repository
                  ? `https://github.com/${binding.owner}/${binding.repository}`
                  : binding.origin,
              ),
              ref: commit ?? binding.ref,
              root: binding.root,
            };
      const name = yield* parseQualifiedName(id);
      const source = yield* sourceView(
        `${configId}/${name}`,
        item,
        declarationFile,
        level,
        inherited,
      ).pipe(
        // Only declaration-invalid child bytes are rewrapped at the child file;
        // INVALID_ARGUMENT propagates exactly like the legacy rethrow.
        Effect.catchTag("CONFIG_INVALID", (error) =>
          Effect.fail(
            new ConfigInvalid({
              message: error.message,
              diagnostics: [
                {
                  code: error._tag,
                  severity: "warning",
                  message: error.message,
                  location: {
                    file: declarationFile,
                    pointer: bindingProblemPointer(item, `/sources/${pointerSegment(id)}`),
                  },
                },
              ],
            }),
          ),
        ),
      );
      entries.push([source.id, source]);
    }
    return new Map(entries);
  });

/**
 * Namespaces one contributed collection declaration. Ids were validated when
 * the reusable document was decoded, but the qualified-name check composes as
 * an Effect like the rest of the validation layer.
 */
export const contributedCollection: (
  configId: string,
  declaration: NonNullable<ReusableConfigDocument["collections"]>[string],
) => Effect.Effect<NonNullable<ReusableConfigDocument["collections"]>[string], InvalidArgument> =
  Effect.fnUntraced(function* (
    configId,
    declaration: NonNullable<ReusableConfigDocument["collections"]>[string],
  ) {
    const namespace = (id: string) =>
      parseQualifiedName(id).pipe(Effect.map((name) => `${configId}/${name}`));
    const members: Record<string, { source: string; path: string }> = {};
    for (const [name, address] of Object.entries(declaration.members ?? {}))
      members[name] = { source: yield* namespace(address.source), path: address.path };
    const links: string[] = [];
    for (const link of declaration.links ?? []) links.push(yield* namespace(link));
    const references: Record<string, CollectionReference> = {};
    for (const [name, reference] of Object.entries(declaration.references ?? {}))
      references[name] = { ...reference, collection: yield* namespace(reference.collection) };
    return {
      ...(declaration.description ? { description: declaration.description } : {}),
      ...(declaration.instructions !== undefined ? { instructions: declaration.instructions } : {}),
      ...(declaration.members ? { members } : {}),
      ...(declaration.links ? { links } : {}),
      ...(declaration.references ? { references } : {}),
    };
  });

export function publicSource(source: InternalSourceBinding): SourceBindingView {
  const { bindingDigest: _bindingDigest, ...view } = source;
  return view;
}

export function repository(source: Pick<SourceBindingView, "kind" | "origin"> | undefined) {
  if (!source || source.kind === "local") return undefined;
  try {
    const url = new URL(source.origin);
    if (url.hostname !== "github.com") return undefined;
    const path = url.pathname
      .replace(/^\//u, "")
      .replace(/\.git$/u, "")
      .split("/");
    return path.length === 2 && path.every(Boolean) ? `${path[0]!}/${path[1]!}` : undefined;
  } catch {
    return undefined;
  }
}

export function installedCollectionInputs(
  state: StateContents,
  sources: ReadonlyMap<string, InternalSourceBinding>,
) {
  return state.installed.map((item) => {
    const repositoryId = repository(sources.get(item.source));
    return {
      source: item.source,
      path: item.path,
      name: item.name,
      ...(repositoryId ? { repository: repositoryId } : {}),
    };
  });
}

/** Reads the adopted reusable Config bytes exactly once per capture. */
export const cachedConfig: (
  id: string,
  state: Pick<StateContents, "configs">,
) => Effect.Effect<
  ReusableConfigDocument,
  ConfigInvalid | ConfigSymlink | InvalidUtf8 | TextTooLarge,
  State
> = Effect.fnUntraced(function* (id, state) {
  const applied = state.configs[id];
  if (!applied)
    return yield* new ConfigInvalid({
      message: `Remote Config Source is not adopted: ${id}`,
    });
  const { root } = yield* State;
  return yield* document(join(root, "configs", applied.digest, "config.jsonc"), "reusable");
});
