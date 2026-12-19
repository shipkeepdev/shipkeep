import { Inject, Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import {
  CONFIRMATION_KEY_PROVIDER,
  type ConfirmationKeyProvider,
} from '../../fleet/application/ports';
import { compactToken, confirmationClaims, signingInput } from '../domain/confirmation-token';

/**
 * The confirmations agents check themselves before they destroy data (SPEC 3.6): bound to what the
 * server knows, a volume's name in Docker, and spent in the agent's journal. Sign one only for a
 * person whose own confirmation of that deletion was just consumed, in the same transaction, and
 * send it to the agent alone: it is never answered to anyone.
 */
@Injectable()
export class AgentConfirmations {
  constructor(@Inject(CONFIRMATION_KEY_PROVIDER) private readonly keys: ConfirmationKeyProvider) {}

  /** Confirms the removal of one volume, by its name in Docker, until `expiresAt`. */
  async volumeRemoval(
    organizationId: string,
    dockerName: string,
    userId: string,
    now: Date,
  ): Promise<{ token: Secret; expiresAt: Date }> {
    const claims = confirmationClaims({
      id: uuidv7(),
      request: { organizationId, action: 'volume.remove', target: dockerName },
      userId,
      now,
    });
    const message = signingInput(claims);
    const signature = await this.keys.signConfirmation(Buffer.from(message, 'utf8'));
    return {
      token: new Secret(compactToken(message, signature)),
      expiresAt: new Date(claims.exp * 1000),
    };
  }
}
