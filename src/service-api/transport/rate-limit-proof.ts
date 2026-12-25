// Module-private proof that the transport boundary already applied the
// canonical rate limiter for a parsed request. Callers cannot forge this via
// request properties because membership is held in a module-private WeakSet.
const checkedRequests = new WeakSet<object>();

export function markRateLimitChecked(request: object): void {
  checkedRequests.add(request);
}

export function isRateLimitChecked(request: object): boolean {
  return checkedRequests.has(request);
}

// Server transport proof: the node HTTP/MCP boundary has already charged the
// caller-class bucket for this raw request. Adapters skip only the caller-class
// charge (still charging parsed credential buckets) so a request is counted
// once across transport, adapter and pipeline.
const callerClassCheckedRaws = new WeakSet<object>();

export function markCallerClassRateLimitChecked(raw: object): void {
  callerClassCheckedRaws.add(raw);
}

export function isCallerClassRateLimitChecked(raw: object): boolean {
  return callerClassCheckedRaws.has(raw);
}
