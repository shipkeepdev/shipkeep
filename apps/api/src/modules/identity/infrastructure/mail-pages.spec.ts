import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { codePage, contentId, MAIL_IMAGES, suspendedPage, timeLeft } from './mail-pages';

const now = new Date('2026-12-24T21:00:00Z');
const code = 'q7Vd2_Kx9RmTz4LbWc0PnYh8-sJfGa3EuHo6Bi1MvZk';
const codeMessage = {
  purpose: 'verify',
  code,
  url: 'https://shipkeep.example.com/verify-email',
  recipient: 'person@example.com',
  expiresAt: new Date('2026-12-25T21:00:00Z'),
  now,
} as const;
const notice = {
  reason: 'terms',
  organizations: ['acme', 'north-lab'],
  recipient: 'a@example.com',
};

const values = (html: string, attribute: string) =>
  [...html.matchAll(new RegExp(`\\s${attribute}="([^"]*)"`, 'g'))].map(([, value = '']) => value);

describe('the page of an email', () => {
  const pages = [
    ['verify', codePage(codeMessage)],
    ['reset', codePage({ ...codeMessage, purpose: 'reset' })],
    ['suspended', suspendedPage(notice)],
  ] as const;

  it.each(pages)('%s loads nothing: each image is one of those sent with it', (_, page) => {
    const sources = values(page.html, 'src');
    expect(new Set(sources)).toEqual(new Set(page.images.map((name) => `cid:${contentId(name)}`)));
    expect(new Set(page.images).size).toBe(page.images.length);
    expect(page.html).not.toMatch(
      /url\(|@import|@font-face|<link|<script|<svg|<iframe|srcset|flex/i,
    );
    // Every image has an alternative, empty for the ones that only decorate.
    expect(page.html.match(/<img /g)).toHaveLength(values(page.html, 'alt').length);
    expect(values(page.html, 'alt').filter((text) => text).length).toBeGreaterThan(0);
  });

  it.each(pages)('%s closes what it opens', (_, page) => {
    // Conditional comments open and close their own table.
    for (const tag of ['table', 'tr', 'td', 'a', 'span', 'div', 'h1'])
      expect(page.html.match(new RegExp(`<${tag}[\\s>]`, 'g'))?.length ?? 0, tag).toBe(
        page.html.match(new RegExp(`</${tag}>`, 'g'))?.length ?? 0,
      );
  });

  it('holds the code once, alone, and in no address', () => {
    for (const purpose of ['verify', 'reset'] as const) {
      const { html } = codePage({ ...codeMessage, purpose });
      expect(html.split(code)).toHaveLength(2);
      expect(html).toContain(`>${code}</td>`);
      expect(values(html, 'href')).toEqual([
        'https://shipkeep.dev',
        codeMessage.url,
        'https://docs.shipkeep.dev',
        'https://github.com/shipkeepdev/shipkeep/blob/main/SECURITY.md',
        'https://github.com/shipkeepdev/shipkeep',
      ]);
    }
  });

  it('says how long the code lasts from when it ends', () => {
    expect(codePage(codeMessage).html).toContain('expires in 24 hours');
    const soon = new Date('2026-12-24T21:30:00Z');
    expect(codePage({ ...codeMessage, expiresAt: soon }).html).toContain('expires in 30 minutes');
    const left = (seconds: number) => timeLeft(new Date(now.getTime() + seconds * 1000), now);
    // Sent a few seconds after it was made.
    expect(left(24 * 3600 - 20)).toBe('24 hours');
    expect(left(24 * 3600 - 90)).toBe('23 hours');
    expect(left(2 * 3600)).toBe('2 hours');
    expect(left(2 * 3600 - 60)).toBe('119 minutes');
    expect(left(61)).toBe('2 minutes');
    expect(left(5)).toBe('1 minute');
  });

  it('has no link in a notice, and names organizations only when some are suspended too', () => {
    const { html } = suspendedPage(notice);
    expect(html).not.toMatch(/https?:|href=/);
    expect(html).toContain('acme, north-lab');
    const alone = suspendedPage({ ...notice, organizations: [] }).html;
    expect(alone).not.toMatch(/organizations|you alone own/);
    expect(alone).toContain('terms');
  });

  it('escapes every value it is given', () => {
    const evil = `"><img src=x onerror='alert(1)'>&`;
    const escaped = '&quot;&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt;&amp;';
    const first = codePage({ ...codeMessage, code: evil, url: evil, recipient: evil }).html;
    const second = suspendedPage({ reason: evil, organizations: [evil], recipient: evil }).html;
    for (const html of [first, second]) {
      expect(html).not.toContain('<img src=x');
      expect(html.split(escaped)).toHaveLength(4);
    }
  });

  it('finds each of its images, small enough for an email', () => {
    for (const name of MAIL_IMAGES) {
      const bytes = readFileSync(join(__dirname, 'mail-images', name));
      const png = name.endsWith('.png');
      expect(bytes.subarray(0, 4).toString('hex'), name).toMatch(png ? /^89504e47$/ : /^ffd8ff/);
      expect(bytes.length, name).toBeLessThan(png ? 2_000 : 100_000);
    }
    const used = pages.flatMap(([, page]) => page.images);
    expect(new Set(used)).toEqual(new Set(MAIL_IMAGES));
  });
});
