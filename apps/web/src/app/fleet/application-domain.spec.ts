import {
  applicationDomainRefusal,
  readApplicationDomain,
  recordFinding,
  wildcardRecords,
} from './application-domain';
import { type DomainRecordCheck } from './fleet-api';

const check = (change: Partial<DomainRecordCheck>): DomainRecordCheck => ({
  hostname: 'shipkeep-check.apps.example.com',
  status: 'public',
  match: 'serving',
  addresses: ['8.8.8.8'],
  ...change,
});

describe('the domain for the applications of a server', () => {
  it('is read as people copy it', () => {
    for (const text of ['apps.example.com', ' *.Apps.Example.com. ', 'apps.example.com.'])
      expect(readApplicationDomain(text)).toBe('apps.example.com');
    for (const text of [
      '',
      'localhost',
      'https://apps.example.com',
      'apps.example.com/path',
      'apps..example.com',
      '-apps.example.com',
      '8.8.8.8',
      '*.*.example.com',
      'apps.example.com; rm -rf /',
      `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.example.com`,
    ])
      expect(readApplicationDomain(text)).toBeNull();
  });

  it('needs one wildcard record for each address', () => {
    expect(wildcardRecords('apps.example.com', ['8.8.8.8', '2606:4700:4700::1111'])).toEqual([
      { type: 'A', name: '*.apps.example.com', value: '8.8.8.8' },
      { type: 'AAAA', name: '*.apps.example.com', value: '2606:4700:4700::1111' },
    ]);
  });

  it('says where the record leads', () => {
    const found = (change: Partial<DomainRecordCheck>) => recordFinding(check(change)).t;
    expect(found({})).toBe('The record leads to this server.');
    expect(found({ status: 'none', match: 'unknown', addresses: [] })).toContain('No record');
    expect(found({ status: 'private', match: 'unknown' })).toContain('private address');
    expect(found({ status: 'unknown', match: 'unknown' })).toContain('lookup failed');
    expect(found({ match: 'partial' })).toContain('one of them is not this server');
    expect(found({ match: 'unknown' })).toContain('no public address to compare');
    expect(recordFinding(check({ match: 'elsewhere', addresses: ['1.1.1.1', '9.9.9.9'] }))).toEqual(
      {
        t: 'The record leads to {addresses}, not to this server. A proxy in front of it can explain that.',
        values: { addresses: '1.1.1.1, 9.9.9.9' },
      },
    );
  });

  it('explains the refusals of the API, and leaves the others to the generic message', () => {
    expect(applicationDomainRefusal({ code: 'node_application_domain_taken' })).toContain(
      'Another server',
    );
    expect(applicationDomainRefusal({ code: 'forbidden' })).toBeNull();
    expect(applicationDomainRefusal(undefined)).toBeNull();
  });
});
