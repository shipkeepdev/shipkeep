import { createServer } from 'node:https';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { localhostTls } from './localhost-tls';

/** What a front does with a request before the service behind it: true once it has answered. */
export type FrontHook = (request: IncomingMessage, response: ServerResponse) => boolean;

/**
 * A plain HTTP test service behind HTTPS on `localhost`, as its clients must reach it. The request
 * is passed on as it came, its Host header included, so that a signature over it still holds. With
 * `address`, it is reached at that address of this machine instead.
 */
export async function httpsFront(
  target: string,
  address?: string,
): Promise<{
  /** `https://localhost:<port>`, or that address in its place. */
  url: string;
  ca: string;
  /** Answers some requests in place of the service; reset it with `undefined`. */
  intercept: (hook: FrontHook | undefined) => void;
  /** Every request received, as `METHOD /path?query`. */
  requests: string[];
  stop: () => Promise<void>;
}> {
  const tls = await localhostTls(address);
  const behind = new URL(target);
  const requests: string[] = [];
  let intercepted: FrontHook | undefined;
  const server = createServer(tls, (incoming, outgoing) => {
    requests.push(`${incoming.method ?? ''} ${incoming.url ?? ''}`);
    if (intercepted?.(incoming, outgoing)) return;
    const passed = request(
      {
        host: behind.hostname,
        port: behind.port,
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    passed.on('error', () => outgoing.destroy());
    incoming.pipe(passed);
  });
  await new Promise<void>((done) => server.listen(0, address ?? '127.0.0.1', done));
  return {
    url: `https://${address ?? 'localhost'}:${String((server.address() as AddressInfo).port)}`,
    ca: tls.cert,
    intercept: (hook) => {
      intercepted = hook;
    },
    requests,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}
