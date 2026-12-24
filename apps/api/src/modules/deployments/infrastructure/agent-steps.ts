import { create } from '@bufbuild/protobuf';
import { type Duration, DurationSchema, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ConflictError, type Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
  BuildImageSchema,
  BuildType,
  type ContainerSpec,
  ContainerSpecSchema,
  CreateContainerSchema,
  EnsureNetworkSchema,
  EnsureVolumeSchema,
  HealthCheckSchema,
  PortMapping_Protocol,
  PullImageSchema,
  type RegistryCredentials,
  RegistryCredentialsSchema,
  RemoveContainerSchema,
  RemoveRouteSchema,
  RestartPolicy_Mode,
  RunReleaseTaskSchema,
  StartContainerSchema,
  StopContainerSchema,
  TlsMode,
  UpsertRouteSchema,
} from '@shipkeep/proto-ts';

import { DOCKER_HUB_SERVER, type RegistryLogin } from '../../registries/domain/registry-credential';
import { type ContainerPlan, READ_ONLY_TMP_BYTES } from '../domain/container-plan';
import { credentialServer, parseImageReference, pulledRegistry } from '../domain/image-reference';
import type { PipelineStep } from '../domain/pipeline';

/** The agent's build type for each builder of a build step (ADR 0030). */
const BUILD_TYPES: Readonly<
  Record<Extract<PipelineStep, { kind: 'build_image' }>['builder'], BuildType>
> = {
  dockerfile: BuildType.DOCKERFILE,
  railpack: BuildType.RAILPACK,
  nixpacks: BuildType.NIXPACKS,
};

/** Decrypted secret values of the environment, by name (SECRET_STORE.values). */
export type SecretValues = ReadonlyMap<
  string,
  { readonly version: number; readonly value: Secret }
>;

/**
 * What the organization stored for the registries of the images to pull (ADR 0019), by the name
 * they are stored under, and when the credentials sent to an agent stop being valid.
 */
export interface RegistryAccess {
  readonly logins: ReadonlyMap<string, RegistryLogin>;
  readonly expiresAt: Date;
  /**
   * Nodes whose agent refuses `docker.io` credentials for a reference without a registry host
   * (`acceptsDockerHubCredentials`): their Docker Hub pulls carry none.
   */
  readonly withoutDockerHub?: ReadonlySet<string>;
}

/**
 * What a build needs that the planner does not know (ADR 0030), found when it is enqueued: the
 * repository's URL and a token that reads it, and the grant it pushes with. Both last as long as
 * the action, at most.
 */
export interface BuildAccess {
  readonly repositoryUrl: string;
  readonly token: Secret;
  readonly push: { readonly server: string; readonly username: string; readonly secret: Secret };
  readonly expiresAt: Date;
}

/**
 * A planner step as the agent action it stands for (SPEC 3.3). Secret values, registry
 * credentials and a build's token are injected here, at enqueue time, and only travel inside the
 * encrypted action payload over mTLS (SPEC 9).
 */
export function agentAction(
  step: PipelineStep,
  secrets: SecretValues,
  registries?: RegistryAccess,
  build?: BuildAccess,
): ActionRequest['action'] {
  switch (step.kind) {
    case 'build_image':
      if (!build) throw new Error('A build needs its repository and its registry access.');
      return {
        case: 'buildImage',
        value: create(BuildImageSchema, {
          repoUrl: build.repositoryUrl,
          commitSha: step.commit,
          gitToken: build.token.expose(),
          buildType: BUILD_TYPES[step.builder],
          context: step.context,
          dockerfile: step.dockerfile,
          dockerfileStage: step.stage,
          args: { ...step.args },
          targetRef: step.target,
          pushCredentials: create(RegistryCredentialsSchema, {
            server: build.push.server,
            username: build.push.username,
            password: build.push.secret.expose(),
            expiresAt: timestampFromDate(build.expiresAt),
          }),
        }),
      };
    case 'ensure_network':
      return {
        case: 'ensureNetwork',
        value: create(EnsureNetworkSchema, { name: step.network, subnet: step.subnet ?? '' }),
      };
    case 'pull_image':
      return {
        case: 'pullImage',
        value: create(PullImageSchema, {
          imageRef: step.image,
          ...pullCredentials(step.image, step.nodeId, registries),
        }),
      };
    case 'ensure_volume':
      return {
        case: 'ensureVolume',
        value: create(EnsureVolumeSchema, {
          name: step.volume,
          labels: { ...step.labels },
          mustExist: step.mustExist,
        }),
      };
    case 'restore_volume':
      // Its payload holds a key, which the context that runs the backups alone reads.
      throw new Error('A restore is asked by what runs the backups.');
    case 'run_release_task':
      return {
        case: 'runReleaseTask',
        value: create(RunReleaseTaskSchema, {
          spec: containerSpec(step.container, secrets),
          timeout: duration(step.timeoutMs),
        }),
      };
    case 'create_container':
      return {
        case: 'createContainer',
        value: create(CreateContainerSchema, { spec: containerSpec(step.container, secrets) }),
      };
    case 'start_container':
      return {
        case: 'startContainer',
        value: create(StartContainerSchema, { containerId: step.containerId }),
      };
    case 'health_check':
      return {
        case: 'healthCheck',
        value: create(HealthCheckSchema, {
          containerId: step.containerId,
          spec: {
            probe:
              step.health.path === null
                ? { case: 'tcpPort', value: step.health.port }
                : { case: 'httpPath', value: step.health.path },
            interval: duration(step.health.intervalMs),
            timeout: duration(step.health.timeoutMs),
            startPeriod: duration(step.health.startPeriodMs),
            healthyThreshold: step.health.healthyThreshold,
            // Zero leaves it to the agent.
            unhealthyThreshold: step.health.unhealthyThreshold ?? 0,
          },
          deadline: duration(step.deadlineMs),
        }),
      };
    case 'upsert_route':
      return {
        case: 'upsertRoute',
        value: create(UpsertRouteSchema, {
          route: {
            routeId: step.routeId,
            hosts: [...step.hosts],
            upstreams: step.upstreams.map((upstream) => ({
              nodeId: step.nodeId,
              container: upstream.container,
              port: upstream.port,
            })),
            tlsMode: step.tls === 'off' ? TlsMode.OFF : TlsMode.AUTO_HTTP,
            drainTimeout: duration(step.drainMs),
            maintenance: step.maintenance === true,
          },
        }),
      };
    case 'remove_route':
      return {
        case: 'removeRoute',
        value: create(RemoveRouteSchema, {
          routeId: step.routeId,
          drainTimeout: duration(step.drainMs),
        }),
      };
    case 'remove_container':
      return {
        case: 'removeContainer',
        value: create(RemoveContainerSchema, { containerId: step.container }),
      };
    case 'stop_container':
      return {
        case: 'stopContainer',
        value: create(StopContainerSchema, {
          containerId: step.container,
          stopTimeout: duration(step.timeoutMs),
        }),
      };
  }
}

