import { Effect } from "effect";
import type {
  AddMemberRequest,
  AddReferenceRequest,
  AddToCollectionImpact,
  CollectionEditDecision,
  CollectionRemovalImpact,
  CollectionRequest,
  CollectionUseImpact,
  ImpactBlocker,
  ImportImpact,
  ImportMembersRequest,
  MemberEditRequest,
  MembershipAffected,
  MembershipBatchImpact,
  MembershipRemovalImpact,
  ReferenceImpact,
  RemoveMemberRequest,
  RemoveReferenceRequest,
  SetUseRequest,
} from "./domain.schema";
import { InvalidArgument } from "../errors";
import type { OperationResult } from "../shared";
import { configLevelSchema, type ConfigLevel } from "../config/schema";
import type { WorkspaceView } from "../workspace/domain.schema";
import { membershipBatchAffected, resolutionBlocker } from "./impact";
import {
  captureWorkspaceEvidence,
  readWorkspace,
  readWorkspaceUnlocked,
} from "../workspace/capture";
import { sameSkillAddress, skillAddressKey } from "./graph";
import { parseNameSegment, parseQualifiedName } from "./names";
import { State } from "../storage/state";
import { normalizeMemberEdit, editMembers, importMembers } from "./members";
import { document } from "../config/document";
import { assertDeclarationOwner } from "../config/write";
import { identityLimitation } from "../config/identity";
import { configInputs } from "../config/inputs";
import { WorkspaceEnv } from "../runtime/environment";

export { previewLinkChangeImpact as previewLinkChange } from "./impact";

function editDecision(
  workspace: WorkspaceView,
  level: ConfigLevel | undefined,
  collection: string,
): Exclude<CollectionEditDecision, { kind: "via-link" }> {
  const direct = workspace.configs
    .flatMap((item) => item.direct.collections)
    .filter((item) => item.id === collection && (!level || item.owner.level === level));
  if (direct.length === 1) return { kind: "direct", owner: direct[0]!.owner };
  if (
    level &&
    workspace.configs.some((item) => item.direct.collections.some((item) => item.id === collection))
  )
    return { kind: "missing" };
  if (workspace.effective.status !== "complete") return { kind: "missing" };
  const view = workspace.effective.collectionsView.find((item) => item.id === collection);
  if (!view) return { kind: "missing" };
  const contributed = view.declared.find((owner) => owner.contribution);
  if (contributed) return { kind: "contributed", owner: contributed };
  if (view.repository.derived)
    return { kind: "repository-derived", producers: view.repository.producers };
  return { kind: "missing" };
}

export const previewAddToCollection = Effect.fnUntraced(function* (
  request: Omit<AddMemberRequest, "level"> & { readonly level?: ConfigLevel },
) {
  yield* parseQualifiedName(request.collection);
  yield* parseNameSegment(request.name);
  const workspace = yield* readWorkspace();
  const view =
    workspace.view.effective.status === "complete"
      ? workspace.view.effective.collectionsView.find((item) => item.id === request.collection)
      : undefined;
  const decision = editDecision(workspace.view, request.level, request.collection);
  if (decision.kind === "direct")
    yield* assertDeclarationOwner(decision.owner, request.expectedOwner);
  const stableEntryName = request.name;
  const existing =
    view?.members
      .filter((member) => sameSkillAddress(member.address, request.address))
      .map(({ name, address, paths }) => ({ name, address, paths })) ?? [];
  const requestedConflict = view?.members.find(
    (member) =>
      member.name === stableEntryName && !sameSkillAddress(member.address, request.address),
  );
  const blockers: ImpactBlocker[] = requestedConflict
    ? [
        {
          reason: "conflict",
          name: requestedConflict.name,
          existing: { address: requestedConflict.address, paths: requestedConflict.paths },
          proposed: { address: request.address, paths: [] },
        },
      ]
    : [];
  const result: OperationResult<AddToCollectionImpact> = {
    value: {
      kind: "add-to-collection",
      collection: request.collection,
      address: request.address,
      decision,
      ...(decision.kind === "direct"
        ? {
            intent: {
              owner: decision.owner,
              stableEntryName,
              address: request.address,
            },
          }
        : decision.kind === "repository-derived"
          ? {
              createDirectContribution: {
                collection: request.collection,
                eligibleLevels: [...configLevelSchema.literals],
              },
            }
          : {}),
      existing,
      blockers,
      allowed: decision.kind === "direct" && !blockers.length,
    },
    diagnostics: workspace.diagnostics,
  };
  return result;
});

