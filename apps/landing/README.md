# Landing page

Static marketing page, deployed on Vercel at <https://shipkeep.dev> (project `shipkeep`, not linked to Git). `www.shipkeep.dev` redirects there, and so does `shipkeep.vercel.app` (a host rule in `vercel.json`); the DNS records are at the registrar, GoDaddy.

- `index.html` (English, the default, at `/`) and `fr/index.html` (French, at `/fr`) are static pages. Edit them directly: they have no build step. `/en`, the English page's former address, redirects to `/` (`vercel.json`).
- `site.css` holds the styles and `site.js` the interactions, with no dependency. `theme.js` applies the saved light or dark theme before the page is painted, the only thing the page stores. The page is dark unless the visitor chose light. `vercel.json` sets the Content-Security-Policy, which allows the site's own origin only.
- `art/` holds the pictures of the page, all drawn from one model of Shipkeep's ship, the demo's: a night for the dark theme, a day for the light one.
  - The hero is `hero-night.webp` (`hero-night-phone.webp`, framed for a phone) and, over it, `hero-night-lamps.webp`, which holds only the light of the ship's lamps, blended with `screen`. `site.js` writes the deployment's step on the scene, and a mask uncovers the lamps from stern to bow with it: the ship is fully lit once the deployment is live, and always under reduced motion. The sky is darker behind the words: when the picture or the words change, measure the contrast again (at least 4.5:1).
  - The server is five pictures of one size, `floor-*.webp`, seen from the same place without perspective. Moving a floor up is moving its picture up, so the stack opens with a CSS transform.
  - The band under the footer is `sea-night.webp`, and `sea-day.webp` in the light theme.
  - Only the pictures of the theme and of the screen's width are loaded. They have colours of their own, so the light theme's inversion is undone on them.
- **Nothing is loaded from another site** (#210): a visitor's browser asks no third party for anything, so none of them sees the visit.
  - `fonts/` holds Geist and Geist Mono, copied from `@fontsource-variable/geist` and `@fontsource-variable/geist-mono` (OFL-1.1, license beside them), and a cut of the Tabler Icons font with only the icons the pages use (MIT).
  - `logos/` holds the brand marks, Simple Icons SVG files (CC0-1.0) in the greys of the page: `<slug>.svg`, and `<slug>-on.svg` for the light mark of a service while it is lit (CSS, `li.on`).
  - `sponsors/` holds the sponsors' own marks, shown in the band between the last section and the footer, as each sponsor gave them: `<name>-on-dark.svg` for the dark page, and `<name>-on-light.svg`, shown in the light theme with the page's inversion undone on it. Both filters are a plain `invert(1)`: a `hue-rotate` beside it would change a sponsor's bright colours. They link to the address the sponsor asked for, with `rel="sponsored"`. In the hero they stay small and side by side, so that four of them take one line on a computer and two on a phone. An offer from a sponsor is a small ticket beside its mark there, which leads to the yellow container in the pricing section: the code, a button that copies it, and the affiliate link, which the page names as one and never alters.
  - `demo/` holds the pictures of the section under the hero that opens the live demo (`ship.webp`, and `ship-phone.webp` cropped closer), and the steel of the offer's container (`ribs.webp`, `frame.webp`). They come from the demo's own ship.
  - A new brand mark: download `https://cdn.simpleicons.org/<slug>/<colour>` into `logos/`, give its `<span class="lg">` a `data-slug`, and add its rule at the end of `site.css`.
  - A new icon: add its class and code point (from `tabler-icons.css` of `@tabler/icons-webfont` 3.19.0) to `fonts/icons.txt` and to `site.css`, then cut the font again with fontTools from that package's `tabler-icons.woff2`:

    ```sh
    python3 -m fontTools.subset tabler-icons.woff2 --flavor=woff2 --layout-features='' --no-hinting --desubroutinize \
      --unicodes="$(grep -v '^#' fonts/icons.txt | awk '{print "U+" $2}' | paste -sd, -)" --output-file=fonts/tabler-icons-landing.woff2
    ```
- The page follows the "Shipkeep Landing Cadre" design. Its examples use reserved names (`example.com`, `srv-par-1`) and the `shipkeep.yml` lines are valid against the JSON Schema.
- `og.jpg` is the image shown when a link to the site is shared: a screenshot of the top of the English page, in English like the shared page's title and description. Take it at 1200 × 630 with a device scale factor of 2 and reduced motion, then reduce it to 1200 × 630, so that the cards' grain and the ship stay sharp. The French page uses `og-fr.jpg`, the same from the French page. Hide the sponsor's offer (`.stub`) while you take them: the networks keep these images longer than an offer may last. Both show the status line, so take them again whenever the status line, the navigation or the hero changes.

**Say only what is true.** The status line at the top stays until a stable release: it says that a prerelease can be tried and that the page describes more than that prerelease contains. Features that are not in the prerelease say "Planned" or "Target" ("Prévu", "Objectif"); the ledger of numbers and the deployment animations are examples, and the ledger says so. The Shipkeep column of the comparison is the first release's target, and the note under the table says so; recheck the other columns against each project's documentation before changing that date, and keep one primary source link per cell (the project's own docs, license file or repository) under the table. No star counts. Installation is a link to `docs/INSTALL.md`, never a command on the page.

**Search engines and AI assistants.** Both pages carry a title, description, canonical and `hreflang` links (with `x-default` on the English page, `/`), Open Graph tags and JSON-LD (`SoftwareApplication`). Structured data only describes what the page shows: add a `FAQPage` entry only with a visible FAQ that it repeats word for word. `robots.txt`, `sitemap.xml` and `llms.txt` sit next to the pages. Every URL uses `https://shipkeep.dev`, the site's own domain since 2026-12-17: `shipkeep.vercel.app` stays its Vercel address, so a page never names it. Bump `lastmod` in the sitemap when a page changes. `75b81012090c2a61436bbad2b3110028.txt` is the site's IndexNow key (a public value, not a secret): after a deploy that changes a page, send its URLs to `https://api.indexnow.org/indexnow` with that key, and Bing, Yandex, Seznam and Naver crawl them again. Google reads the sitemap through Search Console, once its domain property `shipkeep.dev` is verified with a DNS record at the registrar.

Deploy from a copy, so that `.vercel` and `.env.local` stay out of the repository:

```sh
cp -r apps/landing /tmp/landing && cd /tmp/landing
vercel link --project shipkeep
vercel deploy --prod
```
