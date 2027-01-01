import { findNodeAtLocation, parseTree } from "jsonc-parser";
import { Effect, Schema } from "effect";
import {
  edit,
  parseDocument,
  pointerSegment,
  rejectDuplicates,
  validateAgentDocumentFinal,
  validateAgentDocumentText,
} from "../config/document";
import { identityLimitation, sameReview } from "../config/identity";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { State } from "../storage/state";
import { assertDisclosureSettingsCoherent, captureWorkspaceEvidence } from "../workspace/capture";
import {
  reviewedCollectionRenameRequestSchema,
  type CollectionRenameImpact,
  type CollectionRenameRequest,
  type ReviewedCollectionRenameRequest,
} from "./domain.schema";
import { parseQualifiedName } from "./names";
import { resolveEffectiveCollections } from "./resolve";
import { configInputs } from "../config/inputs";
import { WorkspaceEnv } from "../runtime/environment";

const capture = Effect.fnUntraced(function* (request: CollectionRenameRequest) {
  yield* parseQualifiedName(request.collection);
  yield* parseQualifiedName(request.target);
  const { workspace, evidence } = yield* captureWorkspaceEvidence();
  // Unreadable settings would be skipped by the edit, stranding registrations under the old name.
  yield* assertDisclosureSettingsCoherent(workspace.capture);
  const state = workspace.capture.state;
  const effective = workspace.view.effective;
  const { documents, baseline, readSet, agentDocuments } = evidence;
  const old =
    effective.status === "complete"
      ? effective.collectionsView.find((item) => item.id === request.collection)
      : undefined;
  const declarations = old?.declared ?? [];
  const references: CollectionRenameImpact["references"][number][] = [];
  for (const config of workspace.view.configs)
    for (const use of config.direct.collectionUse)
      if (use.collection === request.collection) references.push({ kind: "use", owner: use.owner });
  if (effective.status === "complete")
    for (const item of effective.collectionsView) {
      for (const ref of item.references)
        if (ref.collection === request.collection)
          references.push({ kind: "reference", owner: ref.owner });
      for (const link of item.links)
        if (link.collection === request.collection)
          references.push({ kind: "link", owner: link.owner });
    }
  const blockers: CollectionRenameImpact["blockers"][number][] = [];
  if (
    effective.status !== "complete" ||
    workspace.capture.resolved.missing.size > 0 ||
    (effective.use.length > 0 && effective.agent.status !== "available")
  )
    blockers.push({ reason: "incomplete" });
  else {
    if (!old || !declarations.length) blockers.push({ reason: "missing" });
    if (effective.collectionsView.some((item) => item.id === request.target))
      blockers.push({ reason: "collision" });
    // Own keys only — `in` would count prototype members like "constructor".
    for (const agent of workspace.capture.agents)
      if (agent.value.collections && Object.hasOwn(agent.value.collections, request.target))
        blockers.push({
          reason: "collision",
          owner: {
            level: agent.level,
            file: agent.file,
            pointer: `/collections/${pointerSegment(request.target)}`,
          },
        });
    if (old?.repository.derived) blockers.push({ reason: "repository-derived" });
    for (const owner of declarations)
      if (owner.contribution) blockers.push({ reason: "immutable", owner });
    for (const reference of references)
      if (reference.owner.contribution)
        blockers.push({ reason: "immutable", owner: reference.owner });
  }
  const addresses = old
    ? [
        { before: request.collection, after: request.target },
        ...old.members.map((member) => ({
          before: `${request.collection}:${member.name}`,
          after: `${request.target}:${member.name}`,
        })),
      ]
    : [];
  const impact: CollectionRenameImpact = {
    kind: "collection-rename",
    collection: request.collection,
    target: request.target,
    scope: "captured-workspace",
    limitation: identityLimitation,
    baseline,
    declarations,
    references,
    addresses,
    blockers,
    allowed: !blockers.length,
  };
  return { workspace, state, documents, readSet, agentDocuments, impact };
});

