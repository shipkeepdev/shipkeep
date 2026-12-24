/**
 * The HTML page of the messages that have a design, next to their plain text. Mail clients draw
 * tables and inline styles, so the page is made of those. It loads nothing: its images travel in
 * the message, and a font a reader does not have is replaced by theirs.
 */

/** Files of `mail-images/`, each embedded under its own name. */
export const MAIL_IMAGES = [
  'logo.png',
  'sea.jpg',
  'sea-phone.jpg',
  'keys.jpg',
  'dark-ship.jpg',
  'open.png',
  'paste.png',
  'check.png',
  'check-on-light.png',
  'key.png',
  'blocked.png',
  'paused.png',
] as const;
export type MailImage = (typeof MAIL_IMAGES)[number];

export interface MailPage {
  readonly html: string;
  /** What the page shows, to send with it. */
  readonly images: readonly MailImage[];
}

export const contentId = (image: MailImage): string => `${image}@shipkeep`;

const SANS = "Geist,system-ui,-apple-system,'Segoe UI',Arial,sans-serif";
const MONO = "'Geist Mono',Menlo,Consolas,monospace";
const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';
/** A table as wide as what holds it. Rounded corners need separate borders. */
const full = (style = '', attributes = ''): string =>
  `<table ${TABLE} width="100%" style="width:100%;border-collapse:separate${style}"${attributes}>`;
const BOX = full(
  ';border:1px solid #29292C;border-radius:12px;background-color:#000000',
  ' bgcolor="#000000"',
);

/** Under 480 pixels. A client that ignores it still shows everything, only wider. */
const PHONE = `@media only screen and (max-width:480px){
.edge{padding:20px 12px 24px!important}
.brand{padding:0 0 20px 8px!important;text-align:left!important}
.brand table{margin:0!important}
.brand img{width:24px!important;height:24px!important}
.wide{display:none!important}
.narrow{display:block!important;width:100%!important;max-height:none!important}
.inside{padding:4px 24px 28px!important}
.title{font-size:38px!important}
.lead{padding:14px 0 22px!important;font-size:16px!important}
.left{padding-left:16px!important}
.right{padding-right:16px!important}
.code{padding:18px 16px!important;font-size:17px!important;text-align:left!important}
.button{padding:22px 0 0!important}
.button table{width:100%!important}
.cell{padding:14px 12px!important}
.cells4 .cell{padding:14px 8px!important}
.cells4 .word{font-size:11px!important}
.icon{display:none!important}
.what{padding:8px 0 0!important;font-size:13px!important}
.fact{display:block!important;width:auto!important;padding:14px 16px 0!important;border:0!important}
.value{display:block!important;padding:2px 16px 14px!important}
.note{padding:20px 8px 32px!important;font-size:14px!important}
.why{padding:20px 8px 14px!important}
.end{display:block!important;padding:0 8px 10px!important;text-align:left!important}
}`;

/** The message that carries a code: verifying an email, or choosing a new password. */
export function codePage(message: {
  readonly purpose: 'verify' | 'reset';
  readonly code: string;
  /** Where the code is pasted. It never holds the code: addresses are logged. */
  readonly url: string;
  readonly recipient: string;
  readonly expiresAt: Date;
  readonly now: Date;
}): MailPage {
  const { code, url, recipient, expiresAt, now } = message;
  const words = CODE_WORDS[message.purpose];
  const box = [
    BOX,
    `<tr><td class="left" align="left" style="padding:12px 0 12px 20px;border-bottom:1px dashed #29292C;font-family:${MONO};font-size:12px;line-height:16px;white-space:nowrap;color:#A3A3A9">your code</td>`,
    `<td class="right" align="right" style="padding:12px 20px 12px 0;border-bottom:1px dashed #29292C;font-family:${MONO};font-size:12px;line-height:16px;white-space:nowrap;color:#A3A3A9">${escapeHtml(`expires in ${timeLeft(expiresAt, now)}`)}</td></tr>`,
    // Alone in its cell, so that selecting it takes nothing else.
    `<tr><td class="code" colspan="2" align="center" style="padding:22px 20px;font-family:${MONO};font-size:18px;line-height:28px;color:#F2F2F3;word-break:break-all;-webkit-user-select:all;user-select:all">${escapeHtml(code)}</td></tr></table>`,
    // Outlook on Windows draws neither the corners nor the padding of a link: it shows a rectangle.
    `${full()}<tr><td class="button" align="center" style="padding:28px 0 0"><table ${TABLE} align="center" style="margin:0 auto;border-collapse:separate"><tr>`,
    `<td align="center" bgcolor="#F2F2F3" style="border-radius:999px;background-color:#F2F2F3;mso-padding-alt:16px 30px"><a href="${escapeHtml(url)}" style="display:block;padding:14px 30px;font-family:${SANS};font-size:16px;line-height:24px;font-weight:500;color:#0A0A0B;text-decoration:none">${words.button}</a></td>`,
    '</tr></table></td></tr></table>',
  ].join('\n');
  return page({ ...words, body: box, recipient, links: true });
}

