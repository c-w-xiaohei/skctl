/**
 * The explanation contract of the typed filesystem failures: an errno-bearing
 * error contributes exactly the platform pair, while an error without a
 * numeric errno contributes no reason at all — never the original message,
 * which may carry host details the boundary must not leak.
 */
import { expect, test } from "bun:test";
import { getSystemErrorMap } from "node:util";
import { describeErrno, readFailed, writeFailed } from "../../src/storage/errors";

const errnoException = (name: string, message: string): NodeJS.ErrnoException => {
  const entry = [...getSystemErrorMap()].find(([, [code]]) => code === name);
  if (!entry) throw new Error(`Platform has no errno named ${name}`);
  const error = new Error(message) as NodeJS.ErrnoException;
  error.errno = entry[0];
  error.code = name;
  return error;
};

test("an errno-bearing failure is explained by the platform pair only", () => {
  const secret = "host-specific detail that must never leak";
  const error = errnoException("EACCES", secret);
  const read = readFailed("/workspace/state.json")(error);
  expect(read._tag).toBe("READ_FAILED");
  expect(read.message).toContain("/workspace/state.json");
  expect(read.message).toContain("EACCES");
  expect(read.message).toContain("permission denied");
  expect(read.message).not.toContain(secret);
  const write = writeFailed("/workspace/output.md")(error);
  expect(write._tag).toBe("WRITE_FAILED");
  expect(write.message).toContain("EACCES");
  expect(write.message).not.toContain(secret);
});

test("an error without a numeric errno appends no reason and leaks nothing", () => {
  const secret = "synthetic failure detail";
  const plain = new Error(secret);
  const read = readFailed("/workspace/state.json")(plain);
  expect(read.message).toBe("Failed to read file: /workspace/state.json");
  expect(read.message).not.toContain(secret);
  expect(describeErrno(plain)).toBeUndefined();
  expect(describeErrno(errnolessWithCode())).toBeUndefined();
  const write = writeFailed("/workspace/out")(plain);
  expect(write.message).toBe("Failed to write file: /workspace/out");
});

test("the transaction label composes the same explanation rules", () => {
  const error = errnoException("EIO", "raw syscall text");
  const failure = writeFailed("/workspace/target", "transaction file")(error);
  expect(failure.message).toContain("transaction file");
  expect(failure.message).toContain("/workspace/target");
  expect(failure.message).toContain("EIO");
  expect(failure.message).not.toContain("raw syscall text");
});

function errnolessWithCode(): NodeJS.ErrnoException {
  // A foreign error shape carrying only a string code has no numeric errno:
  // the platform map cannot explain it, so nothing is appended.
  const error = new Error("foreign") as NodeJS.ErrnoException;
  error.code = "EACCES";
  return error;
}
