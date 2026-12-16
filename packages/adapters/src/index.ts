import type { FrameworkAdapter, FrameworkId } from "@workerforge/shared";
import { StaticHtmlAdapter } from "./static/index.js";
import { VanillaJsAdapter } from "./vanilla-js/index.js";

export * from "./shared-static.js";
export * from "./static/index.js";
export * from "./vanilla-js/index.js";

export class AdapterRegistry {
  private readonly adapters = new Map<FrameworkId, FrameworkAdapter>();

  constructor(initialAdapters?: FrameworkAdapter[]) {
    const defaults: FrameworkAdapter[] = initialAdapters ?? [
      new StaticHtmlAdapter(),
      new VanillaJsAdapter()
    ];
    for (const adapter of defaults) {
      this.register(adapter);
    }
  }

  register(adapter: FrameworkAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: FrameworkId): FrameworkAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): FrameworkAdapter[] {
    return [...this.adapters.values()];
  }
}

export const defaultAdapterRegistry = new AdapterRegistry();
