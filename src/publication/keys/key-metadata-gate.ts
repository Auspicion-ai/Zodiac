import type {
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  Outcome,
  PublicationRefusalName,
  ResolvedAuthority,
} from '../ports/publication-port.ts';
import { refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';

export class KeyMetadataGate {
  readonly #keyCustody: KeyCustodyPort;
  readonly #timeout: TimeoutSeam;

  constructor(keyCustody: KeyCustodyPort, timeout: TimeoutSeam) {
    this.#keyCustody = keyCustody;
    this.#timeout = timeout;
  }

  async readMetadata(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly operation: string;
  }): Promise<Outcome<KeyRecord>> {
    if (this.#timeout.expired(input.operation)) {
      return refuseOutcome('upstream_unavailable', {
        field: 'key',
        subject: input.authority.wikiId,
      });
    }
    try {
      const result = await this.#keyCustody.getKeyRecord({
        ctx: input.ctx,
        authority: input.authority,
      });
      if (!result.ok) {
        return refuseOutcome(sanitizeRefusal(result.refusal, 'upstream_unavailable'), {
          field: 'key',
          subject: input.authority.wikiId,
        });
      }
      return { ok: true, value: result.value };
    } catch {
      return refuseOutcome('upstream_unavailable', {
        field: 'key',
        subject: input.authority.wikiId,
      });
    }
  }
}