export const previewCollectionRename = Effect.fnUntraced(function* (
  request: CollectionRenameRequest,
) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const current = yield* capture(request);
      return { value: current.impact, diagnostics: current.workspace.diagnostics };
    }),
  );
});

export const renameCollection = Effect.fnUntraced(function* (
  request: ReviewedCollectionRenameRequest,
) {
  if (!Schema.is(reviewedCollectionRenameRequestSchema)(request))
    return yield* new InvalidArgument({ message: "Reviewed rename impact is required" });
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const current = yield* capture(request);
      if (!sameReview(request.reviewedImpact, current.impact))
        return yield* new ConfigConflict({ message: "Rename impact changed after review" });
      if (!current.impact.allowed)
        return yield* new ConfigConflict({ message: "Collection rename is blocked" });
      const targets = yield* Effect.all(
        current.documents.map((doc) =>
          Effect.gen(function* () {
            let next = doc.text;
            for (const [id, declaration] of Object.entries(doc.value.collections ?? {})) {
              for (const [index, link] of (declaration.links ?? []).entries())
                if (link === request.collection)
                  next = edit(next, ["collections", id, "links", index], request.target);
              for (const [name, reference] of Object.entries(declaration.references ?? {}))
                if (reference.collection === request.collection)
                  next = edit(
                    next,
                    ["collections", id, "references", name, "collection"],
                    request.target,
                  );
            }
            for (const [index, id] of (doc.value.use ?? []).entries())
              if (id === request.collection) next = edit(next, ["use", index], request.target);
            if (doc.value.collections?.[request.collection]) {
              const node = findNodeAtLocation(parseTree(next)!, [
                "collections",
                request.collection,
              ]);
              const key = node?.parent?.children?.[0];
              if (!key)
                return yield* new ConfigInvalid({
                  message: "Collection declaration key unavailable",
                });
              next =
                next.slice(0, key.offset) +
                JSON.stringify(request.target) +
                next.slice(key.offset + key.length);
            }
            return {
              target: doc.file,
              bytes: next,
              value: yield* parseDocument(next, doc.file, doc.level),
              changed: next !== doc.text,
            };
          }),
        ),
      );
      // Settings registrations move in the same transaction; unrelated bytes stay byte for byte.
      const agentTargets: { target: string; bytes: string }[] = [];
      for (const agent of current.agentDocuments ?? []) {
        // The value is parsed from this document's own text, so surgery can never be computed from a different read.
        const value = yield* validateAgentDocumentText(agent.text, agent.file);
        if (!value.collections || !Object.hasOwn(value.collections, request.collection)) continue;
        yield* rejectDuplicates(agent.text, agent.file);
        const node = findNodeAtLocation(parseTree(agent.text)!, [
          "collections",
          request.collection,
        ]);
        const key = node?.parent?.children?.[0];
        if (!key)
          return yield* new ConfigInvalid({
            message: "Collection settings key unavailable",
          });
        const next =
          agent.text.slice(0, key.offset) +
          JSON.stringify(request.target) +
          agent.text.slice(key.offset + key.length);
        // Final-text validation before the bytes can reach the transaction.
        yield* validateAgentDocumentFinal(next, agent.file);
        agentTargets.push({ target: agent.file, bytes: next });
      }
      const env = yield* WorkspaceEnv;
      yield* resolveEffectiveCollections({
        workspace: current.workspace.view,
        capture: current.workspace.capture,
        state: current.state,
        inputs: configInputs(
          env,
          current.workspace.view.project.resolution === "global-only"
            ? undefined
            : current.workspace.view.project.root,
        ),
        override: targets.map(({ target, value }) => ({ file: target, value })),
      });
      yield* state.publish(
        [
          ...targets.filter((item) => item.changed).map(({ target, bytes }) => ({ target, bytes })),
          ...agentTargets,
        ],
        undefined,
        current.readSet,
      );
      return { value: current.impact, diagnostics: current.workspace.diagnostics };
    }),
  );
});
