import { create } from '@bufbuild/protobuf';
import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, NotFoundError, type Secret } from '@shipkeep/domain';
import { CosignBundleSchema, UpgradeControlPlaneSchema } from '@shipkeep/proto-ts';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { AuthenticationError } from '../../identity/domain/identity-policy';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { parseReleaseVersion, type ReleaseVersion } from '../domain/agent-upgrade';
import {
  CONTROL_PLANE_UPGRADE_MS,
  type ControlPlaneUpgrade,
  controlPlaneUpgrade,
  controlPlaneUpgradeKey,
  offeredRelease,
  releaseNotes,
  upgradesControlPlane,
} from '../domain/control-plane-upgrade';
import { controlPlaneUpgradeRequested } from '../domain/events';
import { type NodeRecord, observedStatus } from '../domain/node';

import { AgentActions } from './agent-actions';
import { CONTROL_PLANE_VERSION } from './agent-upgrades';
import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  CONTROL_PLANE_RELEASES,
  type ControlPlaneReleases,
  FLEET_TRANSACTION,
  type FleetTransaction,
  NODE_STORE,
  type NodeStore,
} from './ports';

/** Why the machine cannot take an upgrade now, whatever the release. */
export const CONTROL_PLANE_OBSTACLES = ['agent_outdated', 'not_connected'] as const;
export type ControlPlaneObstacle = (typeof CONTROL_PLANE_OBSTACLES)[number];

/** The control plane's machine, for the organization that has it among its servers. */
export interface ControlPlaneMachine {
  readonly nodeId: string;
  readonly name: string;
  /** The newest release it can go to, with where its notes are; null when there is none. */
  readonly release: { readonly version: string; readonly notesUrl: string } | null;
  /** False when GitHub could not be read: `release` then says nothing. */
  readonly releasesRead: boolean;
  readonly obstacle: ControlPlaneObstacle | null;
  /** The upgrade asked last; null when there was none, or a later version runs since. */
  readonly upgrade: ControlPlaneUpgrade | null;
}

export interface ControlPlaneOverview {
  /** The version that runs: a release, or `dev`. */
  readonly version: string;
  /** Null for an organization that does not have it, which learns nothing more. */
  readonly machine: ControlPlaneMachine | null;
}

interface Machine {
  readonly node: NodeRecord;
  readonly obstacle: ControlPlaneObstacle | null;
  readonly upgrade: ControlPlaneUpgrade | null;
}

/**
 * The control plane's upgrade from the interface (ADR 0028, section 3). On a control plane that
 * several organizations share, only the one that has its machine among its servers sees it or asks
 * for it. The role is what the machine's agent says of itself: an organization whose own server
 * claims it can only ask that server, which has no control plane to upgrade.
 */
@Injectable()
export class ControlPlaneUpgrades {
  private readonly running: ReleaseVersion | null;

