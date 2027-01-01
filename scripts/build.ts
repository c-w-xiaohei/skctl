import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const workspace = resolve(import.meta.dir, "..");
const appManifest = join(workspace, "packages/skctl/package.json");
const adapterManifest = join(workspace, "packages/opencode-adapter/package.json");

const nativeTargets = {
  "linux-x64": { artifact: "skctl-linux-x64", target: "bun-linux-x64-modern" },
  "darwin-arm64": { artifact: "skctl-darwin-arm64", target: "bun-darwin-arm64-modern" },
  "win32-x64": { artifact: "skctl-windows-x64.exe", target: "bun-windows-x64-modern" },
} satisfies Record<string, { artifact: string; target: Bun.Build.CompileTarget }>;
const hostEntry = Object.entries(nativeTargets).find(([key]) => key === `${platform()}-${arch()}`);
if (!hostEntry) throw new Error(`Unsupported native host ${platform()}-${arch()}`);
const currentNative = hostEntry[1];

export const buildMetadata = {
  nativeArtifact: currentNative.artifact,
  tuiArtifact: currentNative.artifact.replace("skctl-", "sktui-"),
  nativeTarget: currentNative.target,
  pluginEntry: "opencode-adapter.js",
  pluginDeclaration: "dist/index.d.ts",
} as const;
export const pluginPackageFiles = [
  "dist/index.d.ts",
  "dist/index.js",
  "dist/process.d.ts",
  "package.json",
] as const;

type CompileMode = "normal" | "aot";

type BuildOptions = {
  readonly kind: "cli" | "tui" | "native" | "plugin";
  readonly outputRoot: string;
  readonly compile: CompileMode;
};

function parseArgs(argv: readonly string[]): BuildOptions {
  const kind = argv[0];
  if (kind !== "cli" && kind !== "tui" && kind !== "native" && kind !== "plugin")
    throw new Error(
      "Usage: build.ts <cli|tui|native|plugin> [--aot] [--output-root <absolute-path>]",
    );
  let outputRoot = join(workspace, "dist");
  let compile: CompileMode = "normal";
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index];
    if (value === "--output-root") outputRoot = argv[++index] ?? "";
    else if (value === "--aot") compile = "aot";
    else throw new Error(`Unknown option ${value}`);
  }
  if (kind === "plugin" && compile === "aot")
    throw new Error(
      "The OpenCode plugin stays an ESM package and has no compiled binary; --aot only applies to cli, tui or native.",
    );
  if (!isAbsolute(outputRoot)) throw new Error("--output-root must be an absolute path");
  return { kind, outputRoot: resolve(outputRoot), compile };
}

