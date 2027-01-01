import { Effect } from "effect";
import { readWorkspace } from "./capture";

/** The read-only workspace query: one locked capture projected for hosts. */
export const getWorkspace = Effect.fnUntraced(function* () {
  const result = yield* readWorkspace();
  return { value: result.view, diagnostics: result.diagnostics };
});
