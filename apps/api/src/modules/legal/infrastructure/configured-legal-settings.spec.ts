import { ConfigService } from '@nestjs/config';

import { AppConfig } from '../../../platform/config/app-config';
import { parseConfig, type ParsedConfig } from '../../../platform/config/config.schema';

import { ConfiguredLegalSettings } from './configured-legal-settings';

const minimal = {
  DATABASE_URL: 'postgresql://test:test@localhost/test',
  SHIPKEEP_KEK_FILE: '/unused/test/kek',
};
const settings = (env: Record<string, string>) =>
  new ConfiguredLegalSettings(
    new AppConfig(new ConfigService<ParsedConfig, true>(parseConfig({ ...minimal, ...env }))),
  ).current();

describe('legal documents from the environment (#711)', () => {
  it('asks for nothing without the settings, or with them left empty', () => {
    expect(settings({})).toEqual({});
    expect(
      settings({
        SHIPKEEP_TERMS_URL: '',
        SHIPKEEP_TERMS_VERSION: '',
        SHIPKEEP_PRIVACY_URL: '',
        SHIPKEEP_PRIVACY_VERSION: '',
        SHIPKEEP_DPA_URL: '',
        SHIPKEEP_DPA_VERSION: '',
      }),
    ).toEqual({});
  });

  it('asks for each document set, with its address and version', () => {
    expect(
      settings({
        SHIPKEEP_TERMS_URL: 'https://legal.example.com/terms/2',
        SHIPKEEP_TERMS_VERSION: '2',
        SHIPKEEP_DPA_URL: 'https://legal.example.com/dpa/1.0',
        SHIPKEEP_DPA_VERSION: '1.0',
      }),
    ).toEqual({
      terms: { document: 'terms', url: 'https://legal.example.com/terms/2', version: '2' },
      dpa: { document: 'dpa', url: 'https://legal.example.com/dpa/1.0', version: '1.0' },
    });
    expect(
      settings({
        SHIPKEEP_PRIVACY_URL: 'https://legal.example.com/privacy/3',
        SHIPKEEP_PRIVACY_VERSION: '3',
      }),
    ).toEqual({
      privacy: { document: 'privacy', url: 'https://legal.example.com/privacy/3', version: '3' },
    });
  });
});
