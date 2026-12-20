import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';

import type { Response } from 'express';

import { streamExport } from './stream-export';

/** Pieces read one by one, and whether whoever reads them said it was done. */
function source(count: number, size = 1) {
  const seen = { read: 0, closed: false };
  async function* pieces() {
    try {
      for (; seen.read < count; seen.read++) yield await Promise.resolve('x'.repeat(size));
    } finally {
      seen.closed = true;
    }
  }
  return { seen, pieces: pieces() };
}

/** A response whose client takes nothing until it is told to. */
class SlowResponse extends EventEmitter {
  destroyed = false;
  ended = false;
  status = () => this;
  setHeader = () => this;
  write = () => false;
  end = () => {
    this.ended = true;
  };
  destroy = () => {
    this.destroyed = true;
  };
  listening = () =>
    this.listenerCount('drain') + this.listenerCount('close') + this.listenerCount('error');
}
const start = (response: SlowResponse, pieces: AsyncIterable<string>) =>
  streamExport(response as unknown as Response, 'application/x-ndjson', 'export.jsonl', pieces);

describe('streamExport', () => {
  it('waits for the client, then goes on to the end, and leaves nothing behind', async () => {
    const response = new SlowResponse();
    const { seen, pieces } = source(3);
    const done = start(response, pieces);
    for (let turn = 0; turn < 3; turn++) {
      await vi.waitUntil(() => response.listenerCount('drain') === 1);
      response.emit('drain');
    }
    await done;
    expect(seen).toEqual({ read: 3, closed: true });
    expect(response.ended).toBe(true);
    expect(response.listening()).toBe(0);
  });

  // #865: a connection that closes never drains.
  it('stops, and closes what it reads, when the client leaves while it waits', async () => {
    const response = new SlowResponse();
    const { seen, pieces } = source(1000);
    const done = start(response, pieces);
    await vi.waitUntil(() => response.listenerCount('drain') === 1);
    response.destroyed = true;
    response.emit('close');
    await done;
    expect(seen).toEqual({ read: 0, closed: true });
    expect(response.ended).toBe(false);
    expect(response.listening()).toBe(0);
  });

  it('cuts the answer short when the connection fails, or the reading does', async () => {
    const response = new SlowResponse();
    const { seen, pieces } = source(1000);
    const done = start(response, pieces);
    await vi.waitUntil(() => response.listenerCount('drain') === 1);
    response.emit('error', new Error('write ECONNRESET'));
    await done;
    expect(seen.closed).toBe(true);
    expect(response.destroyed).toBe(true);
    expect(response.listening()).toBe(0);
  });

  it('ends promptly for a real client that leaves a large export', async () => {
    const { seen, pieces } = source(1_000_000, 64 * 1024);
    let handled: Promise<void> | undefined;
    const server: Server = createServer((_request, answer) => {
      const response = Object.assign(answer, {
        status: () => response,
      }) as unknown as Response;
      handled = streamExport(response, 'application/x-ndjson', 'export.jsonl', pieces);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolve, reject) => {
        const request = get({ host: '127.0.0.1', port }, (answer) => {
          // Reads the start, then nothing more: the server has to wait.
          answer.once('data', () => {
            answer.pause();
            setTimeout(() => {
              request.destroy();
              resolve();
            }, 50);
          });
          answer.on('error', () => undefined);
        });
        request.on('error', reject);
      });
      await handled;
      expect(seen.closed).toBe(true);
      expect(seen.read).toBeLessThan(1000);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
