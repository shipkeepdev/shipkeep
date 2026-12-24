import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { GITHUB_APP_STORE, type GithubAppStore } from './ports';

/**
 * `github_app.replace` and `github_app.remove` confirm against the name of the App they are about,
 * one of the organization's (SPEC 3.6, #844, ADR 0042).
 */
@Injectable()
export class GithubAppConfirmationTarget implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(GITHUB_APP_STORE) private readonly store: GithubAppStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('github_app.replace', this);
    this.targets.register('github_app.remove', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    const apps = await this.store.apps(request.organizationId);
    const app = apps.find(({ appId }) => String(appId) === request.target);
    return app ? { name: app.name } : null;
  }
}
