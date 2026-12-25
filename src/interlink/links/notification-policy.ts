import type { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import type {
  CopyLeakDisclosure,
  LiveLinkLeakDisclosure,
  ReferenceKind,
  ReferenceLeakDisclosure,
} from '../ports/interlink-port.ts';

export interface NotificationPolicy {
  eventDelivery(): 'real_time_outbox';
  changeEventMaxDelaySeconds(): 0;
  notificationDelivery(): 'batched';
  notificationBatchDelaySeconds(): number;
}

export class NotificationPolicyImpl implements NotificationPolicy {
  readonly #limits: InterlinkLimitsAdapter;

  constructor(limits: InterlinkLimitsAdapter) {
    this.#limits = limits;
  }

  eventDelivery(): 'real_time_outbox' {
    return 'real_time_outbox';
  }

  changeEventMaxDelaySeconds(): 0 {
    return 0;
  }

  notificationDelivery(): 'batched' {
    return 'batched';
  }

  notificationBatchDelaySeconds(): number {
    return this.#limits.notificationBatchDelaySeconds();
  }
}

export function liveLinkDisclosure(policy: NotificationPolicy): LiveLinkLeakDisclosure {
  return {
    kind: 'live_link',
    existenceLeak: 'disclosed',
    livenessLeak: 'disclosed',
    eventDelivery: policy.eventDelivery(),
    changeEventMaxDelaySeconds: policy.changeEventMaxDelaySeconds(),
    notificationDelivery: policy.notificationDelivery(),
    notificationBatchDelaySeconds: policy.notificationBatchDelaySeconds(),
    exceptionRef: 'EX-04',
  };
}

export function copyDisclosure(): CopyLeakDisclosure {
  return {
    kind: 'copy',
    existenceLeak: 'none_beyond_publication',
    livenessLeak: 'none',
    livenessChannel: 'none',
    eventDelivery: 'none',
    notificationDelivery: 'not_applicable',
  };
}

export function disclosureForKind(
  kind: ReferenceKind,
  policy: NotificationPolicy,
): ReferenceLeakDisclosure {
  return kind === 'live_link' ? liveLinkDisclosure(policy) : copyDisclosure();
}
