import { CONNECTION_NAME, withConnectionName } from './connection-name';

describe('the name of the control plane connections (#626)', () => {
  it('is new at each start, and recognisable', () => {
    expect(CONNECTION_NAME).toMatch(/^shipkeep-control-plane-[0-9a-f]{12}$/);
  });

  it('replaces any application_name of the connection string, and keeps the rest as it is', () => {
    const named = new URL(
      withConnectionName(
        'postgresql://shipkeep_app:p%40ss@postgres:5432/shipkeep?application_name=other&sslmode=require',
      ),
    );
    expect(named.searchParams.getAll('application_name')).toEqual([CONNECTION_NAME]);
    expect(named.searchParams.get('sslmode')).toBe('require');
    expect(named.password).toBe('p%40ss');
    expect(`${named.username}@${named.host}${named.pathname}`).toBe(
      'shipkeep_app@postgres:5432/shipkeep',
    );
    expect(
      new URL(withConnectionName('postgres://u@h/d')).searchParams.get('application_name'),
    ).toBe(CONNECTION_NAME);
  });

  it('leaves a string that is not a URL to the pool option', () => {
    expect(withConnectionName('host=h dbname=d')).toBe('host=h dbname=d');
  });
});