export const previewMembershipRemoval = Effect.fnUntraced(function* (
  request: Omit<RemoveMemberRequest, "level"> & { readonly level?: ConfigLevel },
) {
  yield* parseQualifiedName(request.collection);
  yield* parseNameSegment(request.name);
  const workspace = yield* readWorkspace();
  const member =
    workspace.view.effective.status === "complete"
      ? workspace.view.effective.collectionsView
          .find((item) => item.id === request.collection)
          ?.members.find((item) => item.name === request.name)
      : undefined;
  const direct = member?.paths.find(
    (path) =>
      path.kind === "direct" &&
      path.collection === request.collection &&
      (!request.level || path.owner?.level === request.level),
  );
  const producers = member?.paths.filter((path) => path.kind === "repository-derived") ?? [];
  const links = member?.paths.filter((path) => path.kind === "via-link") ?? [];
  let decision: CollectionEditDecision;
  if (direct?.kind === "direct" && direct.owner) {
    decision = {
      kind: direct.owner.contribution ? "contributed" : "direct",
      owner: direct.owner,
    };
  } else if (producers.length) {
    decision = {
      kind: "repository-derived",
      producers: producers.map(({ source, path }) => ({ source, path })),
    };
  } else if (links.length) {
    decision = { kind: "via-link", paths: links };
  } else {
    decision = editDecision(workspace.view, request.level, request.collection);
  }
  const affected = member
    ? [
        {
          selector: `${request.collection}:${member.name}`,
          address: member.address,
          paths: member.paths,
        },
      ]
    : [];
  const directPaths =
    member?.paths.filter(
      (path) => path.kind === "direct" && path.collection === request.collection,
    ) ?? [];
  const retainedPaths = member?.paths.filter((path) => !directPaths.includes(path)) ?? [];
  if (decision.kind === "direct") {
    const owner =
      request.expectedOwner?.pointer === `/collections/${request.collection}`
        ? { ...decision.owner, pointer: `/collections/${request.collection}` }
        : decision.owner;
    yield* assertDeclarationOwner(owner, request.expectedOwner);
  }
  const directAllowed =
    decision.kind === "direct" &&
    !!member &&
    (!request.expectedAddress || sameSkillAddress(member.address, request.expectedAddress));
  const result: OperationResult<MembershipRemovalImpact> = {
    value: {
      kind: "membership-removal",
      collection: request.collection,
      name: request.name,
      decision,
      affected,
      retained:
        directAllowed && member && retainedPaths.length
          ? [{ selector: `${request.collection}:${member.name}`, paths: retainedPaths }]
          : [],
      disappearing: directAllowed && member && !retainedPaths.length ? affected : [],
      linkActions:
        decision.kind === "via-link"
          ? decision.paths.map((path) => ({
              owner: path.kind === "via-link" ? path.links[0]?.owner : undefined,
              paths: [path],
            }))
          : [],
      allowed: directAllowed,
    },
    diagnostics: workspace.diagnostics,
  };
  return result;
});

