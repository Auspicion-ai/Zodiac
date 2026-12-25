export interface PublicationClock {
  now(): string;
}

export interface PublicationIdSource {
  next(prefix: string): string;
}

export const systemPublicationClock: PublicationClock = {
  now: () => new Date().toISOString(),
};

export function normalizeIso(value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('invalid clock timestamp');
  return new Date(ms).toISOString();
}

export function nowIso(clock: PublicationClock): string {
  return normalizeIso(clock.now());
}

export function addSecondsIso(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

export function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 24 * 60 * 60 * 1000).toISOString();
}

export function isAtOrAfter(now: string, boundary: string): boolean {
  return Date.parse(now) >= Date.parse(boundary);
}

export function isAfter(now: string, boundary: string): boolean {
  return Date.parse(now) > Date.parse(boundary);
}
