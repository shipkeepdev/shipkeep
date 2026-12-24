import type { AppConfig } from '../../../platform/config/app-config';

/** The name agents verify in the gateway certificate, with the gateway's port. */
export function gatewayAddress(config: AppConfig): string {
  const port = config.get('AGENT_GATEWAY_ADDR').split(':').at(-1) ?? '7443';
  return `${config.get('AGENT_GATEWAY_SERVER_NAME')}:${port}`;
}
