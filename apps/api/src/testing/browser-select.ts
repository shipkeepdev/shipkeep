import type { Locator } from 'playwright';

/**
 * Chooses an option of one of the web app's selects (apps/web/src/app/ui/select.ts) from the
 * keyboard, as a person would: Enter opens its list, the arrows reach the option, Enter chooses it.
 * `select` is the select's button, found by its label or its role; `option` is the option's label
 * or, with `{ value }`, its value.
 */
export async function choose(
  select: Locator,
  option: { readonly label: string } | { readonly value: string },
): Promise<void> {
  const page = select.page();
  // Once open, the list bears the select's name too: the button is found again by its id.
  const id = await select.getAttribute('id');
  if (!id) throw new Error('A select without an id');
  const button = page.locator(`[id="${id}"]`);
  await button.focus();
  await page.keyboard.press('Enter');
  // The page draws the change a moment after the key: wait for it.
  await page.locator(`[id="${id}"][aria-expanded="true"]`).waitFor();
  const list = page.locator(`[id="${(await button.getAttribute('aria-controls')) ?? ''}"]`);
  const wanted =
    'value' in option
      ? list.locator(`[role="option"][data-value=${JSON.stringify(option.value)}]`)
      : list.getByRole('option', { name: option.label, exact: true });
  const target = await wanted.getAttribute('id');
  // Each key moves the active option once the page has drawn it: wait for that before the next.
  const active = () => button.getAttribute('aria-activedescendant');
  const first = await list
    .locator('[role="option"]:not([aria-disabled="true"])')
    .first()
    .getAttribute('id');
  await page.keyboard.press('Home');
  await page.locator(`[id="${id}"][aria-activedescendant="${first ?? ''}"]`).waitFor();
  for (let step = 0; (await active()) !== target; step++) {
    if (step > 100) throw new Error(`${id} never reached ${JSON.stringify(option)}`);
    const from = (await active()) ?? '';
    await page.keyboard.press('ArrowDown');
    await page.locator(`[id="${id}"]:not([aria-activedescendant="${from}"])`).waitFor();
  }
  await page.keyboard.press('Enter');
  await list.waitFor({ state: 'detached' });
  await page.locator(`[id="${id}"][aria-expanded="false"]`).waitFor();
}

/** The value of one of the web app's selects, when it is a string or a number. */
export async function chosen(select: Locator): Promise<string | null> {
  return select.getAttribute('data-value');
}
