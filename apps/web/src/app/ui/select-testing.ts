import { TestBed } from '@angular/core/testing';

/**
 * Chooses an option of the select whose button has `id`, as a person would: the button opens the
 * list, then a click on the option, found by its label or, with `{ value }`, by its value.
 */
export async function choose(id: string, option: string | { value: string }): Promise<void> {
  const button = globalThis.document.getElementById(id);
  if (!(button instanceof HTMLButtonElement) || button.getAttribute('role') !== 'combobox')
    throw new Error(`No select with the id ${id}`);
  if (button.getAttribute('aria-expanded') !== 'true') button.click();
  TestBed.tick();
  await Promise.resolve();
  const list = globalThis.document.getElementById(button.getAttribute('aria-controls') ?? '');
  const options = [...(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const found = options.find((one) =>
    typeof option === 'string'
      ? one.textContent.trim() === option
      : one.dataset['value'] === option.value,
  );
  if (!found)
    throw new Error(
      `${id} has no option ${JSON.stringify(option)}: ${options.map((one) => one.textContent.trim()).join(', ')}`,
    );
  found.click();
  TestBed.tick();
  await Promise.resolve();
}

/** The labels a select offers, in order, from its open list; their values with `'value'`. */
export function offered(id: string, by: 'label' | 'value' = 'label'): string[] {
  const button = globalThis.document.getElementById(id);
  if (!(button instanceof HTMLButtonElement)) throw new Error(`No select with the id ${id}`);
  if (button.getAttribute('aria-expanded') !== 'true') {
    button.click();
    TestBed.tick();
  }
  const list = globalThis.document.getElementById(button.getAttribute('aria-controls') ?? '');
  const labels = [...(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].map((one) =>
    by === 'label' ? one.textContent.trim() : (one.dataset['value'] ?? ''),
  );
  button.click();
  TestBed.tick();
  return labels;
}

/** What the select whose button has `id` shows: its chosen option's label, or its placeholder. */
export function shown(id: string): string {
  const button = globalThis.document.getElementById(id);
  if (!(button instanceof HTMLButtonElement)) throw new Error(`No select with the id ${id}`);
  return button.textContent.trim();
}

/**
 * Gives a field its value as a person would: types into an input or a text area, chooses the
 * option with that value in a select.
 */
export async function fill(field: HTMLElement, value: string): Promise<void> {
  if (field instanceof HTMLButtonElement && field.getAttribute('role') === 'combobox') {
    await choose(field.id, { value });
    return;
  }
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement))
    throw new Error(`${field.id} takes no typed value`);
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

/** The value of the select whose button has `id`, when it is a string or a number. */
export function valueOf(id: string): string | undefined {
  return globalThis.document.getElementById(id)?.dataset['value'];
}