async function run(
  argv: readonly string[],
  cwd = workspace,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([...argv], {
    cwd,
    env: { ...process.env, BUN_CONFIG_DISABLE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} failed (${exitCode})\n${stdout}${stderr}`);
  return { stdout, stderr };
}

async function sha256(path: string): Promise<string> {
  const bytes = await readFile(path);
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

// Returned paths must compare equal to the forward-slash allowlists and
// publish forward-slash entries in SHA256SUMS, so segments join with posix.
async function regularFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const name = posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...(await regularFiles(root, name)));
    else if (entry.isFile()) files.push(name);
  }
  return files.sort();
}

const releaseMetadataFiles = ["SHA256SUMS", "release-metadata.json"] as const;
const generatedReleaseFiles = [
  ...Object.values(nativeTargets).map((target) => target.artifact),
  ...Object.values(nativeTargets).map((target) => target.artifact.replace("skctl-", "sktui-")),
  "opencode-adapter.tgz",
  "opencode-adapter.js",
  ...releaseMetadataFiles,
] as const;

async function prepareReleaseOutput(outputRoot: string): Promise<void> {
  await mkdir(outputRoot, { recursive: true });
  const files = await regularFiles(outputRoot);
  const known = new Set<string>(generatedReleaseFiles);
  const foreign = files.filter((file) => !known.has(file));
  if (foreign.length) throw new Error(`Unexpected release output files: ${foreign.join(", ")}`);
}

async function writeReleaseMetadata(
  outputRoot: string,
  modes?: { readonly cli?: CompileMode; readonly tui?: CompileMode },
): Promise<void> {
  const actual = (await regularFiles(outputRoot)).filter(
    (file) => !releaseMetadataFiles.includes(file as (typeof releaseMetadataFiles)[number]),
  );
  const known = new Set<string>(generatedReleaseFiles);
  const foreign = actual.filter((file) => !known.has(file));
  if (foreign.length) throw new Error(`Unexpected generated release files: ${foreign.join(", ")}`);
  const sums = await Promise.all(
    actual.map(async (file) => `${await sha256(join(outputRoot, file))}  ${file}`),
  );
  await writeFile(join(outputRoot, "SHA256SUMS"), `${sums.join("\n")}\n`);
  const app = JSON.parse(await readFile(appManifest, "utf8")) as { version: string };
  // A binary built by an earlier invocation keeps its own compile mode; the
  // mode of the binary this invocation just compiled is supplied as modes.
  const previous = await readFile(join(outputRoot, "release-metadata.json"), "utf8")
    .then(
      (text) =>
        (JSON.parse(text) as { binaries?: Record<string, { compile?: string }> }).binaries ?? {},
    )
    .catch(() => ({}) as Record<string, { compile?: string }>);
  const binaries: Record<string, unknown> = {};
  for (const [kind, artifact] of [
    ["cli", buildMetadata.nativeArtifact],
    ["tui", buildMetadata.tuiArtifact],
  ] as const) {
    const path = join(outputRoot, artifact);
    if (actual.includes(artifact))
      binaries[kind] = {
        target: currentNative.target,
        path: artifact,
        digest: await sha256(path),
        compile: modes?.[kind] ?? previous[kind]?.compile ?? "normal",
      };
  }
  await writeFile(
    join(outputRoot, "release-metadata.json"),
    `${JSON.stringify(
      {
        version: app.version,
        host: `${platform()}-${arch()}`,
        binaries,
        artifacts: Object.fromEntries(
          await Promise.all(
            actual.map(async (file) => [file, await sha256(join(outputRoot, file))]),
          ),
        ),
      },
      null,
      2,
    )}\n`,
  );
}

async function buildNative(
  kind: "cli" | "tui",
  outputRoot: string,
  compile: CompileMode,
): Promise<void> {
  await buildPlugin(outputRoot);
  await prepareReleaseOutput(outputRoot);
  const staging = await mkdtemp(join(outputRoot, ".skctl-native-build-"));
  try {
    const result = await Bun.build({
      entrypoints: [join(workspace, `packages/${kind === "cli" ? "skctl" : "sktui"}/src/main.ts`)],
      plugins: kind === "tui" ? [(await import("@opentui/solid/bun-plugin")).default] : [],
      define: {
        SKCTL_OPENCODE_ARTIFACT: JSON.stringify(
          await readFile(join(outputRoot, "opencode-adapter.js"), "utf8"),
        ),
        // The bundled native library is selected inside the executable where
        // no Linux libc detection exists; ship the glibc package the
        // bun-linux targets imply.
        ...(kind === "tui" && platform() === "linux"
          ? { "process.env.OPENTUI_LIBC": JSON.stringify("glibc") }
          : {}),
      },
      compile: {
        target: currentNative.target,
        autoloadDotenv: false,
        autoloadBunfig: false,
        ...(compile === "aot" ? { aot: true } : {}),
      },
      outdir: staging,
    });
    if (!result.success) throw new AggregateError(result.logs, "Native build failed");
    const output = result.outputs.find((item) => item.path.startsWith(staging));
    if (!output) throw new Error("Native build produced no staged executable");
    await rename(
      output.path,
      join(outputRoot, kind === "cli" ? buildMetadata.nativeArtifact : buildMetadata.tuiArtifact),
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await writeReleaseMetadata(outputRoot, { [kind]: compile });
}

async function buildPlugin(outputRoot: string): Promise<void> {
  await prepareReleaseOutput(outputRoot);
  const staging = await mkdtemp(join(tmpdir(), "skctl-plugin-pack-"));
  try {
    const packageRoot = join(staging, "package");
    const dist = join(packageRoot, "dist");
    await mkdir(dist, { recursive: true });
    await run([
      process.execPath,
      "build",
      join(workspace, "packages/opencode-adapter/src/index.ts"),
      "--target=bun",
      "--format=esm",
      "--packages=bundle",
      `--outfile=${join(dist, "index.js")}`,
    ]);
    await run([
      process.execPath,
      "x",
      "tsc",
      "--declaration",
      "--emitDeclarationOnly",
      "--noEmit",
      "false",
      "--allowImportingTsExtensions",
      "true",
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      "--target",
      "ES2022",
      "--strict",
      "true",
      "--skipLibCheck",
      "true",
      "--types",
      "bun",
      "--outDir",
      dist,
      join(workspace, "packages/opencode-adapter/src/index.ts"),
    ]);
    await writeFile(join(packageRoot, "package.json"), await readFile(adapterManifest));
    const exported = await import(
      `${pathToFileURL(join(dist, "index.js")).href}?build=${Date.now()}`
    );
    if (
      Object.keys(exported).length !== 1 ||
      exported.default?.id !== "skctl.managed-catalog" ||
      typeof exported.default?.setup !== "function"
    )
      throw new Error("Plugin build must export a V2 definition with id and setup");
    const files = await regularFiles(packageRoot);
    if (JSON.stringify(files) !== JSON.stringify(pluginPackageFiles))
      throw new Error(`Unexpected plugin package contents: ${files.join(", ")}`);
    const tarball = join(outputRoot, "opencode-adapter.tgz");
    await copyFile(join(dist, "index.js"), join(outputRoot, "opencode-adapter.js"));
    await mkdir(join(workspace, "packages/opencode-adapter/dist"), { recursive: true });
    await copyFile(
      join(dist, "index.js"),
      join(workspace, "packages/opencode-adapter/dist/index.js"),
    );
    // Bun.Archive creates and reads the tarball in-process: depending on the
    // host tar would tie validation to its text listing, whose line endings
    // and formatting differ across platforms.
    await Bun.Archive.write(
      tarball,
      Object.fromEntries(
        await Promise.all(
          pluginPackageFiles.map(async (file) => [
            `package/${file}`,
            Bun.file(join(packageRoot, file)),
          ]),
        ),
      ),
      { compress: "gzip" },
    );
    const expected = pluginPackageFiles.map((file) => `package/${file}`).sort();
    const contents = [...(await new Bun.Archive(await readFile(tarball)).files()).keys()].sort();
    if (JSON.stringify(contents) !== JSON.stringify(expected))
      throw new Error(`Unexpected plugin tarball contents: ${contents.join(", ")}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await writeReleaseMetadata(outputRoot);
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (options.kind === "plugin") await buildPlugin(options.outputRoot);
  else if (options.kind === "native") {
    await buildNative("cli", options.outputRoot, options.compile);
    await buildNative("tui", options.outputRoot, options.compile);
  } else await buildNative(options.kind, options.outputRoot, options.compile);
}
