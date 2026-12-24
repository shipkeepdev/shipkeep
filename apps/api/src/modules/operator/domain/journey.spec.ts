import { type Journey, JOURNEY_HEADER, journeyLine } from './journey';

const at = (time: string) => new Date(`2026-12-24T${time}Z`);
const journey = (overrides: Partial<Journey> = {}): Journey => ({
  id: '0190f5a8-7b1c-7e2d-8f3a-000000000001',
  slug: 'atelier',
  createdAt: at('10:00:00.000'),
  reached: {},
  failedDeployments: 0,
  ...overrides,
});

describe('the journey to a first application online (#975)', () => {
  it('gives each step in minutes since the organization was created', () => {
    const line = journeyLine(
      journey({
        reached: {
          server_asked: at('10:01:59.999'),
          server_ready: at('10:34:00.000'),
          application: at('10:38:00.000'),
          deployment: at('10:38:30.000'),
          online: at('10:42:00.000'),
        },
        failedDeployments: 1,
      }),
    );
    expect(JOURNEY_HEADER).toBe(
      'id\tslug\tcreated\tserver_asked\tserver_ready\tapplication\tdeployment\tonline\tfailed_deployments',
    );
    expect(line).toBe(
      '0190f5a8-7b1c-7e2d-8f3a-000000000001\tatelier\t2026-12-24T10:00:00.000Z\t1\t34\t38\t38\t42\t1',
    );
    expect(line.split('\t')).toHaveLength(JOURNEY_HEADER.split('\t').length);
  });

  it('shows where someone stopped', () => {
    const stopped = journey({ reached: { server_asked: at('10:03:00.000') } });
    expect(journeyLine(stopped)).toMatch(/\t3\t-\t-\t-\t-\t0$/);
  });

  it('never counts below zero, nor lets a value break its line', () => {
    const odd = journey({ slug: 'a\tb\nc', reached: { server_asked: at('09:59:59.000') } });
    expect(journeyLine(odd)).toContain('\ta b c\t2026-12-24T10:00:00.000Z\t0\t');
  });
});
