import type { INestApplication } from '@nestjs/common';

import { NodeLiveness } from '../modules/fleet/application/node-liveness';

/**
 * Heartbeats for nodes without an agent, so that a suite that takes longer than 15 seconds does not
 * see them go away (SPEC 5.2). Returns what stops them.
 */
export function keepConnected(
  app: INestApplication,
  organizationId: string,
  nodeIds: readonly string[],
): () => void {
  const timer = setInterval(() => {
    for (const nodeId of nodeIds)
      // One that fails as the suite ends says nothing of the test.
      void app
        .get(NodeLiveness)
        .heartbeat({ organizationId, nodeId, serial: '' })
        .catch(() => undefined);
  }, 4_000);
  return () => {
    clearInterval(timer);
  };
}
