import { IdentityRequestError, type RequestProblem } from '../identity/identity-api';

/** What each refusal means here, in the words of the screen (ADR 0039). */
const REFUSALS: Readonly<Partial<Record<string, string>>> = {
  github_app_missing: 'Create the GitHub App first, from the integrations.',
  github_installation_unavailable:
    'The GitHub App is no longer installed there, or GitHub suspended it.',
  github_repository_unavailable:
    'The GitHub App does not reach this repository: add it to the installation on GitHub.',
  github_branch_not_found: 'This branch does not exist in the repository.',
  invalid_branch: 'This is not a branch name Git allows.',
  repository_directory_unknown:
    'No application was found in this directory: neither a Dockerfile nor a language Shipkeep knows.',
  repository_dockerfile_unknown:
    'This Dockerfile is no longer in the repository: read it again to choose another one.',
  config_file_exists:
    'A shipkeep.yml appeared in this directory meanwhile. Read the repository again: it is used as it is.',
  repository_config_missing:
    'This directory no longer has a shipkeep.yml. Read the repository again.',
  invalid_application_config: 'The shipkeep.yml in the repository is invalid.',
  unsupported_build_type:
    'Its shipkeep.yml asks for a build Shipkeep does not run yet: use dockerfile, railpack or image.',
  application_name_taken: 'An application with this name already exists in the environment.',
  domain_taken: 'Another application already uses one of its domains.',
  domain_reserved: 'One of its domains is the control plane’s own address.',
  project_name_unavailable:
    'A project with this name already exists. Choose another name, or choose the existing one.',
  environment_name_unavailable:
    'The project has an environment with this name already. Choose another name, or choose the existing one.',
  secrets_missing:
    'Its shipkeep.yml needs secrets this environment does not have yet: fill them in.',
  secret_already_set:
    'Another person set some of these secrets meanwhile. The values of the environment are used: check them, then deploy.',
  databases_missing: 'The environment has no database with that name.',
  databases_not_running: 'A database it uses is not running. Start it, then deploy.',
  legal_acceptance_required: 'Accept the updated terms of service to continue.',
  backup_target_missing:
    'Its shipkeep.yml backs a volume up, and the organization has no backup storage: an administrator adds one first.',
};
/** Reading the repository again is what settles these. */
const READ_AGAIN = new Set([
  'config_file_exists',
  'repository_config_missing',
  'repository_directory_unknown',
  'repository_dockerfile_unknown',
]);

export interface Refusal {
  readonly text: string;
  readonly problem?: RequestProblem;
  readonly readAgain: boolean;
}

/** The API answers "not found" for what an account may not do, as for what is not there. */
export function notAllowed(error: unknown): boolean {
  return (
    error instanceof IdentityRequestError &&
    (error.status === 403 || error.problem?.code === 'resource_not_found')
  );
}
const NOT_ALLOWED =
  'You may not deploy there, or it no longer exists. Choose another project or environment.';

/** Null for an error that says nothing of whether something was done. */
export function launchRefusal(error: unknown): Refusal | null {
  if (!(error instanceof IdentityRequestError)) return null;
  const { problem } = error;
  const text = notAllowed(error) ? NOT_ALLOWED : problem && REFUSALS[problem.code];
  if (!text) return null;
  return problem
    ? { text, problem, readAgain: READ_AGAIN.has(problem.code) }
    : { text, readAgain: false };
}

export function readingRefusal(error: unknown): string {
  if (!(error instanceof IdentityRequestError))
    return 'This request could not be completed. Try again shortly.';
  if (error.status === 429)
    return 'Repositories are read at most 10 times a minute. Wait a moment, then read it again.';
  return launchRefusal(error)?.text ?? error.message;
}

/** Why GitHub did not take the file, on the page of the application that waits for it. */
const WRITING: Readonly<Partial<Record<string, string>>> = {
  repository_refused_change:
    'GitHub refused the change: a rule of the repository forbids it, or the GitHub App may not write there.',
  config_file_changed: 'The branch changed while its shipkeep.yml was being written.',
  config_file_exists: 'The branch has a shipkeep.yml already. Try again to deploy that one.',
  config_write_unverified:
    'GitHub gave no clear answer. Try again: a file that was written after all is used as it is.',
};

/** Why the file could not be written again, or the one of the branch deployed: nothing changed. */
const AGAIN: Readonly<Partial<Record<string, string>>> = {
  deployment_in_progress: 'A deployment of this app is under way. Try again once it has ended.',
  secrets_missing:
    'Its shipkeep.yml needs secrets this environment does not have yet: add them, then try again.',
};

/** Null for a code that has no words of its own here. */
export function writingAgainRefusal(code: string | null): string | null {
  return code === null ? null : (AGAIN[code] ?? WRITING[code] ?? REFUSALS[code] ?? null);
}

export function writingRefusal(code: string): string {
  return WRITING[code] ?? REFUSALS[code] ?? 'Its shipkeep.yml could not be written on GitHub.';
}
