import { NAME_RULE, nameProblem, SERVER_NAME } from './server-name';

describe('the name of a server', () => {
  it('follows the rule of the API', () => {
    for (const name of ['prod-1', 'abc', 'a835008650', 'x'.repeat(40)])
      expect(SERVER_NAME.test(name)).toBe(true);
    for (const name of [
      '',
      'ab',
      'Prod-1',
      '1prod',
      '-prod',
      'prod-',
      'prod 1',
      'prod\n1',
      'x'.repeat(41),
    ])
      expect(SERVER_NAME.test(name)).toBe(false);
  });

  it('says a refusal beside the field, and leaves the others', () => {
    expect(nameProblem('node_name_taken')?.t).toBe('Another server has this name.');
    expect(nameProblem('node_name_invalid')).toBe(NAME_RULE);
    expect(nameProblem('node_name_changed')?.t).toContain('Reload the page');
    expect(nameProblem('resource_not_found')).toBeUndefined();
    expect(nameProblem(null)).toBeUndefined();
  });
});
