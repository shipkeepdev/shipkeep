// Control plane entry point.
//
// SHIPKEEP_OPENAPI_OUT=<file> writes the OpenAPI document to that file and exits without
// listening; `pnpm gen:openapi` uses it to keep apps/api/openapi.json and the generated client
// in sync (CLAUDE.md, rule 9).

import { writeFile } from 'node:fs/promises';

import { Logger } from 'nestjs-pino';

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { isDomainError } from '@shipkeep/domain';

import { AppModule } from './app.module';
import { createApp } from './bootstrap';
import { AgentGateway } from './modules/fleet/interface/agent-gateway';
import { BackupScheduleWorker } from './modules/backups/infrastructure/backup-schedule-worker';
import { BackupWorker } from './modules/backups/infrastructure/backup-worker';
import { DatabaseWorker } from './modules/data/infrastructure/database-worker';
import { DeploymentWorker } from './modules/deployments/infrastructure/deployment-worker';
import { ImageRetentionWorker } from './modules/deployments/infrastructure/image-retention-worker';
import { IdentityRetentionWorker } from './modules/identity/infrastructure/identity-retention-worker';
import { ExternalOperationsWorker } from './modules/operations/infrastructure/operation-recovery';
import { PushWorker } from './modules/deployments/infrastructure/push-worker';
import { ServerImagesQueue } from './modules/deployments/infrastructure/server-images-queue';
import { ExecSessionChecks } from './modules/fleet/infrastructure/exec-session-checks';
import { ActionSecretsWorker } from './modules/fleet/infrastructure/action-secrets-worker';
import { AgentUpgradeWorker } from './modules/fleet/infrastructure/agent-upgrade-worker';
import { MeshPeersQueue } from './modules/fleet/infrastructure/mesh-peers-queue';
import { CommitStatusQueue } from './modules/deployments/infrastructure/commit-status-queue';
import { PrivateNetworkSetsQueue } from './modules/deployments/infrastructure/private-network-sets-queue';
import { RegistryUsageQueue } from './modules/quotas/infrastructure/registry-usage-queue';
import { PurgeWorker } from './modules/privacy/infrastructure/purge-worker';
import { AppConfig } from './platform/config/app-config';
import { API_VERSION } from './platform/health/health.controller';
import { API_PREFIX } from './platform/http/constants';
import { ControlPlaneUpgradingError } from './platform/http/hold';
import { installWebApp, webDirectory } from './platform/http/web-app';
import { buildOpenApiDocument, OPENAPI_JSON_PATH } from './platform/openapi/openapi';
import { allowOperatorScope } from './platform/prisma/prisma-unit-of-work';
import {
  needsPassword,
  OperatorUsageError,
  operatorExitCode,
  parseOperatorCommand,
  readPassword,
  runThenClose,
  writeLine,
} from './operator';

async function main(): Promise<void> {
  const app = await createApp();
  const logger = app.get(Logger);

  const openApiOut = process.env['SHIPKEEP_OPENAPI_OUT'];
  if (openApiOut) {
    // No app.init(): lifecycle hooks (database connection) must not run in document-only mode.
    const document = buildOpenApiDocument(app, API_VERSION);
    await writeFile(openApiOut, `${JSON.stringify(document, null, 2)}\n`);
    return;
  }

  const config = app.get(AppConfig);
  const browserFiles = webDirectory(config);
  const port = config.get('API_PORT');
  try {
    // Browser assets must be installed before init() so they sit ahead of Nest's not-found handler.
    if (browserFiles) await installWebApp(app, browserFiles);
    await app.init();
    await app.get(AgentGateway).start();
    // On hold, nothing runs: what a job would do could not be taken back with the database.
    if (!config.get('SHIPKEEP_HOLD')) await startJobs(app);
    await app.listen(port);
  } catch (error: unknown) {
    await app.close();
    throw error;
  }
  logger.log(
    `control plane listening on http://localhost:${String(port)}${API_PREFIX}, OpenAPI at ${OPENAPI_JSON_PATH}`,
  );
}

/** Starts everything the control plane does by itself. */
async function startJobs(app: INestApplication): Promise<void> {
  await app.get(DeploymentWorker).start();
  await app.get(DatabaseWorker).start();
  await app.get(BackupWorker).start();
  await app.get(BackupScheduleWorker).start();
  await app.get(PushWorker).start();
  await app.get(ImageRetentionWorker).start();
  await app.get(ServerImagesQueue).start();
  await app.get(ExternalOperationsWorker).start();
  await app.get(AgentUpgradeWorker).start();
  await app.get(MeshPeersQueue).start();
  await app.get(PrivateNetworkSetsQueue).start();
  await app.get(CommitStatusQueue).start();
  await app.get(RegistryUsageQueue).start();
  // Runs the purges that are due once at start too: after a restore, before anything reads them.
  await app.get(PurgeWorker).start();
  await app.get(IdentityRetentionWorker).start();
  await app.get(ActionSecretsWorker).start();
  // Before the API listens: no exec session of this process exists yet (issue #489).
  await app.get(ExecSessionChecks).start();
}

/**
 * `node main.js account|organization|server|usage|audit|backup ...`: one command of the operator, then
 * exit (ADR 0020, ADR 0021, ADR 0037). Nothing listens: no HTTP port, no agent gateway, no
 * deployment worker.
 */
async function operate(argv: readonly string[]): Promise<void> {
  // Read before anything starts: a mistyped command opens no database connection.
  const command = parseOperatorCommand(argv);
  // This process alone may read across organizations; the one that serves requests never can.
  allowOperatorScope();
  const password = needsPassword(command)
    ? await readPassword(process.stdin, process.stderr)
    : undefined;
  // The application without its HTTP server, and without its startup lines: the command writes
  // one line, which they would bury. Warnings and errors still show.
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  if (app.get(AppConfig).get('SHIPKEEP_HOLD')) {
    await app.close();
    throw new ControlPlaneUpgradingError();
  }
  await runThenClose(app, command, password, process.stdout, process.stderr);
}

const operatorArguments = process.argv.slice(2);
if (operatorArguments.length > 0) {
  operate(operatorArguments).then(
    // Standard input may still be open: leave now that the one command is done. Its line was
    // handed over before this runs.
    () => process.exit(0),
    (error: unknown) => {
      // A refusal says why in words meant for people. Anything else stays short: the cause may
      // hold connection details or settings.
      const refused = error instanceof OperatorUsageError || isDomainError(error);
      const message = refused
        ? error.message
        : 'The command failed. Run it with the settings of the control plane, and check that the database answers.';
      const code = operatorExitCode(error);
      // Leave only once the message is handed over: a pipe may take it later than this line.
      void writeLine(process.stderr, message).then(
        () => process.exit(code),
        () => process.exit(code),
      );
    },
  );
} else {
  main().catch((error: unknown) => {
    // The pino logger may not exist yet (configuration errors), so write plainly.
    console.error('control plane failed to start:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
