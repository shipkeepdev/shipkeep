import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';

import { IdentityRequestError } from '../identity/identity-api';
import { Icon } from '../shell/icon';
import { I18n, LocalDate, T } from '../ui/i18n';

import { type QuotaUsage, WorkspaceApi } from './workspace-api';

/** How each quota reads: its name, what it counts, and whether it is a size. */
const QUOTAS: Readonly<
  Record<
    QuotaUsage['quota'],
    { readonly label: string; readonly hint: string; readonly bytes?: true }
  >
> = {
  servers: {
    label: 'Servers',
    hint: 'Servers enrolled in this organization. A removed server no longer counts.',
  },
  registry: {
    label: 'Registry storage',
    hint: 'Images built for your applications, kept in the registry of the control plane. At the limit, deployments that build wait until image retention frees space; rollbacks still work.',
    bytes: true,
  },
  logs: {
    label: 'Logs today',
    hint: 'Log lines received today (UTC). Past the limit, new lines are dropped until the day ends; lines already kept stay.',
    bytes: true,
  },
  deployments: {
    label: 'Deployments in the last hour',
    hint: 'Rollbacks are never counted, and never refused.',
  },
  api_requests: {
    label: 'API requests this minute',
    hint: 'Requests to the API for this organization, from the interface, the CLI and tokens.',
  },
};

/** A quota as the page shows it. */
interface Row {
  readonly quota: QuotaUsage['quota'];
  readonly label: string;
  readonly hint: string;
  readonly used: string;
  readonly limit: string | null;
  /** How full, in percent, when there is a limit. */
  readonly percent: number | null;
  readonly full: boolean;
  readonly measuredAt?: string;
  readonly reachedAt?: string;
}

/**
 * What the organization uses of each quota of the installation (ADR 0037, section 6), so a limit
 * is seen before it refuses anything. At a limit, new work is refused and nothing that runs stops.
 */
@Component({
  selector: 'sk-organization-usage',
  imports: [Icon, LocalDate, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  template: `
    <p class="sec-desc -mt-2">
      {{
        'What this organization uses of each quota. At a limit, new work is refused: nothing that runs is ever stopped.'
          | t
      }}
    </p>
    @if (failure(); as failure) {
      <div class="alert" role="alert">{{ failure | t }}</div>
    } @else if (rows(); as rows) {
      <div class="card px-5 py-1.5">
        @for (row of rows; track row.quota) {
          <div class="field-row">
            <div class="min-w-0">
              <div class="field-label">{{ row.label | t }}</div>
              <div class="field-hint">{{ row.hint | t }}</div>
            </div>
            <div class="flex min-w-0 flex-col gap-1.5">
              <div class="text-[13px]">
                @if (row.limit !== null) {
                  {{ '{used} of {limit}' | t: { used: row.used, limit: row.limit } }}
                } @else {
                  {{ row.used }}
                  <span class="text-dim">· {{ 'no limit' | t }}</span>
                }
              </div>
              @if (row.percent !== null) {
                <div
                  class="bar"
                  role="meter"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  [attr.aria-valuenow]="row.percent"
                  [attr.aria-label]="row.label | t"
                >
                  <span
                    [class.bg-mute2]="row.percent < 80"
                    [class.bg-amber]="row.percent >= 80 && !row.full"
                    [class.bg-coral]="row.full"
                    [style.width.%]="row.percent"
                  ></span>
                </div>
              }
              @if (row.reachedAt) {
                <span class="flex items-center gap-1.5 text-[11.5px] text-amber">
                  <sk-icon name="alert-triangle" />
                  {{
                    'Reached at {time}: newer lines are not kept today.'
                      | t: { time: (row.reachedAt | localDate: 'shortTime') }
                  }}
                </span>
              } @else if (row.measuredAt) {
                <span class="text-[11.5px] text-dim">{{
                  'Measured {time}' | t: { time: (row.measuredAt | localDate) }
                }}</span>
              }
            </div>
          </div>
        }
      </div>
    } @else {
      <p role="status" class="text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
    }
  `,
})
export class OrganizationUsage {
  private readonly api = inject(WorkspaceApi);
  private readonly i18n = inject(I18n);
  readonly organizationId = input.required<string>();
  private readonly quotas = signal<readonly QuotaUsage[] | null>(null);
  protected readonly failure = signal<string | null>(null);
  protected readonly rows = computed(() => this.quotas()?.map((usage) => this.row(usage)) ?? null);

  constructor() {
    effect(() => {
      void this.load(this.organizationId());
    });
  }

  private async load(organizationId: string): Promise<void> {
    this.quotas.set(null);
    this.failure.set(null);
    try {
      const quotas = await this.api.usage(organizationId);
      // A newer organization's read may have started meanwhile.
      if (organizationId === this.organizationId()) this.quotas.set(quotas);
    } catch (error: unknown) {
      if (organizationId !== this.organizationId()) return;
      this.failure.set(
        error instanceof IdentityRequestError ? error.message : 'The usage could not be loaded.',
      );
    }
  }

  private row(usage: QuotaUsage): Row {
    const known = QUOTAS[usage.quota];
    const format = (value: number) => {
      if (!known.bytes) return this.i18n.number(value);
      const shown = size(value);
      return `${this.i18n.number(shown.value, shown.digits)} ${this.i18n.t(shown.unit)}`;
    };
    return {
      quota: usage.quota,
      label: known.label,
      hint: known.hint,
      used: format(usage.used),
      limit: usage.limit === null ? null : format(usage.limit),
      percent:
        usage.limit === null
          ? null
          : usage.limit === 0
            ? 100
            : Math.min(100, Math.round((usage.used / usage.limit) * 100)),
      full: usage.limit !== null && usage.used >= usage.limit,
      ...(usage.measuredAt ? { measuredAt: usage.measuredAt } : {}),
      ...(usage.reachedAt ? { reachedAt: usage.reachedAt } : {}),
    };
  }
}

/** A size in the largest binary unit that keeps it at one or more, with one decimal below 10. */
export function size(bytes: number): { value: number; unit: string; digits: number } {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit > 0 && value < 10 && !Number.isInteger(value) ? 1 : 0;
  return {
    value: digits ? Math.round(value * 10) / 10 : Math.round(value),
    unit: units[unit] ?? 'B',
    digits,
  };
}