/**
 * The credentials of the image's own registry, with an expiry: the agent refuses any other
 * registry's and any without one. Nothing is sent for a registry the organization stored nothing
 * for, so a public image is pulled anonymously as before.
 */
function pullCredentials(
  reference: string,
  nodeId: string,
  registries: RegistryAccess | undefined,
): { registryCredentials?: RegistryCredentials } {
  if (!registries) return {};
  const image = parseImageReference(reference);
  // Found under the name the organization stored them, sent under the name the agent reads in
  // the reference: it accepts credentials for that registry only.
  const login = registries.logins.get(credentialServer(image));
  const server = pulledRegistry(image);
  if (!login || (server === DOCKER_HUB_SERVER && registries.withoutDockerHub?.has(nodeId)))
    return {};
  return {
    registryCredentials: create(RegistryCredentialsSchema, {
      server,
      username: login.username,
      password: login.password.expose(),
      expiresAt: timestampFromDate(registries.expiresAt),
    }),
  };
}

function containerSpec(plan: ContainerPlan, secrets: SecretValues): ContainerSpec {
  const missing = plan.secrets.filter((name) => !secrets.has(name));
  if (missing.length)
    throw new ConflictError('secrets_missing', 'A secret the release references is not set.', {
      missing,
    });
  return create(ContainerSpecSchema, {
    name: plan.name,
    imageRef: plan.image,
    command: [...plan.command],
    env: Object.entries(plan.env).map(([name, value]) => ({ name, value })),
    secrets: plan.secrets.map((name) => {
      const secret = secrets.get(name);
      return {
        name,
        version: secret?.version ?? 0,
        value: new TextEncoder().encode(secret?.value.expose() ?? ''),
      };
    }),
    ports:
      plan.port === null
        ? []
        : [{ containerPort: plan.port, hostPort: 0, protocol: PortMapping_Protocol.TCP }],
    resources: {
      cpuMillis: plan.cpuMillis,
      memoryBytes: BigInt(plan.memoryBytes),
      pidsLimit: 0,
      diskBytes: BigInt(plan.diskBytes),
    },
    // With a read-only root, /tmp is the only place it writes outside its volumes (ADR 0022).
    readOnlyRootfs: plan.readOnlyRoot,
    mounts: [
      ...plan.volumes.map(({ name, path }) => ({
        containerPath: path,
        readOnly: false,
        source: { case: 'volumeName' as const, value: name },
      })),
      ...(plan.readOnlyRoot
        ? [
            {
              containerPath: '/tmp',
              readOnly: false,
              source: {
                case: 'tmpfs' as const,
                value: { sizeBytes: BigInt(READ_ONLY_TMP_BYTES), mode: 0o1777 },
              },
            },
          ]
        : []),
    ],
    labels: { ...plan.labels },
    network: plan.network,
    restartPolicy: {
      mode: plan.restart === 'always' ? RestartPolicy_Mode.ALWAYS : RestartPolicy_Mode.NEVER,
    },
    // On a routed network the agent makes the network's gateway the name server (ADR 0034).
    ipv4Address: plan.routed?.address ?? '',
    dnsSearch: plan.routed?.zone ?? '',
  });
}

function duration(milliseconds: number): Duration {
  return create(DurationSchema, {
    seconds: BigInt(Math.floor(milliseconds / 1000)),
    nanos: (milliseconds % 1000) * 1_000_000,
  });
}
