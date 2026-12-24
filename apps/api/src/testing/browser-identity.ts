import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from 'playwright';

// Used only inside a callback serialized into Chromium; DOM lib globals stay out of the Node project.
// What runs in the page, which this Node project's types do not describe.
declare const document: {
  getAnimations: () => { playState: string }[];
  querySelectorAll: (
    selector: 'link[rel="stylesheet"]',
  ) => Iterable<{ sheet: unknown; href: string }>;
  fonts: {
    status: string;
    addEventListener: (type: 'loadingdone', listener: () => void) => void;
    removeEventListener: (type: 'loadingdone', listener: () => void) => void;
  };
};
declare class MutationObserver {
  constructor(callback: () => void);
  observe(target: unknown, options: Record<string, boolean>): void;
  disconnect(): void;
}
declare class PerformanceObserver {
  constructor(callback: () => void);
  observe(options: { type: 'layout-shift' }): void;
  disconnect(): void;
}
declare function addEventListener(
  type: 'resize' | 'scroll',
  listener: () => void,
  capture?: boolean,
): void;
declare function removeEventListener(
  type: 'resize' | 'scroll',
  listener: () => void,
  capture?: boolean,
): void;

export const FIXTURE_PASSWORD = 'browser fixture passphrase 2026';

/** Respect real progressive throttling; never bypass it with a test provider. */
export async function submit(
  page: Page,
  name: string,
  path: string,
  expected = 200,
): Promise<void> {
  const button = page.getByRole('button', { name, exact: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === path && response.request().method() === 'POST',
      ),
      button.click(),
    ]);
    if (response.status() !== 429) {
      expect(response.status()).toBe(expected);
      return;
    }
    await page
      .getByRole('alert')
      .getByText('Too many attempts. Wait before trying again.')
      .waitFor();
    expect(await button.isEnabled()).toBe(false);
    await expect.poll(() => button.isEnabled(), { timeout: 70_000 }).toBe(true);
  }
  throw new Error('Browser command remained rate-limited.');
}

export async function mailCode(messages: string[], count: number): Promise<string> {
  await expect.poll(() => messages.length, { timeout: 30_000 }).toBe(count);
  const code = messages
    .at(-1)
    ?.match(/^([A-Za-z0-9_-]{43})$/m)
    ?.at(1);
  if (!code) throw new Error('Fixture mail did not contain a valid code.');
  return code;
}

