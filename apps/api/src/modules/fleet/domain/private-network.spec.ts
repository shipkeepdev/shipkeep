import { describe, expect, it } from 'vitest';

import {
  AGENT_UNREADY_REASONS,
  agentReportsPrivateNetwork,
  recordedUnready,
  UNKNOWN_UNREADY,
} from './private-network';

describe("a node's private network report (ADR 0034)", () => {
  it("records the agent's fixed texts as they are, empty included", () => {
    for (const text of ['', ...AGENT_UNREADY_REASONS])
      expect(recordedUnready(text), text).toBe(text);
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
