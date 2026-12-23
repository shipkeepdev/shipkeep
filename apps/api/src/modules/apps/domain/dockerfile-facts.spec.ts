import { describe, expect, it } from 'vitest';

import { dockerfileFacts } from './dockerfile-facts';

const facts = (...lines: string[]) => dockerfileFacts(lines.join('\n'));

describe('dockerfileFacts', () => {
  it('reads the last stage, with what it takes from the one it continues', () => {
    expect(
      facts(
        '# syntax=docker/dockerfile:1',
        'FROM node:22 AS base',
        'ENV PORT=4000 DATA="/srv/my data"',
        'VOLUME $DATA',
        'FROM base AS build',
        'EXPOSE 9229',
        'FROM --platform=$BUILDPLATFORM base',
        'expose ${PORT}/tcp 53/udp',
        'VOLUME ["/uploads", "/cache"]',
      ),
    ).toEqual({
      ports: [4000],
      unknownPort: false,
      volumes: ['/srv/my data', '/uploads', '/cache'],
    });
  });

  it('joins continued lines, comments between them left out', () => {
    expect(facts('FROM scratch', 'EXPOSE 80 \\', '  # the API', '', '  8080').ports).toEqual([
      80, 8080,
    ]);
  });

  it('uses the value of an argument, its default included', () => {
    expect(
      facts('ARG PORT=3000', 'FROM scratch', 'ARG PORT', 'ENV OLD 5000', 'EXPOSE $PORT $OLD').ports,
    ).toEqual([3000, 5000]);
    expect(facts('FROM scratch', 'EXPOSE ${PORT:-8080}').ports).toEqual([8080]);
  });

  it('says that a port is unknown rather than guess it', () => {
    for (const line of ['EXPOSE $PORT', 'EXPOSE 7000-7005', 'EXPOSE 0', 'EXPOSE 99999', 'EXPOSE x'])
      expect(facts('FROM scratch', line)).toMatchObject({ ports: [], unknownPort: true });
    expect(facts('FROM scratch')).toMatchObject({ ports: [], unknownPort: false });
  });

  it('knows the port of the official web servers', () => {
    for (const image of [
      'nginx',
      'nginx:1.29-alpine',
      'docker.io/library/caddy:2',
      'httpd@sha256:0',
    ])
      expect(facts(`FROM ${image}`).ports).toEqual([80]);
    expect(facts('FROM acme/nginx', 'FROM nginxinc/nginx-unprivileged').ports).toEqual([]);
  });

  it('does not take the lines of a here-document for instructions', () => {
    expect(
      facts(
        'FROM scratch',
        'RUN <<EOF cat <<-"TWO"',
        'EXPOSE 22',
        'EOF',
        'EXPOSE 23',
        '  TWO',
        'EXPOSE 80',
      ).ports,
    ).toEqual([80]);
  });

  it('reads hostile text without failing or slowing down', () => {
    const started = performance.now();
    for (const text of [
      '',
      '\\',
      'EXPOSE 80',
      'FROM',
      'FROM scratch\nVOLUME [',
      'FROM scratch\nVOLUME [{"a":1}]',
      'FROM scratch\nRUN <<EOF',
      `FROM scratch\nEXPOSE ${'$'.repeat(65_000)}`,
      `FROM scratch\nEXPOSE ${'${A:-'.repeat(13_000)}`,
      `FROM scratch\nRUN ${'<<'.repeat(32_000)}`,
      `FROM scratch\n${'EXPOSE 80 \\\n'.repeat(5000)}`,
      `FROM scratch\nENV A=${'x'.repeat(4000)}\n${'ENV A=$A$A\n'.repeat(5000)}EXPOSE $A`,
      'FROM __proto__ AS __proto__\nFROM __proto__\nENV __proto__=80\nEXPOSE $constructor',
    ])
      expect(() => dockerfileFacts(text)).not.toThrow();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
