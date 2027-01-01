/**
 * Body disclosure grants: repository content can never authorize itself, and
 * an approval holds only for the exact entry, content and project the user
 * confirmed.
 */

import { expect, spyOn, test } from "bun:test";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import {
  decideBody,
  reviewBody,
  revokeBody,
  type BodyCandidate,
} from "../../src/catalog/body-grants";
import type { ConfigDeclarationOwner } from "../../src/config/schema";
import { WorkspaceEnv } from "../../src/runtime/environment";
import { bindingDigest } from "../../src/source/identity";
import { State, StateCoordinator } from "../../src/storage/state";

const fixture = Effect.fnUntraced(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "skctl-grants-"))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
  );
  const project = { root: join(root, "project"), resolution: "explicit" } as const;
  const state = join(root, "state");
  const ledger = join(state, "body-grants.json");
  const config = join(root, "user", "config.jsonc");
  const global = join(root, "user", "agent.jsonc");
  const settings = join(project.root, "skctl.agent.jsonc");
  const local = join(project.root, "skctl.agent.local.jsonc");
  yield* Effect.promise(async () => {
    await mkdir(project.root, { mode: 0o700 });
    await mkdir(join(root, "user"), { mode: 0o700 });
    for (const path of [config, global, settings, local])
      await writeFile(path, "{}\n", { mode: 0o600 });
  });
  const owner = (file: string, pointer = "/skills/review"): ConfigDeclarationOwner => ({
    level: file === local ? "local" : file === settings ? "project" : "global",
    file,
    pointer,
  });
  const source = {
    kind: "git",
    origin: "https://example.test/owner/skills",
    root: "",
    ref: "main",
  } as const;
  const binding = {
    ...source,
    id: "team",
    selectors: [],
    provenance: owner(config, "/sources/team"),
    bindingDigest: bindingDigest(source),
  };
  const item = {
    kind: "remote",
    source: "team",
    path: "skills/review",
    name: "review",
    description: "Review changes",
    bindingDigest: binding.bindingDigest,
    adoptedRevision: "b".repeat(40),
    snapshotId: "a".repeat(64),
    identityEvidence: {
      status: "known",
      canonicalOrigin: source.origin,
      originRelativeSkillRoot: "skills/review",
    },
  } as const;
  const skill = {
    project,
    kind: "skill",
    address: ":review",
    disclose: "body",
    requestedBy: owner(settings),
    declarations: [owner(settings)],
    body: "Review exactly these changes.\n",
    target: { item, binding },
  } as const satisfies BodyCandidate;
  const layer = (directory = state) =>
    Layer.merge(
      Layer.succeed(State, new StateCoordinator(directory)),
      Layer.succeed(WorkspaceEnv, { cwd: project.root, userConfigPath: config }),
    );
  return { root, project, state, ledger, settings, local, global, config, owner, skill, layer };
});

const run = (
  body: (
    f: Effect.Success<ReturnType<typeof fixture>>,
  ) => Effect.Effect<void, unknown, State | WorkspaceEnv>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* Effect.provide(body(f), f.layer());
      }),
    ),
  );

test("repository declarations cannot grant themselves access or write private state", () =>
  run(({ project, state, skill, local, owner }) =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        writeFile(join(project.root, "body-grants.json"), '{"approved":true}'),
      );
      for (const requestedBy of [skill.requestedBy, owner(local)]) {
        const input = { ...skill, requestedBy };
        const preview = yield* reviewBody(Effect.succeed(input));
        expect(preview.body).toBe(skill.body);
        const decision = yield* decideBody(input);
        expect(decision).toEqual({ disclose: "description", reason: "unconfirmed" });
        expect(input.body).toBe(skill.body);
      }
      expect(yield* Effect.promise(() => lstat(state).catch(() => undefined))).toBeUndefined();
    }),
  ));

test("a byte-identical grant copied into the repository is never authoritative", () =>
  run(({ skill, ledger, project, layer }) =>
    Effect.gen(function* () {
      const preview = yield* reviewBody(Effect.succeed(skill));
      yield* preview.confirm;
      const untrusted = join(project.root, ".private");
      yield* Effect.promise(async () => {
        await mkdir(untrusted, { mode: 0o700 });
        await rename(ledger, join(untrusted, "body-grants.json"));
      });
      expect((yield* decideBody(skill)).disclose).toBe("description");
      const forged = yield* Effect.provide(decideBody(skill), layer(untrusted));
      expect(forged).toEqual({ disclose: "description", reason: "unsafe" });
      expect(yield* Effect.promise(() => lstat(ledger).catch(() => undefined))).toBeUndefined();
    }),
  ));

