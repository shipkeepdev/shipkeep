import { describe, expect, it } from 'vitest';

import { recordedUnready, UNREADABLE_UNREADY } from './private-network';

describe("a node's private network report (ADR 0034)", () => {
  it("records the agent's fixed texts as they are, empty included", () => {
    for (const text of [
      '',
      'the agent lacks CAP_NET_BIND_SERVICE for the internal DNS; run the server installer with --migrate yes',
      "the private network's firewall is not set",
      'x'.repeat(200),
    ])
      expect(recordedUnready(text), text).toBe(text);
  });

  it('never records a text that is not one of them', () => {
    for (const text of [
      'x'.repeat(201),
      'line one\nline two',
      'a tab\there',
      '\u001b[31mred',
      'café',
      '\u0000',
    ])
      expect(recordedUnready(text), JSON.stringify(text)).toBe(UNREADABLE_UNREADY);
  });
});
