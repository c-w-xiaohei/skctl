import { Effect } from "effect";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { SkillNotFound } from "./errors";
import { validateSkillPaths } from "../source/service";
import { State } from "../storage/state";
import {
  assertDisclosureSettingsCoherent,
  migrateLegacyInstalled,
  readWorkspaceUnlocked,
} from "../workspace/capture";
import type { InstalledSelection, UninstallImpact } from "./domain.schema";
import type { WorkspaceView } from "../workspace/domain.schema";
import { uninstallRemovalConflictMessage } from "./context";

const impact = Effect.fnUntraced(function* (workspace: WorkspaceView, request: InstalledSelection) {
  if (workspace.effective.status !== "complete")
    return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
  yield* validateSkillPaths(request.paths);
  const selected = workspace.installedSkills.filter(
    (item) => item.address.source === request.source && request.paths.includes(item.address.path),
  );
  if (!request.paths.length || selected.length !== request.paths.length)
    return yield* new SkillNotFound({ message: "Installed Skill not found" });
  const directMemberships = selected.flatMap((item) =>
    item.collections.flatMap(({ paths }) =>
      paths.flatMap((path) => (path.kind === "direct" && path.owner ? [path.owner] : [])),
    ),
  );
  const standalone = workspace.effective.useEntries.skills.filter((entry) =>
    selected.some(
      (item) =>
        item.address.source === entry.target.source && item.address.path === entry.target.path,
    ),
  );
  const standaloneOwners = standalone.flatMap((entry) => entry.declared);
  return {
    kind: "uninstall",
    installed: selected.map((item) => item.address),
    directMemberships,
    disappearingSelectors: [
      ...selected.flatMap((item) =>
        item.collections
          .filter((collection) => item.selectors.includes(`${collection.id}:${collection.entry}`))
          .map((collection) => ({
            selector: `${collection.id}:${collection.entry}`,
            address: item.address,
            paths: collection.paths,
          })),
      ),
      // The member-origin union has no standalone kind, so paths stays empty by design.
      ...standalone.flatMap((entry) =>
        selected
          .filter(
            (item) =>
              item.address.source === entry.target.source &&
              item.address.path === entry.target.path,
          )
          .map((item) => ({
            selector: `:${entry.alias}`,
            address: item.address,
            paths: [],
          })),
      ),
    ],
    retainedSelectors: [],
    blockers: [
      ...directMemberships.map((owner) => ({ reason: "membership" as const, owner })),
      ...standaloneOwners.map((owner) => ({ reason: "use" as const, owner })),
    ],
    allowed: !directMemberships.length && !standaloneOwners.length,
  } satisfies UninstallImpact;
});

export const previewUninstall = Effect.fnUntraced(function* (request: InstalledSelection) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      yield* assertDisclosureSettingsCoherent(workspace.capture);
      return { value: yield* impact(workspace.view, request), diagnostics: workspace.diagnostics };
    }),
  );
});

export const uninstallSkills = Effect.fnUntraced(function* (request: InstalledSelection) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      yield* assertDisclosureSettingsCoherent(workspace.capture);
      const current = yield* impact(workspace.view, request);
      if (!current.allowed) {
        const standalone =
          workspace.view.effective.status === "complete"
            ? workspace.view.effective.useEntries.skills.filter((entry) =>
                current.installed.some(
                  (address) =>
                    address.source === entry.target.source && address.path === entry.target.path,
                ),
              )
            : [];
        return yield* new ConfigConflict({
          message: uninstallRemovalConflictMessage(
            standalone,
            current.directMemberships.length > 0,
          ),
        });
      }
      const contents = yield* state.read();
      const installed = yield* migrateLegacyInstalled(contents);
      yield* state.write(
        {
          installed: installed.filter(
            (item) => item.source !== request.source || !request.paths.includes(item.path),
          ),
          configs: contents.configs,
        },
        contents.generation,
      );
      return { value: undefined, diagnostics: workspace.diagnostics };
    }),
  );
});
