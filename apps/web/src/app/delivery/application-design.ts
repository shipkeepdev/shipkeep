import { type Block, type Section } from '../dashboard/screen-model';

/** The sections of an application, as the design has them: those that exist. */
export const APP_SECTIONS: readonly Section[] = [
  {
    k: 'general',
    label: 'General',
    icon: 'adjustments',
    head: 'Application',
  },
  {
    k: 'yml',
    label: 'shipkeep.yml',
    icon: 'file-code',
    ours: 1,
  },
  {
    k: 'source',
    label: 'Source',
    icon: 'git-branch',
  },
  {
    k: 'domains',
    label: 'Domains',
    icon: 'world',
  },
  {
    k: 'env',
    label: 'Variables and secrets',
    icon: 'key',
  },
  {
    k: 'storage',
    label: 'Persistent storage',
    icon: 'database',
  },
  {
    k: 'placement',
    label: 'Placement',
    icon: 'server-2',
    head: 'Run',
    ours: 1,
  },
  {
    k: 'health',
    label: 'Health check',
    icon: 'heartbeat',
  },
  {
    k: 'limits',
    label: 'Resource limits',
    icon: 'cpu',
  },
  {
    k: 'rollback',
    label: 'Rollback',
    icon: 'arrow-back-up',
    head: 'Operations',
  },
  {
    k: 'actions',
    label: 'Agent actions',
    icon: 'list-check',
    ours: 1,
  },
  {
    k: 'danger',
    label: 'Danger zone',
    icon: 'alert-triangle',
  },
];

export interface SectionCopy {
  readonly title: string;
  readonly desc: string;
  readonly ours?: number;
  readonly save?: string;
  readonly blocks: readonly Block[];
}
