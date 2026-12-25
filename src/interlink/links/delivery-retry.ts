import type {
  DeliveryRetryState,
  LiveLinkEnd,
  LiveLinkEndState,
  LiveUpdateDelivery,
  PublishedChangeEvent,
  PublishedCursor,
} from '../ports/interlink-port.ts';
import type { InterlinkFaultInjector } from '../bounds/runtime.ts';

export function deterministicDeliveryId(
  referenceId: string,
  end: LiveLinkEnd,
  sequence: number,
): string {
  return `delivery-${referenceId}-${end}-${sequence}`;
}

export interface DeliveryComputationInput {
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly endState: LiveLinkEndState;
  readonly events: readonly PublishedChangeEvent[];
  readonly now: string;
  readonly maxAttempts: number;
  readonly faults: InterlinkFaultInjector;
  readonly expectedWikiId: string;
}

export interface DeliveryComputation {
  readonly deliveries: readonly LiveUpdateDelivery[];
  readonly faulted: boolean;
  readonly faultEventIndex?: number;
  readonly lastDeliveredSequence: number;
  readonly cursor: PublishedCursor | null;
  readonly delivery: DeliveryRetryState;
  readonly retriggered: boolean;
}

export function computeDelivery(input: DeliveryComputationInput): DeliveryComputation {
  const deliveries: LiveUpdateDelivery[] = [];
  const seenSequences = new Set<number>();
  let lastDeliveredSequence = input.endState.lastDeliveredSequence;
  let cursor: PublishedCursor | null = input.endState.cursor;
  let faulted = false;
  let faultEventIndex: number | undefined;

  for (let index = 0; index < input.events.length; index += 1) {
    const event = input.events[index];
    if (!event) continue;
    const sequence = event.sequence;
    if (!Number.isInteger(sequence) || sequence <= 0) continue;
    if (sequence <= input.endState.lastDeliveredSequence) continue;
    if (seenSequences.has(sequence)) continue;
    if (
      input.faults.shouldFail('fault.interlink.delivery', {
        referenceId: input.referenceId,
        end: input.end,
        eventIndex: index,
        sequence,
      })
    ) {
      faulted = true;
      faultEventIndex = index;
      break;
    }
    seenSequences.add(sequence);
    deliveries.push({
      deliveryId: deterministicDeliveryId(input.referenceId, input.end, sequence),
      referenceId: input.referenceId,
      end: input.end,
      wikiId: event.wikiId,
      event,
      deliveredAt: input.now,
    });
    lastDeliveredSequence = sequence;
    cursor = event.cursor as PublishedCursor;
  }

  if (faulted) {
    const attempts = input.endState.delivery.attempts + 1;
    const state = attempts >= input.maxAttempts ? 'failed' : 'retrying';
    return {
      deliveries,
      faulted: true,
      ...(faultEventIndex !== undefined ? { faultEventIndex } : {}),
      lastDeliveredSequence,
      cursor,
      delivery: {
        state,
        attempts,
        lastAttemptAt: input.now,
        nextAttemptAt: input.now,
        lastRefusal: 'internal_error',
      },
      retriggered: false,
    };
  }

  return {
    deliveries,
    faulted: false,
    lastDeliveredSequence,
    cursor,
    delivery: { state: 'idle', attempts: 0 },
    retriggered: input.endState.delivery.attempts > 0,
  };
}
