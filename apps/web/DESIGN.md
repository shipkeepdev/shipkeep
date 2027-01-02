---
name: Shipkeep identity
description: Black workspace built from the dashboard and sign-in mockups, with a red accent in the dashboard and a neutral gray one on the sign-in pages.
colors:
  black: '#000000'
  paper: '#f2f2f3'
  fg: '#ededef'
  fg2: '#c8c8cf'
  fg3: '#a6a6ae'
  mute: '#8b8b93'
  mute2: '#7c7c85'
  dim: '#7e7e87'
  dim2: '#7b7b84'
  line: '#1c1c1e'
  line2: '#17171b'
  control: '#262628'
  hover: '#141417'
  selected: '#111113'
  rose: '#ff8a8a'
  coral: '#ff5c5c'
  red: 'oklch(0.68 0.17 25)'
  amber: 'oklch(0.80 0.12 80)'
  green: 'oklch(0.78 0.13 155)'
  blue: 'oklch(0.72 0.13 250)'
typography:
  dashboard: { fontFamily: 'Outfit Variable', lineHeight: normal }
  sign-in: { fontFamily: 'Geist Variable', lineHeight: normal }
  code: { fontFamily: 'Geist Mono Variable' }
  page-title: { fontSize: '26px', fontWeight: 600, letterSpacing: '-0.02em' }
rounded:
  card: '16px'
  control: '10px'
  button: '12px'
---

# Shipkeep web design system

The web UI follows the dashboard and sign-in mockups, screen by screen. This file says how the port is built, so new screens stay consistent with it.

## Sources

- Design tokens: `@theme` in `src/styles.css`. Use the token classes (`text-mute`, `border-line`, `bg-hover`…), not raw hex values.
- Fonts: Outfit (dashboard), Geist (sign-in) and Geist Mono (code, identifiers), self-hosted through `@fontsource-variable` because the Content-Security-Policy only allows fonts from `'self'` (ADR 0014).
- Icons: Tabler outline icons as path data in `src/app/shell/icons.ts` (`<sk-icon>`), stroke 2. Brand marks: path data in `src/app/shell/brands.ts` (`<sk-brand>`), from Simple Icons, and from Devicon for the marks of several colors. They always keep the colors of their brand, never the text color; a brand that writes its mark in black gets its white version, because the app is black.
- Hosting providers show their own logo files, unchanged and in their colors, from `public/hosts/` (see `NOTICE`). Their price lists are in `fleet/server-shops.ts`, with the day they were read, which the page shows.
- No inline `style` attributes (CSP `style-src-attr 'none'`). Dynamic values use `[style.x]` bindings, which go through CSSOM.

## Accent colors

The dashboard uses the red accent (`rose`, `coral`). The sign-in pages and the landing page use a neutral gray one (`#bebec2`, `#d0d0d4`). On sign-in pages, field errors stay red.

## Deliberate differences from the mockups

