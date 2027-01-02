import assert from 'node:assert/strict';
import test from 'node:test';

import { contributors, withFaces } from './readme-contributors.mjs';

const pull = (login, id, merged_at, type = 'User') => ({
  pull_request: { merged_at },
  user: { login, id, type },
});

test('everyone merged once, in order of arrival, without bots nor maintainers', () => {
  const people = contributors([
    pull('late', 3, '2026-12-03T00:00:00Z'),
    pull('first-again', 1, '2026-12-04T00:00:00Z'),
    pull('first', 1, '2026-12-01T00:00:00Z'),
    pull('closed', 4, null),
    pull('renovate[bot]', 5, '2026-12-02T00:00:00Z', 'Bot'),
    pull('samuelmbabhazi', 6, '2026-12-02T00:00:00Z'),
    { pull_request: { merged_at: '2026-12-02T00:00:00Z' }, user: null },
  ]);
  assert.deepEqual(people, [
    { id: 1, login: 'first-again' },
    { id: 3, login: 'late' },
  ]);
});

test('a login that is not one never reaches the README', () => {
  assert.throws(() => contributors([pull('"><img src=x>', 7, '2026-12-01T00:00:00Z')]));
});

test('only what is between the markers changes', () => {
  const start = '<!-- contributors:start, written by tools/docs/readme-contributors.mjs -->';
  const readme = `before\n${start}\nold\n<!-- contributors:end -->\nafter\n`;
  const written = withFaces(readme, [{ id: 1, login: 'first' }]);
  assert.match(written, /^before\n/);
  assert.match(written, /href="https:\/\/github\.com\/first"/);
  assert.match(written, /\n<!-- contributors:end -->\nafter\n$/);
  assert.doesNotMatch(written, /old/);
  assert.equal(withFaces(written, [{ id: 1, login: 'first' }]), written);
  assert.throws(() => withFaces('no markers', []));
});
