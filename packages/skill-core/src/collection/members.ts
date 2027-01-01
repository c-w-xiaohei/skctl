import { Effect } from "effect";
import { InvalidArgument } from "../errors";
import { ConfigConflict } from "../config/errors";
import type { MemberEditRequest } from "./domain.schema";
import { sameSkillAddress } from "./graph";
import { type SkillAddress } from "../source/schema";
import { parseNameSegment, parseQualifiedName } from "./names";

export const normalizeMemberEdit = Effect.fnUntraced(function* (request: MemberEditRequest) {
  yield* parseQualifiedName(request.collection);
  const additions = yield* Effect.all(
    request.additions.map((entry) =>
      Effect.map(parseNameSegment(entry.name), (name) => ({ ...entry, name })),
    ),
  );
  const removals = yield* Effect.all(
    request.removals.map((entry) =>
      Effect.map(parseNameSegment(entry.name), (name) => ({ ...entry, name })),
    ),
  );
  const names = new Set<string>();
  for (const entry of [...additions, ...removals]) {
    if (names.has(entry.name))
      return yield* new InvalidArgument({
        message: "Membership batch cannot contain duplicate entry names",
      });
    names.add(entry.name);
  }
  return { ...request, additions, removals };
});

/** Both preview and publication edit the direct declaration, never a provenance projection. */
export const editMembers = Effect.fnUntraced(function* (
  current: Readonly<Record<string, SkillAddress>>,
  request: Effect.Success<ReturnType<typeof normalizeMemberEdit>>,
) {
  for (const entry of request.removals) {
    const address = current[entry.name];
    if (!address)
      return yield* new InvalidArgument({
        message: `Membership "${entry.name}" is not directly declared in Collection "${request.collection}"`,
      });
    if (!sameSkillAddress(address, entry.expectedAddress))
      return yield* new ConfigConflict({ message: "Membership changed after preview" });
  }
  for (const entry of request.additions) {
    const address = current[entry.name];
    if (address && !sameSkillAddress(address, entry.address))
      return yield* new ConfigConflict({ message: "Membership entry name is already in use" });
  }
  const members = { ...current };
  for (const entry of request.removals) delete members[entry.name];
  for (const entry of request.additions) members[entry.name] = entry.address;
  const changed =
    Object.keys(current).length !== Object.keys(members).length ||
    Object.entries(current).some(
      ([name, address]) => !members[name] || !sameSkillAddress(address, members[name]),
    );
  return { members, changed };
});

export function importMembers(
  current: Readonly<Record<string, SkillAddress>>,
  source: MemberEditRequest["additions"],
) {
  const additions: { name: string; address: SkillAddress }[] = [];
  const skipped: { name: string; address: SkillAddress }[] = [];
  const conflicts: { name: string; existing: SkillAddress; proposed: SkillAddress }[] = [];
  for (const member of source) {
    const existing = current[member.name];
    if (!existing) additions.push(member);
    else if (sameSkillAddress(existing, member.address)) skipped.push(member);
    else conflicts.push({ name: member.name, existing, proposed: member.address });
  }
  return { additions, skipped, conflicts };
}
