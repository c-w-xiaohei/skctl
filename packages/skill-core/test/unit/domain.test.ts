import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";

// OWNER: source batch — source/identity.ts validators return lazy Effects;
// `bindingDigest` stays a synchronous pure function.
import {
  canonicalLocalOrigin,
  canonicalRemoteOrigin,
  bindingDigest,
  parseSkillAddress,
} from "../../src/source/identity";
// OWNER: management batch — collection/names.ts validators return lazy Effects.
import { parseNameSegment, parseSelector } from "../../src/collection/names";
import { parseResourcePath } from "../../src/content/path";
import { parseSkillMetadata } from "../../src/content/text";

/** Pure validators are total synchronous Effects: the unit boundary runs them directly. */
const value = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const failureTag = <A, E>(effect: Effect.Effect<A, E>): string | undefined => {
  const exit = Effect.runSyncExit(effect);
  return Exit.isFailure(exit)
    ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
        ?._tag
    : undefined;
};

describe("domain identity", () => {
  test("normalizes remote origins without changing provider paths", () => {
    expect(value(parseNameSegment("cafe\u0301"))).toBe("caf\u00e9");
    expect(value(parseSelector("team/lark:review"))).toEqual({
      source: "team/lark",
      skill: "review",
    });
    expect(value(canonicalRemoteOrigin("HTTPS://Example.TEST:443/A.git/"))).toBe(
      "https://example.test/A.git",
    );
    expect(failureTag(canonicalRemoteOrigin("https://user@example.test/a"))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(value(canonicalRemoteOrigin("HTTP://EXAMPLE.TEST:80/owner/repo.git/"))).toBe(
      "http://example.test/owner/repo.git",
    );
    expect(value(canonicalRemoteOrigin("https://EXAMPLE.TEST:444/Owner/Repo//"))).toBe(
      "https://example.test:444/Owner/Repo/",
    );
    for (const input of [
      "https://user:password@example.test/repo",
      "https://example.test/repo?ref=main",
      "https://example.test/repo#main",
      "ftp://example.test/repo",
      "not a url",
    ])
      expect(failureTag(canonicalRemoteOrigin(input))).toBe("INVALID_ARGUMENT");
  });

  test("keeps a missing local root as a lexical identity and binds immutably", () => {
    expect(value(canonicalLocalOrigin("missing/../skills", "/tmp/project"))).toBe(
      "/tmp/project/skills",
    );
    expect(
      bindingDigest({
        kind: "local",
        origin: "/tmp/project/skills",
        root: "",
        path: "/tmp/project/skills",
      }),
    ).not.toBe(
      bindingDigest({
        kind: "local",
        origin: "/tmp/project/skills",
        root: "other",
        path: "/tmp/project/skills",
      }),
    );
  });

  test("uses the longest registered source ID when parsing an address", () => {
    expect(value(parseSkillAddress("team/core/", ["team", "team/core"]))).toEqual({
      source: "team/core",
      path: "",
    });
    expect(value(parseSkillAddress("team/core/review", ["team", "team/core"]))).toEqual({
      source: "team/core",
      path: "review",
    });
    for (const address of [
      "team",
      "other/review",
      "team//review",
      "team/../review",
      "team/./review",
    ])
      expect(failureTag(parseSkillAddress(address, ["team", "team/core"]))).toBe(
        "INVALID_ARGUMENT",
      );
  });

  test("rejects aliases, invalid references, locators, and resource paths", () => {
    expect(failureTag(parseNameSegment("cafe\u0301", false))).toBe("INVALID_ARGUMENT");
    expect(failureTag(parseSelector("source:one:two"))).toBe("INVALID_ARGUMENT");
    expect(failureTag(parseResourcePath("../secret"))).toBe("INVALID_RESOURCE_PATH");
  });
});

test("Skill metadata accepts ordinary punctuation in YAML strings and ignores it in comments", () => {
  expect(
    value(
      parseSkillMetadata(`---
name: placement-exclusion-manager
description: 'Build a content-suitability & sensitive-topic block list.'
metadata: { note: "Use *literal* text, & labels and ! punctuation" }
# &not-an-anchor *not-an-alias !not-a-tag
---
# Placement Exclusion Manager
`),
    ),
  ).toEqual({
    name: "placement-exclusion-manager",
    description: "Build a content-suitability & sensitive-topic block list.",
  });
  expect(
    value(
      parseSkillMetadata(
        "---\nname: review\ndescription: |\n  *Review* evidence & flag ! unsupported claims.\n---\n",
      ),
    ),
  ).toEqual({ name: "review", description: "*Review* evidence & flag ! unsupported claims." });
});

test("Skill metadata still rejects actual YAML aliases, anchors, tags, duplicates and invalid required fields", () => {
  for (const header of [
    "name: review\ndescription: &shared Review\nmetadata: { repeat: *shared }",
    "name: review\ndescription: Review\nmetadata: { repeat: *missing }",
    "name: review\ndescription: Review\nmetadata: { nested: &unused [safe] }",
    "name: review\ndescription: !!str Review",
    "name: review\ndescription: Review\nmetadata: { nested: !custom safe }",
    "name: review\nname: duplicate\ndescription: Review",
    "name: review\ndescription: []",
    "name: review\ndescription: ' '",
  ])
    expect(failureTag(parseSkillMetadata(`---\n${header}\n---\n`))).toBe("CONFIG_INVALID");
});
