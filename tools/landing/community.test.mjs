import test from 'node:test';
import assert from 'node:assert/strict';
import { avatar, readCommunity, summarize } from '../../apps/landing/api/community.mjs';

const now = new Date('2026-12-05T01:30:00Z');
const list = (items) => ({ total_count: items.length, items });
const task = {
  number: 100,
  title: 'Task',
  body: 'See apps/web/src/app/example.ts',
  labels: [{ name: 'good first issue' }],
};
const pr = (login, id, number, day = '2026-12-03') => ({
  number,
  title: login,
  user: { login, id, type: 'User' },
  pull_request: { merged_at: day + 'T22:00:00Z' },
});

test('exclude claimed, blocked, discussed and closed tasks, preserve literal issue titles', () => {
  const issues = list([
    task,
    {
      ...task,
      number: 42,
      title: '<img onerror=alert(1)>',
      labels: [{ name: 'help wanted' }],
      body: 'agent/test.go',
    },
    { ...task, state: 'closed' },
    { ...task, comments: 1 },
    { ...task, assignees: [{}] },
    { ...task, labels: [{ name: 'blocked' }] },
    { ...task, pull_request: {} },
    { ...task, labels: [{ name: 'needs-decision' }] },
  ]);
  const { tasks } = summarize(issues, list([]), now);
  assert.deepEqual(
    tasks.map((t) => [t.id, t.level, t.topic]),
    [
      [100, 'first', 'angular'],
      [42, 'help', 'go'],
    ],
  );
  assert.equal(tasks[1].title, issues.items[1].title);
});

test('count the last 31 days by account id, not PRs opened or updated', () => {
  const merged = list([
    pr('A', 1, 2),
    pr('B', 2, 4, '2026-11-30'),
    pr('B', 2, 3, '2026-11-03'),
    pr('A', 1, 8, '2026-12-04'),
    pr('C', 3, 1),
    pr('samuelmbabhazi', 42, 40),
    pr('bot[bot]', 55, 33),
    pr('D', 4, 6),
    { ...pr('Bot', 90, 90), user: { type: 'Bot' } },
    pr('bad/name', 32, 10),
  ]);
  const { authors, changes, people, merged: total } = summarize(list([]), merged, now);
  assert.deepEqual(
    authors.map((p) => [p.who, p.count, p.ids]),
    [
      ['A', 2, [8, 2]],
      ['B', 1, [4]],
      ['C', 1, [1]],
      ['D', 1, [6]],
    ],
  );
  assert.deepEqual([people, total], [4, 5]);
  assert.equal(changes[0].id, 8);
  assert.equal(changes.at(-1).id, 4);
});

test('a long crew is cut to the containers of the page, and still counted whole', () => {
  const many = Array.from({ length: 14 }, (_, i) => pr('u' + i, i + 1, i + 1));
  const busy = Array.from({ length: 5 }, (_, i) => pr('busy', 99, 50 + i));
  const { authors, people } = summarize(list([]), list([...many, ...busy]), now);
  assert.equal(authors.length, 11);
  assert.equal(people, 15);
  assert.deepEqual([authors[0].count, authors[0].ids.length], [5, 3]);
});

test('count limits are explicit and partial GitHub searches are not presented as complete', () => {
  assert.throws(() => summarize({ ...list([]), incomplete_results: true }, list([]), now));
  assert.ok(summarize({ ...list([task]), total_count: 108 }, list([]), now).partialTasks);
});

test('the board requests only public, actionable issues and merged changes', async () => {
  const queries = [];
  await readCommunity(async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, undefined);
    queries.push(target.searchParams.get('q'));
    return Response.json(list([]));
  }, now);
  assert.ok(queries[0].includes('no:assignee comments:0 -linked:pr'));
  assert.ok(queries[1].includes('is:merged merged:>=2026-11-04'));
  await assert.rejects(readCommunity(async () => new Response(null, { status: 403 }), now));
});

test('avatar lookup accepts only displayed ids and bounded raster images', async () => {
  const data = { authors: [{ userId: 42 }] };
  for (const id of ['0', '42/../45', '43', '42?x', '0x2a', '-42', '42.0'])
    assert.equal(await avatar(id, data, () => assert.fail('external request')), null);
  const img = (size, type = 'image/png') =>
    new Response(new Uint8Array(size), { headers: { 'Content-Type': type } });
  assert.equal(await avatar('42', data, () => img(8, 'image/svg+xml')), null);
  assert.equal(await avatar('42', data, () => img(100001)), null);
  assert.equal(
    (
      await avatar('42', data, (url) => {
        assert.equal(url, 'https://avatars.githubusercontent.com/u/42?s=80');
        return img(12);
      })
    ).bytes.length,
    12,
  );
});

test('package lib paths stay TypeScript, agent sources are Go, docs keep their own category', () => {
  const issues = list([
    { ...task, body: 'packages/domain/src/lib/schedule.spec.ts' },
    { ...task, number: 101, body: 'agent/internal/docker/stats.go' },
    {
      ...task,
      number: 103,
      body: 'agent/internal/buildkit/printer.go',
      labels: [{ name: 'track:agent' }, { name: 'help wanted' }],
    },
    {
      ...task,
      number: 102,
      body: 'go test ./cli/...',
      labels: [{ name: 'documentation' }, { name: 'good first issue' }],
    },
  ]);
  assert.deepEqual(
    summarize(issues, list([]), now).tasks.map((item) => item.topic),
    ['ts', 'go', 'docker', 'docs'],
  );
});
test('the HTTP handler shares cold reads, validates query keys and supports HEAD', async (t) => {
  const { default: serve } = await import('../../apps/landing/api/community.mjs');
  const hit = t.mock.method(globalThis, 'fetch', async () => Response.json(list([])));
  const handle = async (method, url = '/api/community') => {
    const res = {
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v;
      },
      writeHead(status, headers) {
        this.status = status;
        Object.assign(this.headers, headers);
      },
      end(value) {
        this.body = value;
      },
    };
    await serve({ method, url }, res);
    return res;
  };
  assert.equal((await handle('POST')).status, 405);
  assert.equal((await handle('GET', '/api/community?other=12')).status, 400);
  assert.equal((await handle('GET', '/api/community?avatar=1&avatar=2')).status, 400);
  assert.equal(hit.mock.callCount(), 0);
  const [a, b] = await Promise.all([handle('GET'), handle('HEAD')]);
  assert.equal(hit.mock.callCount(), 2);
  assert.equal(a.status, 200);
  assert.deepEqual(JSON.parse(a.body).tasks, []);
  assert.match(a.headers['Cache-Control'], /s-maxage=300/);
  assert.equal(b.status, 200);
  assert.equal(b.body, undefined);
  assert.equal((await handle('GET', '/api/community?avatar=42')).status, 404);
  assert.equal(hit.mock.callCount(), 2);
});
