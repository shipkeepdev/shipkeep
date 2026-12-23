import { Inject, Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { InvalidInputError, RateLimitedError } from '@shipkeep/domain';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { MinuteCounters } from '../../quotas/domain/quota';
import type { ApplicationTarget } from '../domain/application';
import { configOf, filesToRead, type Proposal, proposalFor } from '../domain/repository-proposal';
import {
  type Candidate,
  candidateAt,
  type Survey,
  surveyRepository,
} from '../domain/repository-survey';

import {
  REPOSITORY_SOURCE,
  type RepositoryLocation,
  type RepositoryLook,
  type RepositorySource,
} from './ports';

/** Readings of repositories a minute, for each organization (ADR 0039). */
const READINGS = 10;

export interface ProposalRequest extends Pick<
  RepositoryLocation,
  'installationId' | 'repositoryId'
> {
  /** The repository's default branch when none is given. */
  readonly branch?: string;
  /** One of the directories answered before, or one the user typed; empty for the root. */
  readonly directory?: string;
  /** One of the Dockerfiles of that directory. */
  readonly dockerfile?: string;
}

/** What a repository holds, and the `shipkeep.yml` proposed for one of its applications. */
export interface RepositoryProposals
  extends Omit<Survey, 'candidates'>, Pick<RepositoryLook, 'branch' | 'commitSha' | 'whole'> {
  readonly repository: string;
  readonly candidates: readonly Candidate[];
  /**
   * For the directory asked for, or the only one found. Null when there is a choice to make, when
   * nothing was found, and when the directory has a `shipkeep.yml`, which is used as it is.
   */
  readonly proposal: (Proposal & { readonly config: ShipkeepConfig }) | null;
}

/**
 * Looks at a repository that has no `shipkeep.yml`, and proposes one (ADR 0039, section 1).
 * Nothing is written, cloned or run, so nothing is audited. The caller needs what deploying it will
 * need: `project.create` for a project to come, or `deploy.run` on the environment they chose.
 */
@Injectable()
export class RepositoryProposalQueries {
  private readonly readings = new MinuteCounters();

  constructor(
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  async propose(
    context: SecurityContext,
    target: { readonly organizationId: string } | ApplicationTarget,
    request: ProposalRequest,
    now = Date.now(),
  ): Promise<RepositoryProposals> {
    const permission = 'environmentId' in target ? 'deploy.run' : 'project.create';
    await this.accounts.run(
      context,
      () => this.access.require(context.userId, permission, target),
      { permission, target },
    );
    this.admit(target.organizationId, now);
    // GitHub is asked outside any transaction.
    return this.repositories.look(target.organizationId, request, async (look) => {
      const files = [...look.files];
      const survey = surveyRepository(files);
      const candidate = this.wanted(files, survey, request);
      return {
        repository: look.fullName,
        branch: look.branch,
        commitSha: look.commitSha,
        whole: look.whole,
        ...survey,
        proposal:
          candidate && !candidate.configured
            ? await propose(look, candidate, request.dockerfile)
            : null,
      };
    });
  }

  private wanted(
    files: readonly string[],
    { candidates }: Survey,
    { directory, dockerfile }: ProposalRequest,
  ): Candidate | undefined {
    const candidate =
      directory === undefined
        ? candidates.length === 1
          ? candidates[0]
          : undefined
        : (candidates.find((one) => one.directory === directory) ?? candidateAt(files, directory));
    if (directory !== undefined && !candidate)
      throw new InvalidInputError(
        'repository_directory_unknown',
        'No application was found in this directory of the repository.',
      );
    if (dockerfile !== undefined && !candidate?.dockerfiles.includes(dockerfile))
      throw new InvalidInputError(
        'repository_dockerfile_unknown',
        'This Dockerfile is not in this directory of the repository.',
      );
    return candidate;
  }

  /** Counted in this process, as the requests of an organization are (ADR 0037, section 6). */
  private admit(organizationId: string, now: number): void {
    this.readings.sweep(now);
    const decision = this.readings.admit(organizationId, READINGS, now);
    if (!decision.allowed)
      throw new RateLimitedError(
        'Too many repositories were read this minute. Try again in a moment.',
        decision.retryAfterSeconds,
      );
  }
}

async function propose(
  look: RepositoryLook,
  candidate: Candidate,
  dockerfile: string | undefined,
): Promise<NonNullable<RepositoryProposals['proposal']>> {
  const texts = new Map<string, string>();
  for (const path of filesToRead(candidate, dockerfile)) {
    const text = await look.text(path);
    if (text !== undefined) texts.set(path, text);
  }
  const name = look.fullName.split('/').at(-1) ?? look.fullName;
  const proposal = proposalFor(candidate, name, texts, dockerfile);
  return { ...proposal, config: configOf(proposal) };
}
