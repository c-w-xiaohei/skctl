import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { discoverSource, withPreparedSkills } from "../../src/source/service";
import { environmentLayer } from "../../src/runtime/environment";
import { runProcess } from "../../src/runtime/process";

const context = (root: string) => ({
  binding: {
    id: "local",
    kind: "local" as const,
    origin: root,
    root: "",
    selectors: [],
    provenance: { level: "project" as const },
  },
});
const layer = Layer.merge(environmentLayer({ cwd: "/" }), BunServices.layer);

const run = <A, E>(program: Effect.Effect<A, E, never>) => Effect.runPromise(program);

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (Option.getOrThrow(Cause.findErrorOption(exit.cause)) as { _tag?: string })._tag
    : undefined;

test("Local discovery and preparation retain live bytes, safe internal links and executable modes", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-local-"));
  try {
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "SKILL.md"), "---\nname: local\ndescription: Local\n---\n");
    await writeFile(join(root, "nested", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await symlink("nested/run.sh", join(root, "link"));
    const discovery = await run(Effect.provide(discoverSource(context(root)), layer));
    expect(discovery.candidates).toEqual([{ path: "", name: "local", description: "Local" }]);
    await run(
      Effect.provide(
        withPreparedSkills(context(root), [""], undefined, ([skill]) =>
          Effect.promise(async () => {
            expect(skill!.kind).toBe("local");
            expect(await readFile(join(skill!.directory, "link"), "utf8")).toBe("#!/bin/sh\n");
          }),
        ),
        layer,
      ),
    );
    await chmod(join(root, "nested", "run.sh"), 0o600);
    await run(
      Effect.provide(
        withPreparedSkills(context(root), [""], undefined, ([skill]) =>
          Effect.promise(async () => {
            expect(
              Number((await lstat(join(skill!.directory, "nested/run.sh"))).mode) & 0o111,
            ).toBe(0);
            expect(skill).not.toHaveProperty("digest");
          }),
        ),
        layer,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Local discovery sees initialized submodule files but never initializes or follows directory links", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-submodule-"));
  const nested = join(root, "nested-repository"),
    parent = join(root, "parent-repository");
  const initialized = join(root, "initialized-parent"),
    uninitialized = join(root, "uninitialized-parent");
  const git = async (cwd: string, ...args: string[]) => {
    const result = await Effect.runPromise(
      Effect.provide(runProcess({ cmd: ["/usr/bin/git", ...args], cwd }), BunServices.layer),
    );
    if (result.status) throw new Error(result.stderr.toString());
  };
  try {
    for (const path of [nested, parent]) {
      await mkdir(path);
      await git(path, "init");
      await git(path, "config", "user.email", "test@skctl.invalid");
      await git(path, "config", "user.name", "Fixture");
    }
    await writeFile(join(nested, "SKILL.md"), "---\nname: nested\ndescription: Nested\n---\n");
    await writeFile(join(nested, "helper.txt"), "present on host\n");
    await git(nested, "add", ".");
    await git(nested, "commit", "-m", "nested skill");
    await git(
      parent,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      nested,
      "source/nested",
    );
    await git(parent, "commit", "-am", "parent submodule");
    await git(root, "clone", parent, initialized);
    await git(initialized, "-c", "protocol.file.allow=always", "submodule", "update", "--init");
    await git(root, "clone", parent, uninitialized);
    await symlink("nested", join(initialized, "source", "linked-nested"));
    await symlink("missing.txt", join(initialized, "source", "dangling.txt"));
    expect((await lstat(join(uninitialized, "source", "nested"))).isDirectory()).toBe(true);
    const saved = process.env.PATH;
    process.env.PATH = "";
    try {
      const initializedDiscovery = await run(
        Effect.provide(discoverSource(context(join(initialized, "source"))), layer),
      );
      expect(initializedDiscovery.candidates.map((item) => item.path)).toEqual(["nested"]);
      expect(await readFile(join(initialized, "source", "nested", "helper.txt"), "utf8")).toBe(
        "present on host\n",
      );
      const uninitializedDiscovery = await run(
        Effect.provide(discoverSource(context(join(uninitialized, "source"))), layer),
      );
      expect(uninitializedDiscovery.candidates).toEqual([]);
      expect(
        failureTag(
          await Effect.runPromiseExit(
            Effect.provide(
              withPreparedSkills(
                context(join(initialized, "source")),
                ["nested"],
                undefined,
                () => Effect.void,
              ),
              layer,
            ),
          ),
        ),
      ).toBe("PROVIDER_INTEGRITY_FAILED");
      expect(
        failureTag(
          await Effect.runPromiseExit(
            Effect.provide(
              withPreparedSkills(
                context(join(uninitialized, "source")),
                ["nested"],
                undefined,
                () => Effect.void,
              ),
              layer,
            ),
          ),
        ),
      ).toBe("SKILL_NOT_FOUND");
    } finally {
      process.env.PATH = saved;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