/** An operator suspended the account (ADR 0037, section 7). Like the other notices, it has no link. */
export function suspendedPage(notice: {
  readonly reason: string;
  /** The ones the account alone owns, which are suspended with it. */
  readonly organizations: readonly string[];
  readonly recipient: string;
}): MailPage {
  const { reason, organizations, recipient } = notice;
  const facts: (readonly [label: string, value: string])[] = [
    ['reason', `<span style="font-family:${MONO}">${escapeHtml(reason)}</span>`],
    ...(organizations.length
      ? [
          [
            'organizations',
            `${escapeHtml(organizations.join(', '))}<br><span style="color:#A3A3A9">Suspended too, because you alone own them.</span>`,
          ] as const,
        ]
      : []),
    ['what to do', 'To ask about it, contact the operator of this installation.'],
  ];
  const rows = facts.map(([label, value], index) => {
    const line = index < facts.length - 1 ? 'border-bottom:1px dashed #29292C;' : '';
    return (
      `<tr><td class="fact" align="left" valign="top" width="132" style="${line}padding:16px 0 16px 20px;font-family:${MONO};font-size:13px;line-height:24px;color:#A3A3A9">${label}</td>` +
      `<td class="value" align="left" valign="top" style="${line}padding:16px 20px;font-family:${SANS};font-size:15px;line-height:24px;color:#F2F2F3">${value}</td></tr>`
    );
  });
  return page({
    title: 'Your account is suspended',
    heading: 'Your account<br>is suspended.',
    lead: 'The operator of this Shipkeep installation suspended it. You cannot sign in for now, but your applications keep running on their servers.',
    image: {
      file: 'dark-ship.jpg',
      height: 299,
      alt: 'The Shipkeep cargo ship at sea at night, all its lights off',
    },
    cells: [
      { icon: 'blocked.png', word: 'sign-in', what: 'Blocked' },
      { icon: 'paused.png', word: 'sessions', what: 'On hold' },
      { icon: 'paused.png', word: 'API tokens', what: 'On hold' },
      { icon: 'check-on-light.png', word: 'apps', what: 'Running', light: true },
    ],
    note: 'Your sessions and API tokens work again once the suspension ends.',
    why: 'because the status of this account changed.',
    body: `${BOX}\n${rows.join('\n')}</table>`,
    recipient,
    links: false,
  });
}

interface Cell {
  readonly icon: MailImage;
  readonly word: string;
  readonly what: string;
  /** The one that matters: what to do first, or what goes on. */
  readonly light?: boolean;
}

interface Words {
  readonly title: string;
  readonly heading: string;
  readonly lead: string;
  readonly image: {
    readonly file: MailImage;
    readonly height: number;
    readonly alt: string;
    /** The same scene, framed for a phone. */
    readonly phone?: MailImage;
  };
  readonly cells: readonly Cell[];
  readonly note: string;
  readonly why: string;
}

