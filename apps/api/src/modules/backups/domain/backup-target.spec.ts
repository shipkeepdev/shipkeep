import { Secret } from '@shipkeep/domain';

import {
  accessKeyHint,
  backupCredentials,
  type BackupLocationInput,
  backupLocation,
  backupTargetName,
} from './backup-target';

const location: BackupLocationInput = {
  endpoint: 'https://s3.fr-par.scw.cloud',
  region: 'fr-par',
  bucket: 'acme-backups',
  prefix: 'shipkeep/',
  pathStyle: true,
};

describe('backupLocation', () => {
  it('keeps one form of each value', () => {
    expect(
      backupLocation({
        ...location,
        endpoint: ' https://S3.Example.com:443/storage/v1/s3/ ',
        prefix: 'shipkeep/eu',
      }),
    ).toEqual({
      endpoint: 'https://s3.example.com/storage/v1/s3',
      region: 'fr-par',
      bucket: 'acme-backups',
      prefix: 'shipkeep/eu/',
      pathStyle: true,
    });
    expect(backupLocation({ ...location, prefix: '' }).prefix).toBe('');
    expect(backupLocation({ ...location, endpoint: 'https://s3.example.com:9000' }).endpoint).toBe(
      'https://s3.example.com:9000',
    );
  });

  it('refuses an endpoint that is not a plain https address', () => {
    for (const endpoint of [
      '',
      's3.example.com',
      'http://s3.example.com',
      'ftp://s3.example.com',
      'https://',
      'https://key:secret@s3.example.com',
      'https://key@s3.example.com',
      'https://s3.example.com?x-id=1',
      'https://s3.example.com/#fragment',
      'https://s3.example.com/a b',
      'https://s3.example.com/%2e%2e/admin',
      'https://s3.exa\nmple.com',
      'https://s3.example.com\r\nX-Injected: 1',
      'https://s3.example.com.',
      'https://s3_example.com',
      `https://${'a'.repeat(60)}.example.com/${'b'.repeat(512)}`,
    ])
      expect(() => backupLocation({ ...location, endpoint }), endpoint).toThrow(
        expect.objectContaining({ code: 'invalid_backup_endpoint' }),
      );
  });

  it('refuses a region, a bucket or a prefix that could change the request', () => {
    for (const region of ['', 'FR PAR', 'fr/par', 'x'.repeat(33), 'fr-par\n'])
      expect(() => backupLocation({ ...location, region }), region).toThrow(
        expect.objectContaining({ code: 'invalid_backup_region' }),
      );
    for (const bucket of ['', 'ab', 'Acme', 'a/b', '../etc', 'a..b', '-acme', 'x'.repeat(64)])
      expect(() => backupLocation({ ...location, bucket }), bucket).toThrow(
        expect.objectContaining({ code: 'invalid_backup_bucket' }),
      );
    for (const prefix of [
      '/',
      '/etc',
      'a//b',
      '../up',
      '.hidden',
      'a/.b',
      'a/./b',
      'a b',
      'a?x',
      'é/',
      'x'.repeat(255),
    ])
      expect(() => backupLocation({ ...location, prefix }), prefix).toThrow(
        expect.objectContaining({ code: 'invalid_backup_prefix' }),
      );
  });
});

describe('backupTargetName', () => {
  it('trims a name, and refuses an empty, long or invisible one', () => {
    expect(backupTargetName(' Paris, cold ')).toBe('Paris, cold');
    for (const name of ['', '  ', 'x'.repeat(65), 'a\nb', 'a\u202eb', 'a\u0000'])
      expect(() => backupTargetName(name), JSON.stringify(name)).toThrow(
        expect.objectContaining({ code: 'invalid_backup_target_name' }),
      );
  });
});

describe('backupCredentials', () => {
  const FAKE = 'sk_test_fake_secret_access_key';

  it('takes what storages issue', () => {
    const credentials = backupCredentials('FAKEKEYFAKEKEY000001', new Secret(`${FAKE}/+=`));
    expect(credentials.accessKeyId).toBe('FAKEKEYFAKEKEY000001');
    expect(credentials.secretAccessKey.expose()).toBe(`${FAKE}/+=`);
    expect(JSON.stringify(credentials)).not.toContain(FAKE);
  });

  it('refuses what cannot travel in a signed header, without repeating it', () => {
    for (const id of ['', 'a b', 'a/b', 'a,b', 'a\nb', 'é', 'x'.repeat(129)])
      expect(() => backupCredentials(id, new Secret(FAKE)), id).toThrow(
        expect.objectContaining({ code: 'invalid_backup_access_key' }),
      );
    for (const secret of ['', `${FAKE} `, `${FAKE}\n`, `${FAKE}\u0000`, FAKE.repeat(20)]) {
      let error: unknown;
      try {
        backupCredentials('AKIAFAKE', new Secret(secret));
      } catch (caught: unknown) {
        error = caught;
      }
      expect(error, JSON.stringify(secret)).toMatchObject({ code: 'invalid_backup_secret_key' });
      expect(String(error)).not.toContain(FAKE);
    }
  });

  it('shows the end of a long key id only', () => {
    expect(accessKeyHint('FAKEKEYFAKEKEY000001')).toBe('0001');
    // Four characters of a short one would be too much of it.
    expect(accessKeyHint('minioadmin')).toBe('');
  });
});
