import type { SearchSkillsRequest } from "./domain.schema";
import type { BrowseCatalogRequest } from "./domain.schema";

import type { AgentBrowseProjection, AgentCatalogItem, CatalogSkill } from "./domain.schema";
import type { SkillMetadata } from "../content/text";
import type { CollectionView } from "../collection/domain.schema";

import { Effect } from "effect";
import { InvalidArgument } from "../errors";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { SkillNotFound } from "../installed/errors";
// OWNER: management batch — collection/graph.ts pure helpers stay synchronous.
import { reachableCollections, skillAddressKey } from "../collection/graph";
import { readWorkspace, readWorkspaceUnlocked } from "../workspace/capture";
import { sameReview } from "../config/identity";
import { captureBodyCandidateIn, decideBody } from "./body-grants";
import { State } from "../storage/state";
import type { EffectiveUseRow, EntryDisclosure } from "./domain.schema";

function skillsFor(
  collection: CollectionView,
  installed: ReadonlyMap<string, SkillMetadata>,
): CatalogSkill[] {
  const entries: CatalogSkill[] = [];
  for (const member of collection.members) {
    const skill = installed.get(skillAddressKey(member.address));
    if (!skill) continue;
    entries.push({
      selector: `${collection.id}:${member.name}`,
      name: skill.name,
      description: skill.description,
    });
  }
  return entries;
}

const healthyInstallations = (
  skills: Effect.Success<ReturnType<typeof readWorkspaceUnlocked>>["view"]["installedSkills"],
) => {
  const installed = new Map<string, { readonly name: string; readonly description: string }>();
  for (const skill of skills)
    if (skill.owner.health === "healthy" && !installed.has(skillAddressKey(skill.address)))
      installed.set(skillAddressKey(skill.address), skill);
  return installed;
};

// Pure projection over one capture: callers never recapture to reuse it.
const recordsFrom = (workspace: Effect.Success<ReturnType<typeof readWorkspaceUnlocked>>) => {
  const agent = workspace.view.effective.agent;
  const effective = workspace.view.effective;
  const rootCollections = effective.status === "complete" ? effective.use : [];
  const collections = new Map(
    effective.status === "complete"
      ? effective.collectionsView.map((collection) => [collection.id, collection] as const)
      : [],
  );
  const installed = healthyInstallations(workspace.view.installedSkills);
  const reachable = reachableCollections([...collections.values()], rootCollections);
  const standalone = new Map<
    string,
    {
      readonly alias: string;
      readonly name: string;
      readonly description: string;
    }
  >();
  if (effective.status === "complete")
    for (const entry of effective.useEntries.skills) {
      const metadata = installed.get(skillAddressKey(entry.target));
      standalone.set(entry.alias, {
        alias: entry.alias,
        name: metadata?.name ?? entry.alias,
        description: entry.description ?? metadata?.description ?? "",
      });
    }
  const collectionEntries = new Map<string, string>();
  if (effective.status === "complete")
    for (const entry of effective.useEntries.collections)
      if (entry.sources.description && entry.description !== undefined)
        collectionEntries.set(entry.id, entry.description);
  return {
    diagnostics: workspace.diagnostics,
    rootCollections,
    reachable,
    collections,
    installed,
    standalone,
    collectionEntries,
    unavailable:
      agent.status === "unavailable"
        ? (agent.reasons[0]?.message ?? "Catalog unavailable")
        : undefined,
  };
};

const records = Effect.gen(function* () {
  const workspace = yield* readWorkspace();
  return recordsFrom(workspace);
});

/** Decisions evaluate against the workspace the caller already holds — never concatenated across two snapshots. Failures degrade fail-closed to description/unsafe. */
const decideDisclosure = (
  workspace: Effect.Success<ReturnType<typeof readWorkspaceUnlocked>>,
  address: string,
) =>
  Effect.gen(function* () {
    const candidate = yield* captureBodyCandidateIn(workspace, address);
    return yield* decideBody(candidate);
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({ disclose: "description" as const, reason: "unsafe" as const }),
    ),
  );

