import { resolve, join } from "node:path";
import { Effect, Schema } from "effect";
import { validateSkillPaths } from "../source/service";
import { State } from "../storage/state";
import {
  assertDisclosureSettingsCoherent,
  captureWorkspaceEvidence,
  migrateLegacyInstalled,
} from "../workspace/capture";
import { resolveEffectiveCollections } from "../collection/resolve";
import {
  edit,
  parseDocument,
  rejectDuplicates,
  validateAgentDocumentFinal,
  validateAgentDocumentText,
} from "../config/document";
import { identityLimitation, sameReview } from "../config/identity";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { configInputs } from "../config/inputs";
import { WorkspaceEnv } from "../runtime/environment";
import { SkillNotFound, RebindUnprovable } from "./errors";
import {
  reviewedRebindRequestSchema,
  type RebindImpact,
  type RebindRequest,
  type ReviewedRebindRequest,
} from "./domain.schema";

/** An incomplete configuration is a hard failure here rather than a baseline downgrade. */
const capture = Effect.fnUntraced(function* (request: RebindRequest) {
  const path = request.ownerPath ?? request.path;
  yield* validateSkillPaths([path]);
  const { workspace, evidence } = yield* captureWorkspaceEvidence();
  // Unreadable settings would be skipped by the repair, stranding their registrations.
  yield* assertDisclosureSettingsCoherent(workspace.capture);
  if (workspace.view.effective.status !== "complete")
    return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
  const captured = workspace.capture;
  const { documents, baseline, readSet, agentDocuments } = evidence;
  const installed = yield* migrateLegacyInstalled(captured.state);
  const item = installed.find(
    (item) => item.source === request.source && item.path === request.path,
  );
  if (!item) return yield* new SkillNotFound({ message: "Installed Skill not found" });
  const owner = captured.sources.get(request.owner),
    previous = captured.sources.get(request.source);
  const identity =
    item.identityEvidence?.status === "known"
      ? item.identityEvidence
      : previous?.bindingDigest === item.bindingDigest
        ? {
            canonicalOrigin: previous.origin,
            originRelativeSkillRoot: [previous.root, item.path].filter(Boolean).join("/"),
          }
        : undefined;
  const root = owner && [owner.root, path].filter(Boolean).join("/");
  let proof: RebindImpact["proof"] = "unprovable";
  if (identity && owner)
    proof =
      identity.canonicalOrigin === owner.origin &&
      identity.originRelativeSkillRoot === root &&
      (item.kind === "local") === (owner.kind === "local") &&
      (item.kind !== "local" || item.root === resolve(owner.origin, owner.root, path))
        ? "proven"
        : "distinct";
  const directMemberships: RebindImpact["directMemberships"][number][] = [];
  for (const collection of workspace.view.effective.collectionsView)
    for (const member of collection.members)
      if (member.address.source === request.source && member.address.path === request.path)
        for (const origin of member.paths)
          if (origin.kind === "direct" && origin.owner && origin.collection === collection.id)
            directMemberships.push({
              collection: collection.id,
              name: origin.entryName,
              owner: origin.owner,
              before: { source: request.source, path: request.path },
              after: { source: request.owner, path },
            });
  const blockers: RebindImpact["blockers"][number][] = directMemberships
    .filter((item) => item.owner.contribution)
    .map((item) => ({ reason: "immutable", owner: item.owner }));
  if (
    installed.some(
      (candidate) =>
        candidate !== item && candidate.source === request.owner && candidate.path === path,
    )
  )
    blockers.push({ reason: "collision" });
  return {
    workspace,
    captured,
    installed,
    item,
    owner,
    path,
    root,
    documents,
    readSet,
    agentDocuments,
    impact: {
      kind: "rebind" as const,
      scope: "captured-workspace" as const,
      limitation: identityLimitation,
      baseline,
      address: { source: request.source, path: request.path },
      owner: request.owner,
      ownerPath: path,
      proof,
      ...(identity
        ? {
            identity:
              item.kind === "local"
                ? {
                    kind: "local" as const,
                    canonicalOrigin: identity.canonicalOrigin,
                    originRelativeSkillRoot: identity.originRelativeSkillRoot,
                    localRoot: item.root,
                  }
                : {
                    kind: "remote" as const,
                    canonicalOrigin: identity.canonicalOrigin,
                    originRelativeSkillRoot: identity.originRelativeSkillRoot,
                  },
          }
        : {}),
      directMemberships,
      blockers,
      allowed: proof === "proven" && !blockers.length,
    },
  };
});

