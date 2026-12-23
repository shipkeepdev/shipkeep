import type { FactoryProvider } from '@nestjs/common';

import { AppConfig } from './app-config';

/** The control plane's own host name, from `API_PUBLIC_URL`, which no application may claim. */
export const CONTROL_PLANE_HOST = Symbol('CONTROL_PLANE_HOST');

export const controlPlaneHostProvider: FactoryProvider<string> = {
  provide: CONTROL_PLANE_HOST,
  useFactory: (config: AppConfig) => new URL(config.get('API_PUBLIC_URL')).hostname,
  inject: [AppConfig],
};
