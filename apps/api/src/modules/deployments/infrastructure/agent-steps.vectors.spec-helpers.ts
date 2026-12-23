import type { ShipkeepConfig } from '@shipkeep/config-schema';
import type { ActionRequest } from '@shipkeep/proto-ts';
import { advance, Secret, stop } from '@shipkeep/domain';

import { containerName, healthPlan } from '../domain/container-plan';
import {
  plan,
  type PipelineContext,
  type PipelineStep,
  type StepOutcome,
} from '../domain/pipeline';
import type { DeploymentRecord } from '../domain/release';
import { dockerVolumeName, releaseVolumes, type StoredVolume } from '../domain/volumes';

import { agentAction } from './agent-steps';

const ROUTE = { hosts: ['api.acme.example.com'], tls: 'auto' } as const;
const CONFIG: ShipkeepConfig = {
  version: 1,
  name: 'billing-api',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
  run: { port: 3000, command: ['node', 'main.js'], healthcheck: { path: '/health' } },
  release: { command: ['node', 'migrate.js'] },
  // No `resources`: the vectors carry the default limits, which the agent must accept.
  domains: ['api.acme.example.com'],
  env: { LOG_LEVEL: 'info' },
  secrets: ['DATABASE_URL'],
};

/**
 * Every action a full pipeline run sends, for the agent compatibility test. Test-only fixture:
 * fixed identifiers, a fixture secret, and fake outcomes for each step. With `recreate`, the
 * previous release stops first, then starts again because the new one is not healthy, and its
 * containers mount a volume (ADR 0038).
 */
