import type { CatalogConfig } from './ports/catalog-port.ts';
import { CATALOG_LIMITS } from './bounds/limits.ts';
import { CatalogService, type CatalogServiceDeps } from './service/catalog-service.ts';

export function defaultCatalogConfig(): CatalogConfig {
  return { retentionWindowDays: CATALOG_LIMITS.retentionWindowDays };
}

export function systemCatalogClock(): { now(): string } {
  return { now: () => new Date().toISOString() };
}

export function createCatalogService(deps: CatalogServiceDeps): CatalogService {
  return new CatalogService({
    ...deps,
    config: deps.config ?? defaultCatalogConfig(),
    clock: deps.clock ?? systemCatalogClock(),
  });
}

export type { CatalogServiceDeps };
