export interface TimeoutSeam {
  expired(operation: string): boolean;
}

export const noTimeout: TimeoutSeam = {
  expired: () => false,
};

export class InMemoryTimeoutSeam implements TimeoutSeam {
  readonly #expired = new Set<string>();

  expire(operation: string): void {
    this.#expired.add(operation);
  }

  clear(operation?: string): void {
    if (operation === undefined) this.#expired.clear();
    else this.#expired.delete(operation);
  }

  expired(operation: string): boolean {
    return this.#expired.has(operation);
  }
}