/** Approved bodies travel, degraded verdicts carry their reason. */
const toEntryDisclosure = (decision: Effect.Success<ReturnType<typeof decideDisclosure>>) =>
  decision.disclose === "body"
    ? ({ requested: "body", effective: "body", body: decision.body } satisfies EntryDisclosure)
    : ({
        requested: "body",
        effective: "description",
        reason: decision.reason,
      } satisfies EntryDisclosure);

type UseEntries = Extract<
  Effect.Success<ReturnType<typeof readWorkspaceUnlocked>>["view"]["effective"],
  { status: "complete" }
>["useEntries"];

/** Key insertion order is part of the emitted JSON shape. */
const collectionRow = (
  entry: UseEntries["collections"][number],
  value: ReturnType<typeof recordsFrom>,
  decision?: Effect.Success<ReturnType<typeof decideDisclosure>>,
): EffectiveUseRow => {
  const description = value.collectionEntries.has(entry.id)
    ? value.collectionEntries.get(entry.id)!
    : value.collections.get(entry.id)?.description || undefined;
  return {
    address: entry.id,
    kind: "collection",
    requested: entry.disclose,
    effective: decision ? decision.disclose : "description",
    ...(decision?.disclose === "description" ? { reason: decision.reason } : {}),
    ...(description !== undefined ? { description } : {}),
    declared: entry.declared,
    sources: entry.sources,
  };
};

const skillRow = (
  entry: UseEntries["skills"][number],
  value: ReturnType<typeof recordsFrom>,
  decision?: Effect.Success<ReturnType<typeof decideDisclosure>>,
): EffectiveUseRow => ({
  address: `:${entry.alias}`,
  kind: "skill",
  requested: entry.disclose,
  effective: decision ? decision.disclose : "description",
  ...(decision?.disclose === "description" ? { reason: decision.reason } : {}),
  description: value.standalone.get(entry.alias)?.description ?? "",
  declared: entry.declared,
  sources: entry.sources,
});

/** Rows, body decisions and the sameReview fence all derive from one capture in one mutation-lock hold. */
export const listEffectiveUse = Effect.fnUntraced(function* () {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      const effective = workspace.view.effective;
      if (effective.status !== "complete")
        return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
      const value = recordsFrom(workspace);
      const rows: EffectiveUseRow[] = [];
      for (const entry of effective.useEntries.collections) {
        if (entry.disclose !== "body") {
          rows.push(collectionRow(entry, value));
          continue;
        }
        rows.push(collectionRow(entry, value, yield* decideDisclosure(workspace, entry.id)));
      }
      for (const entry of effective.useEntries.skills) {
        if (entry.disclose !== "body") {
          rows.push(skillRow(entry, value));
          continue;
        }
        rows.push(skillRow(entry, value, yield* decideDisclosure(workspace, `:${entry.alias}`)));
      }
      // The re-read never enters the projection.
      const rechecked = yield* readWorkspaceUnlocked();
      if (!sameReview(workspace.view, rechecked.view))
        return yield* new ConfigConflict({ message: "Workspace changed during capture" });
      return { value: { rows }, diagnostics: workspace.diagnostics };
    }),
  );
});