export const previewMembershipBatch = Effect.fnUntraced(function* (request: MemberEditRequest) {
  const normalized = yield* normalizeMemberEdit(request);
  const { additions, removals } = normalized;
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      const decision = editDecision(workspace.view, request.level, request.collection);
      const blockers: ImpactBlocker[] = [];
      if (decision.kind === "contributed")
        blockers.push({ reason: "membership", owner: decision.owner });
      if (workspace.view.effective.status !== "complete") blockers.push({ reason: "incomplete" });
      let affected: readonly MembershipAffected[] = [];
      let effectful = false;
      if (decision.kind === "direct" && !blockers.length) {
        yield* assertDeclarationOwner(decision.owner, request.expectedOwner);
        const host = yield* document(decision.owner.file, decision.owner.level);
        const membership: ImpactBlocker = { reason: "membership", owner: decision.owner };
        const attempted = yield* Effect.gen(function* () {
          const { members, changed } = yield* editMembers(
            host.collections?.[request.collection]?.members ?? {},
            normalized,
          );
          effectful = changed;
          if (!changed) return [];
          const project = workspace.view.project;
          return yield* membershipBatchAffected({
            workspace: workspace.view,
            capture: workspace.capture,
            state: yield* state.read(),
            inputs: configInputs(
              yield* WorkspaceEnv,
              project.resolution === "global-only" ? undefined : project.root,
            ),
            proposed: {
              file: decision.owner.file,
              value: {
                ...host,
                collections: {
                  ...host.collections,
                  [request.collection]: { ...host.collections?.[request.collection], members },
                },
              },
            },
          });
        }).pipe(
          Effect.catchTags({
            INVALID_ARGUMENT: () => Effect.succeed(membership),
            CONFIG_CONFLICT: (error) => Effect.succeed(resolutionBlocker(error) ?? membership),
            EXPOSURE_CONFLICT: (error) => {
              const blocker = resolutionBlocker(error);
              return blocker ? Effect.succeed(blocker) : Effect.fail(error);
            },
          }),
        );
        if ("reason" in attempted) blockers.push(attempted);
        else affected = attempted;
      }
      const result: OperationResult<MembershipBatchImpact> = {
        value: {
          kind: "membership-batch",
          collection: request.collection,
          decision,
          additions,
          removals,
          affected,
          blockers,
          effectful,
          allowed: decision.kind === "direct" && !blockers.length,
        },
        diagnostics: workspace.diagnostics,
      };
      return result;
    }),
  );
});

export const previewImport = Effect.fnUntraced(function* (request: ImportMembersRequest) {
  yield* parseQualifiedName(request.from);
  yield* parseQualifiedName(request.into);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      const source =
        workspace.view.effective.status === "complete"
          ? workspace.view.effective.collectionsView.find((item) => item.id === request.from)
          : undefined;
      const target = workspace.view.configs
        .find((item) => item.level === request.level)
        ?.direct.collections.find((item) => item.id === request.into)?.owner;
      const targetMembers = target
        ? ((yield* document(target.file, target.level)).collections?.[request.into]?.members ?? {})
        : {};
      const delta = importMembers(
        targetMembers,
        (source?.members ?? []).map(({ name, address }) => ({ name, address })),
      );
      const { additions, skipped } = delta;
      const conflicts: ImpactBlocker[] = delta.conflicts.map((conflict) => ({
        reason: "conflict",
        name: conflict.name,
        existing: { address: conflict.existing, paths: [] },
        proposed: {
          address: conflict.proposed,
          paths: source?.members.find((member) => member.name === conflict.name)?.paths ?? [],
        },
      }));
      const result: OperationResult<ImportImpact> = {
        value: {
          kind: "collection-import",
          source: request.from,
          destination: request.into,
          ...(target ? { owner: target } : {}),
          additions,
          skipped,
          conflicts,
          allowed: !!source && !!target && !conflicts.length,
        },
        diagnostics: workspace.diagnostics,
      };
      return result;
    }),
  );
});

export const previewAddReference = Effect.fnUntraced(function* (request: AddReferenceRequest) {
  yield* parseQualifiedName(request.collection);
  yield* parseQualifiedName(request.target);
  yield* parseNameSegment(request.name);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      const decision = editDecision(workspace.view, request.level, request.collection);
      if (decision.kind === "direct")
        yield* assertDeclarationOwner(decision.owner, request.expectedOwner);
      const targetExists =
        workspace.view.effective.status === "complete" &&
        workspace.view.effective.collectionsView.some((item) => item.id === request.target);
      const host =
        decision.kind === "direct"
          ? yield* document(decision.owner.file, decision.owner.level)
          : undefined;
      const existing = host?.collections?.[request.collection]?.references?.[request.name];
      const result: OperationResult<ReferenceImpact> = {
        value: {
          kind: "reference",
          collection: request.collection,
          name: request.name,
          referencedCollection: request.target,
          description: request.description,
          ...(decision.kind === "direct" ? { owner: decision.owner } : {}),
          decision,
          allowed: decision.kind === "direct" && targetExists && !existing,
        },
        diagnostics: workspace.diagnostics,
      };
      return result;
    }),
  );
});

