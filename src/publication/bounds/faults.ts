export type PublicationFaultPoint =
  | 'fault.publication.event_emit'
  | 'fault.publication.delete_sweep'
  | 'fault.discovery.advertise';

export interface PublicationFaultInjector {
  isActive(point: PublicationFaultPoint): boolean;
}

export const noPublicationFaults: PublicationFaultInjector = {
  isActive: () => false,
};

export class InMemoryFaultInjector implements PublicationFaultInjector {
  readonly #active = new Set<PublicationFaultPoint>();

  inject(point: PublicationFaultPoint): void {
    this.#active.add(point);
  }

  clear(point?: PublicationFaultPoint): void {
    if (point === undefined) this.#active.clear();
    else this.#active.delete(point);
  }

  isActive(point: PublicationFaultPoint): boolean {
    return this.#active.has(point);
  }
}
