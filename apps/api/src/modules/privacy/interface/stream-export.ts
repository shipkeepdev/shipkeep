import { once } from 'node:events';

import type { Response } from 'express';

/**
 * Writes an export as it is read, waiting whenever the client is slower than the database: none of
 * it is held in memory. Headers go once the first piece is ready, so a failure before it is an
 * ordinary error answer; a failure after it cuts the response short, which the client sees as an
 * incomplete download, never as a complete one.
 */
export async function streamExport(
  response: Response,
  contentType: string,
  filename: string,
  pieces: AsyncIterable<string>,
): Promise<void> {
  let started = false;
  try {
    for await (const piece of pieces) {
      if (!started) {
        response.status(200);
        response.setHeader('Content-Type', `${contentType}; charset=utf-8`);
        response.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        response.setHeader('X-Content-Type-Options', 'nosniff');
        started = true;
      }
      if (response.destroyed) return;
      if (!response.write(piece)) await once(response, 'drain');
    }
  } catch (error: unknown) {
    if (!started) throw error;
    response.destroy();
    return;
  }
  if (!started) {
    response.status(200);
    response.setHeader('Content-Type', `${contentType}; charset=utf-8`);
  }
  response.end();
}
