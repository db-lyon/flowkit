export interface ExtensionServicesApi {
  provide(id: string, impl: unknown): () => void
  get<T>(id: string): T | undefined
  watch<T>(id: string, cb: (impl: T | undefined) => void): () => void
}

interface Watcher {
  owner: string;
  cb: (impl: unknown) => void;
}

/** Services are scoped to one runtime. Revoke the owner on disposal or failed activation. */
export class ExtensionServices {
  constructor(private report?: (owner: string, id: string, error: unknown) => void) {}
  private readonly provided = new Map<string, { owner: string; impl: unknown }>();
  private readonly watchers = new Map<string, Set<Watcher>>();

  /** Provide `impl` under `id`. Throws while another provider holds the id. Returns the revoke. */
  provide(owner: string, id: string, impl: unknown): () => void {
    const held = this.provided.get(id);
    if (held) throw new Error(`service ${id} is already provided by ${held.owner}`);
    const entry = { owner, impl };
    this.provided.set(id, entry);
    this.notify(id, impl);
    return () => {
      if (this.provided.get(id) !== entry) return;
      this.provided.delete(id);
      this.notify(id, undefined);
    };
  }

  get(id: string): unknown {
    return this.provided.get(id)?.impl;
  }

  /** Call `cb` now if `id` is provided, on each provide, and with undefined on each revoke. */
  watch(owner: string, id: string, cb: (impl: unknown) => void): () => void {
    const w: Watcher = { owner, cb };
    let set = this.watchers.get(id);
    if (!set) this.watchers.set(id, (set = new Set()));
    set.add(w);
    const held = this.provided.get(id);
    if (held) this.call(id, w, held.impl);
    return () => {
      set.delete(w);
      if (!set.size && this.watchers.get(id) === set) this.watchers.delete(id);
    };
  }

  /** A disposed extension: its watches stop first, then its services are revoked and their watchers told. */
  revokeOwner(owner: string): void {
    for (const [id, set] of this.watchers) {
      for (const w of set) if (w.owner === owner) set.delete(w)
      if (!set.size) this.watchers.delete(id)
    }
    for (const [id, e] of [...this.provided]) {
      if (e.owner !== owner) continue;
      this.provided.delete(id);
      this.notify(id, undefined);
    }
  }

  /** The `api.services` an extension is handed. */
  forOwner(owner: string): ExtensionServicesApi {
    return {
      provide: (id, impl) => this.provide(owner, id, impl),
      get: <T>(id: string) => this.get(id) as T | undefined,
      watch: <T>(id: string, cb: (impl: T | undefined) => void) => this.watch(owner, id, cb as (impl: unknown) => void),
    };
  }

  private notify(id: string, impl: unknown): void {
    for (const w of [...(this.watchers.get(id) ?? [])]) this.call(id, w, impl);
  }

  private call(id: string, w: Watcher, impl: unknown): void {
    try {
      w.cb(impl);
    } catch (e) {
      this.report?.(w.owner, id, e);
    }
  }
}

/** Most recent live registration wins. Removing a registration restores its predecessor. */
export class RegistrationStack<T> {
  private entries: { value: T }[] = []
  get current() { return this.entries.at(-1)?.value }
  register(value: T) {
    const entry = { value }
    this.entries.push(entry)
    return () => {
      const index = this.entries.indexOf(entry)
      if (index >= 0) this.entries.splice(index, 1)
    }
  }
}
