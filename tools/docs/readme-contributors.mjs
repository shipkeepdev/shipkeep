// Writes the faces of the README's "Contributors" section: everyone outside the maintainers whose pull
// request was merged, in order of arrival. Run by hand, after a release: `node tools/docs/readme-contributors.mjs`.
// It reads the public GitHub API, with GITHUB_TOKEN when it is set. GitHub serves the pictures itself, so a face
// follows its owner's choice, and nobody else learns who reads the README.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PULLS = 'https://api.github.com/repos/shipkeepdev/shipkeep/pulls?state=closed&per_page=100';
const MAINTAINERS = new Set(['samuelmbabhazi']);
const START = '<!-- contributors:start, written by tools/docs/readme-contributors.mjs -->';
const END = '<!-- contributors:end -->';

/** The people behind these pull requests, by the date of the first one that was merged. */
export function contributors(pulls) {
  const people = new Map();
  const merged = pulls
    .filter((pull) => pull.merged_at && pull.user?.type === 'User')
    .sort((a, b) => a.merged_at.localeCompare(b.merged_at));
  for (const { user } of merged) {
    if (MAINTAINERS.has(user.login.toLowerCase())) continue;
    if (!/^[a-z0-9-]{1,39}$/i.test(user.login) || !Number.isSafeInteger(user.id))
      throw new Error('GitHub answered with an unexpected account');
    // The login of today: an account that was renamed keeps its id.
    people.set(user.id, { id: user.id, login: user.login });
  }
  return [...people.values()];
}

/** The README with these people between the two markers. */
export function withFaces(readme, people) {
  const [start, end] = [readme.indexOf(START), readme.indexOf(END)];
  if (start < 0 || end < start) throw new Error('The README has no contributors markers');
  const faces = people.map(
    ({ id, login }) =>
      `  <a href="https://github.com/${login}"><img src="https://avatars.githubusercontent.com/u/${id}?s=112" width="56" height="56" alt="${login}" title="${login}"></a>`,
  );
  return `${readme.slice(0, start)}${START}\n<p>\n${faces.join('\n')}\n</p>\n${readme.slice(end)}`;
}

async function closedPulls() {
  const token = process.env.GITHUB_TOKEN;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'shipkeep-readme',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const pulls = [];
  for (let page = 1; ; page++) {
    const response = await fetch(`${PULLS}&page=${page}`, { headers });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const found = await response.json();
    pulls.push(...found);
    if (found.length < 100) return pulls;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = new URL('../../README.md', import.meta.url);
  const people = contributors(await closedPulls());
  await writeFile(path, withFaces(await readFile(path, 'utf8'), people));
  console.log(`${people.length} contributors in the README`);
}