const CODE_WORDS: Readonly<Record<'verify' | 'reset', Words & { readonly button: string }>> = {
  verify: {
    title: 'Verify your email',
    heading: 'Verify your email.',
    lead: 'One step left before you come aboard. Open the page, then paste this code.',
    image: {
      file: 'sea.jpg',
      phone: 'sea-phone.jpg',
      height: 299,
      alt: 'The Shipkeep cargo ship at sea at night, its lights on',
    },
    button: 'Open the verification page',
    cells: [
      { icon: 'open.png', word: 'open', what: 'The page', light: true },
      { icon: 'paste.png', word: 'paste', what: 'Your code' },
      { icon: 'check.png', word: 'confirm', what: 'Your password' },
    ],
    note: 'Did not create a Shipkeep account? Ignore this email and nothing happens.',
    why: 'to confirm this address.',
  },
  reset: {
    title: 'Choose a new password',
    heading: 'Choose a new password.',
    lead: 'Someone asked to reset the password of your account. If it was you, open the page and paste this code.',
    image: { file: 'keys.jpg', height: 319, alt: 'A hand holding three steel keys on a ring' },
    button: 'Choose a new password',
    cells: [
      { icon: 'open.png', word: 'open', what: 'The page', light: true },
      { icon: 'paste.png', word: 'paste', what: 'Your code' },
      { icon: 'key.png', word: 'save', what: 'Your new password' },
    ],
    note: 'Saving it signs out all your other sessions. If you did not ask for this, ignore this email: your password stays the same.',
    why: 'because a password reset was requested.',
  },
};

const LINKS = [
  ['Docs', 'https://docs.shipkeep.dev'],
  ['Security', 'https://github.com/shipkeepdev/shipkeep/blob/main/SECURITY.md'],
  ['GitHub', 'https://github.com/shipkeepdev/shipkeep'],
] as const;

