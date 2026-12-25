export interface Clock {
  now(): Date;
}

export interface TokenSource {
  randomOpaqueToken(bytes: number): string;
}

export interface IdSource {
  next(prefix: string): string;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export function createIdSource(): IdSource {
  let counter = 0;
  return {
    next(prefix: string): string {
      counter += 1;
      return `${prefix}-${String(counter).padStart(6, '0')}`;
    },
  };
}

export class DeterministicClock implements Clock {
  #now: Date;

  constructor(start: Date | string) {
    this.#now = typeof start === 'string' ? new Date(start) : new Date(start.getTime());
  }

  now(): Date {
    return new Date(this.#now.getTime());
  }

  advanceMs(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }

  advanceDays(days: number): void {
    this.advanceMs(days * 24 * 60 * 60 * 1000);
  }

  set(value: Date | string): void {
    this.#now = typeof value === 'string' ? new Date(value) : new Date(value.getTime());
  }
}
