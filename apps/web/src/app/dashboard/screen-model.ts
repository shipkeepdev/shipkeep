import { type BrandName } from '../shell/brands';
import { type IconName } from '../shell/icons';
import { type TextValues } from '../ui/i18n';
import { type Pulse } from '../ui/pulse-line';

/** The building blocks of a section. Text is English source text; the renderer translates it. */
export interface Cell {
  readonly t: string;
  readonly mono?: boolean;
  readonly dim?: boolean;
  readonly fg?: string;
  readonly dot?: string;
  /** What the dot is about runs, or ran: its trace is drawn instead. */
  readonly pulse?: Pulse;
  readonly logo?: BrandName;
  readonly icon?: IconName;
  /** Values for the placeholders of `t`, such as `{n}`. */
  readonly values?: TextValues;
}
export type CellInput = string | Cell;

export interface FieldItem {
  readonly l: string;
  readonly v?: string;
  readonly h?: string;
  readonly mono?: boolean;
  readonly tag?: string;
}

interface BlockBase {
  readonly title?: string;
  readonly aside?: string;
}
export type Block = BlockBase &
  (
    | { readonly type: 'fields'; readonly items: readonly FieldItem[] }
    | {
        readonly type: 'table';
        readonly cols: string;
        readonly heads: readonly string[];
        readonly rows: readonly (readonly CellInput[])[];
      }
    | { readonly type: 'note'; readonly text: string; readonly tone?: 'warn' | 'ours' }
  );

export interface Section {
  readonly k: string;
  readonly label: string;
  readonly icon?: IconName;
  readonly head?: string;
  readonly ours?: number;
}
