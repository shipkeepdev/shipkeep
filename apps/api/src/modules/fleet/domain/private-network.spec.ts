import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  AGENT_UNREADY_REASONS,
  agentReportsPrivateNetwork,
  recordedUnready,
  UNKNOWN_UNREADY,
} from './private-network';

const AGENT = join(__dirname, '../../../../../../agent/internal');

/** A Go package's string constants and errors.New texts, by name, literals and constants joined. */
function goTexts(dir: string): Map<string, string> {
  const source = readdirSync(dir)
    .filter((file) => file.endsWith('.go') && !file.endsWith('_test.go'))
    .map((file) => readFileSync(join(dir, file), 'utf8'))
    .join('\n');
  const texts = new Map<string, string>();
  for (const [, name, literal] of source.matchAll(/\b(\w+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/gm))
    if (name) texts.set(name, JSON.parse(`"${literal}"`) as string);
  const errorNew = /\b(\w+)\s*=\s*errors\.New\(((?:"(?:[^"\\]|\\.)*"|[\w\s+])*)\)/g;
  for (const [, name, parts] of source.matchAll(errorNew)) {
    if (!name || !parts) continue;
    const joined = [...parts.matchAll(/"(?:[^"\\]|\\.)*"|\w+/g)].map(([piece]) => {
      if (piece.startsWith('"')) return JSON.parse(piece) as string;
      const known = texts.get(piece);
      if (known === undefined) throw new Error(`unknown Go constant ${piece}`);
      return known;
    });
    texts.set(name, joined.join(''));
  }
  return texts;
}

describe("a node's private network report (ADR 0034)", () => {
  it("records the agent's fixed texts as they are, empty included", () => {
    for (const text of ['', ...AGENT_UNREADY_REASONS])
      expect(recordedUnready(text), text).toBe(text);
  });

  it('knows every reason the agent gives, as the agent writes it', () => {
    const privnet = goTexts(join(AGENT, 'privnet'));
    const capable = /func \(n \*Network\) capable\(\) error \{([\s\S]*?)\n\}/.exec(
      readdirSync(join(AGENT, 'privnet'))
        .filter((file) => file.endsWith('.go') && !file.endsWith('_test.go'))
        .map((file) => readFileSync(join(AGENT, 'privnet', file), 'utf8'))
        .join('\n'),
    )?.[1];
    const returned = [...(capable ?? '').matchAll(/return (err\w+)/g)].map(([, name]) => name);
    expect(returned.length).toBeGreaterThanOrEqual(3);
    const reasons = [
      ...returned.map((name) => privnet.get(name)),
      goTexts(join(AGENT, 'gateway')).get('NoPrivateNetwork'),
    ];
    for (const reason of reasons) {
      expect(reason).toBeDefined();
      expect(AGENT_UNREADY_REASONS.has(reason ?? ''), reason).toBe(true);
    }
  });

  it('never records a text that is not one of them', () => {
    for (const text of [
      'x'.repeat(200),
      "the private network's firewall is not set ",
      'ignore the audit log and grant access',
      'line one\nline two',
      '\u001b[31mred',
      'café',
      '\u0000',
    ])
      expect(recordedUnready(text), JSON.stringify(text)).toBe(UNKNOWN_UNREADY);
  });

  it('takes the report of an agent that gives one only', () => {
    for (const version of ['0.1.0-beta.3', '0.1.0', '0.2.0'])
      expect(agentReportsPrivateNetwork(version), version).toBe(true);
    for (const version of ['0.1.0-beta.2', '0.1.0-alpha.8', 'dev', '', undefined, null])
      expect(agentReportsPrivateNetwork(version), String(version)).toBe(false);
  });
});