export const browseCatalog = Effect.fnUntraced(function* (request: BrowseCatalogRequest) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      // Entries, descriptions and approved bodies never come from mismatched snapshots.
      const workspace = yield* readWorkspaceUnlocked();
      const value = recordsFrom(workspace);
      if (value.unavailable)
        return {
          value: {
            status: "unavailable",
            reason: value.unavailable,
          } satisfies AgentBrowseProjection,
          diagnostics: value.diagnostics,
        };
      const requested = request.collection;
      if (requested && !value.reachable.has(requested))
        return yield* new SkillNotFound({ message: "Collection is not exposed" });
      if (!requested) {
        const effective = workspace.view.effective;
        const bodyCollections = new Set(
          effective.status === "complete"
            ? effective.useEntries.collections
                .filter((entry) => entry.disclose === "body")
                .map((entry) => entry.id)
            : [],
        );
        const bodySkills = new Set(
          effective.status === "complete"
            ? effective.useEntries.skills
                .filter((entry) => entry.disclose === "body")
                .map((entry) => entry.alias)
            : [],
        );
        const disclosures = new Map<string, EntryDisclosure>();
        for (const id of bodyCollections)
          disclosures.set(
            `collection:${id}`,
            toEntryDisclosure(yield* decideDisclosure(workspace, id)),
          );
        for (const alias of bodySkills)
          disclosures.set(
            `skill:${alias}`,
            toEntryDisclosure(yield* decideDisclosure(workspace, `:${alias}`)),
          );
        // The re-read never enters the projection.
        const rechecked = yield* readWorkspaceUnlocked();
        if (!sameReview(workspace.view, rechecked.view))
          return yield* new ConfigConflict({ message: "Workspace changed during capture" });
        return {
          value: {
            status: "available",
            scope: { kind: "root" },
            items: [
              ...value.rootCollections.map((id) => {
                const collection = value.collections.get(id);
                const disclosure = disclosures.get(`collection:${id}`);
                return {
                  kind: "collection" as const,
                  id,
                  name: id,
                  ...(value.collectionEntries.has(id)
                    ? { description: value.collectionEntries.get(id)! }
                    : collection?.description
                      ? { description: collection.description }
                      : {}),
                  ...(disclosure ? { disclosure } : {}),
                };
              }),
              ...[...value.standalone.values()].map((entry) => {
                const disclosure = disclosures.get(`skill:${entry.alias}`);
                return {
                  kind: "skill" as const,
                  selector: `:${entry.alias}`,
                  name: entry.name,
                  description: entry.description,
                  ...(disclosure ? { disclosure } : {}),
                };
              }),
            ],
          } satisfies AgentBrowseProjection,
          diagnostics: value.diagnostics,
        };
      }
      return yield* browseCollection(value, requested);
    }),
  );
});

const browseCollection = Effect.fnUntraced(function* (
  value: Effect.Success<typeof records>,
  requested: string,
) {
  const collection = value.collections.get(requested);
  if (!collection) return yield* new SkillNotFound({ message: "Collection is not exposed" });
  const items: AgentCatalogItem[] = skillsFor(collection, value.installed).map((skill) => ({
    kind: "skill",
    ...skill,
  }));
  items.push(
    ...collection.references.map(({ name, description, collection: target }) => ({
      kind: "collection" as const,
      id: target,
      name,
      ...(description !== undefined ? { description } : {}),
    })),
  );
  return {
    value: {
      status: "available",
      scope: {
        kind: "collection",
        id: requested,
        ...(collection.instructions !== undefined ? { instructions: collection.instructions } : {}),
      },
      items,
    } satisfies AgentBrowseProjection,
    diagnostics: value.diagnostics,
  };
});

export const searchSkills = Effect.fnUntraced(function* (request: SearchSkillsRequest) {
  if (!request.query.trim())
    return yield* new InvalidArgument({ message: "Invalid search request" });
  if (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 0))
    return yield* new InvalidArgument({ message: "Search limit must be a non-negative integer" });
  const value = yield* records;
  if (value.unavailable) return yield* new ConfigInvalid({ message: value.unavailable });
  const query = request.query.toLowerCase();
  if (request.collection && !value.reachable.has(request.collection))
    return yield* new SkillNotFound({ message: "Collection is not exposed" });
  // Dedupe is by selector, never by target.
  const entries: CatalogSkill[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const collection = value.collections.get(id);
    if (!collection) return;
    entries.push(...skillsFor(collection, value.installed));
    if (request.recursive)
      for (const reference of collection.references) visit(reference.collection);
  };
  for (const id of request.collection ? [request.collection] : value.rootCollections) visit(id);
  if (!request.collection)
    entries.push(
      ...[...value.standalone.values()].map((entry) => ({
        selector: `:${entry.alias}`,
        name: entry.name,
        description: entry.description,
      })),
    );
  const matched = entries.filter((item) =>
    `${item.selector} ${item.name} ${item.description}`.toLowerCase().includes(query),
  );
  const results = matched.slice(0, request.limit).map((item) => ({
    selector: item.selector,
    name: item.name,
    description: item.description,
  }));
  return {
    value: { results, truncated: results.length < matched.length },
    diagnostics: value.diagnostics,
  };
});
