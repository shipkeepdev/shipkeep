import { AuditExportParseError, parseAuditExport, type AuditEventDto } from './audit-export.js';

function makeEvent(id: string, action: string): AuditEventDto {
  return {
    id,
    action,
    actorId: '00000000-0000-0000-0000-000000000001',
    actorKind: 'user',
    createdAt: '2026-12-31T00:00:00.000Z',
    ip: null,
    metadata: {},
    targetId: 'target-1',
    targetType: 'application',
    through: null,
    token: null,
  };
}

describe('parseAuditExport', () => {
  it('returns an empty array for empty input or a lone trailing newline', () => {
    expect(parseAuditExport('')).toEqual([]);
    expect(parseAuditExport('\n')).toEqual([]);
    expect(parseAuditExport('\r\n')).toEqual([]);
  });

  it('parses multiple NDJSON lines in original order with or without a trailing newline', () => {
    const first = makeEvent('00000000-0000-0000-0000-000000000010', 'app.created');
    const second = makeEvent('00000000-0000-0000-0000-000000000011', 'app.deployed');
    const third = makeEvent('00000000-0000-0000-0000-000000000012', 'app.deleted');
    const lines = [first, second, third].map((event) => JSON.stringify(event));

    expect(parseAuditExport(lines.join('\n'))).toEqual([first, second, third]);
    expect(parseAuditExport(`${lines.join('\n')}\n`)).toEqual([first, second, third]);
    expect(parseAuditExport(`${lines.join('\r\n')}\r\n`)).toEqual([first, second, third]);
  });

  it('throws on invalid JSON lines with line number context', () => {
    const first = makeEvent('00000000-0000-0000-0000-000000000010', 'app.created');
    const payload = `${JSON.stringify(first)}\n{not valid json\n`;

    expect(() => parseAuditExport(payload)).toThrow(AuditExportParseError);
    expect(() => parseAuditExport(payload)).toThrow(/line 2/i);
  });

  it('throws on blank lines in the middle of the export', () => {
    const first = makeEvent('00000000-0000-0000-0000-000000000010', 'app.created');
    const second = makeEvent('00000000-0000-0000-0000-000000000011', 'app.deployed');
    const payload = `${JSON.stringify(first)}\n\n${JSON.stringify(second)}\n`;

    expect(() => parseAuditExport(payload)).toThrow(AuditExportParseError);
    expect(() => parseAuditExport(payload)).toThrow(/line 2/i);
  });

  it('throws when a JSON line is not an object', () => {
    for (const invalid of ['null\n', '[]\n', '"hello"\n', '42\n']) {
      let caught: unknown;
      try {
        parseAuditExport(invalid);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AuditExportParseError);
      expect(caught).toBeInstanceOf(SyntaxError);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as AuditExportParseError).line).toBe(1);
      expect((caught as Error).message).toMatch(/line 1/i);
    }
  });
});
