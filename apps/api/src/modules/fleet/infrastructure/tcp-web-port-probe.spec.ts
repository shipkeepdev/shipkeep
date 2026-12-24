import { once } from 'node:events';
import { type AddressInfo, connect, createServer, Socket } from 'node:net';

import { connectionState } from './tcp-web-port-probe';

describe('connectionState', () => {
  it('is open when something listens, which receives nothing', async () => {
    const received: Buffer[] = [];
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.on('data', (data) => received.push(data));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const accepted = once(server, 'connection') as Promise<[Socket]>;
    expect(await connectionState(connect({ host: '127.0.0.1', port }))).toBe('open');
    const [peer] = await accepted;
    if (!peer.destroyed) await once(peer, 'close');
    expect(received).toEqual([]);
    server.close();
    await once(server, 'close');
    // The same port, now that nothing listens on it.
    expect(await connectionState(connect({ host: '127.0.0.1', port }))).toBe('refused');
  });

  it('is silent when nothing comes back, and closes the connection', async () => {
    const socket = new Socket();
    expect(await connectionState(socket, 10)).toBe('silent');
    expect(socket.destroyed).toBe(true);
    // An error that comes too late changes nothing, and reaches nobody.
    expect(() => socket.emit('error', new Error('late'))).not.toThrow();
  });

  it.each([
    ['EHOSTUNREACH', 'silent'],
    ['ETIMEDOUT', 'silent'],
    ['ECONNRESET', 'refused'],
    ['ENETUNREACH', 'unknown'],
    ['EADDRNOTAVAIL', 'unknown'],
    ['EMFILE', 'unknown'],
    ['constructor', 'unknown'],
  ])('reads %s as %s', async (code, state) => {
    const socket = new Socket();
    const outcome = connectionState(socket);
    socket.emit('error', Object.assign(new Error(code), { code }));
    expect(await outcome).toBe(state);
  });
});
