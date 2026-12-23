import { Injectable } from '@nestjs/common';

/**
 * Where each node's agent last connected from, as its socket says, in this process only. It is a
 * suggestion for an administrator (ADR 0039), never the address of a server: behind NAT or a proxy
 * it is another machine's. One small entry for each node that ever connected to this process.
 */
@Injectable()
export class NodeConnections {
  private readonly peers = new Map<string, string>();

  seen(nodeId: string, address: string | undefined): void {
    if (address) this.peers.set(nodeId, address);
  }

  addressOf(nodeId: string): string | undefined {
    return this.peers.get(nodeId);
  }
}
