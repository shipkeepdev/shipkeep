import { type LinkedApplication, serviceLinks } from './service-links';

const ZONE = 'production.shop.internal';
const application = (
  id: string,
  declares: Partial<Omit<LinkedApplication, 'id' | 'name'>> = {},
): LinkedApplication => ({ id, name: id, domains: [], databases: [], env: {}, ...declares });

describe('the links between the services of an environment', () => {
  const web = application('web', { domains: ['shop.example.com', 'www.shop.example.com'] });
  const databases = [
    { id: 'db-1', name: 'orders' },
    { id: 'db-2', name: 'cache' },
  ];
  /** What `api` is linked to when one of its variables has this value. */
  const named = (value: string) =>
    serviceLinks([web, application('api', { env: { TARGET: value } })], databases, ZONE).map(
      ({ to }) => to,
    );

  it('joins an application to each database it declares, once, with every variable', () => {
    const api = application('api', {
      databases: [
        { ref: 'orders', env: 'DATABASE_URL' },
        { ref: 'orders', env: 'ADMIN_DATABASE_URL' },
        { ref: 'cache', env: 'REDIS_URL' },
      ],
    });
    expect(serviceLinks([api], databases, ZONE)).toEqual([
      { from: 'api', to: 'db-1', variables: ['ADMIN_DATABASE_URL', 'DATABASE_URL'] },
      { from: 'api', to: 'db-2', variables: ['REDIS_URL'] },
    ]);
  });

  it('points to nothing that was not read', () => {
    const api = application('api', { databases: [{ ref: 'gone', env: 'DATABASE_URL' }] });
    expect(serviceLinks([api], databases, ZONE)).toEqual([]);
  });

  it.each([
    'https://shop.example.com',
    'https://shop.example.com:8443/v1?x=1#y',
    'https://user:p,a@SHOP.example.com./',
    'shop.example.com',
    'shop.example.com:443',
    'https://login.example.org/?next=shop.example.com',
    'https://elsewhere.example.org,https://www.shop.example.com',
    '{"target":"https://shop.example.com/hook"}',
    'http://web:3000',
    'http://web.production.shop.internal:3000',
    'web.production.shop.internal:3000',
  ])('joins an application to the one that %s names', (value) => {
    expect(named(value)).toEqual(['web']);
  });

  it('reads the name of a database too, and every host of a list', () => {
    expect(named('host=orders.production.shop.internal port=5432')).toEqual(['db-1']);
    expect(named('redis://app:secret@cache:6379/0')).toEqual(['db-2']);
    expect(named('mongodb://app:pw@orders:27017,cache:27017/app')).toEqual(['db-1', 'db-2']);
  });

  it.each([
    // Another name that only contains it.
    'https://api.shop.example.com',
    'https://notshop.example.com',
    'https://shop.example.com.evil.example',
    '.shop.example.com',
    // The address of a mailbox, not of a service.
    'noreply@shop.example.com',
    // A word that happens to be the name of an application, outside an address.
    'web',
    'mode=web',
    // A user, a password, a path or a scheme that has the name of one.
    'postgresql://web:web@db.example.org/web',
    'web://db.example.org',
    'https://u:p,shop.example.com,x@db.example.org/',
    'https://db.example.org/shop.example.com',
    // The same names in another environment.
    'http://web.staging.shop.internal:3000',
    '10.210.3.4:5432',
    '',
  ])('guesses nothing from %j', (value) => {
    expect(named(value)).toEqual([]);
  });

  it('reads no private name when the environment has no zone', () => {
    const env = { PRIVATE: 'http://web.production.shop.internal', PUBLIC: 'shop.example.com' };
    expect(serviceLinks([web, application('api', { env })], [], undefined)).toEqual([
      { from: 'api', to: 'web', variables: ['PUBLIC'] },
    ]);
  });

  it('joins no application to itself', () => {
    const self = application('web', {
      domains: ['shop.example.com'],
      env: { PUBLIC_URL: 'https://shop.example.com', SELF: 'http://web:3000' },
    });
    expect(serviceLinks([self], [], ZONE)).toEqual([]);
  });

  it('reads a wildcard as Caddy serves it: one label, and after an exact name', () => {
    const tenants = application('tenants', { domains: ['*.example.com'] });
    const to = (value: string) =>
      serviceLinks([tenants, web, application('api', { env: { A: value } })], [], ZONE).map(
        (link) => link.to,
      );
    expect(to('https://acme.example.com')).toEqual(['tenants']);
    expect(to('https://shop.example.com')).toEqual(['web']);
    expect(to('https://a.b.example.com')).toEqual([]);
    expect(to('https://example.com')).toEqual([]);
    // A cookie's domain: the label is missing.
    expect(to('.example.com')).toEqual([]);
  });

  it('gives the variable and never its value', () => {
    const api = application('api', { env: { TARGET: 'https://k:s3cret@shop.example.com/t0ken' } });
    const links = serviceLinks([web, api], [], ZONE);
    expect(links).toEqual([{ from: 'api', to: 'web', variables: ['TARGET'] }]);
    expect(JSON.stringify(links)).not.toMatch(/s3cret|t0ken|example/);
  });

  it('stays quick on a long value made to be slow', () => {
    const started = performance.now();
    for (const piece of ['a.', 'http', '://', '@,', 'a@', '=']) named(piece.repeat(32_768 / 4));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
