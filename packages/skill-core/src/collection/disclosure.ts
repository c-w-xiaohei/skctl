import type {
  AgentConfigDocument,
  ConfigDeclarationOwner,
  discloseLevelSchema,
} from "../config/schema";
import type { useEntriesSchema } from "../workspace/domain.schema";
import { pointerSegment } from "../config/document";

/** Pure merge, no I/O: projection and diagnostics consume the same computation so they can never disagree. */

type DiscloseLevel = typeof discloseLevelSchema.Type;
type UseEntries = typeof useEntriesSchema.Type;

export type CollectionUseEntry = UseEntries["collections"][number];
export type SkillUseEntry = UseEntries["skills"][number];

export interface DisclosureScopeDocument {
  readonly level: ConfigDeclarationOwner["level"];
  readonly file: string;
  readonly use: ReadonlySet<string>;
  readonly collections: NonNullable<AgentConfigDocument["collections"]>;
  readonly skills: NonNullable<AgentConfigDocument["skills"]>;
}

/** One verdict per structured target, computed once by the caller. */
export type SkillResolution =
  | { readonly status: "healthy"; readonly description?: string }
  | { readonly status: "not-installed" }
  | { readonly status: "source-missing" }
  | { readonly status: "drifted" };

export interface SkillOrphan {
  readonly alias: string;
  readonly file: string;
  readonly pointer: string;
  readonly reason: "not-installed" | "source-missing" | "drifted";
}

export interface SkillConflict {
  readonly alias: string;
  readonly pointer: string;
  readonly winner: {
    readonly target: { readonly source: string; readonly path: string };
    readonly file: string;
  };
  readonly losers: readonly string[];
}

/** Collection Use declarations feed the entries; settings outside them are orphans. */
export interface CollectionUseDeclaration {
  readonly collection: string;
  readonly owner: ConfigDeclarationOwner;
}

