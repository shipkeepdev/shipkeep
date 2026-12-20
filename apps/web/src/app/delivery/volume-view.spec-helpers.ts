import { type Volume } from './delivery-api';

/** A volume at two thirds of its size, as the API answers it. */
export const DEFAULT_VOLUME: Volume = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000d1',
  name: 'uploads',
  nodeId: '0190f5a8-7b1c-7e2d-8f3a-0000000000d2',
  nodeName: 'edge-1',
  sizeBytes: 5 * 2 ** 30,
  usedBytes: 3.4 * 2 ** 30,
  measuredAt: '2026-12-19T10:00:00Z',
  usage: 'ok',
  detachedAt: null,
  serverRemoved: false,
  removal: null,
};
