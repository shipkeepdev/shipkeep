import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { GITHUB_APP_STORE, type GithubAppStore } from './ports';

/** `github_app.replace` confirms against the name of the organization's App (SPEC 3.6, #844). */
@Injectable()
export class GithubAppConfirmationTarget implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(GITHUB_APP_STORE) private readonly store: GithubAppStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('github_app.replace', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    const app = await this.store.find(request.organizationId);
    return app && String(app.appId) === request.target ? { name: app.name } : null;
  }
}