  constructor(
    @Inject(CONTROL_PLANE_VERSION) private readonly version: string,
    @Inject(CONTROL_PLANE_RELEASES) private readonly releases: ControlPlaneReleases,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(AGENT_ACTION_STORE) private readonly actionStore: AgentActionStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly actions: AgentActions,
    private readonly confirmations: ConfirmationVerifier,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {
    this.running = parseReleaseVersion(version);
  }

  /** What the page of the control plane's server shows; needs `node.manage`. */
  async overview(
    context: SecurityContext,
    organizationId: string,
    now = new Date(),
  ): Promise<ControlPlaneOverview> {
    const machine = await this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'node.manage', { organizationId });
      return this.transaction.runTenant(organizationId, () => this.machine(organizationId, now));
    });
    if (!machine) return { version: this.version, machine: null };
    // Outside any transaction: GitHub may take seconds. A development build has nothing to ask.
    const releases = this.running ? await this.releases.list() : [];
    const offered = this.running && releases ? offeredRelease(this.running, releases) : null;
    return {
      version: this.version,
      machine: {
        nodeId: machine.node.id,
        name: machine.node.name,
        release: offered && { version: offered.text, notesUrl: releaseNotes(offered) },
        releasesRead: releases !== null,
        obstacle: machine.obstacle,
        upgrade: machine.upgrade,
      },
    };
  }

  /**
   * Asks the machine for the release `requested`, which must still be the one offered: an owner, from
   * a browser session, with a confirmation of `control_plane.upgrade` for the machine's name. The
   * release is read from GitHub first, outside any transaction; everything is checked again before
   * the token is spent, the action queued and its request audited, together.
   */
  async start(
    context: SecurityContext,
    organizationId: string,
    requested: string,
    confirmation: Secret,
    now = new Date(),
  ): Promise<ControlPlaneUpgrade> {
    if (context.apiCredential) throw new AuthenticationError();
    const ready = async () => this.ready(await this.machine(organizationId, now));
    const authorized = <T>(work: () => Promise<T>) =>
      this.accounts.run(context, async () => {
        await this.access.require(context.userId, 'control_plane.upgrade', { organizationId });
        return this.transaction.runTenant(organizationId, work);
      });
    const { node: seen, running } = await authorized(ready);
    const { version, signature } = await this.release(running, requested);
    return authorized(async () => {
      // One upgrade at a time: everything is read again once the server is locked, as every action it
      // is given locks it.
      if (!(await this.nodes.lockForAdmission(organizationId, seen.id)))
        throw new NotFoundError('resource');
      const { node } = await ready();
      const confirmationId = await this.confirmations.consume(
        confirmation,
        { organizationId, action: 'control_plane.upgrade', target: node.id },
        context.userId,
        now,
      );
      const key = controlPlaneUpgradeKey(version, uuidv7());
      const deadline = new Date(now.getTime() + CONTROL_PLANE_UPGRADE_MS);
      const actor = resourceActor(context);
      const { id } = await this.actions.enqueue(
        {
          organizationId,
          nodeId: node.id,
          idempotencyKey: key,
          action: {
            case: 'upgradeControlPlane',
            // The signed bundle names the images: the action never does.
            value: create(UpgradeControlPlaneSchema, {
              version: version.text,
              cosignBundle: create(CosignBundleSchema, { bundleJson: signature }),
            }),
          },
          deadline,
          actor,
        },
        now,
      );
      await this.events.publish([
        controlPlaneUpgradeRequested({
          organizationId,
          nodeId: node.id,
          from: running.text,
          to: version.text,
          actionId: id,
          confirmationId,
          actor,
        }),
      ]);
      return {
        id,
        version: version.text,
        state: 'running',
        reason: null,
        requestedAt: now,
        endedAt: null,
      };
    });
  }

  private async machine(organizationId: string, now: Date): Promise<Machine | undefined> {
    const node = await this.nodes.findControlPlane(organizationId);
    if (!node) return undefined;
    const action = await this.actionStore.latestControlPlaneUpgrade(organizationId, node.id);
    return {
      node,
      obstacle: !upgradesControlPlane(node.facts['agent_version'])
        ? 'agent_outdated'
        : observedStatus(node, now) !== 'ready'
          ? 'not_connected'
          : null,
      upgrade: action ? controlPlaneUpgrade(this.running, action, now) : null,
    };
  }

  /** The machine once it can take an upgrade, and the release that runs; refuses anything else. */
  private ready(machine: Machine | undefined): { node: NodeRecord; running: ReleaseVersion } {
    if (!machine) throw new NotFoundError('resource');
    if (!this.running)
      throw new ConflictError(
        'control_plane_upgrade_unavailable',
        'This control plane is a development build: it has no release to go to.',
      );
    if (machine.upgrade?.state === 'running')
      throw new ConflictError(
        'control_plane_upgrade_running',
        `An upgrade to ${machine.upgrade.version} is already under way.`,
      );
    if (machine.obstacle === 'agent_outdated')
      throw new ConflictError(
        'control_plane_agent_outdated',
        `The agent of ${machine.node.name} is too old to upgrade the control plane: upgrade the agents first.`,
      );
    if (machine.obstacle === 'not_connected')
      throw new ConflictError(
        'control_plane_not_connected',
        `The agent of ${machine.node.name} is not connected.`,
      );
    return { node: machine.node, running: this.running };
  }

  private async release(
    running: ReleaseVersion,
    requested: string,
  ): Promise<{ version: ReleaseVersion; signature: Uint8Array }> {
    const releases = await this.releases.list();
    if (!releases) throw unreadable();
    const version = offeredRelease(running, releases);
    if (!version)
      throw new ConflictError(
        'control_plane_upgrade_not_needed',
        `No release is newer than ${running.text}.`,
      );
    if (requested !== version.text)
      throw new ConflictError(
        'control_plane_upgrade_version_changed',
        `The release to go to is ${version.text}, not ${requested}: reload and try again.`,
      );
    const signature = await this.releases.signature(version);
    if (!signature) throw unreadable();
    return { version, signature };
  }
}

function unreadable(): ConflictError {
  return new ConflictError(
    'control_plane_release_unavailable',
    'The release could not be read from GitHub: check that the control plane reaches github.com and api.github.com.',
  );
}
