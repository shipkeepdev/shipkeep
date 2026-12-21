import {
  CdkConnectedOverlay,
  CdkOverlayOrigin,
  type ConnectedPosition,
} from '@angular/cdk/overlay';
import {
  afterRenderEffect,
  booleanAttribute,
  ChangeDetectionStrategy,
  Component,
  computed,
  contentChildren,
  type ElementRef,
  forwardRef,
  inject,
  InjectionToken,
  input,
  model,
  signal,
  type Signal,
  viewChild,
} from '@angular/core';
import { type ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';

import { Icon } from '../shell/icon';
import { instanceIds } from './instance-ids';

/**
 * The list a select opens: below its button, or above it when the screen has no room below. The
 * page never scrolls to show it.
 */
const POSITIONS: ConnectedPosition[] = [
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 },
  { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -4 },
  { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
];

/** Letters typed within this time search together: "pr" finds "production". */
const TYPEAHEAD_MS = 600;

/** What an option needs from the select around it. */
interface SelectHost {
  readonly chosen: Signal<unknown>;
  readonly activeOption: Signal<SelectOption | null>;
  pick(option: SelectOption): void;
  hover(option: SelectOption): void;
}

const SELECT = new InjectionToken<SelectHost>('sk-select');

/** A value as the page may show it: strings and numbers only. */
function plain(value: unknown): string | null {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

/** One choice of a select: `value` is what the form gets, `label` what the person reads. */
@Component({
  selector: 'sk-option',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <span class="min-w-0 flex-1">{{ label() }}</span>
    @if (selected()) {
      <sk-icon name="check" class="text-[14px] text-fg" />
    }
  `,
  host: {
    role: 'option',
    class: 'sk-option',
    '[id]': 'id',
    '[attr.data-value]': 'dataValue()',
    '[attr.aria-selected]': 'selected()',
    '[attr.aria-disabled]': 'disabled() || null',
    '[class.active]': 'active()',
    // The focus stays on the select's button, which says which option is active.
    '(mousedown)': '$event.preventDefault()',
    '(click)': 'host.pick(this)',
    '(mousemove)': 'host.hover(this)',
  },
})
export class SelectOption {
  readonly value = input.required<unknown>();
  readonly label = input.required<string>();
  readonly disabled = input(false, { transform: booleanAttribute });
  readonly id = instanceIds('sk-option');
  protected readonly host = inject(SELECT);
  protected readonly selected = computed(() => Object.is(this.host.chosen(), this.value()));
  protected readonly active = computed(() => this.host.activeOption() === this);
  /** Only plain values show in the page, for tests and the browser's inspector. */
  protected readonly dataValue = computed(() => plain(this.value()));
}

/** A titled group of options, such as backups of volumes that were deleted. */
@Component({
  selector: 'sk-optgroup',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="sk-optgroup-label" [id]="labelId">{{ label() }}</div>
    <ng-content />
  `,
  host: { role: 'group', '[attr.aria-labelledby]': 'labelId' },
})
export class SelectGroup {
  readonly label = input.required<string>();
  protected readonly labelId = instanceIds('sk-optgroup');
}

/**
 * The design's select, in place of the browser's: a button that opens a list of options under it
 * (WAI-ARIA select-only combobox). It works with forms (`formControlName`, `formControl`) or with
 * `[(value)]`. A `<label for>` names it; `ariaLabel` names it where no label shows.
 *
 * Keys, on the button: Down, Up, Enter, Space or a letter open the list. In the list, Down and Up
 * move, Home and End go to the first and last option, letters jump to the option they start, Enter
 * or Space chooses, Escape and Tab close without choosing.
 */
@Component({
  selector: 'sk-select',
  imports: [CdkConnectedOverlay, CdkOverlayOrigin, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [
    { provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => Select), multi: true },
    { provide: SELECT, useExisting: forwardRef(() => Select) },
  ],
  template: `
    <button
      #trigger
      cdkOverlayOrigin
      #origin="cdkOverlayOrigin"
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      [id]="id()"
      [attr.data-value]="dataValue()"
      [class]="compact() ? 'sk-select-compact' : 'input sk-select-field'"
      [class.font-mono]="mono()"
      [disabled]="off()"
      [attr.aria-expanded]="open()"
      [attr.aria-controls]="open() ? listId : null"
      [attr.aria-activedescendant]="open() ? (activeOption()?.id ?? null) : null"
      [attr.aria-label]="ariaLabel() || null"
      [attr.aria-describedby]="ariaDescribedby() || null"
      [attr.aria-invalid]="ariaInvalid() ? 'true' : null"
      (click)="toggle()"
      (keydown)="key($event)"
      (keyup)="keyup($event)"
      (blur)="touched()"
    >
      <span class="min-w-0 flex-1 truncate text-left">{{ shown() }}</span>
      <sk-icon name="chevron-down" class="sk-select-chevron" [class.rotate-180]="open()" />
    </button>
    <ng-template
      cdkConnectedOverlay
      [cdkConnectedOverlayOrigin]="origin"
      [cdkConnectedOverlayOpen]="open()"
      [cdkConnectedOverlayPositions]="positions"
      [cdkConnectedOverlayMinWidth]="width()"
      (overlayOutsideClick)="outside($event)"
      (detach)="close()"
    >
      <div
        role="listbox"
        class="sk-listbox"
        [id]="listId"
        [attr.aria-label]="listName()"
        [class.font-mono]="mono()"
      >
        <ng-content />
      </div>
    </ng-template>
  `,
  host: {
    // The id belongs to the button, which the label names: never to this element too.
    '[attr.id]': 'null',
    '[class]': "compact() ? 'inline-block max-w-full' : 'block w-full'",
  },
})
export class Select implements ControlValueAccessor, SelectHost {
  /** The button's id, for `<label for>`. */
  readonly id = input<string>(instanceIds('sk-select'));
  readonly value = model<unknown>(null);
  /** Shown while no option has the value. */
  readonly placeholder = input('');
  readonly disabled = input(false, { transform: booleanAttribute });
  /** The small select of a page header, beside a title. */
  readonly compact = input(false, { transform: booleanAttribute });
  readonly mono = input(false, { transform: booleanAttribute });
  readonly ariaLabel = input<string | null>(null);
  readonly ariaDescribedby = input<string | null>(null);
  readonly ariaInvalid = input(false, { transform: booleanAttribute });

  protected readonly positions = POSITIONS;
  protected readonly listId = instanceIds('sk-listbox');
  protected readonly options = contentChildren(SelectOption, { descendants: true });
  protected readonly open = signal(false);
  protected readonly width = signal(0);
  protected readonly listName = signal<string | null>(null);
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  private readonly formOff = signal(false);
  /**
   * The option the keys or the pointer reached, kept by identity: a list read again around it, a
   * newer backup on top for example, never turns Enter into another choice.
   */
  private readonly reached = signal<SelectOption | null>(null);
  private typed = '';
  private typedAt = 0;
  private onChange: (value: unknown) => void = () => undefined;
  private onTouched: () => void = () => undefined;

  readonly chosen = computed(() => this.value());
  /** Null once the reached option left the list or was disabled: Enter then chooses nothing. */
  readonly activeOption = computed((): SelectOption | null => {
    const option = this.reached();
    return option && !option.disabled() && this.options().includes(option) ? option : null;
  });
  protected readonly off = computed(() => this.disabled() || this.formOff());
  /** As on its options: a plain value shows in the page. */
  protected readonly dataValue = computed(() => plain(this.value()));
  protected readonly shown = computed(
    () =>
      this.options()
        .find((option) => Object.is(option.value(), this.value()))
        ?.label() ?? this.placeholder(),
  );

  constructor() {
    // The active option stays in sight in a long list, once the list is drawn.
    afterRenderEffect(() => {
      const option = this.activeOption();
      if (!option || !this.open()) return;
      const element = globalThis.document.getElementById(option.id);
      // Some test DOMs draw nothing and have no scrolling.
      if (element && 'scrollIntoView' in element) element.scrollIntoView({ block: 'nearest' });
    });
  }

  writeValue(value: unknown): void {
    this.value.set(value);
  }

  registerOnChange(change: (value: unknown) => void): void {
    this.onChange = change;
  }

  registerOnTouched(touched: () => void): void {
    this.onTouched = touched;
  }

  setDisabledState(disabled: boolean): void {
    this.formOff.set(disabled);
    if (disabled) this.close();
  }

  pick(option: SelectOption): void {
    if (option.disabled()) return;
    this.close();
    if (Object.is(option.value(), this.value())) return;
    // The form first: a (valueChange) listener then reads the form's new value.
    this.onChange(option.value());
    this.value.set(option.value());
  }

  hover(option: SelectOption): void {
    if (!option.disabled()) this.reached.set(option);
  }

  protected toggle(): void {
    if (this.open()) this.close();
    else this.show();
  }

  protected close(): void {
    this.open.set(false);
    this.typed = '';
  }

  /** Leaving the button is leaving the field, list open or not: a click on an option never does. */
  protected touched(): void {
    this.onTouched();
  }

  /** A click outside the list closes it; a click on the button is the button's own. */
  protected outside(event: MouseEvent): void {
    if (event.target instanceof Node && this.trigger().nativeElement.contains(event.target)) return;
    this.close();
  }

  /** A button clicks itself when Space is released: the key was already handled on its way down. */
  protected keyup(event: KeyboardEvent): void {
    if (event.key === ' ') event.preventDefault();
  }

  protected key(event: KeyboardEvent): void {
    const open = this.open();
    const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    // A space while letters are being typed is part of what is searched: "Every week".
    if (printable && (event.key !== ' ' || this.searching())) {
      event.preventDefault();
      if (!open) this.show();
      this.search(event.key);
      return;
    }
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!open) {
          this.show();
          return;
        }
        if (event.altKey) {
          this.choose();
          return;
        }
        this.move(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      case 'Home':
      case 'End':
      case 'PageUp':
      case 'PageDown': {
        event.preventDefault();
        if (!open) this.show();
        this.edge(event.key === 'Home' || event.key === 'PageUp' ? 'first' : 'last');
        return;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        if (open) this.choose();
        else this.show();
        return;
      }
      case 'Escape': {
        if (!open) return;
        // Only the list closes, not a dialog around it.
        event.preventDefault();
        event.stopPropagation();
        this.close();
        return;
      }
      case 'Tab': {
        if (open) this.close();
        return;
      }
      default:
        return;
    }
  }

  private show(): void {
    if (this.off()) return;
    const button = this.trigger().nativeElement;
    this.width.set(button.getBoundingClientRect().width);
    // The list is named like its select: by the label that names the button, if there is one.
    const label = Array.from(button.labels).at(0);
    this.listName.set(this.ariaLabel() ?? label?.textContent.trim() ?? null);
    const options = this.options().filter((option) => !option.disabled());
    this.reached.set(
      options.find((option) => Object.is(option.value(), this.value())) ?? options.at(0) ?? null,
    );
    this.open.set(true);
  }

  private choose(): void {
    const option = this.activeOption();
    if (option) this.pick(option);
    else this.close();
  }

  /** Where the reached option stands in the list now, or -1. */
  private position(): number {
    const option = this.activeOption();
    return option ? this.options().indexOf(option) : -1;
  }

  private move(step: 1 | -1): void {
    const options = this.options();
    const from = this.position();
    // With nothing reached, Down starts at the top and Up at the bottom.
    const start = from >= 0 ? from + step : step > 0 ? 0 : options.length - 1;
    for (let i = start; i >= 0 && i < options.length; i += step) {
      const option = options[i];
      if (!option.disabled()) {
        this.reached.set(option);
        return;
      }
    }
  }

  private edge(which: 'first' | 'last'): void {
    const options = this.options();
    const order = which === 'first' ? options : [...options].reverse();
    const found = order.find((option) => !option.disabled());
    if (found) this.reached.set(found);
  }

  private searching(): boolean {
    return this.typed !== '' && Date.now() - this.typedAt < TYPEAHEAD_MS;
  }

  /**
   * Letters typed together find the next option they start; the same letter again goes to the next
   * option with that letter.
   */
  private search(letter: string): void {
    this.typed = (this.searching() ? this.typed : '') + letter.toLocaleLowerCase();
    this.typedAt = Date.now();
    const first = this.typed.charAt(0);
    const repeated = this.typed === first.repeat(this.typed.length);
    const wanted = repeated ? first : this.typed;
    const options = this.options();
    // One more letter refines the active option; a new search starts after it.
    const from = this.typed.length > 1 && !repeated ? this.position() : this.position() + 1;
    for (let n = 0; n < options.length; n++) {
      const i = (Math.max(from, 0) + n) % options.length;
      const option = options[i];
      if (!option.disabled() && option.label().toLocaleLowerCase().trimStart().startsWith(wanted)) {
        this.reached.set(option);
        return;
      }
    }
  }
}

/** Everything a template needs for a select, options and groups included. */
export const SELECT_PARTS = [Select, SelectOption, SelectGroup] as const;
