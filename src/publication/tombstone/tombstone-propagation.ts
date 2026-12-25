import type {
  DeletionSweepStatus,
  TombstonePropagationState,
} from '../ports/publication-port.ts';
import { allSweepStepsDone, computeCompletionBlockers } from '../deletion-sweep/retention.ts';

export interface PreparedTombstoneUpdate {
  readonly step: 'interlink_resolution_fence';
  readonly expectedAttempts: number;
  readonly attempts: number;
  readonly status: DeletionSweepStatus;
  readonly becameComplete: boolean;
}

export function prepareTombstonePropagation(input: {
  readonly status: DeletionSweepStatus;
  readonly propagation: TombstonePropagationState;
  readonly auditRef?: string;
  readonly now: string;
}): PreparedTombstoneUpdate {
  const existing = input.status.steps.find(
    (step) => step.step === 'interlink_resolution_fence',
  );
  const expectedAttempts = existing?.attempts ?? 0;
  const attempts = Math.max(1, expectedAttempts + (existing?.status === 'done' ? 0 : 1));
  const steps = input.status.steps.map((step) =>
    step.step === 'interlink_resolution_fence'
      ? {
          step: step.step,
          status: 'done' as const,
          attempts,
          updatedAt: input.now,
        }
      : step,
  );
  const done = allSweepStepsDone(steps);
  const nextStatusBase: DeletionSweepStatus = {
    ...input.status,
    steps,
    tombstonePropagation: input.propagation,
    ...(input.propagation === 'recorded_lazy' && input.auditRef !== undefined
      ? { tombstoneAuditRef: input.auditRef }
      : {}),
    state: done ? 'complete' : input.status.state,
    ...(done ? { completedAt: input.status.completedAt ?? input.now } : {}),
  };
  // Preserve exact optional field absence when propagation is not lazy.
  const withoutAudit =
    input.propagation === 'recorded_lazy' && input.auditRef !== undefined
      ? nextStatusBase
      : (() => {
          const copy = { ...nextStatusBase } as Record<string, unknown>;
          delete copy.tombstoneAuditRef;
          return copy as unknown as DeletionSweepStatus;
        })();
  const completionBlockedBy = computeCompletionBlockers(
    {
      earliestFinalizeAt: withoutAudit.earliestFinalizeAt,
      tombstonePropagation: withoutAudit.tombstonePropagation,
      steps: withoutAudit.steps,
    },
    input.now,
  );
  const status: DeletionSweepStatus = {
    ...withoutAudit,
    completionBlockedBy,
  };
  return {
    step: 'interlink_resolution_fence',
    expectedAttempts,
    attempts,
    status,
    becameComplete: done && input.status.state !== 'complete',
  };
}
