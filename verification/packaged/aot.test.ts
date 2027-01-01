import { expect, test } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createExecutableTempDir, removeExecutableTempDir } from "./aot";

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

// The heavyweight matrix and probe compile real artifacts; they live in
// verification/packaged/aot.ts as an explicit opt-in run instead of the
// default packaged suite. These tests cover only cheap invocation behavior.
test("--aot is accepted by cli parsing and the build stops only at the foreign output rule", async () => {
  const output = await createExecutableTempDir();
  try {
    await writeFile(join(output, "foreign-artifact"), "foreign");
    const rejected = await build(["cli", "--aot", "--output-root", output]);
    expect(rejected.exitCode).not.toBe(0);
    expect(`${rejected.stdout}${rejected.stderr}`).toContain("Unexpected release output files");
    expect(`${rejected.stdout}${rejected.stderr}`).not.toContain("Unknown option");
  } finally {
    await removeExecutableTempDir(output);
  }
});

test("plugin packaging rejects --aot because the adapter ships as ESM", async () => {
  const output = await createExecutableTempDir();
  try {
    const rejected = await build(["plugin", "--aot", "--output-root", output]);
    expect(rejected.exitCode).not.toBe(0);
    expect(`${rejected.stdout}${rejected.stderr}`).not.toContain("Unknown option --aot");
    expect(`${rejected.stdout}${rejected.stderr}`).toMatch(/plugin/i);
    expect(`${rejected.stdout}${rejected.stderr}`).toMatch(/ESM/);
    expect((await readdir(output)).length).toBe(0);
  } finally {
    await removeExecutableTempDir(output);
  }
});
