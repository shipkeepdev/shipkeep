// This endpoint has no credentials, accepts no search input, and forwards no request headers.
const api = 'https://api.github.com/';
const slug = 'shipkeepdev/shipkeep';
const available =
  'is:issue is:open label:"good first issue","help wanted" no:assignee comments:0 -linked:pr -label:blocked -label:needs-decision';
const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'shipkeep-community' };
const isNumber = (n) => Number.isSafeInteger(n) && n > 0;
const validCount = (count) => Number.isSafeInteger(count) && count >= 0;
const allowedUser = (user) =>
  user?.type === 'User' &&
  isNumber(user.id) &&
  /^[a-z0-9-]{1,39}$/i.test(user.login) &&
  user.login.toLowerCase() !== 'samuelmbabhazi';

// The page shows this many people, and their pictures only.
const crew = 11;

function category(labels, description) {
  if (labels.has('documentation')) return 'docs';
  if (
    labels.has('track:agent') &&
    /agent\/internal\/(?:docker|buildkit|volumesize)\//i.test(description)
  )
    return 'docker';
  if (/\b(?:cli|agent)\/|\.go\b|golang|go test/i.test(description)) return 'go';
  if (/apps\/web\/|\bAngular\b/i.test(description)) return 'angular';
  if (/(?:apps\/api|packages)\b|\.ts\b|typescript/i.test(description)) return 'ts';
  if (/Docker|Caddy|container/i.test(description)) return 'docker';
  return 'other';
}

function task(issue) {
  const labels = new Set(issue.labels.map((label) => label.name));
  const first = labels.has('good first issue');
  const description = issue.title + '\n' + (issue.body ?? '').split('## Check')[0];
  const topic = category(labels, description);
  return { id: issue.number, title: issue.title, topic, level: first ? 'first' : 'help' };
}

// The search excludes closing references even if the PR author did not comment on the issue.
export function summarize(issues, merged, date) {
  if (
    ![issues, merged].every(
      (r) => Array.isArray(r.items) && !r.incomplete_results && validCount(r.total_count),
    )
  ) {
    throw new Error('Incomplete GitHub results');
  }
  const stamp = date.toISOString();
  const tasks = issues.items
    .filter(
      (i) =>
        isNumber(i.number) &&
        typeof i.title === 'string' &&
        !i.pull_request &&
        !i.comments &&
        !i.assignees?.length &&
        i.state !== 'closed' &&
        !i.labels.some((l) => ['blocked', 'needs-decision'].includes(l.name)),
    )
    .map(task);
  const changes = merged.items
    .filter(
      (i) =>
        allowedUser(i.user) &&
        isNumber(i.number) &&
        typeof i.title === 'string' &&
        Date.parse(i.pull_request?.merged_at) >= date.getTime() - 31 * 86400000 &&
        Date.parse(i.pull_request?.merged_at) <= date.getTime(),
    )
    .map((i) => ({
      id: i.number,
      title: i.title,
      who: i.user.login,
      userId: i.user.id,
      date: i.pull_request.merged_at,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const people = new Map();
  for (const change of changes) {
    const { userId, who } = change;
    const person = people.get(userId) ?? { userId, who, count: 0, ids: [] };
    person.count++;
    if (person.ids.length < 3) person.ids.push(change.id);
    people.set(userId, person);
  }
  const authors = [...people.values()].sort(
    (a, b) => b.count - a.count || a.who.localeCompare(b.who, 'en'),
  );
  return {
    stamp,
    tasks,
    authors: authors.slice(0, crew),
    people: authors.length,
    merged: changes.length,
    changes: changes.slice(0, 6),
    partialTasks: issues.total_count > issues.items.length,
    partialChanges: merged.total_count > merged.items.length,
  };
}

export async function readCommunity(request = fetch, date = new Date()) {
  const since = new Date(date.getTime() - 31 * 86400000).toISOString().slice(0, 10);
  const query = async (q) => {
    const params = new URLSearchParams({
      q: 'repo:' + slug + ' ' + q,
      sort: 'updated',
      order: 'desc',
      per_page: '100',
    });
    const res = await request(api + 'search/issues?' + params, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error('GitHub unavailable');
    return res.json();
  };
  const [issues, merged] = await Promise.all([
    query(available),
    query(
      'is:pr is:merged merged:>=' +
        since +
        ' -author:samuelmbabhazi -author:app/renovate -author:app/dependabot',
    ),
  ]);
  return summarize(issues, merged, date);
}

let last,
  retry = 0,
  loading;
async function current() {
  if (Date.now() >= retry) {
    loading ??= readCommunity()
      .then((data) => {
        last = data;
        retry = Date.now() + 300000;
      })
      .catch(() => {
        retry = Date.now() + 60000;
      })
      .finally(() => {
        loading = undefined;
      });
    await loading;
  }
  return last && Date.now() - Date.parse(last.stamp) < 900000 ? last : null;
}

// Restrict the image origin, ids, dimensions, formats and payload. No third-party browser requests.
export async function avatar(raw, data, request = fetch) {
  if (
    !/^[1-9]\d{0,14}$/.test(raw) ||
    !data.authors.slice(0, crew).some((person) => String(person.userId) === raw)
  )
    return null;
  const res = await request('https://avatars.githubusercontent.com/u/' + raw + '?s=80', {
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
    headers: { 'User-Agent': 'shipkeep-community' },
  });
  const type = res.headers.get('content-type')?.split(';')[0];
  if (!res.ok || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) return null;
  const chunks = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.byteLength;
    if (size > 100000) return null;
    chunks.push(part);
  }
  return size ? { type, bytes: Buffer.concat(chunks) } : null;
}

export default async function serve(req, res) {
  const send = (status, type, body, cache = 'no-store') => {
    res.writeHead(status, {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': cache,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return send(405, 'text/plain', '');
  }
  const params = new URL(req.url, 'https://shipkeep.dev').searchParams;
  if (params.size && !(params.has('avatar') && params.size === 1))
    return send(400, 'text/plain', '');
  const data = await current();
  if (!data) return send(503, 'application/json', '{}', 'public, max-age=0, s-maxage=30');
  if (params.has('avatar')) {
    const image = await avatar(params.get('avatar'), data).catch(() => null);
    if (!image) return send(404, 'text/plain', '');
    return send(200, image.type, image.bytes, 'public, max-age=3600, s-maxage=86400');
  }
  return send(
    200,
    'application/json; charset=utf-8',
    JSON.stringify(data),
    'public, max-age=30, s-maxage=300',
  );
}
