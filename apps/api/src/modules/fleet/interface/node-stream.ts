import { create } from '@bufbuild/protobuf';
import { durationFromMs, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { Injectable, Logger } from '@nestjs/common';
import {
  ConnectResponseSchema,
  type ConnectRequest,
  type ConnectResponse,
  type StateReport,
} from '@shipkeep/proto-ts';

import { AgentActions } from '../application/agent-actions';
import { AuthenticateNode } from '../application/authenticate-node';
import { NodeLiveness } from '../application/node-liveness';
import { LogBatches } from '../application/log-batches';
import { MetricsReports } from '../application/metrics-reports';
import { StateReports } from '../application/state-reports';
import { MeshPeers } from '../application/mesh-peers';
import { NodeHellos } from '../application/node-hellos';
import { PrivateNetworkReports } from '../application/private-network-reports';
import { WireGuardMembership } from '../application/wireguard-membership';
import { HEARTBEAT_EVERY_MS, RECORD_HEARTBEAT_AFTER_MS } from '../domain/node';
import { NodeAuthenticationError, type NodeIdentity } from '../domain/node-identity';
import { REPORT_BURST, REPORT_EVERY_MS, ReportBudget } from '../domain/report-budget';

import { nextFrame, tick, waitForFrame } from './stream-frames';

const pollMs = 1000;
const idleMs = 15_000;
/** How often a server is told again of the copies that were given up, until they end. */
const cancelEveryMs = 5_000;

/**
 * Agent stream: identity, heartbeats (node liveness, M3.4c1) and at-least-once action delivery
 * (M1.4a2). Durable leases and state reports belong to M4.5 and M1.6.
 */
@Injectable()
export class NodeStream {
  private readonly active = new Map<string, AbortController>();
  /**
   * Each node's state report budget (#659), kept across its streams: a node that opens a new one,
   * on the same HTTP/2 connection or not, does not get a fresh burst. One small entry per node
   * that ever connected to this process.
   */
  private readonly budgets = new Map<string, ReportBudget>();
  private readonly logger = new Logger(NodeStream.name);

  constructor(
    private readonly authenticate: AuthenticateNode,
    private readonly actions: AgentActions,
    private readonly liveness: NodeLiveness,
    private readonly reports: StateReports,
    private readonly metrics: MetricsReports,
    private readonly logs: LogBatches,
    private readonly membership: WireGuardMembership,
    private readonly meshPeers: MeshPeers,
    private readonly privateNetworks: PrivateNetworkReports,
    private readonly hellos: NodeHellos,
  ) {}

  async *connect(
    input: AsyncIterable<ConnectRequest>,
    context: { readonly signal: AbortSignal },
    identity: NodeIdentity,
  ): AsyncGenerator<ConnectResponse> {
    const key = `${identity.organizationId}/${identity.nodeId}`;
    const controller = new AbortController();
    this.active.get(key)?.abort(new ConnectError('stream replaced', Code.Aborted));
    this.active.set(key, controller);
    const signal = AbortSignal.any([context.signal, controller.signal]);
    const reader = input[Symbol.asyncIterator]();
    let pending = nextFrame(reader);
    let lastMessage = Date.now();
    let hello = false;
    let recordedAt = 0;
    // Actions sent on this stream; a new stream redelivers every unfinished one.
    const sent = new Set<string>();
    let cancelledAt = 0;
    // State reports past the budget (#659): the latest waits for a place, and replaces the one
    // waiting, since each report is the node's whole state.
    const budget = this.budgets.get(key) ?? new ReportBudget(Date.now());
    this.budgets.set(key, budget);
    let waiting: StateReport | undefined;
    let heldBack = false;
    try {
      while (!signal.aborted) {
        // Poll even a silent peer: revocation, expiry and removal must terminate existing streams.
        const credential = await this.authenticate.execute(identity);
        // A held report of a stale epoch is refused before it takes a place in the budget.
        if (waiting && waiting.leaseEpoch !== BigInt(credential.leaseEpoch))
          throw new ConnectError('state report with a stale epoch', Code.FailedPrecondition);
        if (waiting && budget.take(Date.now())) {
          const report = waiting;
          waiting = undefined;
          await this.reports.deliver(identity, report);
        }
        if (hello)
          for (const request of await this.actions.deliverable(identity, sent)) {
            sent.add(request.actionId);
            yield create(ConnectResponseSchema, { msg: { case: 'actionRequest', value: request } });
          }
        // An agent forgets the cancellation of an action that it has not begun yet, and a second one
        // changes nothing: each is sent again until its action ends.
        if (sent.size > 0 && Date.now() - cancelledAt >= cancelEveryMs) {
          cancelledAt = Date.now();
          for (const actionId of await this.actions.givenUp(identity, sent))
            yield create(ConnectResponseSchema, {
              msg: { case: 'cancelAction', value: { actionId, reason: 'cancelled' } },
            });
        }
        const result = await waitForFrame(pending, signal, pollMs);
        if (result === tick) {
          if (Date.now() - lastMessage >= idleMs)
            throw new ConnectError('agent stream idle timeout', Code.DeadlineExceeded);
          continue;
        }
        if (result.done) {
          // The agent closed its stream: the report held back is its last state, handled now if
          // the budget has a place for it. Otherwise it goes, as a reconnect must not bypass the
          // budget: the agent's next session starts with a full report, which takes its turn.
          if (
            waiting &&
            waiting.leaseEpoch === BigInt(credential.leaseEpoch) &&
            budget.take(Date.now())
          )
            await this.reports.deliver(identity, waiting);
          return;
        }
        lastMessage = Date.now();
        const message = result.value.msg;
        if (!hello) {
          if (
            message.case !== 'hello' ||
            message.value.nodeId !== identity.nodeId ||
            message.value.leaseEpoch !== BigInt(credential.leaseEpoch) ||
            message.value.agentVersion.length > 128 ||
            message.value.inFlightActionIds.length > 1024
          )
            throw new ConnectError('invalid agent hello or stale epoch', Code.FailedPrecondition);
          hello = true;
          await this.liveness.hello(identity, message.value.agentVersion);
          // The node's WireGuard key (ADR 0033). A node left out of the mesh, its range full for
          // example, still connects: nothing of it was recorded, and its next Hello tries again.
          try {
            await this.membership.hello(
              identity,
              message.value.wireguardPublicKey,
              message.value.facts?.privatePrefixes ?? [],
            );
            // The peer set it holds: an older one gets the current set, a higher one a new version.
            await this.meshPeers.hello(identity, message.value.peerListVersion);
          } catch (error) {
            this.logger.warn(
              `WireGuard key of node ${identity.nodeId} not recorded: ${error instanceof Error ? error.message : 'unknown error'}`,
            );
          }
          // What it says of its private network (ADR 0034). Not recorded, the node still connects:
          // its state reports say it again every 30 seconds.
          try {
            await this.privateNetworks.record(
              identity,
              message.value.privateNetworkVersion,
              message.value.privateNetworkUnready,
            );
          } catch (error) {
            this.logger.warn(
              `Private network report of node ${identity.nodeId} not recorded: ${error instanceof Error ? error.message : 'unknown error'}`,
            );
          }
          // What other contexts answer to a Hello: the current private network set (ADR 0034).
          // One that fails leaves the node connected: the next change, or Hello, sends it.
          try {
            await this.hellos.deliver(identity, message.value);
          } catch (error) {
            this.logger.warn(
              `Hello of node ${identity.nodeId} not answered: ${error instanceof Error ? error.message : 'unknown error'}`,
            );
          }
          recordedAt = Date.now();
          yield create(ConnectResponseSchema, {
            msg: {
              case: 'welcome',
              value: {
                nodeId: identity.nodeId,
                leaseEpoch: BigInt(credential.leaseEpoch),
                heartbeatInterval: durationFromMs(HEARTBEAT_EVERY_MS),
                serverTime: timestampFromDate(new Date()),
                metrics: this.metrics.accepting,
                logs: this.logs.accepting,
              },
            },
          });
        } else if (message.case === 'actionUpdate') {
          await this.actions.record(identity, message.value);
        } else if (message.case === 'stateReport') {
          if (message.value.leaseEpoch !== BigInt(credential.leaseEpoch))
            throw new ConnectError('state report with a stale epoch', Code.FailedPrecondition);
          if (budget.take(Date.now())) {
            waiting = undefined;
            await this.reports.deliver(identity, message.value);
          } else {
            waiting = message.value;
            if (!heldBack) {
              heldBack = true;
              this.logger.warn(
                `State reports of node ${identity.nodeId} come faster than ${String(REPORT_BURST)} at once and one every ${String(REPORT_EVERY_MS / 1000)} seconds: the latest waits for its turn`,
              );
            }
          }
        } else if (message.case === 'metricsReport') {
          // Accepted only when Welcome announced it; never awaited, so heartbeats keep flowing.
          if (!this.metrics.accepting || message.value.leaseEpoch !== BigInt(credential.leaseEpoch))
            throw new ConnectError(
              'unexpected metrics report or stale epoch',
              Code.FailedPrecondition,
            );
          this.metrics.deliver(identity, message.value);
        } else if (
          message.case !== 'heartbeat' ||
          message.value.leaseEpoch !== BigInt(credential.leaseEpoch) ||
          !message.value.sentAt
        ) {
          throw new ConnectError(
            'expected a heartbeat with the current epoch',
            Code.InvalidArgument,
          );
        } else if (lastMessage - recordedAt >= RECORD_HEARTBEAT_AFTER_MS) {
          // From its arrival, not from the end of the write, which would put the next one off.
          recordedAt = lastMessage;
          await this.liveness.heartbeat(identity);
        }
        pending = nextFrame(reader);
      }
      throw new ConnectError('agent stream cancelled', Code.Canceled);
    } catch (error: unknown) {
      if (error instanceof ConnectError) throw error;
      if (error instanceof NodeAuthenticationError)
        throw new ConnectError('node credentials are no longer valid', Code.Unauthenticated);
      throw new ConnectError('agent stream failed', Code.Internal);
    } finally {
      if (this.active.get(key) === controller) this.active.delete(key);
      // The transport aborts its request iterator when this response generator completes.
      // Do not await return() on an iterator blocked on a silent peer.
    }
  }
}