export const previewRebind = Effect.fnUntraced(function* (request: RebindRequest) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const value = yield* capture(request);
      return { value: value.impact, diagnostics: value.workspace.diagnostics };
    }),
  );
});

export const rebindSkill = Effect.fnUntraced(function* (request: ReviewedRebindRequest) {
  if (!Schema.is(reviewedRebindRequestSchema)(request))
    return yield* new InvalidArgument({ message: "Reviewed rebind impact is required" });
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const current = yield* capture(request);
      if (!sameReview(request.reviewedImpact, current.impact))
        return yield* new ConfigConflict({ message: "Rebind impact changed after review" });
      if (current.impact.proof === "unprovable")
        return yield* new RebindUnprovable({
          message: "Cannot prove the Installed Skill identity",
        });
      if (!current.impact.allowed)
        return yield* new ConfigConflict({
          message: "Rebind changes the Installed Skill identity",
        });
      const owner = current.owner!;
      if (
        current.installed.some(
          (item) => item !== current.item && item.source === owner.id && item.path === current.path,
        )
      )
        return yield* new ConfigConflict({ message: "Rebind destination is already installed" });
      const installed = current.installed.map((item) =>
        item === current.item
          ? {
              ...item,
              source: owner.id,
              path: current.path,
              bindingDigest: owner.bindingDigest,
              identityEvidence: {
                status: "known" as const,
                canonicalOrigin: owner.origin,
                originRelativeSkillRoot: current.root!,
              },
            }
          : item,
      );
      const targets = yield* Effect.all(
        current.documents.map((doc) =>
          Effect.gen(function* () {
            let next = doc.text;
            for (const membership of current.impact.directMemberships.filter(
              (item) => item.owner.file === doc.file,
            )) {
              next = edit(
                next,
                ["collections", membership.collection, "members", membership.name, "source"],
                request.owner,
              );
              next = edit(
                next,
                ["collections", membership.collection, "members", membership.name, "path"],
                current.path,
              );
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
      // Only the two address fields are edited — the alias key, disclose,
      // description and every unrelated entry stay byte for byte.
      const agentTargets: { target: string; bytes: string }[] = [];
      for (const agent of current.agentDocuments ?? []) {
        // The value is parsed from this document's own text, so surgery can
        // never be computed from a different read.
        const value = yield* validateAgentDocumentText(agent.text, agent.file);
        if (!value.skills) continue;
        const matches = Object.entries(value.skills).filter(
          ([, entry]) => entry.source === request.source && entry.path === request.path,
        );
        if (!matches.length) continue;
        yield* rejectDuplicates(agent.text, agent.file);
        let next = agent.text;
        for (const [alias] of matches) {
          next = edit(next, ["skills", alias, "source"], owner.id);
          next = edit(next, ["skills", alias, "path"], current.path);
        }
        yield* validateAgentDocumentFinal(next, agent.file);
        agentTargets.push({ target: agent.file, bytes: next });
      }
      const env = yield* WorkspaceEnv;
      yield* resolveEffectiveCollections({
        workspace: current.workspace.view,
        capture: current.captured,
        state: { installed, configs: current.captured.state.configs },
        inputs: configInputs(
          env,
          current.workspace.view.project.resolution === "global-only"
            ? undefined
            : current.workspace.view.project.root,
        ),
        override: targets.map(({ target, value }) => ({ file: target, value })),
      });
      const stateContents = {
        version: 4,
        generation: current.captured.state.generation + 1,
        installed,
        configs: current.captured.state.configs,
      };
      yield* state.publish(
        [
          ...targets.filter((item) => item.changed).map(({ target, bytes }) => ({ target, bytes })),
          ...agentTargets,
          { target: join(state.root, "state.json"), bytes: `${JSON.stringify(stateContents)}\n` },
        ],
        current.captured.state.generation,
        current.readSet,
      );
      return { value: undefined, diagnostics: current.workspace.diagnostics };
    }),
  );
});
