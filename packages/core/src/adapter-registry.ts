import { assertValidManifest, type ScopeAdapter } from '@scopemcp/adapter-sdk';

/** Holds the adapters of this server. Validation happens here so a bad manifest stops startup. */
export class AdapterRegistry {
  readonly #adapters = new Map<string, ScopeAdapter>();

  constructor(adapters: Iterable<ScopeAdapter> = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: ScopeAdapter): void {
    assertValidManifest(adapter.manifest);
    const { id } = adapter.manifest;
    if (this.#adapters.has(id)) throw new Error(`Adapter "${id}" is already registered`);
    this.#adapters.set(id, adapter);
  }

  get(id: string): ScopeAdapter | undefined {
    return this.#adapters.get(id);
  }

  ids(): string[] {
    return [...this.#adapters.keys()];
  }
}
