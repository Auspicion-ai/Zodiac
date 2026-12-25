export interface PerWikiFence {
  run<T>(wikiId: string, fn: () => Promise<T>): Promise<T>;
}

export class InMemoryPerWikiFence implements PerWikiFence {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(wikiId: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.#tails.get(wikiId) ?? Promise.resolve();
    let release: () => void = () => {};
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prior.then(() => next);
    this.#tails.set(wikiId, chained);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.#tails.get(wikiId) === chained) {
        this.#tails.delete(wikiId);
      }
    }
  }
}
