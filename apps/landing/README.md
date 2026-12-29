# Landing page

Static marketing page, deployed on Vercel at <https://shipkeep.dev> (project `shipkeep`, not linked to Git). `www.shipkeep.dev` redirects there, and so does `shipkeep.vercel.app` (a host rule in `vercel.json`); the DNS records are at the registrar, GoDaddy.

- `index.html` (English, the default, at `/`) and `fr/index.html` (French, at `/fr`) are static pages. Edit them directly: they have no build step. `/en`, the English page's former address, redirects to `/` (`vercel.json`).
- `site.css` holds the styles and `site.js` the interactions, with no dependency. `theme.js` applies the saved light or dark theme before the page is painted, the only thing the page stores. The page is dark unless the visitor chose light. `vercel.json` sets the Content-Security-Policy, which allows the site's own origin only.
- `art/` holds the pictures of the page, in black, white and grey only, all drawn from one model of Shipkeep's ship. It is night in both themes: in the light one, the hero, the view from the bridge and the end of the page stay dark, words included.
  - The hero is `hero.webp` (`hero-phone.webp`, framed for a phone) and, over it, `hero-lamps.webp`, which holds only the light of the ship's lamps, blended with `screen`. `site.js` writes the deployment's step on the scene, and a mask uncovers the lamps from stern to bow with it: the ship is fully lit once the deployment is live, and always under reduced motion. The sky is darker behind the words: when the picture or the words change, measure the contrast again (at least 4.5:1).
  - The server is five pictures of one size, `floor-*.webp`, seen from the same place without perspective. Moving a floor up is moving its picture up, so the stack opens with a CSS transform.
  - The section that opens the live demo is the view from the ship's bridge, over the rail and the containers: `aboard.webp`, and `aboard-phone.webp` framed for a phone.
  - The band under the footer is `sea.webp`.
  - `grain.js` redraws the hero, the view from the bridge and the footer's band in grains, with WebGL, on a canvas over the same pictures: the sky and the sea are grains of light, and in the hero the part of the ship that is not deployed yet is a cloud of them, which becomes solid grain by grain with the steps. Beside each picture, `<picture>-ship.webp` says where the ship is (red) and where the moon is (green), which the grains leave whole: draw it again with the picture. In the closing section it draws the hand in grains, which rise from the wrist and gather when the section comes into view, as dark ink in the light theme. It stops off screen, draws one still picture under reduced motion, and leaves the pictures alone where there is no WebGL or no graphics chip.
  - The closing section is `hand.webp`, the shading of the hand that `grain.js` turns into grains, and `keys.webp`, the three keys, cut where the thumb holds them.
  - Only the pictures of the screen's width are loaded. The light theme's inversion is undone on all of them.
