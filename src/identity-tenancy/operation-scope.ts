import { AsyncLocalStorage } from 'node:async_hooks';

export class OperationCancelledError extends Error {
  constructor() {
    super('operation cancelled');
    this.name = 'OperationCancelledError';
  }
}

export interface OperationScope {
  readonly operation: string;
  active: boolean;
}

const scopeStorage = new AsyncLocalStorage<OperationScope>();

export function createOperationScope(operation: string): OperationScope {
  return { operation, active: true };
}

export function runWithOperationScope<T>(scope: OperationScope, fn: () => T): T {
  return scopeStorage.run(scope, fn);
}

export function deactivateOperationScope(scope: OperationScope): void {
  scope.active = false;
}

export function isOperationActive(): boolean {
  const scope = scopeStorage.getStore();
  return scope === undefined || scope.active;
}

export function assertOperationActive(): void {
  const scope = scopeStorage.getStore();
  if (scope !== undefined && !scope.active) {
    throw new OperationCancelledError();
  }
}


/** Runs compensation/rollback work in a fresh active scope so that a timed-out
 * or cancelled request can still clean up external resources it created. */
export async function runInCompensationScope<T>(fn: () => Promise<T>): Promise<T> {
  const scope = createOperationScope('compensation');
  return await scopeStorage.run(scope, fn);
}