export const previewRemoveReference = Effect.fnUntraced(function* (
  request: RemoveReferenceRequest,
) {
  yield* parseQualifiedName(request.collection);
  yield* parseNameSegment(request.name);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      const decision = editDecision(workspace.view, request.level, request.collection);
      const host =
        decision.kind === "direct"
          ? yield* document(decision.owner.file, decision.owner.level)
          : undefined;
      if (decision.kind === "direct")
        yield* assertDeclarationOwner(decision.owner, request.expectedOwner);
      const existing = host?.collections?.[request.collection]?.references?.[request.name];
      const result: OperationResult<ReferenceImpact> = {
        value: {
          kind: "reference",
          collection: request.collection,
          name: request.name,
          referencedCollection: existing?.collection ?? request.expected?.collection ?? "",
          description: existing?.description ?? request.expected?.description ?? "",
          ...(decision.kind === "direct" ? { owner: decision.owner } : {}),
          decision,
          allowed:
            !!existing &&
            (!request.expected ||
              (request.expected.collection === existing.collection &&
                request.expected.description === existing.description)),
        },
        diagnostics: workspace.diagnostics,
      };
      return result;
    }),
  );
});

/** Named so commit and preview share one capture entry point. */
export const captureCollectionUse = Effect.fnUntraced(function* () {
  return yield* captureWorkspaceEvidence();
});

export const previewCollectionUse = Effect.fnUntraced(function* (request: SetUseRequest) {
  if (new Set(request.collections).size !== request.collections.length)
    return yield* new InvalidArgument({
      message: "Collection Use cannot contain duplicate Collection IDs",
    });
  const stateService = yield* State;
  return yield* stateService.withLock(
    Effect.gen(function* () {
      const { workspace, evidence } = yield* captureCollectionUse();
      const impact = yield* collectionUseImpact(request, workspace.view, evidence);
      return { value: impact, diagnostics: workspace.diagnostics };
    }),
  );
});

/** Pure impact computation over one captured workspace view. */
const collectionUseImpactOf = (
  request: SetUseRequest,
  view: WorkspaceView,
  evidence: { readonly baseline: string },
): CollectionUseImpact => {
  const workspace = { view } as const;
  const config = workspace.view.configs.find((item) => item.level === request.level)!;
  const owner = { level: request.level, file: config.file.file, pointer: "/use" } as const;
  const available =
    workspace.view.effective.status === "complete" ? workspace.view.effective.collectionsView : [];
  const selectors = (collections: readonly string[]) =>
    available
      .filter((collection) => collections.includes(collection.id))
      .flatMap((collection) =>
        collection.members.map((member) => ({
          selector: `${collection.id}:${member.name}`,
          address: member.address,
          paths: member.paths,
        })),
      );
  const oldCollections = config.direct.collectionUse.map((item) => item.collection);
  const installed = new Set(
    workspace.view.installedSkills.map((item) => skillAddressKey(item.address)),
  );
  const completeness = (collections: readonly string[]) => {
    const selected = selectors(collections);
    const missingCollections = collections.filter(
      (id) => !available.some((collection) => collection.id === id),
    );
    const missingInstalled = selected
      .filter((item) => !installed.has(skillAddressKey(item.address)))
      .map((item) => item.address);
    return {
      complete: !!collections.length && !missingCollections.length && !missingInstalled.length,
      missingCollections,
      missingInstalled,
      selected,
    };
  };
  const current = completeness(oldCollections);
  const proposed = completeness(request.collections);
  const affectedSelectors = proposed.selected;
  const oldSelectors = current.selected;
  const newlyExposed = proposed.selected.filter(
    (candidate) => !oldSelectors.some((item) => item.selector === candidate.selector),
  );
  const removedAtOwner = oldSelectors.filter(
    (candidate) => !proposed.selected.some((item) => item.selector === candidate.selector),
  );
  const retained = removedAtOwner.flatMap((candidate) => {
    const alternateOwners = workspace.view.configs.flatMap((item) =>
      item.level === request.level
        ? []
        : item.direct.collectionUse
            .filter((use) =>
              selectors([use.collection]).some((entry) =>
                sameSkillAddress(entry.address, candidate.address),
              ),
            )
            .map((use) => use.owner),
    );
    return alternateOwners.length ? [{ ...candidate, alternateOwners }] : [];
  });
  const alternateOwners = retained.flatMap((item) => item.alternateOwners);
  const blockers: ImpactBlocker[] =
    (proposed.complete || request.collections.length === 0) &&
    workspace.view.effective.status === "complete"
      ? []
      : [
          {
            reason: "incomplete",
            owner,
            ...(proposed.missingCollections.length
              ? { collections: proposed.missingCollections }
              : {}),
            ...(proposed.missingInstalled.length ? { installed: proposed.missingInstalled } : {}),
          },
        ];
  const impact: CollectionUseImpact = {
    kind: "collection-use",
    scope: "captured-workspace",
    limitation: identityLimitation,
    baseline: evidence.baseline,
    owner,
    oldCollections,
    newCollections: [...request.collections],
    affectedSelectors,
    newlyExposed,
    removedAtOwner,
    retained,
    alternateOwners,
    currentComplete: current.complete,
    proposedComplete: proposed.complete,
    blockers,
    allowed: !blockers.length,
  };
  return impact;
};

