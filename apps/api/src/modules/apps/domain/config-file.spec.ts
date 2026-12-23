import { InvalidInputError } from '@shipkeep/domain';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import type { ShipkeepConfig } from '@shipkeep/config-schema';

import { newConfigFile, rewriteConfigFile } from './config-file';

const FILE = `# The storefront, deployed on every push to main.
version: 1
name: web # the shop

build:
  type: dockerfile # see ./Dockerfile
run:
  port: 3000
scale:
  replicas: 1 # scale later
env:
  NODE_ENV: production
domains:
  - shop.example.com
`;
const config = () =>
  parse(FILE) as Record<string, unknown> & {
    run: Record<string, unknown>;
    scale: Record<string, unknown>;
  };

describe('a shipkeep.yml changed from the interface (#214)', () => {
  it('changes only the value edited, and keeps comments, order and blank lines', () => {
    const next = config();
    next.scale.replicas = 3;
    expect(rewriteConfigFile(FILE, next)).toBe(FILE.replace('replicas: 1 #', 'replicas: 3 #'));
  });

  it('adds a key, removes one, and writes a changed list again', () => {
    const next = config();
    next.run.healthcheck = { path: '/health' };
    delete next['env'];
    next['domains'] = ['shop.example.com', 'www.shop.example.com'];
    const text = rewriteConfigFile(FILE, next);
    expect(parse(text)).toEqual(next);
    expect(text).toContain('# The storefront, deployed on every push to main.');
    expect(text).toContain('name: web # the shop');
    expect(text).not.toContain('NODE_ENV');
  });

  it('leaves a long line alone, as the file has it', () => {
    const image = `ghcr.io/acme/storefront@sha256:${'c'.repeat(64)}`;
    const file = `version: 1\nbuild:\n  image: "${image}"\nscale:\n  replicas: 1\n`;
    const next = parse(file) as { scale: Record<string, unknown> };
    next.scale['replicas'] = 2;
    expect(rewriteConfigFile(file, next)).toBe(file.replace('replicas: 1', 'replicas: 2'));
  });

  it('keeps the file’s line breaks, and its flow maps', () => {
    const file = 'version: 1\r\nrun: { port: 3000 }\r\nscale:\r\n  replicas: 1';
    const next = parse(file) as { scale: Record<string, unknown> };
    next.scale['replicas'] = 4;
    expect(rewriteConfigFile(file, next)).toBe(file.replace('replicas: 1', 'replicas: 4'));
  });

  it('changes nothing when the document is the file’s', () => {
    expect(rewriteConfigFile(FILE, config())).toBe(FILE);
  });

  it('refuses a file that is not YAML, or holds duplicate keys', () => {
    for (const broken of ['version: 1\nname: [web\n', 'version: 1\nversion: 2\n', '- a\n- b\n'])
      expect(() => rewriteConfigFile(broken, config())).toThrow(InvalidInputError);
  });

  it('refuses a file with an alias to an anchor it does not define, as an invalid file', () => {
    expect(() => rewriteConfigFile('version: 1\nenv:\n  MODE: *missing\n', config())).toThrow(
      expect.objectContaining({ code: 'invalid_config_file' }),
    );
  });

  it('keeps the file as it is, spacing included, when nothing changes', () => {
    const file = 'version:  1\nname:   web\n';
    expect(rewriteConfigFile(file, { version: 1, name: 'web' })).toBe(file);
  });

  it('removes a key named like an inherited property', () => {
    const file =
      'version: 1\nscale:\n  placement:\n    labels:\n      constructor: blue\n      region: eu\n';
    const next = { version: 1, scale: { placement: { labels: { region: 'eu' } } } };
    const text = rewriteConfigFile(file, next);
    expect(parse(text)).toEqual(next);
    expect(text).not.toContain('constructor');
  });

  it('keeps an alias at its value when only its anchor changes, and keeps it an alias otherwise', () => {
    const file = 'version: 1\nenv:\n  LOG_LEVEL: &level info\n  APP_MODE: *level\n';
    const one = { version: 1, env: { LOG_LEVEL: 'debug', APP_MODE: 'info' } };
    const text = rewriteConfigFile(file, one);
    expect(parse(text)).toEqual(one);
    expect(text).toContain('LOG_LEVEL: &level debug');
    const both = { version: 1, env: { LOG_LEVEL: 'debug', APP_MODE: 'debug' } };
    expect(rewriteConfigFile(file, both)).toBe(file.replace('&level info', '&level debug'));
  });
});

describe('the first shipkeep.yml of a repository (ADR 0039)', () => {
  it('is written in the order of the schema, whatever order it is asked for in', () => {
    const asked: ShipkeepConfig = {
      secrets: ['SESSION_KEY', 'DATABASE_URL'],
      env: { PORT: '3000', GREETING: 'yes: # no' },
      auto_domain: true,
      volumes: [{ name: 'uploads', path: '/app/uploads' }],
      run: { port: 3000 },
      build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
      name: 'web',
      version: 1,
    };
    expect(newConfigFile(asked)).toBe(`# How Shipkeep builds and runs this application.
# Every field: https://docs.shipkeep.dev/reference/shipkeep-yml/
version: 1
name: web

build:
  type: dockerfile
  dockerfile: Dockerfile

run:
  port: 3000

auto_domain: true

env:
  PORT: "3000"
  GREETING: "yes: # no"

# Names only: their values are set in Shipkeep.
secrets:
  - SESSION_KEY
  - DATABASE_URL

volumes:
  - name: uploads
    path: /app/uploads
`);
  });

  it('writes a value used twice in full, and a long one on its line', () => {
    const args = { FLAGS: `--one ${'x'.repeat(200)} --two` };
    const text = newConfigFile({
      version: 1,
      name: 'web',
      build: { type: 'dockerfile', args },
      run: { port: 3000 },
      env: args,
    });
    expect(text).not.toMatch(/[&*]a1/);
    expect(text.match(/^ +FLAGS: --one x{200} --two$/gm)).toHaveLength(2);
  });
});
