import type { FrameworkAdapter, FrameworkId } from "@workerforge/shared";
import { StaticHtmlAdapter } from "./static/index.js";
import { VanillaJsAdapter } from "./vanilla-js/index.js";
import { PhpNativeAdapter } from "./php-native/index.js";
import { NodeAdapter } from "./node/index.js";
import { ExpressAdapter } from "./express/index.js";
import { ReactAdapter } from "./react/index.js";
import { VueAdapter } from "./vue/index.js";
import { LaravelAdapter } from "./laravel/index.js";

export * from "./shared-static.js";
export * from "./static/index.js";
export * from "./vanilla-js/index.js";
export * from "./php-native/index.js";
export * from "./node/index.js";
export * from "./express/index.js";
export * from "./react/index.js";
export * from "./vue/index.js";
export * from "./laravel/index.js";

export class AdapterRegistry {
  private readonly adapters = new Map<FrameworkId, FrameworkAdapter>();

  constructor(initialAdapters?: FrameworkAdapter[]) {
    const defaults: FrameworkAdapter[] = initialAdapters ?? [
      new StaticHtmlAdapter(),
      new VanillaJsAdapter(),
      new PhpNativeAdapter(),
      new NodeAdapter(),
      new ExpressAdapter(),
      new ReactAdapter(),
      new VueAdapter(),
      new LaravelAdapter()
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
