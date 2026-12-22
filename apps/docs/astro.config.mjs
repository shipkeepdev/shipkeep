// The documentation site (ADR 0027, #246): static pages built with Starlight from Markdown, with
// the landing page's Cadre look. Installation is written once, in docs/INSTALL.md, and copied here
// at build time by scripts/sync-repo-docs.mjs.
import starlight from '@astrojs/starlight';
import { defineConfig, passthroughImageService } from 'astro/config';

export default defineConfig({
  // The site's address, for canonical URLs and the sitemap, which Starlight adds when it is set.
  site: 'https://docs.shipkeep.dev',
  // No image processing: the pages use SVG and the demo recording as they are.
  image: { service: passthroughImageService() },
  integrations: [
    starlight({
      title: 'Shipkeep',
      description:
        'Self-hosted platform to deploy applications on servers you own, without leaving the root key in a web panel.',
      logo: {
        dark: './src/assets/mark-dark.svg',
        light: './src/assets/mark-light.svg',
        alt: 'Shipkeep',
      },
      favicon: '/favicon.svg',
      // The picture shown when a page of the documentation is shared. Starlight writes the other tags.
      head: [
        ['og:image', 'https://docs.shipkeep.dev/og.jpg'],
        ['og:image:width', '1200'],
        ['og:image:height', '630'],
        ['og:image:alt', 'Shipkeep documentation, over a container ship at night.'],
      ].map(([property, content]) => ({ tag: 'meta', attrs: { property, content } })),
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/shipkeepdev/shipkeep' },
      ],
      editLink: { baseUrl: 'https://github.com/shipkeepdev/shipkeep/edit/main/apps/docs/' },
      lastUpdated: false,
      customCss: [
        '@fontsource-variable/geist',
        '@fontsource-variable/geist-mono',
        './src/styles/cadre.css',
      ],
      sidebar: [
        {
          label: 'Start',
          items: [
            { label: 'Introduction', slug: 'index' },
            { label: 'Install', slug: 'start/install' },
            { label: 'First deployment', slug: 'start/first-deployment' },
            { label: 'Test a prerelease', slug: 'start/test-a-prerelease' },
          ],
        },
        { label: 'Concepts', items: [{ autogenerate: { directory: 'concepts' } }] },
        { label: 'Guides', items: [{ autogenerate: { directory: 'guides' } }] },
        {
          label: 'Reference',
          items: [
            { label: 'shipkeep.yml', slug: 'reference/shipkeep-yml' },
            { label: 'CLI', slug: 'reference/cli' },
          ],
        },
      ],
    }),
  ],
});
