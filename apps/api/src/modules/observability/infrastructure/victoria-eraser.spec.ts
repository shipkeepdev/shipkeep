import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { activeFor, VictoriaEraser } from './victoria-eraser';

const ORG = '01900000-0000-7000-8000-00000000000a';

/** VictoriaMetrics and VictoriaLogs as far as the eraser speaks to them, on loopback. */
async function fake(answers: {
  tasks?: string;
  lines?: string;
  status?: number;
}): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(`${request.method ?? ''} ${url.pathname} ${url.searchParams.toString()}`);
    response.statusCode = answers.status ?? (url.pathname.includes('delete_series') ? 204 : 200);
    if (url.pathname === '/delete/active_tasks') response.end(answers.tasks ?? '[]');
    else if (url.pathname === '/select/logsql/query') response.end(answers.lines ?? '');
    else if (url.pathname === '/delete/run_task') response.end('{"task_id":"1"}');
    else response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

const signal = () => new AbortController().signal;

describe('VictoriaEraser', () => {
  it('deletes the organization’s series by its label', async () => {
    const store = await fake({});
    try {
      await expect(
        new VictoriaEraser(store.url, undefined).deleteMetrics(ORG, signal()),
      ).resolves.toBe('deleted');
      expect(store.requests).toEqual([
        `POST /api/v1/admin/tsdb/delete_series ${new URLSearchParams({
          'match[]': `{organization_id="${ORG}"}`,
        }).toString()}`,
      ]);
    } finally {
      await store.close();
    }
  });

  it('starts a deletion task for the organization’s lines, then follows it to its end', async () => {
    const left = await fake({ lines: '{"_msg":"x"}\n' });
    try {
      await expect(new VictoriaEraser(undefined, left.url).deleteLogs(ORG, signal())).resolves.toBe(
        'running',
      );
      expect(left.requests.map((request) => request.split(' ')[1])).toEqual([
        '/delete/active_tasks',
        '/select/logsql/query',
        '/delete/run_task',
      ]);
      expect(left.requests[2]).toContain(
        new URLSearchParams({ filter: `{org="${ORG}"}` }).toString(),
      );
    } finally {
      await left.close();
    }
    const running = await fake({ tasks: `[{"task_id":"1","filter":"{org=\\"${ORG}\\"}"}]` });
    try {
      await expect(
        new VictoriaEraser(undefined, running.url).deleteLogs(ORG, signal()),
      ).resolves.toBe('running');
      // A task under way is waited for: no second one starts.
      expect(running.requests).toHaveLength(1);
    } finally {
      await running.close();
    }
    const done = await fake({});
    try {
      await expect(new VictoriaEraser(undefined, done.url).deleteLogs(ORG, signal())).resolves.toBe(
        'deleted',
      );
    } finally {
      await done.close();
    }
  });

  it('says when no store is configured, and fails on a store that refuses', async () => {
    const eraser = new VictoriaEraser(undefined, undefined);
    await expect(eraser.deleteMetrics(ORG, signal())).resolves.toBe('not_configured');
    await expect(eraser.deleteLogs(ORG, signal())).resolves.toBe('not_configured');
    const broken = await fake({ status: 500 });
    try {
      const failing = new VictoriaEraser(broken.url, broken.url);
      await expect(failing.deleteMetrics(ORG, signal())).rejects.toThrow(
        'observability store unavailable',
      );
      await expect(failing.deleteLogs(ORG, signal())).rejects.toThrow(
        'observability store unavailable',
      );
    } finally {
      await broken.close();
    }
  });

  it.each([`${ORG}"} or {app=~".*`, `${ORG}\n`, '*', '', ORG.toUpperCase()])(
    'refuses %j as an organization before any request',
    async (id) => {
      const store = await fake({});
      try {
        const eraser = new VictoriaEraser(store.url, store.url);
        await expect(eraser.deleteMetrics(id, signal())).rejects.toThrow('not an organization id');
        await expect(eraser.deleteLogs(id, signal())).rejects.toThrow('not an organization id');
        expect(store.requests).toEqual([]);
      } finally {
        await store.close();
      }
    },
  );

  it('reads the active tasks strictly', () => {
    expect(activeFor('[]', ORG)).toBe(false);
    expect(activeFor('', ORG)).toBe(false);
    expect(activeFor(`[{"filter":"{org=\\"other\\"}"}]`, ORG)).toBe(false);
    expect(() => activeFor('{"tasks":[]}', ORG)).toThrow();
    expect(() => activeFor('not json', ORG)).toThrow();
  });
});
