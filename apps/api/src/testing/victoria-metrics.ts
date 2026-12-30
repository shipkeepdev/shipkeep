import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

/** VictoriaMetrics image used by integration tests, the one deploy/control-plane/compose.yml pins. */
export const VICTORIAMETRICS_TEST_IMAGE =
  'victoriametrics/victoria-metrics:v1.159.0-scratch@sha256:82794458c1cee439af233cf9d71f04b30a12c3cb8438df195dd87009fb742402';

/**
 * A VictoriaMetrics for one spec file: VICTORIAMETRICS_TEST_URL where Docker is out of reach,
 * otherwise a container. Queries see the latest samples at once (-search.latencyOffset=0s).
 */
export async function victoriaMetrics(): Promise<{ url: string; stop: () => Promise<void> }> {
  const given = process.env['VICTORIAMETRICS_TEST_URL'];
  if (given) return { url: given, stop: () => Promise.resolve() };
  const container: StartedTestContainer = await new GenericContainer(VICTORIAMETRICS_TEST_IMAGE)
    .withCommand(['-search.latencyOffset=0s', '-retentionPeriod=1d'])
    .withExposedPorts(8428)
    .withWaitStrategy(Wait.forHttp('/health', 8428))
    .start();
  return {
    url: `http://${container.getHost()}:${String(container.getMappedPort(8428))}`,
    stop: async () => {
      await container.stop();
    },
  };
}
