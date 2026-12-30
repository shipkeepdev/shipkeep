import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright';

import { accessible } from './browser-identity';

// These names are used only inside callbacks serialized into Chromium. Keep DOM lib globals
// out of the Node test project, as the other browser specs do.
declare const document: {
  documentElement: {
    lang: string;
    scrollWidth: number;
    clientWidth: number;
    dataset: Record<string, string | undefined>;
  };
  activeElement: { classList: { contains: (name: string) => boolean } } | null;
};

/** apps/landing, served as Vercel serves it: its headers (CSP included) and clean URLs. */
const ROOT = join(__dirname, '..', '..', '..', 'landing');
const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
};
const WIDTHS = [320, 375, 768, 1024, 1440];
const PAGES = [
  { path: '/', lang: 'en', menu: 'Menu', close: 'Close' },
  { path: '/fr', lang: 'fr', menu: 'Menu', close: 'Fermer' },
] as const;

/** Runs in the page: keeps every CSP violation in `window.__csp`. */
const RECORD_VIOLATIONS = `document.addEventListener('securitypolicyviolation', (event) => {
  (window.__csp = window.__csp || []).push(event.violatedDirective + ' ' + event.blockedURI);
});`;

/**
 * Runs in the page: WebGL without a graphics chip, and a clock that moves only when a picture was
 * drawn, by what `cost` says for a canvas that has that many pixels for one of the page.
 */
const drawingCosts = (cost: string): string => `{
  const cost = ${cost};
  const context = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, options) {
    return context.call(this, kind, { ...options, failIfMajorPerformanceCaveat: false });
  };
  let clock = 1000;
  performance.now = () => clock;
  const read = WebGL2RenderingContext.prototype.readPixels;
  WebGL2RenderingContext.prototype.readPixels = function (...pixels) {
    const host = document.querySelector('#sk-scene');
    if (host) clock += cost(this.canvas.width / host.getBoundingClientRect().width);
    return read.apply(this, pixels);
  };
}`;

async function headers(): Promise<Record<string, string>> {
  const config = JSON.parse(await readFile(join(ROOT, 'vercel.json'), 'utf8')) as {
    headers: { source: string; headers: { key: string; value: string }[] }[];
  };
  const all = config.headers.find((rule) => rule.source === '/(.*)');
  if (!all) throw new Error('vercel.json has no header rule for every path');
  return Object.fromEntries(all.headers.map(({ key, value }) => [key, value]));
}

async function serve(): Promise<{ server: Server; origin: string }> {
  const fixed = await headers();
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://landing').pathname);
    const clean = path.endsWith('/')
      ? `${path}index.html`
      : extname(path)
        ? path
        : `${path}/index.html`;
    const file = normalize(join(ROOT, clean));
    if (!file.startsWith(ROOT + sep)) {
      response.writeHead(400).end();
      return;
    }
    readFile(file)
      .then((body) => {
        response.writeHead(200, {
          ...fixed,
          'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
        });
        response.end(body);
      })
      .catch(() => response.writeHead(404, fixed).end());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return { server, origin: `http://127.0.0.1:${String(address.port)}` };
}