export async function signIn(
  page: Page,
  email: string,
  password = FIXTURE_PASSWORD,
): Promise<void> {
  await page.goto('/auth/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await fillPrivate(page.getByLabel('Password', { exact: true }), password);
  await submit(page, 'Sign in', '/api/v1/auth/login');
  await page.waitForURL(/\/orgs/);
  await openAccountSecurity(page);
}

/**
 * Sign-in lands on the organization or the list of them. Account security is behind the Account
 * link of the header, outside any organization, or behind the profile at the foot of the sidebar.
 */
export async function openAccountSecurity(page: Page): Promise<void> {
  const header = page.getByRole('link', { name: 'Account', exact: true });
  if (await header.count()) await header.click();
  else
    await page
      .getByRole('link', { name: /2FA|Account/ })
      .last()
      .click();
  await page.getByRole('link', { name: 'Security', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
}

export async function createAccount(page: Page, messages: string[], email: string): Promise<void> {
  const count = messages.length;
  await page.goto('/auth/register');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await fillPrivate(page.getByLabel('Password', { exact: true }), FIXTURE_PASSWORD);
  await submit(page, 'Create account', '/api/v1/auth/register', 202);
  const code = await mailCode(messages, count + 1);
  await page.goto('/verify-email');
  await fillPrivate(page.getByLabel('Verification code', { exact: true }), code);
  await fillPrivate(page.getByLabel('Password', { exact: true }), FIXTURE_PASSWORD);
  await submit(page, 'Verify', '/api/v1/auth/verify', 204);
  await signIn(page, email);
}

/**
 * Entrance animations fade text in; contrast is measured once they are over. A font still loading
 * moves the text it is for once it comes, so measures wait for it too.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      document.fonts.status === 'loaded' &&
      document.getAnimations().every((animation) => animation.playState !== 'running'),
  );
}

/**
 * What axe finds, as the rule and where: never snapshots, which could contain private form values. It
 * reads a page in several turns, and compares where things were with where they are: one that moved in
 * between, because a poll brought a row or a font came, shows text and buttons over one another that never were. What
 * is found then counts for nothing, and the page is read again.
 */
async function violations(page: Page, axe: () => AxeBuilder): Promise<string[]> {
  const attempts: string[] = [];
  for (let attempt = 1; ; attempt++) {
    await settled(page);
    // A page whose stylesheet did not load fails on contrast and target sizes that say nothing of
    // it (#748): say so instead. Chromium gives a sheet to a link whose file never came: one
    // without a rule, or whose rules cannot be read.
    const unstyled = await page.evaluate<string[]>(`(() => {
      const ruled = (link) => { try { return link.sheet.cssRules.length > 0; } catch { return false; } };
      return [...document.querySelectorAll('link[rel="stylesheet"]')]
        .filter((link) => !ruled(link))
        .map((link) => new URL(link.href).pathname);
    })()`);
    if (unstyled.length)
      throw new Error(`The page has no style: ${unstyled.join(', ')} did not load.`);
    const moved = await page.evaluateHandle(() => {
      const seen = { moved: false };
      const note = () => {
        seen.moved = true;
      };
      const watcher = new MutationObserver(note);
      watcher.observe(document, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
      // Chromium names any move of what is on screen, whatever made it: a font, an image, a row.
      const shifts = new PerformanceObserver(note);
      shifts.observe({ type: 'layout-shift' });
      addEventListener('resize', note);
      addEventListener('scroll', note, true);
      document.fonts.addEventListener('loadingdone', note);
      return {
        end: () => {
          watcher.disconnect();
          shifts.disconnect();
          removeEventListener('resize', note);
          removeEventListener('scroll', note, true);
          document.fonts.removeEventListener('loadingdone', note);
          return seen.moved;
        },
      };
    });
    const { violations } = await axe().analyze();
    const still = !(await moved.evaluate((watch) => watch.end()));
    await moved.dispose();
    const found = violations.flatMap(({ id, nodes }) =>
      nodes.map((node) => `${id}: ${String(node.target.at(0))}`),
    );
    attempts.push(`${still ? 'still' : 'moved'}: ${String(found.length)}`);
    // A real one is found again each time.
    if (!found.length) return found;
    if (still || attempt === 5) {
      // Help for whoever reads the run, which never takes the findings' place.
      await explain(page, violations, attempts).catch((error: unknown) => {
        process.stderr.write(`axe's findings could not be explained: ${String(error)}\n`);
      });
      return found;
    }
  }
}

/**
 * What axe saw when it found something, in the log of the run: each attempt, axe's own words and the
 * elements it relates, where each element is and what covers its middle, the viewport, the scroll
 * and the fonts. Elements are named by the selectors axe makes of the app's own ids and classes,
 * which its templates write. Never a screenshot, the page's markup or the values axe quotes, which
 * could hold private values (#894).
 */
async function explain(
  page: Page,
  violations: Awaited<ReturnType<AxeBuilder['analyze']>>['violations'],
  attempts: readonly string[],
): Promise<void> {
  const nodes = violations.flatMap(({ id, nodes }) =>
    nodes.map((node) => ({
      rule: id,
      // The page's own element, or one inside a frame, which the page's document cannot reach.
      target: String(node.target.at(-1)),
      framed: node.target.length > 1,
      // Its numbers and words, never a value of the page: axe quotes the attributes it judges.
      summary: (node.failureSummary ?? '').replace(/"[^"]*"/g, '"…"').slice(0, 400),
      related: [...node.any, ...node.all, ...node.none]
        .flatMap((check) => check.relatedNodes ?? [])
        .map((related) => String(related.target.at(-1)))
        .slice(0, 4),
    })),
  );
  const selectors = JSON.stringify(
    nodes.filter(({ framed }) => !framed).map(({ target }) => target),
  );
  const geometry: unknown = await page.evaluate(`(() => {
    const name = (el) => el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + '.' + String(el.className).split(/\\s+/).slice(0, 4).join('.') : null;
    const where = ${selectors}.map((selector) => {
      const el = document.querySelector(selector);
      if (!el) return { selector, missing: true };
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { selector, box: [box.x, box.y, box.width, box.height].map(Math.round), covered: top !== el && !el.contains(top), top: name(top) };
    });
    return { viewport: [innerWidth, innerHeight, devicePixelRatio], scroll: [scrollX, scrollY], fonts: document.fonts.status, where };
  })()`);
  process.stderr.write(`axe found ${String(nodes.length)} after ${attempts.join(', ')}\n`);
  process.stderr.write(`${JSON.stringify({ nodes, geometry }, null, 1)}\n`);
}

/** Every axe rule, best practices included, naming the rule and the element it found. */
export async function accessibleStrict(page: Page): Promise<void> {
  expect(await violations(page, () => new AxeBuilder({ page }))).toEqual([]);
}

// Playwright failure call logs can include fill arguments. Keep private values out of diagnostics.
export async function fillPrivate(field: Locator, value: string): Promise<void> {
  try {
    await field.fill(value);
  } catch {
    throw new Error('Private field could not be filled.');
  }
}

export async function accessible(page: Page): Promise<void> {
  const tags = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];
  expect(await violations(page, () => new AxeBuilder({ page }).withTags(tags))).toEqual([]);
}
