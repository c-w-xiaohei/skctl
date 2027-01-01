import { Effect } from "effect";
import { withPreparedSkills } from "../source/service";
import { captureInstalled, publishInstallation, sourceContext } from "./context";
import type { InstallRequest } from "./domain.schema";

export const installSkills = Effect.fnUntraced(function* (request: InstallRequest) {
  const captured = yield* captureInstalled(request.source);
  return yield* withPreparedSkills(
    sourceContext(captured),
    request.paths,
    request.exactRevision,
    (prepared) =>
      Effect.gen(function* () {
        yield* publishInstallation(captured, prepared);
        return {
          value: prepared.map(({ path, name, description }) => ({ path, name, description })),
          diagnostics: captured.diagnostics,
        };
      }),
  );
});
