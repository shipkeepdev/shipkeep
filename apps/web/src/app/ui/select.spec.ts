import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { SELECT_PARTS } from './select';
import { choose, offered } from './select-testing';

@Component({
  imports: [ReactiveFormsModule, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <label for="every">How often</label>
    <sk-select id="every" [formControl]="every">
      <sk-option value="day" label="Every day" />
      <sk-option value="week" label="Every week" />
      <sk-option value="hold" label="On hold" disabled />
      <sk-option value="month" label="Every month" />
    </sk-select>
    <sk-select id="days" ariaLabel="Lifetime" [(value)]="days">
      <sk-option [value]="7" label="7 days" />
      <sk-option [value]="30" label="30 days" />
    </sk-select>
    <label for="backup">Backup</label>
    <sk-select id="backup" placeholder="Choose a backup" [(value)]="backup">
      <sk-option value="b1" label="Monday" />
      <sk-optgroup label="From deleted volumes">
        <sk-option value="b2" label="Sunday" />
      </sk-optgroup>
    </sk-select>
  `,
})
class Host {
  readonly every = new FormControl('week', { nonNullable: true });
  readonly days = signal<unknown>(30);
  readonly backup = signal<unknown>(null);
}

/** A list read again while it is open, as the volume restore does while a backup runs. */
@Component({
  imports: [...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <sk-select id="backups" ariaLabel="Backup" [(value)]="chosen">
      @for (backup of backups(); track backup) {
        <sk-option [value]="backup" [label]="backup" />
      }
    </sk-select>
  `,
})
class Moving {
  readonly backups = signal(['b2', 'b1']);
  readonly chosen = signal<unknown>(null);
}

function setup() {
  TestBed.configureTestingModule({ imports: [Host] });
  const fixture = TestBed.createComponent(Host);
  fixture.detectChanges();
  const button = (id: string) => {
    const element = globalThis.document.getElementById(id);
    if (!(element instanceof HTMLButtonElement)) throw new Error(`no ${id}`);
    return element;
  };
  const press = (id: string, key: string, init: KeyboardEventInit = {}) => {
    button(id).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
    TestBed.tick();
  };
  const active = (id: string) => {
    const option = button(id).getAttribute('aria-activedescendant');
    return option ? globalThis.document.getElementById(option)?.textContent.trim() : null;
  };
  return { fixture, host: fixture.componentInstance, button, press, active };
}

describe('select', () => {
  it('is a combobox its label names, showing the chosen option', () => {
    const { fixture, button } = setup();
    const every = button('every');
    expect(every.getAttribute('role')).toBe('combobox');
    expect(every.getAttribute('aria-haspopup')).toBe('listbox');
    expect(every.getAttribute('aria-expanded')).toBe('false');
    expect(every.textContent.trim()).toBe('Every week');
    // The label names the button, and only the button carries the id.
    expect(every.labels.item(0).textContent).toBe('How often');
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelectorAll('#every')).toHaveLength(1);
    expect(button('days').getAttribute('aria-label')).toBe('Lifetime');
  });

  it('opens a list named like its select, and a click chooses for the form', async () => {
    const { host, button } = setup();
    expect(offered('every')).toEqual(['Every day', 'Every week', 'On hold', 'Every month']);
    await choose('every', 'Every month');
    expect(host.every.value).toBe('month');
    expect(button('every').textContent.trim()).toBe('Every month');
    expect(button('every').getAttribute('aria-expanded')).toBe('false');
    button('every').click();
    TestBed.tick();
    const list = globalThis.document.getElementById(
      button('every').getAttribute('aria-controls') ?? '',
    );
    expect(list?.getAttribute('role')).toBe('listbox');
    expect(list?.getAttribute('aria-label')).toBe('How often');
    expect(list?.querySelector('[aria-selected="true"]')?.textContent.trim()).toBe('Every month');
  });

  it('never chooses a disabled option', async () => {
    const { host } = setup();
    await expect(choose('every', 'On hold')).resolves.toBeUndefined();
    expect(host.every.value).toBe('week');
  });

  it('moves with the arrows past disabled options, chooses with Enter, and closes with Escape', () => {
    const { host, button, press, active } = setup();
    press('every', 'ArrowDown');
    expect(button('every').getAttribute('aria-expanded')).toBe('true');
    // It opens on the chosen option.
    expect(active('every')).toBe('Every week');
    press('every', 'ArrowDown');
    expect(active('every')).toBe('Every month');
    press('every', 'ArrowUp');
    press('every', 'ArrowUp');
    expect(active('every')).toBe('Every day');
    press('every', 'End');
    expect(active('every')).toBe('Every month');
    press('every', 'Escape');
    expect(button('every').getAttribute('aria-expanded')).toBe('false');
    expect(host.every.value).toBe('week');
    press('every', 'Enter');
    press('every', 'Home');
    press('every', 'Enter');
    expect(host.every.value).toBe('day');
    expect(button('every').getAttribute('aria-expanded')).toBe('false');
  });

  it('closes with Tab without choosing', () => {
    const { host, press, button } = setup();
    press('every', 'ArrowDown');
    press('every', 'ArrowDown');
    press('every', 'Tab');
    expect(button('every').getAttribute('aria-expanded')).toBe('false');
    expect(host.every.value).toBe('week');
  });

  it('jumps to the option typed letters start', () => {
    const { press, active } = setup();
    press('every', 'e');
    expect(active('every')).toBe('Every month');
    press('every', 'e');
    expect(active('every')).toBe('Every day');
    press('every', 'Escape');
    press('every', 'o');
    // "On hold" is disabled: nothing else starts with an o.
    expect(active('every')).toBe('Every week');
  });

  it('keeps the values it is given, numbers included', async () => {
    const { host, button } = setup();
    expect(button('days').textContent.trim()).toBe('30 days');
    await choose('days', { value: '7' });
    expect(host.days()).toBe(7);
  });

  it('shows its placeholder until an option has the value, and options in titled groups', async () => {
    const { host, button } = setup();
    expect(button('backup').textContent.trim()).toBe('Choose a backup');
    button('backup').click();
    TestBed.tick();
    const group = globalThis.document.querySelector('[role="group"]');
    const title = globalThis.document.getElementById(group?.getAttribute('aria-labelledby') ?? '');
    expect(title?.textContent.trim()).toBe('From deleted volumes');
    expect(group?.querySelector('[role="option"]')?.textContent.trim()).toBe('Sunday');
    await choose('backup', 'Sunday');
    expect(host.backup()).toBe('b2');
  });

  it('cannot open while its form control is disabled', () => {
    const { host, button, press } = setup();
    host.every.disable();
    TestBed.tick();
    expect(button('every').disabled).toBe(true);
    press('every', 'ArrowDown');
    expect(button('every').getAttribute('aria-expanded')).toBe('false');
  });

  it('marks the field touched when it is left, list open or not', () => {
    const { host, button } = setup();
    button('every').click();
    TestBed.tick();
    expect(host.every.touched).toBe(false);
    button('every').dispatchEvent(new FocusEvent('blur'));
    TestBed.tick();
    expect(host.every.touched).toBe(true);
  });

  it('keeps the option the keys reached when the list is read again around it', () => {
    TestBed.configureTestingModule({ imports: [Moving] });
    const fixture = TestBed.createComponent(Moving);
    fixture.detectChanges();
    const button = globalThis.document.getElementById('backups') as HTMLButtonElement;
    const press = (key: string) => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      TestBed.tick();
    };
    press('ArrowDown');
    press('ArrowDown');
    expect(button.getAttribute('aria-activedescendant')).toBeTruthy();
    // A newer backup lands on top while b1 is the one reached: Enter still chooses b1.
    fixture.componentInstance.backups.set(['b3', 'b2', 'b1']);
    TestBed.tick();
    press('Enter');
    expect(fixture.componentInstance.chosen()).toBe('b1');
    // The one reached disappears: Enter chooses nothing rather than its neighbour.
    press('ArrowDown');
    press('ArrowUp');
    fixture.componentInstance.backups.set(['b3', 'b1']);
    TestBed.tick();
    expect(button.getAttribute('aria-activedescendant')).toBeNull();
    press('Enter');
    expect(fixture.componentInstance.chosen()).toBe('b1');
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes when the page is clicked elsewhere', () => {
    const { button } = setup();
    button('every').click();
    TestBed.tick();
    expect(button('every').getAttribute('aria-expanded')).toBe('true');
    globalThis.document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    globalThis.document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    TestBed.tick();
    expect(button('every').getAttribute('aria-expanded')).toBe('false');
  });
});
