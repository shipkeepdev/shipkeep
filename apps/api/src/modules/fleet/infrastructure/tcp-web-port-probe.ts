import { connect, type Socket } from 'node:net';

import { Injectable } from '@nestjs/common';

import type { WebPortProbe } from '../application/web-reach';
import type { PortState, WebPort } from '../domain/web-reach';

/** A round trip across the world, twice, and one packet sent again. */
const TIMEOUT_MS = 3_000;

/** What the errors of a connection say. Any other is the control plane's own trouble. */
const REFUSALS = new Map<string | undefined, PortState>([
  ['ECONNREFUSED', 'refused'],
  ['ECONNRESET', 'refused'],
  // A firewall that says no instead of saying nothing answers with ICMP.
  ['EHOSTUNREACH', 'silent'],
  ['ETIMEDOUT', 'silent'],
]);

/** Waits for one connection's outcome and closes it: nothing is written, and nothing is read. */
export function connectionState(socket: Socket, timeoutMs = TIMEOUT_MS): Promise<PortState> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      done('silent');
    }, timeoutMs);
    const done = (state: PortState): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };
    socket.once('connect', () => {
      done('open');
    });
    // Stays for the life of the socket: an error after the outcome must not reach the process.
    socket.on('error', (error: NodeJS.ErrnoException) => {
      done(REFUSALS.get(error.code) ?? 'unknown');
    });
  });
}

/** Its caller passes public IP addresses only (`WebReach`), so no name is looked up here. */
@Injectable()
export class TcpWebPortProbe implements WebPortProbe {
  probe(address: string, port: WebPort): Promise<PortState> {
    return connectionState(connect({ host: address, port }));
  }
}
