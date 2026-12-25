import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import { Injectable } from '@nestjs/common';

import { AppConfig } from '../../../platform/config/app-config';
import { webDirectory } from '../../../platform/http/web-app';
import type { InstallerSource } from '../application/ports';
import { type InstallerPins, installerPins } from '../domain/first-boot';

/** The manifest holds three checksums. */
const MAX_MANIFEST = 4096;

/** The installer among the built files that this control plane serves (ADR 0043). */
@Injectable()
export class BuiltInstaller implements InstallerSource {
  constructor(private readonly config: AppConfig) {}

  async pins(): Promise<InstallerPins | undefined> {
    const directory = webDirectory(this.config);
    if (!directory) return undefined;
    try {
      const file = await open(
        join(directory, 'install', 'manifest.json'),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const buffer = Buffer.alloc(MAX_MANIFEST);
        const { bytesRead } = await file.read(buffer, 0, MAX_MANIFEST, 0);
        return installerPins(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
      } finally {
        await file.close();
      }
    } catch {
      // A build without an installer, as in development.
      return undefined;
    }
  }
}
