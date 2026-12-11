import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

/** VictoriaLogs image used by integration tests, the one deploy/control-plane/compose.yml pins. */
export const VICTORIALOGS_TEST_IMAGE =
  'victoriametrics/victoria-logs:v1.54.0@sha256:ee4e820cac3721f5f5d91641b950c22439593adc4224f9655e5333d5a84c1dfe';

/**
 * A VictoriaLogs for one spec file: VICTORIALOGS_TEST_URL where Docker is out of reach, else a
 * container. One given by URL must run as deploy/control-plane/compose.yml runs it, with
 * `-defaultMsgValue=` empty: otherwise blank lines come back as VictoriaLogs' placeholder, and the
 * test that keeps them blank fails.
 */
export async function victoriaLogs(): Promise<{ url: string; stop: () => Promise<void> }> {
  const given = process.env['VICTORIALOGS_TEST_URL'];
  if (given) return { url: given, stop: () => Promise.resolve() };
  const container: StartedTestContainer = await new GenericContainer(VICTORIALOGS_TEST_IMAGE)
    // As deploy/control-plane/compose.yml runs it: a blank line is kept blank.
    .withCommand(['-retentionPeriod=1d', '-defaultMsgValue='])
    .withExposedPorts(9428)
    .withWaitStrategy(Wait.forHttp('/health', 9428))
    .start();
  return {
    url: `http://${container.getHost()}:${String(container.getMappedPort(9428))}`,
    stop: async () => {
      await container.stop();
    },
  };
}
