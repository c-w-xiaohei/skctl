import { Effect } from "effect";
import type { ConfigLevel } from "../config/schema";
import { ReferenceNotFound } from "./errors";
import { reachableCollections, skillAddressKey } from "./graph";
import { readWorkspace } from "../workspace/capture";

export const inspectCollection = Effect.fnUntraced(function* (request: {
  readonly collection: string;
  readonly level?: ConfigLevel;
}) {
  const workspace = yield* readWorkspace();
  const effective = workspace.view.effective;
  if (effective.status !== "complete")
    return yield* new ReferenceNotFound({
      message: `Collection not found: ${request.collection}`,
    });
  const view = effective.collectionsView.find((item) => item.id === request.collection);
  if (!view)
    return yield* new ReferenceNotFound({
      message: `Collection not found: ${request.collection}`,
    });
  const reachable = reachableCollections(effective.collectionsView, effective.use);
  const installed = new Set(
    workspace.view.installedSkills
      .filter((skill) => skill.owner.health === "healthy")
      .map((skill) => skillAddressKey(skill.address)),
  );
  const healthy = view.members.filter((member) => installed.has(skillAddressKey(member.address)));
  const declared = request.level
    ? view.declared.filter((owner) => owner.level === request.level)
    : view.declared;
  const references = request.level
    ? view.references.filter((reference) => reference.owner.level === request.level)
    : view.references;
  const links = request.level
    ? view.links.filter((link) => link.owner.level === request.level)
    : view.links;
  const useRoot = effective.use.includes(view.id);
  return {
    value: {
      id: view.id,
      ...(declared.length && view.description !== undefined
        ? { description: view.description }
        : {}),
      ...(declared.length && view.instructions !== undefined
        ? { instructions: view.instructions }
        : {}),
      declared,
      members: view.members,
      references,
      links,
      catalogPreview: {
        skills: healthy.length,
        linkedSkills: healthy.filter(
          (member) =>
            !member.paths.some((path) => path.kind === "direct") &&
            member.paths.some((path) => path.kind === "via-link"),
        ).length,
        collections: references.length,
      },
      disclosure: {
        available: effective.agent.status === "available",
        useRoot,
        referenceReachable: reachable.has(view.id) && !useRoot,
      },
    },
    diagnostics: workspace.diagnostics,
  };
});
