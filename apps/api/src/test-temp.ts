import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Runs once for a whole run (vitest `globalSetup`): what its tests write in the temporary directory
 * goes into one folder, removed at the end whatever they left there. The test processes start later
 * and take TMPDIR from this one.
 */
export default function ownTemporaryDirectory(): () => void {
  const before = process.env['TMPDIR'];
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'shipkeep-tests-'));
  process.env['TMPDIR'] = directory;
  return () => {
    if (before === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = before;
    rmSync(directory, { recursive: true, force: true });
  };
}