/** `heading`, `lead` and the other words are ours, already in HTML; `body` escaped its own values. */
function page(
  content: Words & { readonly body: string; readonly recipient: string; readonly links: boolean },
): MailPage {
  const { image, cells } = content;
  const brand =
    `<table ${TABLE} align="center" style="margin:0 auto"><tr>` +
    `<td style="padding-right:10px">${picture('logo.png', 28, 28, '')}</td>` +
    `<td style="font-family:${SANS};font-size:15px;line-height:28px;font-weight:600;letter-spacing:0.12em;color:#F2F2F3">SHIPKEEP</td></tr></table>`;
  const scene = (file: MailImage, name: string, height: number, style: string) =>
    `<img class="${name}" src="cid:${contentId(file)}" width="638" height="${String(height)}" alt="${image.alt}" style="${style};width:100%;height:auto;border:0;border-radius:15px 15px 0 0;background-color:#050506;font-family:${SANS};font-size:14px;line-height:24px;color:#A3A3A9">`;
  const width = `${String(Math.floor(100 / cells.length))}%`;
  const row = cells.map(({ icon, word, what, light = false }, index) => {
    const corner =
      index === 0
        ? ';border-bottom-left-radius:15px'
        : index === cells.length - 1
          ? ';border-bottom-right-radius:15px'
          : '';
    const back = light ? '#F2F2F3' : '#050506';
    return (
      `<td class="cell" align="left" valign="top" width="${width}" bgcolor="${back}" style="padding:18px 20px;border-top:1px solid #29292C${index ? ';border-left:1px solid #29292C' : ''}${corner};background-color:${back}"><table ${TABLE}><tr>` +
      `<td class="icon" style="padding-right:8px">${picture(icon, 16, 16, '')}</td>` +
      `<td class="word" style="font-family:${MONO};font-size:12px;line-height:16px;color:${light ? '#0A0A0B' : '#A3A3A9'}">${word}</td></tr></table>` +
      `<div class="what" style="padding:8px 0 0;font-family:${SANS};font-size:15px;line-height:20px;color:${light ? '#0A0A0B' : '#F2F2F3'}">${what}</div></td>`
    );
  });
  const links = LINKS.map(
    ([label, url], index) =>
      `<a href="${url}" style="${index ? 'margin-left:20px;' : ''}color:#F2F2F3;text-decoration:underline">${label}</a>`,
  );
  const small = `font-family:${SANS};font-size:13px;line-height:20px;color:#A3A3A9`;
  const html = [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">',
    `<title>${content.title}</title>`,
    // The address in the last lines keeps its colour where a client makes a link of it.
    `<style>:root{color-scheme:dark;supported-color-schemes:dark}\n.sent a{color:#F2F2F3!important;text-decoration:none!important}\n${PHONE}</style></head>`,
    '<body bgcolor="#000000" style="margin:0;padding:0;background-color:#000000;color:#F2F2F3">',
    // What a client shows next to the subject, in the list of messages.
    `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${content.lead}</div>`,
    `${full('', ' bgcolor="#000000"')}<tr><td class="edge" align="center" style="padding:36px 16px">`,
    `<!--[if mso]><table ${TABLE} width="640" align="center"><tr><td><![endif]-->`,
    full(';max-width:640px'),
    `<tr><td class="brand" align="center" style="padding:0 0 28px">${content.links ? `<a href="https://shipkeep.dev" style="color:#F2F2F3;text-decoration:none">${brand}</a>` : brand}</td></tr>`,
    `<tr><td bgcolor="#050506" style="border:1px solid #29292C;border-radius:16px;background-color:#050506">`,
    scene(image.file, image.phone ? 'wide' : 'scene', image.height, 'display:block'),
    ...(image.phone
      ? [
          // Outlook on Windows would show both.
          `<!--[if !mso]><!-->${scene(image.phone, 'narrow', 408, 'display:none;max-height:0')}<!--<![endif]-->`,
        ]
      : []),
    `${full()}<tr><td class="inside" align="center" style="padding:8px 44px 40px">`,
    `<h1 class="title" style="margin:0;font-family:${SANS};font-size:50px;line-height:1.06;font-weight:400;letter-spacing:-0.045em;color:#F2F2F3;text-wrap:balance">${content.heading}</h1>`,
    `<div class="lead" style="padding:16px 0 28px;font-family:${SANS};font-size:18px;line-height:1.55;color:#C9C9CE;text-wrap:balance">${content.lead}</div>`,
    content.body,
    '</td></tr></table>',
    `${full('', ` class="cells${String(cells.length)}"`)}<tr>`,
    ...row,
    '</tr></table></td></tr>',
    `<tr><td class="note" align="left" style="padding:28px 4px 44px;font-family:${SANS};font-size:15px;line-height:1.55;color:#A3A3A9;text-wrap:pretty">${content.note}</td></tr>`,
    `<tr><td align="left" style="border-top:1px dashed #29292C">${full()}`,
    `<tr><td class="why" colspan="2" align="left" style="padding:24px 4px 14px;${small}">Sent to <span class="sent" style="color:#F2F2F3">${escapeHtml(content.recipient)}</span> ${content.why}</td></tr>`,
    `<tr><td class="end" align="left" style="padding:0 4px;${small}">© 2026 Shipkeep | Apache-2.0</td>`,
    content.links
      ? `<td class="end" align="right" style="padding:0 4px;${small}">${links.join('')}</td></tr>`
      : '</tr>',
    '</table></td></tr></table>',
    '<!--[if mso]></td></tr></table><![endif]-->',
    '</td></tr></table></body></html>',
  ].join('\n');
  const images: MailImage[] = ['logo.png', image.file, ...cells.map(({ icon }) => icon)];
  if (image.phone) images.push(image.phone);
  return { html, images: [...new Set(images)] };
}

function picture(file: MailImage, width: number, height: number, alt: string): string {
  return `<img src="cid:${contentId(file)}" width="${String(width)}" height="${String(height)}" alt="${alt}" style="display:block;border:0">`;
}

/** How long is left, in the largest unit that is whole. It never says more than a minute too much. */
export function timeLeft(expiresAt: Date, now: Date): string {
  const minutes = Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / 60_000));
  const [count, unit] =
    minutes < 120 ? [minutes, 'minute'] : ([Math.floor(minutes / 60), 'hour'] as const);
  return `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
}

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? '',
  );
}
