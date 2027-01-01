import { CliRenderEvents, destroyTreeSitterClient } from "@opentui/core";
import type { TestRendererSetup } from "@opentui/core/testing";

const liveRenderers = new Set<TestRendererSetup>();
const parserShutdown: Promise<void>[] = [];

export function trackTestRenderer(setup: TestRendererSetup) {
  liveRenderers.add(setup);
  // The last renderer would otherwise start singleton shutdown without awaiting its worker.
  setup.renderer.once(CliRenderEvents.DESTROY, () => {
    for (const other of liveRenderers) if (!other.renderer.isDestroyed) return;
    const pending = destroyTreeSitterClient();
    void pending.catch(() => {});
    parserShutdown.push(pending);
  });
  return setup;
}

export async function destroyTrackedRenderers(): Promise<void> {
  const errors: unknown[] = [];
  for (const setup of liveRenderers) {
    liveRenderers.delete(setup);
    try {
      // Tests can initiate destruction to observe synchronous Solid cleanup.
      if (setup.renderer.isDestroyed) await setup.renderer.closed;
      else await setup.dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  for (const outcome of await Promise.allSettled(parserShutdown.splice(0))) {
    if (outcome.status === "rejected") errors.push(outcome.reason);
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Failed to destroy test renderers");
  }
}
