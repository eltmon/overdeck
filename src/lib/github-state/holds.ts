/** Keys that are held at the moment. Each hold counts, and its release counts once. */
export class Holds {
  readonly #counts = new Map<string, number>();

  hold(key: string): () => void {
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.#counts.get(key)! - 1;
      if (left > 0) this.#counts.set(key, left);
      else this.#counts.delete(key);
    };
  }

  has(key: string): boolean {
    return this.#counts.has(key);
  }

  hasAny(prefix: string): boolean {
    return this.keys().some((key) => key.startsWith(prefix));
  }

  keys(): string[] {
    return [...this.#counts.keys()];
  }
}
