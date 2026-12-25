import type {
  DeliveryRetryState,
  LiveLinkEnd,
  LiveLinkEndState,
  LiveLinkState,
  PublishedCursor,
} from '../ports/interlink-port.ts';
import type { InterlinkIdSource } from '../bounds/runtime.ts';

export function idleDeliveryState(): DeliveryRetryState {
  return { state: 'idle', attempts: 0 };
}

export function initialEndState(end: LiveLinkEnd): LiveLinkEndState {
  return {
    end,
    cursor: null,
    lastDeliveredSequence: 0,
    delivery: idleDeliveryState(),
  };
}

export function createLiveLinkState(ids: InterlinkIdSource): LiveLinkState {
  return {
    subscriptionId: ids.next('subscription'),
    changeTriggers: 'either_end',
    source: initialEndState('source'),
    target: initialEndState('target'),
  };
}

export function getEndState(liveLink: LiveLinkState, end: LiveLinkEnd): LiveLinkEndState {
  return end === 'source' ? liveLink.source : liveLink.target;
}

export function updateEndState(
  liveLink: LiveLinkState,
  end: LiveLinkEnd,
  updater: (state: LiveLinkEndState) => LiveLinkEndState,
): LiveLinkState {
  if (end === 'source') {
    return { ...liveLink, source: updater(liveLink.source) };
  }
  return { ...liveLink, target: updater(liveLink.target) };
}

export function resetLiveLinkState(liveLink: LiveLinkState): LiveLinkState {
  return {
    subscriptionId: liveLink.subscriptionId,
    changeTriggers: 'either_end',
    source: initialEndState('source'),
    target: initialEndState('target'),
  };
}
