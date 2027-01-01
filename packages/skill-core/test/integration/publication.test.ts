import * as BunServices from "@effect/platform-bun/BunServices";
import { expect, spyOn, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { StateCoordinator } from "../../src/storage/state";
import { runProcess } from "../../src/runtime/process";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-publication-"));
  const state = join(root, "state"),
    project = join(root, "skctl.jsonc"),
    global = join(root, "config.jsonc");
  await writeFile(project, "{}\n");
  await writeFile(global, "{}\n");
  return { root, state, project, global };
}

/** Embedded programs execute the coordinator's Effects at the process boundary. */
const coordinatorProgram = (
  state: string,
  body: string,
) => `import {StateCoordinator} from ${JSON.stringify(
  resolve("packages/skill-core/src/storage/state.ts"),
)};import {Effect} from 'effect';
const c=new StateCoordinator(${JSON.stringify(state)});
const exit = await Effect.runPromiseExit(${body});
if (exit._tag === 'Failure') { console.error(String(exit.cause)); process.exit(1) }`;

for (const phase of ["prepared", "committed"] as const) {
  test.serial(
    `a failure after the ${phase} marker rename preserves recovery evidence`,
    async () => {
      const value = await fixture();
      const markers = join(value.state, "transactions");
      const staging = join(value.state, "staging");
      const targets = [
        { target: value.project, bytes: '{"use":[]}\n' },
        {
          target: join(value.state, "state.json"),
          bytes: JSON.stringify({ version: 4, generation: 1, installed: [], configs: {} }),
        },
      ];
      const rename = fs.rename;
      const fault = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        await rename(from, to);
        if (
          dirname(String(to)) === markers &&
          JSON.parse(await readFile(to, "utf8")).status === phase
        )
          throw new Error("Marker installed before the directory sync failed");
      });
      try {
        const failed = await Effect.runPromiseExit(
          new StateCoordinator(value.state).publish(targets, 0),
        );
        if (Exit.isSuccess(failed)) throw new Error("Expected a publication failure");
        expect(Option.getOrThrow(Cause.findErrorOption(failed.cause))._tag).toBe("WRITE_FAILED");
        const [name] = await readdir(markers);
        if (!name) throw new Error("Missing transaction marker");
        const path = join(markers, name);
        const marker = await readFile(path, "utf8");
        expect(JSON.parse(marker).status).toBe(phase);
        const stage = join(staging, name.slice(0, -5));
        expect(await readFile(join(stage, "0"), "utf8")).toBe(targets[0]!.bytes);
        expect(await readFile(join(stage, "1"), "utf8")).toBe(targets[1]!.bytes);
        expect(await readFile(value.project, "utf8")).toBe("{}\n");

        const fresh = new StateCoordinator(value.state);
        await writeFile(value.project, "manual edit\n");
        const conflict = await Effect.runPromiseExit(fresh.withLock(fresh.read()));
        if (Exit.isSuccess(conflict)) throw new Error("Expected an external edit conflict");
        expect(Option.getOrThrow(Cause.findErrorOption(conflict.cause))._tag).toBe(
          "TRANSACTION_CONFLICT",
        );
        expect(await readFile(value.project, "utf8")).toBe("manual edit\n");
        expect(await readFile(path, "utf8")).toBe(marker);
        expect(await readFile(join(stage, "1"), "utf8")).toBe(targets[1]!.bytes);
        expect(await Bun.file(targets[1]!.target).exists()).toBe(false);

        await writeFile(value.project, "{}\n");
        const recovered = await Effect.runPromise(fresh.withLock(fresh.read()));
        expect(recovered.generation).toBe(phase === "prepared" ? 0 : 1);
        expect(await readFile(value.project, "utf8")).toBe(
          phase === "prepared" ? "{}\n" : targets[0]!.bytes,
        );
        expect(await readdir(markers)).toEqual([]);
        expect(await readdir(staging)).toEqual([]);
      } finally {
        fault.mockRestore();
        await rm(value.root, { recursive: true, force: true });
      }
    },
  );
}

test("committed transactions recover all targets after process death, while prepared transactions leave originals", async () => {
  for (const phase of [
    "transaction-prepared",
    "transaction-committed",
    "transaction-config-replaced",
    "transaction-state-replaced",
  ]) {
    const value = await fixture();
    const next = { version: 3, generation: 1, installed: [], configs: {} };
    const script = coordinatorProgram(
      value.state,
      `c.publish(${JSON.stringify([
        { target: value.project, bytes: '{"collections":{"new":{}}}\n' },
        { target: value.global, bytes: '{"use":[]}\n' },
        { target: join(value.state, "state.json"), bytes: JSON.stringify(next) },
      ])},0)`,
    );
    const child = await Effect.runPromise(
      Effect.provide(
        runProcess({
          cmd: [process.execPath, "-e", script],
          env: { ...process.env, SKCTL_TEST_CRASH_AT: phase },
        }),
        BunServices.layer,
      ),
    );
    expect(child.status).toBe(97);
    const coordinator = new StateCoordinator(value.state);
    await Effect.runPromise(coordinator.withLock(Effect.void));
    expect(JSON.parse(await readFile(value.project, "utf8"))).toEqual(
      phase === "transaction-prepared" ? {} : { collections: { new: {} } },
    );
    expect((await Effect.runPromise(coordinator.read())).generation).toBe(
      phase === "transaction-prepared" ? 0 : 1,
    );
    expect(await readdir(join(value.state, "transactions"))).toEqual([]);
    expect(await readdir(join(value.state, "staging"))).toEqual([]);
  }
});

test("recovery never overwrites human edits or publishes any target after a stage is corrupted", async () => {
  for (const failure of ["human-edit", "stage-corruption"]) {
    const value = await fixture();
    const script = coordinatorProgram(
      value.state,
      `c.publish(${JSON.stringify([
        { target: value.project, bytes: '{"collections":{}}\n' },
        { target: value.global, bytes: '{"use":[]}\n' },
      ])})`,
    );
    expect(
      (
        await Effect.runPromise(
          Effect.provide(
            runProcess({
              cmd: [process.execPath, "-e", script],
              env: { ...process.env, SKCTL_TEST_CRASH_AT: "transaction-committed" },
            }),
            BunServices.layer,
          ),
        )
      ).status,
    ).toBe(97);
    if (failure === "human-edit") await writeFile(value.project, '{"manual":true}');
    else {
      const [id] = await readdir(join(value.state, "staging"));
      await writeFile(join(value.state, "staging", id!, "1"), "corrupted");
    }
    const exit = await Effect.runPromiseExit(
      new StateCoordinator(value.state).withLock(Effect.void),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit))
      expect(
        (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
          ?._tag,
      ).toBe("TRANSACTION_CONFLICT");
    expect(await readFile(value.global, "utf8")).toBe("{}\n");
  }
});