- **The page says what a release does.** What is not built yet is called planned, or carries a small "Soon" (`.sn`), and the banner names the main ones. The Shipkeep column of the comparison is what the latest prerelease does. When a release ships one of them, its words change in both languages and in `llms.txt`.
- **Nothing is loaded from another site** (#210): a visitor's browser asks no third party for anything, so none of them sees the visit.
  - `fonts/` holds Geist and Geist Mono, copied from `@fontsource-variable/geist` and `@fontsource-variable/geist-mono` (OFL-1.1, license beside them), and a cut of the Tabler Icons font with only the icons the pages use (MIT).
  - `logos/` holds the brand marks, Simple Icons SVG files (CC0-1.0) in the greys of the page: `<slug>.svg`, and `<slug>-on.svg` for the light mark of a service while it is lit (CSS, `li.on`).
  - `sponsors/` holds the sponsors' own marks, shown in the hero, as each sponsor gave them: `<name>-on-dark.svg`, since the hero is dark in both themes. The light theme's filters are a plain `invert(1)`: a `hue-rotate` beside it would change a sponsor's bright colours. They link to the address the sponsor asked for, with `rel="sponsored"`. They stay small and side by side, so that four of them take one line on a computer and two on a phone. Who helps the project without being a sponsor comes after them, under "Supported by" (`.sup`), and never under the sponsors' title. Neon asks for its logo unchanged, with its own height left empty around it. An offer from a sponsor is a small ticket beside its mark there, which leads to the yellow container in the pricing section: the code, a button that copies it, and the affiliate link, which the page names as one and never alters.
  - `demo/` holds the steel of the offers' containers, one per sponsor with an offer, in its colour (`ribs.webp`, `frame.webp`), from the demo's own ship.
  - A new brand mark: download `https://cdn.simpleicons.org/<slug>/<colour>` into `logos/`, give its `<span class="lg">` a `data-slug`, and add its rule at the end of `site.css`.
  - A new icon: add its class and code point (from `tabler-icons.css` of `@tabler/icons-webfont` 3.19.0) to `fonts/icons.txt` and to `site.css`, then cut the font again with fontTools from that package's `tabler-icons.woff2`:

    ```sh
    python3 -m fontTools.subset tabler-icons.woff2 --flavor=woff2 --layout-features='' --no-hinting --desubroutinize \
      --unicodes="$(grep -v '^#' fonts/icons.txt | awk '{print "U+" $2}' | paste -sd, -)" --output-file=fonts/tabler-icons-landing.woff2
    ```
- The page follows the "Shipkeep Landing Cadre" design. Its examples use reserved names (`example.com`, `srv-par-1`) and the `shipkeep.yml` lines are valid against the JSON Schema.
- `og.jpg` is the image shown when a link to the site is shared: a screenshot of the top of the English page, in English like the shared page's title and description. Take it at 1200 × 630 with a device scale factor of 2 and reduced motion, then reduce it to 1200 × 630, so that the cards' grain and the ship stay sharp. The French page uses `og-fr.jpg`, the same from the French page. Hide the sponsor's offer (`.stub`) while you take them: the networks keep these images longer than an offer may last. Both show the status line, so take them again whenever the status line, the navigation or the hero changes. Three more pictures show the same hero, without the navigation: `docs/assets/readme-banner.jpg` in the project's README, `docs/assets/social-preview.jpg`, which a maintainer uploads in the repository's settings (Social preview), and `apps/docs/public/og.jpg` for the documentation.

**Say only what is true.** The status line at the top stays until a stable release: it says that a prerelease can be tried and that the page describes more than that prerelease contains. Features that are not in the prerelease say "Planned" or "Target" ("Prévu", "Objectif"); the ledger of numbers and the deployment animations are examples, and the ledger says so. The Shipkeep column of the comparison is the first release's target, and the note under the table says so; recheck the other columns against each project's documentation before changing that date, and keep one primary source link per cell (the project's own docs, license file or repository) under the table. No star counts. Installation is a link to `docs/INSTALL.md`, never a command on the page.

**Search engines and AI assistants.** Both pages carry a title, description, canonical and `hreflang` links (with `x-default` on the English page, `/`), Open Graph tags and JSON-LD (`SoftwareApplication`). Structured data only describes what the page shows: add a `FAQPage` entry only with a visible FAQ that it repeats word for word. `robots.txt`, `sitemap.xml` and `llms.txt` sit next to the pages. Every URL uses `https://shipkeep.dev`, the site's own domain since 2026-12-17: `shipkeep.vercel.app` stays its Vercel address, so a page never names it. Bump `lastmod` in the sitemap when a page changes. `75b81012090c2a61436bbad2b3110028.txt` is the site's IndexNow key (a public value, not a secret): after a deploy that changes a page, send its URLs to `https://api.indexnow.org/indexnow` with that key, and Bing, Yandex, Seznam and Naver crawl them again. Google reads the sitemap through Search Console, once its domain property `shipkeep.dev` is verified with a DNS record at the registrar.

Deploy from a copy, so that `.vercel` and `.env.local` stay out of the repository:

```sh
cp -r apps/landing /tmp/landing && cd /tmp/landing
vercel link --project shipkeep
vercel deploy --prod
```

## Contribution pages

`/contribute` and `/fr/contribute` are pages of this site: they load `site.css`, `site.js` and `grain.js`, and carry the landing's own header, hero, framed sections and footer. When the header or the footer changes on the landing, change it there too: their links to the sections of the landing start with `/#` (`/fr#`), and the language switch goes from one contribution page to the other. `contribute/board.css` holds only what these pages add, and `contribute/board.js` fills them. `site.js` stops after the header on a page without the deployment steps.

- **The numbers under the ship** lead to what they count.
- **Issues:** the ones nobody has taken, eight at a time, with buttons to filter them and never a native list.
- **The crew:** a steel container for each person whose pull request was merged in the last 31 days, marked with the numbers of those pull requests, and a free place for the next. The page shows eleven, and says how many more there are.

`api/community.mjs` is a Vercel Node function, deployed with the folder: no package, token or environment setting. It reads GitHub's public search, on demand, and keeps the answer five minutes in the process and at the CDN. An incomplete search is refused, and a list cut at 100 results is counted with a `+`. An issue is listed when it is open, labelled `good first issue` or `help wanted`, and has no comment, assignee, linked pull request or blocking label; its area comes from its labels and the files it names. Bots and the maintainer are not in the crew. Pictures of people come through the function, for those the page shows only, so the browser still asks this site alone. When GitHub does not answer, the last list serves for fifteen minutes, then the page says so and keeps its guide and its links.

`node --test tools/landing/community.test.mjs` checks the function.
