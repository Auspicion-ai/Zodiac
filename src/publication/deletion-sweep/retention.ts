import type {
  DeletionCompletionBlocker,
  DeletionSweepStatus,
  DeletionSweepStep,
  TombstonePropagationState,
} from '../ports/publication-port.ts';

export function isRetentionWindowOpen(earliestFinalizeAt: string, now: string): boolean {
  return Date.parse(now) >= Date.parse(earliestFinalizeAt);
}

export function allSweepStepsDone(steps: readonly DeletionSweepStep[]): boolean {
  return steps.length > 0 && steps.every((step) => step.status === 'done');
}

export function computeCompletionBlockers(input: {
  readonly earliestFinalizeAt: string;
  readonly tombstonePropagation: TombstonePropagationState;
  readonly steps: readonly DeletionSweepStep[];
}, now: string): DeletionCompletionBlocker[] {
  const blockers: DeletionCompletionBlocker[] = [];
  if (!isRetentionWindowOpen(input.earliestFinalizeAt, now)) {
    blockers.push('retention_window');
  }
  if (input.tombstonePropagation === 'pending') {
    blockers.push('tombstone_propagation');
  }
  if (input.steps.some((step) => step.status === 'failed')) {
    blockers.push('step_failed');
  }
  if (input.steps.some((step) => step.status === 'pending')) {
    blockers.push('step_pending');
  }
  return blockers;
}

export function recomputeStatusBlockers(
  status: DeletionSweepStatus,
  now: string,
): DeletionSweepStatus {
  return {
    ...status,
    completionBlockedBy: computeCompletionBlockers(status, now),
  };
}