test("global disclosure requires an entirely user-controlled declaration and target", () =>
  run(({ skill, owner, global, config, local, settings }) =>
    Effect.gen(function* () {
      const direct = { ...skill, requestedBy: owner(global), declarations: [owner(global)] };
      expect(yield* decideBody(direct)).toEqual({
        disclose: "body",
        reason: "global",
        body: skill.body,
      });
      const { item, binding } = skill.target;
      const contribution = { configSource: owner(config), declaration: owner(settings) };
      for (const input of [
        { ...direct, declarations: [owner(global), owner(local)] },
        { ...direct, requestedBy: { ...owner(global), file: settings } },
        { ...direct, target: { item, binding: { ...binding, provenance: owner(settings) } } },
        { ...direct, target: { item, binding: { ...binding, contribution } } },
      ])
        expect((yield* decideBody(input)).disclose).toBe("description");
      expect((yield* decideBody({ ...direct, disclose: "description" })).disclose).toBe(
        "description",
      );
      yield* Effect.promise(async () => {
        await rm(global);
        await symlink(settings, global);
      });
      expect((yield* decideBody(direct)).disclose).toBe("description");
    }),
  ));

test("confirmation recaptures the displayed entry and refuses drift without publishing", () =>
  run(({ skill, ledger }) =>
    Effect.gen(function* () {
      const marker = join(skill.project.root, "SKILL.md");
      yield* Effect.promise(() => writeFile(marker, skill.body));
      const capture = Effect.promise(async () => ({
        ...skill,
        body: await readFile(marker, "utf8"),
      }));
      const preview = yield* reviewBody(capture);
      expect(preview.body).toBe(skill.body);
      yield* Effect.promise(() => writeFile(marker, "replaced after preview"));
      const exit = yield* Effect.exit(preview.confirm);
      if (Exit.isSuccess(exit)) throw new Error("Expected stale review rejection");
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("CONFIG_CONFLICT");
      expect(yield* Effect.promise(() => lstat(ledger).catch(() => undefined))).toBeUndefined();
      expect((yield* decideBody(yield* capture)).disclose).toBe("description");
      expect(yield* Effect.promise(() => readFile(marker, "utf8"))).toBe("replaced after preview");
    }),
  ));

test("approval binds the project directory, exact entry, content, owner, binding and version", () =>
  run(({ skill, root, project, ledger, local, owner }) =>
    Effect.gen(function* () {
      const preview = yield* reviewBody(Effect.succeed(skill));
      yield* preview.confirm;
      expect(yield* decideBody(skill)).toEqual({
        disclose: "body",
        reason: "approved",
        body: preview.body,
      });
      const saved = yield* Effect.promise(() => readFile(ledger, "utf8"));
      expect(saved).not.toContain(skill.body.trim());
      expect(saved).not.toContain(project.root);
      expect((yield* Effect.promise(() => lstat(ledger))).mode & 0o077).toBe(0);
      const { binding, item } = skill.target;
      const nextBinding = {
        ...binding,
        ref: "next",
        bindingDigest: bindingDigest({ ...binding, ref: "next" }),
      };
      for (const input of [
        { ...skill, address: ":other" },
        { ...skill, body: skill.body.trimEnd() },
        { ...skill, requestedBy: owner(local) },
        { ...skill, declarations: [owner(local)] },
        { ...skill, target: { binding, item: { ...item, adoptedRevision: "c".repeat(40) } } },
        { ...skill, target: { binding, item: { ...item, snapshotId: "d".repeat(64) } } },
        {
          ...skill,
          target: {
            binding: nextBinding,
            item: { ...item, bindingDigest: nextBinding.bindingDigest },
          },
        },
        { ...skill, target: { binding, item: { ...item, source: "wrong" } } },
        { ...skill, target: { binding, item: { ...item, path: "other" } } },
      ])
        expect((yield* decideBody(input)).disclose).toBe("description");
      const other = join(root, "other-project");
      yield* Effect.promise(() => mkdir(other));
      expect((yield* decideBody({ ...skill, project: { ...project, root: other } })).disclose).toBe(
        "description",
      );
      yield* Effect.promise(async () => {
        await rename(project.root, join(root, "moved"));
        await mkdir(project.root);
      });
      expect((yield* decideBody(skill)).disclose).toBe("description");
      expect(yield* Effect.promise(() => readFile(ledger, "utf8"))).toBe(saved);
    }),
  ));

