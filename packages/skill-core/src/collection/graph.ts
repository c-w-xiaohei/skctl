import { Effect } from "effect";
import type { SkillAddress } from "../source/schema";
import type { CollectionDeclaration, CollectionReference } from "./schema";
import { ConfigConflict } from "../config/errors";
import type { ConfigDeclarationOwner } from "../config/schema";
import type {
  installedIdentitySchema,
  resolvedMemberSchema,
  memberOriginPathSchema,
} from "./domain.schema";
import { ExposureConflict, ReferenceNotFound } from "./errors";

export type InstalledIdentity = Readonly<typeof installedIdentitySchema.Type>;

export interface CollectionContribution {
  readonly id: string;
  readonly declaration: CollectionDeclaration;
  readonly owner?: ConfigDeclarationOwner;
}
export interface ResolvedCollections {
  readonly members: ReadonlyMap<string, ReadonlyMap<string, SkillAddress>>;
  readonly origins: ReadonlyMap<string, ReadonlyMap<string, readonly MemberOriginPath[]>>;
  readonly references: ReadonlyMap<string, Readonly<Record<string, CollectionReference>>>;
  readonly missing: ReadonlySet<string>;
}
export type ResolvedMember = Readonly<typeof resolvedMemberSchema.Type>;
export type MemberOriginPath = Readonly<typeof memberOriginPathSchema.Type>;
export interface CollectionUse {
  readonly complete: boolean;
  readonly members: ResolvedCollections["members"];
  readonly reason?: string;
}

/** An opaque tuple key for internal maps; it is not Skill Address shorthand. */
export const skillAddressKey = (address: SkillAddress) =>
  JSON.stringify([address.source, address.path]);

export const sameSkillAddress = (left: SkillAddress, right: SkillAddress) =>
  left.source === right.source && left.path === right.path;

/**
 * Deterministic graph resolution. The computation is synchronous, so the
 * returned Effect is a pure value-level fact: construction runs nothing until
 * a caller yields it, and failure values carry the same codes and messages as
 * the legacy thrown `SkctlError`s. Cycle failures are `CONFIG_CONFLICT` with
 * the inline `resolution` shape on `ConfigConflict`; member conflicts are
 * `EXPOSURE_CONFLICT` with structured evidence. Errors without `resolution`
 * (duplicate declarations, missing reference targets) propagate untouched.
 */
