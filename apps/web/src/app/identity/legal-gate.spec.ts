import { TestBed } from '@angular/core/testing';

import {
  LegalGate,
  legalDocumentLink,
  legalDocumentLinks,
  NO_LEGAL_DOCUMENTS,
  pendingLegalDocuments,
} from './legal-gate';

const terms = { document: 'terms', url: 'https://legal.example.com/terms/2', version: '2' };
const privacy = { document: 'privacy', url: 'https://legal.example.com/privacy/5', version: '5' };
const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/1', version: '1' };
const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('legal documents the page links (#711)', () => {
  it('links only an https address of a known document and version', () => {
    expect(legalDocumentLink(terms)).toEqual(terms);
    for (const forged of [
      { ...terms, url: 'javascript:alert(1)' },
      { ...terms, url: 'data:text/html,<script>alert(1)</script>' },
      { ...terms, url: 'http://legal.example.com/terms/2' },
      { ...terms, url: '//legal.example.com/terms/2' },
      { ...terms, url: '/terms/2' },
      { ...terms, url: 'https://user:secret@legal.example.com/terms' },
      { ...terms, url: `https://legal.example.com/${'x'.repeat(2048)}` },
      { ...terms, url: 42 },
      { ...terms, document: 'cookies' },
      { ...terms, version: '../2' },
      { ...terms, version: '<b>2</b>' },
      { ...terms, version: '' },
      null,
      'terms',
      [terms],
    ])
      expect(legalDocumentLink(forged), JSON.stringify(forged)).toBeNull();
    // On an http: page, as in development, an http: address passes too, and only then.
    expect(legalDocumentLink({ ...terms, url: 'http://localhost:4000/terms' }, false)).toEqual({
      ...terms,
      url: 'http://localhost:4000/terms',
    });
    expect(legalDocumentLink({ ...terms, url: 'javascript:alert(1)' }, false)).toBeNull();
  });

  it('keeps each document of the options in its own place only', () => {
    expect(legalDocumentLinks({ terms, privacy, dpa })).toEqual({ terms, privacy, dpa });
    expect(legalDocumentLinks({ terms: dpa, privacy: null, dpa: terms })).toEqual(
      NO_LEGAL_DOCUMENTS,
    );
    for (const value of [null, undefined, 'legal', 3])
      expect(legalDocumentLinks(value)).toEqual(NO_LEGAL_DOCUMENTS);
  });

  it('asks an account to accept only the terms, once', () => {
    expect(pendingLegalDocuments([terms])).toEqual([terms]);
    expect(pendingLegalDocuments([privacy, dpa, terms])).toEqual([terms]);
    expect(pendingLegalDocuments([terms, { ...terms, version: '3' }])).toEqual([terms]);
    expect(pendingLegalDocuments([{ ...terms, url: 'javascript:alert(1)' }])).toEqual([]);
    expect(pendingLegalDocuments('terms')).toEqual([]);
    expect(pendingLegalDocuments(undefined)).toEqual([]);
  });

  it('learns from the refusals what waits for acceptance, and nothing from other answers', async () => {
    const gate = TestBed.inject(LegalGate);
    const refused = json(
      { status: 403, code: 'legal_acceptance_required', details: { documents: [terms] } },
      403,
    );
    // The answer itself goes on unchanged.
    expect(await gate.observe(refused, gate.generation())).toBe(refused);
    expect(gate.pending()).toEqual([terms]);
    gate.clear();
    for (const response of [
      json({ code: 'forbidden', details: { documents: [terms] } }, 403),
      json({ code: 'legal_acceptance_required', details: { documents: [terms] } }, 409),
      json({ code: 'legal_acceptance_required', details: { documents: [terms] } }, 200),
      new Response('not json', { status: 403 }),
    ])
      await gate.observe(response, gate.generation());
    expect(gate.pending()).toEqual([]);
    expect(gate.dpaRefused()).toBe(0);
    await gate.observe(
      json({ code: 'dpa_acceptance_required', details: dpa }, 409),
      gate.generation(),
    );
    await gate.observe(
      json({ code: 'dpa_acceptance_required', details: dpa }, 403),
      gate.generation(),
    );
    expect(gate.dpaRefused()).toBe(1);
    expect(gate.pending()).toEqual([]);
  });

  it('ignores a refusal of a request sent before the terms were accepted', async () => {
    const gate = TestBed.inject(LegalGate);
    const refusal = () =>
      json({ code: 'legal_acceptance_required', details: { documents: [terms] } }, 403);
    // Sent while the terms waited, answered once they are accepted.
    const before = gate.generation();
    gate.set([terms]);
    gate.clear();
    await gate.observe(refusal(), before);
    expect(gate.pending()).toEqual([]);
    // A request sent after it still raises the screen: a newer version came.
    await gate.observe(refusal(), gate.generation());
    expect(gate.pending()).toEqual([terms]);
  });
});