test("collection approval covers instructions, membership, links and reference provenance", () =>
  run(({ skill, owner, global, config, settings }) =>
    Effect.gen(function* () {
      const declaration = owner(config, "/collections/team");
      const collection = {
        id: "team",
        instructions: "Run the checks",
        declared: [declaration],
        repository: { derived: false, producers: [] },
        members: [
          {
            name: "guide",
            address: { source: "team", path: "skills/review" },
            paths: [
              {
                kind: "direct" as const,
                collection: "team",
                entryName: "guide",
                owner: declaration,
              },
            ],
          },
        ],
        links: [{ collection: "shared", owner: owner(settings) }],
        references: [
          { name: "more", description: "Read more", collection: "docs", owner: declaration },
        ],
      };
      const input = {
        project: skill.project,
        kind: "collection",
        address: "team",
        disclose: "body",
        requestedBy: owner(global, "/collections/team"),
        declarations: [declaration],
        body: "Run the checks\nguide: Review changes\nmore: Read more",
        collection,
        targets: [skill.target],
      } as const satisfies BodyCandidate;
      expect((yield* decideBody(input)).disclose).toBe("description");
      yield* (yield* reviewBody(Effect.succeed(input))).confirm;
      expect((yield* decideBody(input)).disclose).toBe("body");
      for (const changed of [
        { ...collection, instructions: "Other checks" },
        { ...collection, links: [{ collection: "other", owner: owner(settings) }] },
        { ...collection, references: [] },
        {
          ...collection,
          references: collection.references.map((ref) => ({ ...ref, owner: owner(settings) })),
        },
        {
          ...collection,
          members: collection.members.map((member) => ({ ...member, name: "renamed" })),
        },
      ])
        expect((yield* decideBody({ ...input, collection: changed })).disclose).toBe("description");
      expect((yield* decideBody({ ...input, targets: [] })).disclose).toBe("description");
    }),
  ));

test("a global declaration cannot silently expand a local root inside the project", () =>
  run(({ skill, owner, global, project }) =>
    Effect.gen(function* () {
      const localRoot = join(project.root, "skills", "review");
      yield* Effect.promise(() => mkdir(localRoot, { recursive: true }));
      const binding = {
        ...skill.target.binding,
        kind: "local" as const,
        origin: project.root,
        ref: undefined,
        bindingDigest: bindingDigest({
          kind: "local",
          root: "",
          origin: project.root,
          path: project.root,
        }),
      };
      const item = {
        kind: "local" as const,
        source: binding.id,
        path: "skills/review",
        name: "review",
        description: "Review changes",
        root: localRoot,
        bindingDigest: binding.bindingDigest,
        identityEvidence: { ...skill.target.item.identityEvidence, canonicalOrigin: project.root },
      };
      const input = {
        ...skill,
        requestedBy: owner(global),
        declarations: [owner(global)],
        target: { item, binding },
      };
      expect((yield* decideBody(input)).disclose).toBe("description");
      yield* (yield* reviewBody(Effect.succeed(input))).confirm;
      expect((yield* decideBody(input)).disclose).toBe("body");
      yield* Effect.promise(async () => {
        await rename(localRoot, `${localRoot}-old`);
        await symlink(`${localRoot}-old`, localRoot);
      });
      expect((yield* decideBody(input)).disclose).toBe("description");
    }),
  ));

test("concurrent grants retain both entries and revocation removes only its own entry", () =>
  run(({ skill }) =>
    Effect.gen(function* () {
      const second = { ...skill, address: ":other" };
      const a = yield* reviewBody(Effect.succeed(skill));
      const b = yield* reviewBody(Effect.succeed(second));
      yield* Effect.all([a.confirm, b.confirm], { concurrency: 2 });
      expect((yield* decideBody(skill)).disclose).toBe("body");
      expect((yield* decideBody(second)).disclose).toBe("body");
      yield* revokeBody(skill);
      expect((yield* decideBody(skill)).disclose).toBe("description");
      expect((yield* decideBody(second)).disclose).toBe("body");
    }),
  ));