- The three dimmest grays of the mockups (#6b6b74, #5e5e67, #4c4c55) fail WCAG AA contrast as text on black. They are raised to #7e7e87 and #7b7b84; the accessibility gate (axe, WCAG 2.2 AA) runs on every screen.
- Checkboxes and other targets are at least 24 by 24 pixels (WCAG 2.5.8).
- Pages outside an organization (organization chooser, account) use the sign-in header; every frame has a skip link.

## Building blocks

- Frame: `dashboard/dashboard-layout.*` (sidebar with counts, projects and profile; top bar with breadcrumb, language switch and agent count; drawer under 1024 px; Cmd+K palette). `shell/public-frame.ts` for pages without an organization.
- Configuration sections: a section is data (`dashboard/screen-model.ts`) drawn by `block-view.ts`: fields, tables and notes.
- A password goes in `<sk-reveal><input type="password"></sk-reveal>`. The value of a secret, which may be a key of several lines, goes in `<sk-reveal><textarea skSecretText></textarea></sk-reveal>` (`ui/secret-text.ts`) and is read with `secretValue()`: a password field drops line breaks.
- The variables of an application (`delivery/variables-panel.ts`) are one list, whatever keeps each value: Shipkeep, `shipkeep.yml` or a database. Changes are a draft, kept while the section changes, and a card says what saving them does, step by step, before anything is sent. The value of a secret never comes back to a page: a screen shows who set it and when, and offers to replace it.
- Classes for repeated parts in `styles.css`: `.card`, `.btn` (`-primary`, `-sm`, `-danger`), `.pill`, `.dot`, `.seg`, `.tabbar`, `.sidenav-item`, `.field-row`, `.check` with `.check-label`, `.note`, `.alert`, `.code-box`.
- Open tabs and sections live in the URL (`?tab=`, `?section=`), so reload and shared links keep them.
- Content that scrolls inside its block, such as a table on a phone, carries `skScrollRegion` (`ui/scroll-region.ts`) with its name: the keyboard reaches it while it scrolls, and it is no tab stop while it fits.
- Tables are grids; a row that opens something uses a stretched link on its name cell, so the link's name stays short.

## The state of what runs

Whatever runs (a server, an application, a database, a container, an open connection) shows its state with `<sk-pulse [status]="…">` (`ui/pulse.ts`), a heart monitor next to the word, never with a green dot:

- it **beats** while the thing answers, in green, or in amber when a part of it does not;
- it goes **flat** when it stops, from the right as on a monitor: red when it broke, gray when someone stopped it, amber when a server's heartbeats stopped coming;
- it beats **faintly** while the outcome is not known: in blue during an operation, in amber for a container that restarts or is paused. A database whose restore is being prepared beside it still answers, and beats.

`Status.pulse` carries it, set where the status is decided (`dashboard/format.ts`, `data/database-view.ts`), so no screen chooses by itself. A beat is a claim: what is over (a past deployment, a backup, a step) has none and keeps its dot, and only the deployment that runs now is called live. The trace moves only on the screen and while someone is there (30 seconds without the pointer or a key, and it rests), stands still for `prefers-reduced-motion`, and is hidden from screen readers: the word says it all. In a list, `column` keeps the states lined up.

## The map of an environment

The Resources tab of an environment shows what it holds in three views of one answer of the API (ADR 0045, `src/app/map/`): a **map**, which opens first, **cards** by server, and a **list**. It is the one page that shows more than a list, because what links its services is read nowhere else.

- The map says who visits, what runs and where the data is, from left to right. `map-layout.ts` places the cards and draws the links without measuring the page, and the same environment always gives the same map. Services that nothing links fill rows.
- **A link says where it comes from**: a gray line is written in a configuration, green dots are requests that were measured, as wide as there are many. A red dashed line is cut, because one of its ends does not run.
- A card is the same in every view (`service-card.ts`). On the map its name picks it, and a panel under the map says the same as the links, in words; elsewhere its name opens its page.
- A card moves with the mouse or with the four arrows of its panel, and never covers another. The places and the view are kept in this browser alone, not in the address: they are how someone likes to look, not what they look at.
- With less than 886 pixels of room the map is one column, each card with its addresses, and lines beside them join what is used to what uses it. Nothing moves there.
- **"What if a server fails?"** colors the view that is open with what the control plane works out. It says that nothing is stopped as long as it lasts.
- What no server can tell is not called online: a service whose servers do not answer is unreachable, in red, without its last figures.

## One page, one task

A page holds what someone came to do or to read there, and nothing else.

- **Creating something has its own page** (`servers/new`, `projects/new`, `databases/new`…), opened by a link in the head of the list and left by **Cancel**. Nothing of the list shows on it. Creating leads to the page of what was created.
- **A list only lists**: what each one is, its state, and a link to its page. No form, no panel about one of them, no chart. The map of an environment, above, is the exception.
- **What concerns one thing is on its page**: its charts under **Metrics**, its removal under **Danger zone**, its backups under **Backups**.
- **Something is shown in one place.** No section, card or button only sends to another page of the menu, and what belongs to the account stays on the profile.
- What is over (deleted databases) or rarely needed (identifiers for the CLI) goes in a tab, never under the content of every tab.

## Honesty rules

- Whoever uses Shipkeep sees only what works. A feature that does not exist yet has no entry in the menu, no tab and no button: each comes with its feature.
- No sample data, anywhere: no invented server, customer, alert or number. The mockup's content stays in the mockup.
- What is planned may be named in words, where someone would look for it. It has no page.
- Values that come from `shipkeep.yml` are read-only in the settings sections and carry the `shipkeep.yml` tag; they change through the editor.

## Language

English is the source text. French lives in `src/app/ui/fr.ts`, keyed by the English text; the pipe `| t` and `I18n.t()` translate, with `{name}` placeholders. Names typed by users are never translated. The language is the browser's, or the one chosen with the FR/EN switch (kept in `localStorage`).
