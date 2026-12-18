import {
  acceptedVersion,
  dpaAcceptanceRequired,
  isLegalDocument,
  isLegalVersion,
  LegalAcceptanceRequiredError,
  legalSettings,
  legalVersionChanged,
} from './legal-documents.js';

const terms = {
  document: 'terms',
  url: 'https://shipkeep.dev/legal/terms/1',
  version: '1',
} as const;

describe('legal documents (ADR 0037, section 9)', () => {
  it('names the three documents and nothing else', () => {
    for (const name of ['terms', 'privacy', 'dpa']) expect(isLegalDocument(name)).toBe(true);
    for (const name of ['Terms', 'cookies', '', 'terms ', null, 1, ['terms']])
      expect(isLegalDocument(name)).toBe(false);
  });

  it('accepts short versions of letters, digits, dots, dashes and underscores', () => {
    for (const version of ['1', '2026-12-18', 'v1.2.3', 'a_b', 'x'.repeat(64)])
      expect(isLegalVersion(version), version).toBe(true);
    for (const version of [
      '',
      'x'.repeat(65),
      '-1',
      '1-',
      '.hidden',
      '../terms',
      '1/2',
      '1 2',
      '1\n',
      'é',
      '1;DROP',
      '<script>',
      undefined,
      1,
    ])
      expect(isLegalVersion(version), String(version)).toBe(false);
  });

  it('asks for a document only when both its address and its version are set', () => {
    expect(legalSettings({})).toEqual({});
    expect(
      legalSettings({
        terms: { url: terms.url, version: '1' },
        privacy: { url: undefined, version: '3' },
        dpa: { url: 'https://shipkeep.dev/legal/dpa/2', version: undefined },
      }),
    ).toEqual({ terms });
  });

  it('records the current version, refuses any other, and asks nothing when none is set', () => {
    expect(acceptedVersion(terms, '1')).toEqual(terms);
    expect(acceptedVersion(undefined, undefined)).toBeUndefined();
    // Unset: whatever a client sends changes nothing, as before the feature.
    expect(acceptedVersion(undefined, '1')).toBeUndefined();
    for (const offered of [undefined, '0', '2', ' 1', '1 ', 'v1'])
      expect(() => acceptedVersion(terms, offered)).toThrow(
        expect.objectContaining({
          kind: 'conflict',
          code: 'legal_version_changed',
          details: { document: 'terms', version: '1', url: terms.url },
        }),
      );
  });

  it('names what to accept in a refusal, as safe details', () => {
    const error = new LegalAcceptanceRequiredError([terms]);
    expect(error.kind).toBe('forbidden');
    expect(error.code).toBe('legal_acceptance_required');
    expect(error.details).toEqual({ documents: [terms] });
    const dpa = { document: 'dpa', url: 'https://shipkeep.dev/legal/dpa/2', version: '2' } as const;
    expect(dpaAcceptanceRequired(dpa)).toMatchObject({
      kind: 'conflict',
      code: 'dpa_acceptance_required',
      details: dpa,
    });
    expect(legalVersionChanged('dpa', undefined).details).toEqual({
      document: 'dpa',
      version: null,
      url: null,
    });
  });
});