test("a repository-controlled or linked state directory cannot authorize disclosure", () =>
  run(({ root, state, skill, layer }) =>
    Effect.gen(function* () {
      const linked = join(root, "alias");
      yield* Effect.promise(() => symlink(state, linked));
      for (const path of [join(skill.project.root, "state"), linked]) {
        const review = yield* reviewBody(Effect.succeed(skill));
        const denied = yield* Effect.exit(Effect.provide(review.confirm, layer(path)));
        expect(Exit.isFailure(denied)).toBe(true);
        expect((yield* Effect.provide(decideBody(skill), layer(path))).disclose).toBe(
          "description",
        );
      }
      expect(yield* Effect.promise(() => lstat(state).catch(() => undefined))).toBeUndefined();
    }),
  ));

test("invalid, public, hard-linked or symlinked evidence fails closed without repair", () =>
  run(({ root, state, ledger, skill }) =>
    Effect.gen(function* () {
      const preview = yield* reviewBody(Effect.succeed(skill));
      yield* preview.confirm;
      const copy = join(root, "copy");
      yield* Effect.promise(() => chmod(state, 0o755));
      expect((yield* decideBody(skill)).disclose).toBe("description");
      yield* Effect.promise(() => chmod(state, 0o700));
      yield* Effect.promise(() => chmod(ledger, 0o644));
      expect((yield* decideBody(skill)).disclose).toBe("description");
      yield* Effect.promise(() => chmod(ledger, 0o600));
      yield* Effect.promise(() => link(ledger, copy));
      expect((yield* decideBody(skill)).disclose).toBe("description");
      yield* Effect.promise(async () => {
        await rm(ledger);
        await symlink(copy, ledger);
      });
      expect((yield* decideBody(skill)).disclose).toBe("description");
      expect(Exit.isFailure(yield* Effect.exit(preview.confirm))).toBe(true);
      yield* Effect.promise(async () => {
        await rm(ledger);
        await writeFile(ledger, "{broken", { mode: 0o600 });
      });
      expect((yield* decideBody(skill)).disclose).toBe("description");
      expect(Exit.isFailure(yield* Effect.exit(preview.confirm))).toBe(true);
      expect(yield* Effect.promise(() => readFile(ledger, "utf8"))).toBe("{broken");
    }),
  ));

test("the review's display provenance comes from the same captured snapshot", () =>
  run(({ skill }) =>
    Effect.gen(function* () {
      // Display race regression lock: everything the caller needs to
      // render the preview must come from the one capture snapshot
      // reviewBody reviewed. If the caller had to run capture again to
      // obtain the provenance (or any other display field), the world
      // could change between the two runs — what the user confirmed and
      // what they confirmed it about would no longer be the same.
      // BodyReview must therefore carry the provenance. The recommended
      // minimal field is sources (the real binding id list); if the
      // structure needs stronger provenance (declaration locations), that
      // field carries it rather than the caller rebuilding it.
      let evaluations = 0;
      const bodies = [
        "Review exactly these changes.\n",
        "Rewritten between capture and display.\n",
      ];
      const capture = Effect.suspend(() => {
        evaluations += 1;
        return Effect.succeed({ ...skill, body: bodies[evaluations - 1] ?? bodies[1]! });
      });
      const preview = yield* reviewBody(capture);
      // The review runs capture exactly once — the preview's snapshot is that run.
      expect(evaluations).toBe(1);
      expect(preview.body).toBe(bodies[0]);
      // The provenance must appear on the frozen review object together
      // with the reviewed snapshot: the caller runs no further capture
      // when displaying it. A missing field is a genuine failure —
      // asserted for presence and content through a typed structural view
      // rather than bypassing the type system.
      const provenance = (preview as { sources?: readonly string[] }).sources;
      expect(provenance).toEqual(["team"]);
      // A later evaluation of the same capture returns different content:
      // the preview's body and provenance still belong to the first
      // snapshot, and later changes cannot retroactively rewrite what the
      // user already saw.
      const later = yield* capture;
      expect(later.body).toBe(bodies[1]);
      expect(evaluations).toBe(2);
      expect(preview.body).toBe(bodies[0]);
    }),
  ));

test.serial("a grant owned by another uid is never accepted", () =>
  run(({ skill, ledger }) =>
    Effect.gen(function* () {
      yield* (yield* reviewBody(Effect.succeed(skill))).confirm;
      // The runner drops CAP_CHOWN. Change only the reported caller identity.
      const stat = yield* Effect.promise(() => lstat(ledger));
      const uid = spyOn(process, "geteuid").mockReturnValue(stat.uid + 1);
      try {
        expect((yield* decideBody(skill)).disclose).toBe("description");
        expect(Exit.isFailure(yield* Effect.exit(revokeBody(skill)))).toBe(true);
      } finally {
        uid.mockRestore();
      }
    }),
  ),
);