/** Shared by preview and commit; synchronous — the Effect wrapper only defers it to execution time. */
export const collectionUseImpact = (
  request: SetUseRequest,
  view: WorkspaceView,
  evidence: { readonly baseline: string },
) => Effect.sync(() => collectionUseImpactOf(request, view, evidence));

export const previewCollectionRemoval = Effect.fnUntraced(function* (request: CollectionRequest) {
  yield* parseQualifiedName(request.collection);
  const workspace = yield* readWorkspace();
  const direct = workspace.view.configs
    .find((item) => item.level === request.level)
    ?.direct.collections.find((item) => item.id === request.collection);
  if (direct) yield* assertDeclarationOwner(direct.owner, request.expectedOwner);
  const blockers: ImpactBlocker[] = [
    ...workspace.view.configs.flatMap((config) =>
      config.direct.collectionUse
        .filter((use) => use.collection === request.collection)
        .map((use) => ({ reason: "use" as const, owner: use.owner })),
    ),
    ...(workspace.view.effective.status === "complete" ? [] : [{ reason: "incomplete" as const }]),
  ];
  if (workspace.view.effective.status === "complete")
    for (const collection of workspace.view.effective.collectionsView)
      blockers.push(
        ...collection.references
          .filter((reference) => reference.collection === request.collection)
          .map((reference) => ({ reason: "reference" as const, owner: reference.owner })),
        ...collection.links
          .filter((link) => link.collection === request.collection)
          .map((link) => ({ reason: "link" as const, owner: link.owner })),
      );
  const view =
    workspace.view.effective.status === "complete"
      ? workspace.view.effective.collectionsView.find((item) => item.id === request.collection)
      : undefined;
  if (direct && view)
    blockers.push(
      ...view.links
        .filter(
          (link) => link.owner.level === request.level && link.owner.file === direct.owner.file,
        )
        .map((link) => ({ reason: "link" as const, owner: link.owner })),
    );
  const directPath = (path: NonNullable<typeof view>["members"][number]["paths"][number]) =>
    path.kind === "direct" &&
    path.owner?.level === request.level &&
    path.owner.file === direct?.owner.file;
  const selector = (member: NonNullable<typeof view>["members"][number]) => ({
    selector: `${request.collection}:${member.name}`,
    address: member.address,
    paths: member.paths,
  });
  const disappearingSelectors =
    direct && view
      ? view.members
          .filter((member) => !member.paths.some((path) => !directPath(path)))
          .map(selector)
      : [];
  const retainedSelectors =
    direct && view
      ? view.members
          .filter((member) => member.paths.some((path) => !directPath(path)))
          .map(selector)
      : [];
  const result: OperationResult<CollectionRemovalImpact> = {
    value: {
      kind: "collection-removal",
      owner: direct?.owner,
      decision: editDecision(workspace.view, request.level, request.collection),
      repository: view?.repository ?? { derived: false, producers: [] },
      disappearingSelectors,
      retainedSelectors,
      blockers,
      allowed: !!direct && !blockers.length,
    },
    diagnostics: workspace.diagnostics,
  };
  return result;
});