export function plannedActions(
  options: { routed?: boolean; recreate?: boolean; port?: boolean } = {},
): ActionRequest['action'][] {
  // Without a health check, the port is waited for (ADR 0039, section 4).
  const config = options.port ? { ...CONFIG, run: { port: 3000 } } : CONFIG;
  // On a routed network (ADR 0034): the environment's zone, and the replica's address in its /27.
  const application = {
    id: '0190f5a8-7b1c-7e2d-8f3a-0123456789ab',
    name: 'billing-api',
    environmentId: '0190f5a8-7b1c-7e2d-8f3a-0123456789ac',
    ...(options.routed ? { zone: 'prod.shop.internal' } : {}),
  };
  const node = '0190f5a8-7b1c-7e2d-8f3a-00000000000a';
  let deployment: DeploymentRecord = {
    id: '0190f5a8-7b1c-7e2d-8f3a-00000000000d',
    organizationId: '0190f5a8-7b1c-7e2d-8f3a-00000000000e',
    applicationId: application.id,
    releaseId: '0190f5a8-7b1c-7e2d-8f3a-00000000000f',
    state: 'queued',
    plan: { build: false, release: true, ...(options.recreate ? { recreate: true } : {}) },
    trigger: 'manual',
    actorId: null,
    startedAt: new Date(0),
    finishedAt: null,
    error: null,
  };
  const steps = new Map<string, StepOutcome>();
  const sent: PipelineStep[] = [];
  // The previous release ran on another node: draining removes its route there.
  const previous = [
    {
      index: 0,
      nodeId: '0190f5a8-7b1c-7e2d-8f3a-00000000000b',
      container: containerName(application, 1, 0),
      port: 3000,
      route: ROUTE,
    },
  ];
  const allocations = [
    {
      index: 0,
      nodeId: node,
      container: containerName(application, 2, 0),
      port: 3000,
      route: ROUTE,
      ...(options.routed
        ? { routed: { subnet: '10.216.8.0/27', address: '10.216.8.2', named: true } }
        : {}),
    },
  ];
  const volumes = [{ name: 'uploads', path: '/app/uploads' }];
  let stored: StoredVolume[] = [];
  for (let round = 0; round < 50; round++) {
    const context: PipelineContext = {
      deployment,
      application,
      release: {
        id: deployment.releaseId,
        number: 2,
        image: 'ghcr.io/acme/billing:1.4.2',
        commitSha: null,
        pinnedImage: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}`,
        config: { ...config, ...(options.recreate ? { volumes } : {}) },
      },
      allocations,
      previous,
      serving: previous,
      servingHealth: healthPlan(config, true),
      volumes: options.recreate
        ? releaseVolumes({ ...config, volumes }, stored, allocations[0]?.nodeId)
        : [],
      steps,
    };
    const decision = plan(context);
    if (decision.kind === 'done' || decision.kind === 'restored') break;
    if (decision.kind === 'fail')
      deployment = {
        ...deployment,
        ...stop(deployment, 'failed', decision.reason, new Date(0)).deployment,
      };
    if (decision.kind === 'claim_volumes')
      stored = volumes.map(({ name }) => ({
        id: name,
        name,
        dockerName: dockerVolumeName(application.id, name),
        sizeBytes: 5 * 2 ** 30,
        usedBytes: null,
        measuredAt: null,
        nodeId: decision.nodeId,
        serverName: 'edge-1',
        serverRemoved: false,
        detachedAt: null,
        removal: null,
        // Attached again: the server made it for an earlier release, so it must be there.
        madeAt: new Date(0),
      }));
    if (decision.kind === 'advance')
      deployment = { ...deployment, ...advance(deployment, new Date(0)) };
    if (decision.kind === 'run')
      for (const step of decision.steps) {
        sent.push(step);
        steps.set(step.key, {
          state: 'succeeded',
          ...(step.kind === 'create_container' ? { containerId: 'f'.repeat(64) } : {}),
          ...(step.kind === 'health_check' ? { healthy: !options.recreate } : {}),
          ...(step.kind === 'run_release_task' ? { exitCode: 0 } : {}),
        });
      }
  }
  const secrets = new Map([
    ['DATABASE_URL', { version: 1, value: new Secret('fixture-only-value') }],
  ]);
  return sent.map((step) => agentAction(step, secrets));
}

/**
 * The route actions of entering then leaving maintenance (ADR 0025), for the same compatibility
 * test: the agent must accept the page without upstream, and the replicas back.
 */
export function maintenanceActions(): ActionRequest['action'][] {
  const application = {
    id: '0190f5a8-7b1c-7e2d-8f3a-0123456789ab',
    name: 'billing-api',
    environmentId: '0190f5a8-7b1c-7e2d-8f3a-0123456789ac',
  };
  const serving = [
    {
      index: 0,
      nodeId: '0190f5a8-7b1c-7e2d-8f3a-00000000000a',
      container: containerName(application, 2, 0),
      port: 3000,
      route: ROUTE,
    },
  ];
  const sent: PipelineStep[] = [];
  for (const change of ['enter', 'leave'] as const) {
    let deployment: DeploymentRecord = {
      id:
        change === 'enter'
          ? '0190f5a8-7b1c-7e2d-8f3a-0000000000e1'
          : '0190f5a8-7b1c-7e2d-8f3a-0000000000e2',
      organizationId: '0190f5a8-7b1c-7e2d-8f3a-00000000000e',
      applicationId: application.id,
      releaseId: '0190f5a8-7b1c-7e2d-8f3a-00000000000f',
      state: 'queued',
      plan: { build: false, release: false, maintenance: change },
      trigger: 'manual',
      actorId: null,
      startedAt: new Date(0),
      finishedAt: null,
      error: null,
    };
    const steps = new Map<string, StepOutcome>();
    for (let round = 0; round < 10; round++) {
      const decision = plan({
        deployment,
        application,
        release: {
          id: deployment.releaseId,
          number: 2,
          image: 'ghcr.io/acme/web:1',
          commitSha: null,
          pinnedImage: null,
          config: {
            version: 1,
            name: 'billing-api',
            build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
            run: { port: 3000 },
            domains: ['api.acme.example.com'],
          },
        },
        allocations: [],
        previous: serving,
        serving,
        servingHealth: null,
        volumes: [],
        steps,
      });
      if (decision.kind === 'done') break;
      if (decision.kind === 'advance')
        deployment = { ...deployment, ...advance(deployment, new Date(0)) };
      if (decision.kind === 'run')
        for (const step of decision.steps) {
          sent.push(step);
          steps.set(step.key, { state: 'succeeded' });
        }
    }
  }
  return sent.map((step) => agentAction(step, new Map()));
}