/** Inner scopes win per field; settings participate only when the same scope declares the Collection in `use`. */
export function mergeCollectionUseEntries(
  documents: readonly DisclosureScopeDocument[],
  declarations: readonly CollectionUseDeclaration[],
  declarationDescriptions: ReadonlyMap<string, string>,
): CollectionUseEntry[] {
  const merged = new Map<
    string,
    {
      disclose?: DiscloseLevel;
      discloseSource?: ConfigDeclarationOwner;
      description?: string;
      descriptionSource?: ConfigDeclarationOwner;
      declared: ConfigDeclarationOwner[];
    }
  >();
  for (const declaration of declarations) {
    const entry = merged.get(declaration.collection) ?? { declared: [] };
    entry.declared.push(declaration.owner);
    merged.set(declaration.collection, entry);
  }
  for (const agent of documents) {
    for (const [id, settings] of Object.entries(agent.collections)) {
      if (!agent.use.has(id)) continue;
      const entry = merged.get(id);
      if (!entry) continue;
      if (settings.disclose !== undefined) {
        entry.disclose = settings.disclose;
        entry.discloseSource = {
          level: agent.level,
          file: agent.file,
          pointer: `/collections/${pointerSegment(id)}/disclose`,
        };
      }
      if (settings.description !== undefined) {
        entry.description = settings.description;
        entry.descriptionSource = {
          level: agent.level,
          file: agent.file,
          pointer: `/collections/${pointerSegment(id)}/description`,
        };
      }
    }
  }
  return [...merged.entries()]
    .map(([id, entry]) => ({
      id,
      disclose: entry.disclose ?? "description",
      ...(entry.description !== undefined
        ? { description: entry.description }
        : declarationDescriptions.has(id)
          ? { description: declarationDescriptions.get(id)! }
          : {}),
      declared: entry.declared,
      sources: {
        disclose: entry.discloseSource ?? null,
        description: entry.descriptionSource ?? null,
      },
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** Inner registrations participate only while they point at the same target. Unhealthy targets are orphans — never substituted by name guessing. */
export function resolveSkillUseEntries(
  documents: readonly DisclosureScopeDocument[],
  resolution: (target: { readonly source: string; readonly path: string }) => SkillResolution,
): {
  readonly entries: SkillUseEntry[];
  readonly orphans: SkillOrphan[];
  readonly conflicts: SkillConflict[];
} {
  const orphans: SkillOrphan[] = [];
  for (const agent of documents) {
    for (const [alias, settings] of Object.entries(agent.skills)) {
      const verdict = resolution({ source: settings.source, path: settings.path });
      if (verdict.status === "healthy") continue;
      orphans.push({
        alias,
        file: agent.file,
        pointer: `/skills/${pointerSegment(alias)}`,
        reason: verdict.status,
      });
    }
  }
  const winners = new Map<string, { source: string; path: string; file: string }>();
  const conflictLosers = new Map<string, string[]>();
  for (const agent of documents) {
    for (const [alias, settings] of Object.entries(agent.skills)) {
      const winner = winners.get(alias);
      if (!winner) {
        winners.set(alias, { source: settings.source, path: settings.path, file: agent.file });
        continue;
      }
      if (winner.source === settings.source && winner.path === settings.path) continue;
      const losers = conflictLosers.get(alias) ?? [];
      losers.push(agent.file);
      conflictLosers.set(alias, losers);
    }
  }
  const conflicts: SkillConflict[] = [...conflictLosers.entries()].map(([alias, losers]) => {
    const winner = winners.get(alias)!;
    return {
      alias,
      pointer: `/skills/${pointerSegment(alias)}`,
      winner: {
        target: { source: winner.source, path: winner.path },
        file: winner.file,
      },
      losers,
    };
  });
  interface MergedSkillEntry {
    target: { source: string; path: string };
    disclose?: DiscloseLevel;
    discloseSource?: ConfigDeclarationOwner;
    description?: string;
    descriptionSource?: ConfigDeclarationOwner;
    declared: ConfigDeclarationOwner[];
  }
  const merged = new Map<string, MergedSkillEntry>();
  for (const agent of documents) {
    for (const [alias, settings] of Object.entries(agent.skills)) {
      const registration = { source: settings.source, path: settings.path };
      const existing = merged.get(alias);
      if (existing) {
        const sameTarget =
          existing.target.source === registration.source &&
          existing.target.path === registration.path;
        if (!sameTarget) continue;
      }
      const entry =
        existing ??
        (() => {
          const created: MergedSkillEntry = {
            target: registration,
            declared: [] as ConfigDeclarationOwner[],
          };
          merged.set(alias, created);
          return created;
        })();
      entry.declared.push({
        level: agent.level,
        file: agent.file,
        pointer: `/skills/${pointerSegment(alias)}`,
      });
      if (settings.disclose !== undefined) {
        entry.disclose = settings.disclose;
        entry.discloseSource = {
          level: agent.level,
          file: agent.file,
          pointer: `/skills/${pointerSegment(alias)}/disclose`,
        };
      }
      if (settings.description !== undefined) {
        entry.description = settings.description;
        entry.descriptionSource = {
          level: agent.level,
          file: agent.file,
          pointer: `/skills/${pointerSegment(alias)}/description`,
        };
      }
    }
  }
  const entries = [...merged.entries()]
    .flatMap(([alias, entry]) => {
      const verdict = resolution(entry.target);
      if (verdict.status !== "healthy") return [];
      return [
        {
          alias,
          target: entry.target,
          disclose: entry.disclose ?? ("description" as const),
          ...(entry.description !== undefined
            ? { description: entry.description }
            : verdict.description
              ? { description: verdict.description }
              : {}),
          declared: entry.declared,
          sources: {
            disclose: entry.discloseSource ?? null,
            description: entry.descriptionSource ?? null,
          },
        },
      ];
    })
    .sort((left, right) => left.alias.localeCompare(right.alias));
  return { entries, orphans, conflicts };
}