export function resolveCollections(
  collections: readonly CollectionContribution[],
  installed: readonly InstalledIdentity[],
): Effect.Effect<ResolvedCollections, ConfigConflict | ExposureConflict | ReferenceNotFound> {
  return Effect.suspend(() => {
    const identityKeys = new Set(installed.map(skillAddressKey));
    const declared = new Map<string, CollectionContribution>();
    for (const contribution of [...collections].sort((left, right) =>
      left.id.localeCompare(right.id),
    )) {
      const current = declared.get(contribution.id);
      if (current)
        return Effect.fail(
          new ConfigConflict({
            message: `Collection is declared more than once: ${contribution.id}`,
          }),
        );
      declared.set(contribution.id, contribution);
    }
    const derived = new Map<string, Map<string, InstalledIdentity>>();
    for (const item of installed) {
      if (!item.repository) continue;
      const members = derived.get(item.repository) ?? new Map<string, InstalledIdentity>();
      const current = members.get(item.name);
      if (current && !sameSkillAddress(current, item))
        return Effect.fail(
          new ExposureConflict({ message: `Collection member conflict: ${item.name}` }),
        );
      members.set(item.name, item);
      derived.set(item.repository, members);
    }
    const result = new Map<string, ReadonlyMap<string, SkillAddress>>();
    const origins = new Map<string, ReadonlyMap<string, readonly MemberOriginPath[]>>();
    const missing = new Set<string>();
    const references = new Map<string, Readonly<Record<string, CollectionReference>>>();
    const visiting = new Set<string>();
    const route: string[] = [];
    const resolveOne = (
      id: string,
    ): Effect.Effect<
      ReadonlyMap<string, SkillAddress>,
      ConfigConflict | ExposureConflict | ReferenceNotFound
    > => {
      const cached = result.get(id);
      if (cached) return Effect.succeed(cached);
      const contribution = declared.get(id);
      const declaration = contribution?.declaration ?? {};
      if (!contribution && !derived.has(id))
        return Effect.fail(new ReferenceNotFound({ message: `Collection not found: ${id}` }));
      if (visiting.has(id)) {
        const cycle = [...route.slice(route.indexOf(id)), id];
        return Effect.fail(
          new ConfigConflict({
            message: `Collection Links must be acyclic: ${cycle.join(" -> ")}`,
            resolution: { kind: "cycle", collections: cycle },
          }),
        );
      }
      visiting.add(id);
      route.push(id);
      const members = new Map<string, SkillAddress>();
      const memberOrigins = new Map<string, MemberOriginPath[]>();
      const add = (name: string, address: SkillAddress, paths: readonly MemberOriginPath[]) => {
        const current = members.get(name);
        if (current && !sameSkillAddress(current, address))
          return Effect.fail(
            new ExposureConflict({
              message: `Collection member conflict: ${name}`,
              resolution: {
                kind: "conflict",
                name,
                existing: { address: current, paths: memberOrigins.get(name) ?? [] },
                proposed: { address, paths },
              },
            }),
          );
        members.set(name, address);
        const existing = memberOrigins.get(name) ?? [];
        for (const path of paths) {
          const fingerprint = JSON.stringify(path);
          if (!existing.some((candidate) => JSON.stringify(candidate) === fingerprint))
            existing.push(path);
        }
        memberOrigins.set(name, existing);
        return Effect.void;
      };
      return Effect.gen(function* () {
        for (const [name, address] of Object.entries(declaration.members ?? {}).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          if (!identityKeys.has(skillAddressKey(address))) missing.add(skillAddressKey(address));
          yield* add(name, address, [
            {
              kind: "direct",
              collection: id,
              entryName: name,
              ...(contribution?.owner
                ? {
                    owner: {
                      ...contribution.owner,
                      pointer: `${contribution.owner.pointer}/members/${name}`,
                    },
                  }
                : {}),
            },
          ]);
        }
        for (const { index, linked } of [...(declaration.links ?? [])]
          .map((linked, index) => ({ linked, index }))
          .sort(
            (left, right) => left.linked.localeCompare(right.linked) || left.index - right.index,
          )) {
          const linkedMembers = yield* resolveOne(linked);
          const linkedOrigins = origins.get(linked)!;
          for (const [name, address] of linkedMembers) {
            yield* add(
              name,
              address,
              (linkedOrigins.get(name) ?? []).map((origin) => ({
                kind: "via-link",
                links: [
                  {
                    collection: id,
                    linkedCollection: linked,
                    ...(contribution?.owner
                      ? {
                          owner: {
                            ...contribution.owner,
                            pointer: `${contribution.owner.pointer}/links/${index}`,
                          },
                        }
                      : {}),
                  },
                  ...(origin.kind === "via-link" ? origin.links : []),
                ],
              })),
            );
          }
        }
        for (const [name, item] of [...(derived.get(id) ?? [])].sort(([a], [b]) =>
          a.localeCompare(b),
        ))
          yield* add(name, { source: item.source, path: item.path }, [
            {
              kind: "repository-derived",
              repository: id,
              source: item.source,
              path: item.path,
            },
          ]);
        visiting.delete(id);
        route.pop();
        result.set(id, members);
        origins.set(id, memberOrigins);
        const declaredReferences = declaration.references ?? {};
        for (const reference of Object.values(declaredReferences))
          if (!declared.has(reference.collection) && !derived.has(reference.collection))
            return yield* new ReferenceNotFound({
              message: `Collection not found: ${reference.collection}`,
            });
        references.set(id, declaredReferences);
        return members;
      });
    };
    return Effect.gen(function* () {
      for (const id of new Set([...declared.keys(), ...derived.keys()])) yield* resolveOne(id);
      return { members: result, origins, references, missing };
    });
  });
}

export function resolveCollectionUse(
  resolved: ResolvedCollections,
  use: readonly string[],
): CollectionUse {
  const members = new Map<string, ReadonlyMap<string, SkillAddress>>();
  for (const id of use) {
    const collection = resolved.members.get(id);
    if (!collection)
      return { complete: false, members: new Map(), reason: "Collection Use is incomplete" };
    members.set(id, collection);
  }
  for (const collection of members.values())
    for (const address of collection.values())
      if (resolved.missing.has(skillAddressKey(address)))
        return { complete: false, members: new Map(), reason: "Collection Use is incomplete" };
  return { complete: true, members };
}
/** Reference reachability is distinct from Link membership composition. */
export function reachableCollections(
  collections: readonly {
    readonly id: string;
    readonly references: readonly { readonly collection: string }[];
  }[],
  roots: readonly string[],
): ReadonlySet<string> {
  const byId = new Map(collections.map((collection) => [collection.id, collection]));
  const reachable = new Set(roots);
  for (const id of reachable)
    for (const reference of byId.get(id)?.references ?? []) reachable.add(reference.collection);
  return reachable;
}
