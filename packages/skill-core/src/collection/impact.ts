import { Effect } from "effect";
import { assertDeclarationOwner } from "../config/write";
import type {
  ImpactBlocker,
  LinkChangeImpact,
  MembershipAffected,
  SetLinkRequest,
} from "./domain.schema";
import type { OperationResult } from "../shared";
import type { WorkspaceView } from "../workspace/domain.schema";
import type { WorkspaceCapture } from "../workspace/capture";
import type { StateContents } from "../storage/schema";
import type { ConfigDocument } from "../config/schema";
import { type ConfigConflict, ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { sameSkillAddress } from "./graph";
import type { ExposureConflict } from "./errors";
import { parseQualifiedName } from "./names";
import { State } from "../storage/state";
import { WorkspaceEnv } from "../runtime/environment";
import { document } from "../config/document";
import { configFile, configInputs, type ConfigInput } from "../config/inputs";
import { readWorkspaceUnlocked } from "../workspace/capture";
import { resolveEffectiveCollections } from "./resolve";

/** Only structured graph failures describe a cycle or competing member paths. */
export function resolutionBlocker(
  error: ConfigConflict | ExposureConflict,
): ImpactBlocker | undefined {
  const resolution = error.resolution;
  if (!resolution) return undefined;
  return resolution.kind === "cycle"
    ? { reason: "cycle", collections: resolution.collections }
    : {
        reason: "conflict",
        name: resolution.name,
        existing: resolution.existing,
        proposed: resolution.proposed,
      };
}

export const membershipBatchAffected = Effect.fnUntraced(function* (input: {
  readonly workspace: WorkspaceView;
  readonly capture: WorkspaceCapture;
  readonly state: StateContents;
  readonly inputs: readonly ConfigInput[];
  readonly proposed: { readonly file: string; readonly value: ConfigDocument };
}) {
  const { proposed, ...base } = input;
  const current = yield* resolveEffectiveCollections(base);
  const next = yield* resolveEffectiveCollections({ ...base, override: proposed });
  const affected: MembershipAffected[] = [];
  const collections = new Set([...current.members.keys(), ...next.members.keys()]);
  for (const collection of [...collections].sort()) {
    const names = new Set([
      ...(current.members.get(collection)?.keys() ?? []),
      ...(next.members.get(collection)?.keys() ?? []),
    ]);
    for (const name of [...names].sort()) {
      const before = current.members.get(collection)?.get(name);
      const after = next.members.get(collection)?.get(name);
      const beforePaths = current.origins.get(collection)?.get(name) ?? [];
      const afterPaths = next.origins.get(collection)?.get(name) ?? [];
      const address = after ?? before;
      if (!address) continue;
      if (
        before &&
        after &&
        sameSkillAddress(before, after) &&
        JSON.stringify(beforePaths) === JSON.stringify(afterPaths)
      )
        continue;
      affected.push({
        selector: `${collection}:${name}`,
        address,
        paths: after ? afterPaths : beforePaths,
      });
    }
  }
  return affected;
});

export function sameMembershipAffected(
  left: readonly MembershipAffected[],
  right: readonly MembershipAffected[],
): boolean {
  const canonical = (value: unknown): string =>
    Array.isArray(value)
      ? `[${value.map(canonical).sort().join(",")}]`
      : value && typeof value === "object"
        ? `{${Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
            .join(",")}}`
        : JSON.stringify(value);
  return canonical(left) === canonical(right);
}

export const changedLinks = Effect.fnUntraced(function* (
  current: readonly string[],
  target: string,
  linked: boolean,
) {
  yield* parseQualifiedName(target);
  const existing = current.indexOf(target);
  if ((linked && existing >= 0) || (!linked && existing < 0))
    return yield* new InvalidArgument({
      message: linked ? "Link already exists" : "Link not found",
    });
  const links = [...current];
  if (linked) links.push(target);
  else links.splice(existing, 1);
  return links;
});

export const previewLinkChangeImpact = Effect.fnUntraced(function* (request: SetLinkRequest) {
  yield* parseQualifiedName(request.collection);
  yield* parseQualifiedName(request.target);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      if (workspace.view.effective.status !== "complete")
        return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
      const env = yield* WorkspaceEnv;
      const file = configFile(env, request.level, workspace.view.project.root);
      const host = yield* document(file, request.level);
      const declaration = host.collections?.[request.collection];
      const blocked = (
        blocker: ImpactBlocker,
        owner?: LinkChangeImpact["owner"],
      ): OperationResult<LinkChangeImpact> => ({
        value: {
          kind: "link-change",
          collection: request.collection,
          target: request.target,
          ...(owner ? { owner } : {}),
          linked: request.linked,
          members: [],
          disappearingSelectors: [],
          retainedSelectors: [],
          blockers: [blocker],
          allowed: false,
        },
        diagnostics: workspace.diagnostics,
      });
      if (!declaration) {
        const view = workspace.view.effective.collectionsView.find(
          (item) => item.id === request.collection,
        );
        return blocked({
          reason: "link",
          owner: view?.declared.find((owner) => owner.contribution),
        });
      }
      const collectionOwner = {
        level: request.level,
        file,
        pointer: `/collections/${request.collection}`,
      };
      yield* assertDeclarationOwner(collectionOwner, request.expectedOwner);
      const existingIndex = (declaration.links ?? []).indexOf(request.target);
      const owner = {
        ...collectionOwner,
        pointer: `${collectionOwner.pointer}/links/${
          request.linked
            ? (declaration.links ?? []).filter((link) => link !== request.target).length
            : existingIndex
        }`,
      };
      if ((request.linked && existingIndex >= 0) || (!request.linked && existingIndex < 0))
        return blocked({ reason: "link", owner }, owner);
      const contents = yield* state.read();
      const inputs = configInputs(
        env,
        workspace.view.project.resolution === "global-only"
          ? undefined
          : workspace.view.project.root,
      );
      const base = {
        workspace: workspace.view,
        capture: workspace.capture,
        state: contents,
        inputs,
      };
      const current = yield* resolveEffectiveCollections(base);
      const links = yield* changedLinks(declaration.links ?? [], request.target, request.linked);
      const proposed = yield* resolveEffectiveCollections({
        ...base,
        override: {
          file,
          value: {
            ...host,
            collections: { ...host.collections, [request.collection]: { ...declaration, links } },
          },
        },
      }).pipe(
        Effect.catchTag(["CONFIG_CONFLICT", "EXPOSURE_CONFLICT"], (error) => {
          const blocker = resolutionBlocker(error);
          return blocker ? Effect.succeed(blocker) : Effect.fail(error);
        }),
      );
      if ("reason" in proposed) return blocked(proposed, owner);
      const proposedMembers = proposed.members.get(request.collection);
      const members = [...(proposedMembers ?? [])].map(([name, address]) => ({
        name,
        address,
        paths: proposed.origins.get(request.collection)?.get(name) ?? [],
      }));
      const disappearingSelectors: MembershipAffected[] = [];
      const retainedSelectors: MembershipAffected[] = [];
      if (!request.linked) {
        for (const [name, address] of current.members.get(request.collection) ?? []) {
          const retained = proposedMembers?.has(name);
          const origins = retained ? proposed.origins : current.origins;
          const selectors = retained ? retainedSelectors : disappearingSelectors;
          selectors.push({
            selector: `${request.collection}:${name}`,
            address,
            paths: origins.get(request.collection)?.get(name) ?? [],
          });
        }
      }
      const result: OperationResult<LinkChangeImpact> = {
        value: {
          kind: "link-change",
          collection: request.collection,
          target: request.target,
          owner,
          linked: request.linked,
          members,
          disappearingSelectors,
          retainedSelectors,
          blockers: [],
          allowed: true,
        },
        diagnostics: workspace.diagnostics,
      };
      return result;
    }),
  );
});
