import { Injectable } from '@nestjs/common';
import type { Hello } from '@shipkeep/proto-ts';

import type { NodeIdentity } from '../domain/node-identity';

export type HelloHandler = (identity: NodeIdentity, hello: Hello) => Promise<void>;

/**
 * Hands an agent's Hello, once the fleet recorded it, to the contexts that answer it: deployments
 * for the private network set (ADR 0034). Those contexts depend on fleet, so they register here,
 * as for state reports.
 */
@Injectable()
export class NodeHellos {
  private readonly handlers: HelloHandler[] = [];

  register(handler: HelloHandler): void {
    this.handlers.push(handler);
  }

  /**
   * Every handler sees the Hello, even when an earlier one fails, so that one context's outage
   * does not hide it from the others. The first failure is then rethrown.
   */
  async deliver(identity: NodeIdentity, hello: Hello): Promise<void> {
    let failure: Error | undefined;
    for (const handler of this.handlers) {
      try {
        await handler(identity, hello);
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error('hello handler failed');
      }
    }
    if (failure) throw failure;
  }
}
