import { Inject, Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { NODE_STORE, type NodeStore, SERVER_PAIRING_STORE, type ServerPairingStore } from './ports';

/** A name belongs to one server of the organization: one that is there, or one on its way. */
@Injectable()
export class NodeNames {
  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: ServerPairingStore,
  ) {}

  /**
   * Run under `runTenant(organizationId)`: refuses a name that is taken. Of two requests at once
   * for one name, one gets it: the names are held until the transaction ends. The pairing `except`
   * does not count: it is the one the name is for.
   */
  async hold(
    organizationId: string,
    name: string,
    now: Date,
    except: string | null = null,
  ): Promise<void> {
    await this.pairings.lockNames(organizationId);
    if (
      (await this.nodes.findByName(organizationId, name)) ||
      (await this.pairings.nameAwaited(organizationId, name, now, except))
    )
      throw new ConflictError('node_name_taken', `a node named ${name} already exists`, { name });
  }
}
