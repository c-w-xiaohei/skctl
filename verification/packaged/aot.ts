import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildMetadata } from "../../scripts/build";
import { installedTuiCandidates } from "../../packages/skctl/src/tui-launcher";

// Compiled artifacts are spawned, so the output root must sit in an executable
// workspace directory: the runner /tmp is noexec and sized for small files.
const executableTempParent = resolve(import.meta.dir, "../../out/packaged-aot");

export async function createExecutableTempDir(): Promise<string> {
  await mkdir(executableTempParent, { recursive: true });
  return mkdtemp(join(executableTempParent, "run-"));
}

export async function removeExecutableTempDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function build(args: readonly string[]) {
  const child = Bun.spawn([process.execPath, "scripts/build.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function help(artifact: string): Promise<{ exitCode: number; stdout: string }> {
  const child = Bun.spawn([artifact, "--help"], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { exitCode, stdout };
}

/** Explicit AOT verification: compile-time cost is opt-in, never part of the default packaged suite. */
export async function runAotVerification(): Promise<void> {
  const output = await createExecutableTempDir();
  try {
    // An explicit AOT CLI beside a default TUI in one output root exercises
    // the independent per-target compile-mode decision.
    const aotCli = await build(["cli", "--aot", "--output-root", output]);
    assert(aotCli.exitCode === 0, `AOT CLI build failed (${aotCli.exitCode})\n${aotCli.stderr}`);
    const artifact = join(output, buildMetadata.nativeArtifact);
    assert((await stat(artifact)).isFile(), "AOT CLI artifact is absent");
    const cliHelp = await help(artifact);
    assert(
      cliHelp.exitCode === 0 && cliHelp.stdout.includes("Usage: skctl"),
      "AOT CLI did not print its help",
    );
    const normalTui = await build(["tui", "--output-root", output]);
    assert(
      normalTui.exitCode === 0,
      `Default TUI build failed (${normalTui.exitCode})\n${normalTui.stderr}`,
    );
    const tuiHelp = await help(join(output, buildMetadata.tuiArtifact));
    assert(
      tuiHelp.exitCode === 0 && tuiHelp.stdout.includes("Usage: sktui"),
      "Default TUI did not print its help",
    );
    const metadata = JSON.parse(await readFile(join(output, "release-metadata.json"), "utf8"));
    assert(
      metadata.binaries?.cli?.compile === "aot" &&
        metadata.binaries.cli.path === buildMetadata.nativeArtifact,
      "AOT CLI compile mode or path missing from release metadata",
    );
    assert(
      metadata.binaries?.tui?.compile === "normal" &&
        metadata.binaries.tui.path === buildMetadata.tuiArtifact,
      "Default TUI compile mode or path missing from release metadata",
    );
    for (const file of ["opencode-adapter.js", "opencode-adapter.tgz", "SHA256SUMS"])
      assert((await stat(join(output, file))).isFile(), `${file} is absent from the output root`);
    const exported = await import(
      `${pathToFileURL(join(output, "opencode-adapter.js")).href}?aot=${Date.now()}`
    );
    assert(
      Object.keys(exported).length === 1 &&
        exported.default?.id === "skctl.managed-catalog" &&
        typeof exported.default?.setup === "function",
      "The plugin artifact is not an importable ESM V2 definition",
    );
    console.log("AOT matrix: CLI aot, TUI normal, plugin ESM: PASS");
  } finally {
    await removeExecutableTempDir(output);
  }

  // The TUI launcher keys adjacency discovery off the virtual entry-point
  // path; compile a probe both ways and verify the real runtime values.
  const probeRoot = await createExecutableTempDir();
  try {
    const probeSource = join(probeRoot, "probe.ts");
    await writeFile(
      probeSource,
      "console.log(JSON.stringify({ main: Bun.main, execPath: process.execPath, standalone: Bun.isStandaloneExecutable }))\n",
    );
    for (const [name, aot] of [
      ["probe-jit", false],
      ["probe-aot", true],
    ] as const) {
      const artifact = join(probeRoot, name);
      const result = await Bun.build({
        entrypoints: [probeSource],
        compile: { outfile: artifact, aot, autoloadDotenv: false, autoloadBunfig: false },
      });
      assert(result.success, `Probe compile failed (aot: ${aot})`);
      const run = Bun.spawn([artifact], { stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout] = await Promise.all([run.exited, new Response(run.stdout).text()]);
      assert(exitCode === 0, `Probe ${name} exited ${exitCode}`);
      const observed = JSON.parse(stdout.trim());
      assert(observed.standalone === true, `Probe ${name} is not a standalone executable`);
      assert(observed.execPath === artifact, `Probe ${name} execPath differs`);
      const expectedPrefix = process.platform === "win32" ? "/~BUN/" : "/$bunfs/";
      assert(
        typeof observed.main === "string" && observed.main.includes(expectedPrefix),
        `Probe ${name} Bun.main is not a virtual path: ${observed.main}`,
      );
      const candidates = installedTuiCandidates({
        main: observed.main,
        execPath: observed.execPath,
        platform: process.platform,
        arch: process.arch,
        cwd: process.cwd(),
        path: "",
      });
      assert(
        candidates[0] ===
          join(dirname(artifact), process.platform === "win32" ? "sktui.exe" : "sktui"),
        `Probe ${name} does not resolve the sibling TUI first: ${candidates[0]}`,
      );
      console.log(`Probe ${name}: virtual entry path resolves the sibling TUI: PASS`);
    }
  } finally {
    await removeExecutableTempDir(probeRoot);
  }
}

if (import.meta.main) await runAotVerification();
