import { Schema } from "effect";

export class SkillNotFound extends Schema.TaggedError<SkillNotFound>()("SKILL_NOT_FOUND", {
  message: Schema.String,
}) {}

export class RebindUnprovable extends Schema.TaggedError<RebindUnprovable>()("REBIND_UNPROVABLE", {
  message: Schema.String,
}) {}
