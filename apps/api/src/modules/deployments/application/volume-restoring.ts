import { Injectable } from '@nestjs/common';
import type { ActionRequest } from '@shipkeep/proto-ts';

import type { RestoredVolume } from '../domain/volumes';

/** What the context that runs the backups does for a deployment that restores volumes. */
export interface RestoringVolumes {
  /** Those the deployment fills from backups. */
  of(deploymentId: string): Promise<readonly RestoredVolume[]>;
  /**
   * What the server of the volume is asked. It holds the key of the backup's target: for an action's
   * payload alone.
   */
  action(restoreId: string, dockerName: string): Promise<ActionRequest['action']>;
  /** The action that does it, whose requests for addresses are then answered. */
  asked(restoreId: string, actionId: string, now: Date): Promise<void>;
  /** Their servers have the data: the previous release stops next. */
  restored(deploymentId: string, now: Date): Promise<void>;
  /** The application runs on it. `previous`: the volume each restore replaced, if any. */
  succeeded(deploymentId: string, previous: ReadonlyMap<string, string>, now: Date): Promise<void>;
}

/**
 * The volumes that a deployment fills before it stops anything (ADR 0038, section 7): a restore in
 * place, on the same server or on another one, is a `recreate` deployment with that step first. The
 * context that runs the backups registers itself here (`use`), since it builds on this one. Every
 * method runs inside the caller's tenant transaction.
 */
@Injectable()
export class VolumeRestoring {
  private source: RestoringVolumes | undefined;

  use(source: RestoringVolumes): void {
    this.source = source;
  }

  /** What restores volumes; a deployment that does needs it. */
  get volumes(): RestoringVolumes {
    if (!this.source) throw new Error('nothing restores volumes here');
    return this.source;
  }
}