/** Issue #209: the landing page under its production CSP, in both languages. */
describe('landing page in Chromium', () => {
  let browser: Browser | undefined;
  let server: Server | undefined;
  let origin: string;
  beforeAll(async () => {
    ({ server, origin } = await serve());
    browser = await chromium.launch();
  });
  afterAll(async () => {
    // The server goes even when Chromium never started or fails to close.
    try {
      await browser?.close();
    } finally {
      const listening = server;
      if (listening) await new Promise((resolve) => listening.close(resolve));
    }
  });

  /**
   * A page that loads nothing from another site (#210): its fonts, icons and logos are its own. A
   * request elsewhere is refused and listed, and the first test fails on it.
   */
  async function open(
    path: string,
    width = 1440,
  ): Promise<{ page: Page; problems: string[]; elsewhere: string[] }> {
    if (!browser) throw new Error('Chromium did not start');
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    const problems: string[] = [];
    const elsewhere: string[] = [];
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      elsewhere.push(url.href);
      return route.abort();
    });
    await page.addInitScript(RECORD_VIOLATIONS);
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(message.text());
    });
    page.on('pageerror', (error) => problems.push(error.message));
    await page.goto(origin + path, { waitUntil: 'networkidle' });
    return { page, problems, elsewhere };
  }
  /** The landing's own font families, each with the size and weight its pages use. */
  const FONTS = ['400 16px Geist', '400 16px "Geist Mono"', '16px tabler-icons'];
  const violations = (page: Page): Promise<string[]> =>
    page.evaluate<string[]>('window.__csp || []');

  for (const landing of PAGES) {
    it(`loads ${landing.path} without error, request elsewhere, CSP violation or accessibility issue`, async () => {
      const { page, problems, elsewhere } = await open(landing.path);
      expect(await page.evaluate(() => document.documentElement.lang)).toBe(landing.lang);
      expect(elsewhere).toEqual([]);
      // Its fonts and icons are the site's own: each family has a face that loads, from this
      // origin (the requests elsewhere are checked above). `document.fonts.check` alone would pass
      // with no face declared at all, so the faces themselves are counted.
      expect(
        await page.evaluate<boolean[]>(
          `Promise.all(${JSON.stringify(FONTS)}.map((font) => document.fonts.load(font).then((faces) => faces.some((face) => face.status === 'loaded'))))`,
        ),
      ).toEqual(FONTS.map(() => true));
      // Before axe: it fetches stylesheets itself, which the page's CSP rightly refuses.
      expect(await violations(page)).toEqual([]);
      expect(problems).toEqual([]);
      await accessible(page);
      await page.context().close();
    });

    it(`never scrolls sideways on ${landing.path}, from 320 to 1440 px`, async () => {
      const { page, problems } = await open(landing.path, 320);
      // Without its stylesheet the page is as wide as its images: a request that failed says so here.
      expect(problems).toEqual([]);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(100);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `${landing.path} at ${String(width)} px`).toBeLessThanOrEqual(0);
      }
      await page.context().close();
    });

    it(`opens and closes the menu, switches the theme and explains a shipkeep.yml line on ${landing.path}`, async () => {
      const { page, problems } = await open(landing.path, 375);
      const burger = page.locator('.burger');
      await burger.click();
      await expect.poll(() => burger.getAttribute('aria-expanded')).toBe('true');
      expect(await page.locator('#sk-menu').isVisible()).toBe(true);
      await page.keyboard.press('Escape');
      expect(await page.locator('#sk-menu').isHidden()).toBe(true);
      expect(await page.evaluate(() => document.activeElement?.classList.contains('burger'))).toBe(
        true,
      );

      const theme = page.locator('header [data-theme-toggle]').first();
      await theme.click();
      expect(await page.evaluate(() => document.documentElement.dataset['theme'])).toBe('light');
      await theme.click();
      expect(await page.evaluate(() => document.documentElement.dataset['theme'])).toBeUndefined();

      const line = page.locator('#opensource .yl').nth(1);
      await line.click();
      expect(await line.getAttribute('class')).toContain('on');
      expect(await page.locator('#opensource .yt').textContent()).toBe(
        await line.getAttribute('data-title'),
      );
      expect(await violations(page)).toEqual([]);
      expect(problems).toEqual([]);
      await page.context().close();
    });
  }

  /** The sponsors' lists that show, the rows their marks take, where the first list starts and the page's title. */
  const sponsors = (
    page: Page,
  ): Promise<{ lists: number; rows: number; left: number; titleInView: boolean }> =>
    page.evaluate(`(() => {
      const lists = [...document.querySelectorAll('.run ul')].filter((list) => list.getClientRects().length);
      const marks = lists.flatMap((list) => [...list.querySelectorAll('li')]);
      const title = document.querySelector('.hsp .mono').getBoundingClientRect();
      return {
        lists: lists.length,
        rows: new Set(marks.map((mark) => Math.round(mark.getBoundingClientRect().top))).size,
        left: lists[0].getBoundingClientRect().left,
        titleInView: title.left >= 0 && title.right <= document.documentElement.clientWidth,
      };
    })()`);

  it('lets the sponsors pass by in one line on a small phone, and wraps them under reduced motion', async () => {
    const { page, problems } = await open('/fr', 360);
    expect(await sponsors(page)).toMatchObject({ lists: 1, rows: 2, titleInView: true });

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(async () => (await sponsors(page)).lists).toBe(3);
    const before = await sponsors(page);
    expect(before).toMatchObject({ rows: 1, titleInView: true });
    await expect.poll(async () => (await sponsors(page)).left).not.toBe(before.left);
    // The copies are for the eye and the finger: a screen reader and the keyboard meet each sponsor once.
    expect(
      await page.evaluate(
        `[...document.querySelectorAll('.run ul + ul')].every((list) => list.getAttribute('aria-hidden') === 'true' && [...list.querySelectorAll('a')].every((link) => link.tabIndex === -1))`,
      ),
    ).toBe(true);

    // A sponsor reached with the keyboard is in view and stays there.
    await page.keyboard.press('Tab');
    const last = page.locator('.run ul').first().locator('li').last().locator('a').first();
    await last.focus();
    await expect.poll(async () => (await sponsors(page)).left).toBeLessThan(0);
    const box = await last.boundingBox();
    if (!box) throw new Error('the last sponsor is not drawn');
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    await page.waitForTimeout(300);
    expect((await last.boundingBox())?.x).toBe(box.x);

    // A wider screen has room for all of them.
    await page.setViewportSize({ width: 768, height: 900 });
    expect(await sponsors(page)).toMatchObject({ lists: 1, rows: 1, titleInView: true });
    expect(await violations(page)).toEqual([]);
    expect(problems).toEqual([]);
    await page.context().close();
  });

  /** The canvas pixels of the hero for one of the page, or null while the plain picture shows. */
  const density = (page: Page): Promise<number | null> =>
    page.evaluate<number | null>(
      `(() => { const host = document.querySelector('#sk-scene'), canvas = host.querySelector('canvas');
        return canvas && Math.round((canvas.width / host.getBoundingClientRect().width) * 100) / 100; })()`,
    );

  /** A phone with three pixels for one of the page, whose drawing takes `cost` milliseconds. */
  async function phone(
    cost: string,
    reducedMotion: 'reduce' | 'no-preference' = 'no-preference',
  ): Promise<Page> {
    if (!browser) throw new Error('Chromium did not start');
    const context = await browser.newContext({
      viewport: { width: 200, height: 1000 },
      deviceScaleFactor: 3,
      reducedMotion,
    });
    const page = await context.newPage();
    await page.addInitScript(drawingCosts(cost));
    await page.goto(origin + '/', { waitUntil: 'load' });
    return page;
  }

  it('draws the grains at the definition of the screen where the graphics chip is quick', async () => {
    const page = await phone('() => 5');
    await expect.poll(() => density(page), { timeout: 20_000 }).toBeCloseTo(3, 1);
    // Six pictures are timed; it stays as fine after them.
    await page.waitForTimeout(1500);
    expect(await density(page)).toBeCloseTo(3, 1);
    await page.context().close();
  });

  it('draws coarser grains until a picture takes little enough time', async () => {
    const page = await phone('(density) => (density > 1.6 ? 20 : 8)');
    await expect.poll(() => density(page), { timeout: 40_000 }).toBeCloseTo(1.5, 1);
    await page.context().close();
  });

  it('keeps the plain picture where even the coarsest grains take too long', async () => {
    const page = await phone('() => 40');
    await expect.poll(() => density(page), { timeout: 20_000 }).not.toBeNull();
    await expect.poll(() => density(page), { timeout: 40_000 }).toBeNull();
    await page.context().close();
  });

  it('leaves the solid ship to the page, and draws only what is around it', async () => {
    // Without motion the deployment is finished and the whole ship is solid.
    const page = await phone('() => 5', 'reduce');
    await expect.poll(() => density(page), { timeout: 20_000 }).not.toBeNull();
    // The words have their place once their fonts are there.
    await page.evaluate('document.fonts.ready.then(() => true)');
    const box = await page.locator('#sk-scene').boundingBox();
    if (!box) throw new Error('no hero');
    // Not the full page: that would resize the window, and the grains would be drawn again.
    const at = (across: number, up: number): Promise<Buffer> =>
      page.screenshot({
        clip: {
          x: box.x + box.width * across,
          y: box.y + box.height * (1 - up),
          width: 20,
          height: 8,
        },
      });
    const grains = (display: 'block' | 'none'): Promise<unknown> =>
      page.evaluate(`document.querySelector('#sk-scene canvas').style.display = '${display}'`);
    await grains('none');
    const [ship, sea] = [await at(0.45, 0.22), await at(0.03, 0.17)];
    await grains('block');
    await expect
      .poll(async () => (await at(0.03, 0.17)).equals(sea), { timeout: 10_000 })
      .toBe(false);
    expect((await at(0.45, 0.22)).equals(ship)).toBe(true);
    await page.context().close();
  });
});
