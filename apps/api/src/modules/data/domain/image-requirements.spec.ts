import type { DatabaseEngine } from './engine-catalogue';
import { unfit, unfitFor } from './image-requirements';

const requires = {
  readIn: `sha256:${'a'.repeat(64)}`,
  processor: { amd64: 'avx', arm64: 'armv8.2-a' },
  refusedKernels: { first: '6.19.0', last: '7.0.13' },
} as const;
const software = { name: 'Engine', major: '9.0' };
const server = (facts: Readonly<Record<string, unknown>> = {}) => ({
  architecture: 'amd64',
  cpu_features: 'avx',
  kernel_version: '6.8.0-51-generic',
  ...facts,
});
const why = (facts: Readonly<Record<string, unknown>>) => unfit(requires, software, facts)?.why;

describe('what an image needs of its server (ADR 0038)', () => {
  it('is the processor it was built for', () => {
    expect(why(server())).toBeUndefined();
    expect(why(server({ architecture: 'arm64', cpu_features: 'armv8.2-a' }))).toBeUndefined();
    const without = 'has a processor without AVX, which Engine needs';
    // An agent that says nothing of its processor vouches for nothing.
    for (const features of [undefined, '', 'sse4_2', 'avx512', 'armv8.2-a', 7])
      expect(why(server({ cpu_features: features })), String(features)).toBe(without);
    expect(why(server({ architecture: 'arm64' }))).toBe(
      'has a processor without ARMv8.2-A, which Engine needs',
    );
  });

  it('is a kernel it does not refuse, both ends of what it refuses included', () => {
    const refused = (kernel: string, upstream?: string) =>
      why(server({ kernel_version: kernel, kernel_upstream_version: upstream })) !== undefined;
    for (const kernel of ['6.19.0', '6.19.8-arch1-1', '7.0.0', '7.0.11-76070011-generic', '7.0.13'])
      expect(refused(kernel), kernel).toBe(true);
    for (const kernel of ['5.15.0-130-generic', '6.18.99', '7.0.14', '7.1.0-rc1', '10.0.0'])
      expect(refused(kernel), kernel).toBe(false);
    expect(why(server({ kernel_version: '7.0.11-76070011-generic' }))).toBe(
      'runs the kernel 7.0.11-76070011-generic, on which Engine 9.0 does not start: it refuses those from 6.19.0 to 7.0.13. Start the server on another one',
    );
  });

  it('reads the version that Ubuntu built its kernel from, as the image does', () => {
    const ubuntu = (upstream?: string) =>
      why(server({ kernel_version: '7.0.0-38-generic', kernel_upstream_version: upstream }));
    expect(ubuntu('7.0.14')).toBeUndefined();
    expect(ubuntu('7.0.12')).toMatch(/runs the kernel 7\.0\.0-38-generic/);
    expect(ubuntu()).toMatch(/7\.0\.0-38-generic/);
  });

  it('refuses nothing for a kernel it cannot read', () => {
    for (const kernel of [undefined, '', '6.19', 'linux', '6.19.', 7, 'x6.19.0'])
      expect(why(server({ kernel_version: kernel })), String(kernel)).toBeUndefined();
  });

  it('is nothing for an engine whose image says nothing', () => {
    const image = `engine:9.0@sha256:${'a'.repeat(64)}`;
    const engine = (version: object) =>
      [
        {
          id: 'postgresql',
          name: 'Engine',
          license: 'MIT',
          minMemoryBytes: 1,
          dataMemoryPercent: null,
          versions: [{ major: '9.0', image, ...version }],
        },
      ] as const satisfies readonly DatabaseEngine[];
    const database = { engine: 'postgresql', major: '9.0' };
    expect(unfitFor(database, {}, engine({}))).toBeUndefined();
    expect(unfitFor(database, server(), engine({ requires }))).toBeUndefined();
    expect(unfitFor(database, {}, engine({ requires }))).toEqual({
      image,
      reason: 'processor',
      why: 'has a processor without AVX, which Engine needs',
    });
    expect(unfitFor({ ...database, major: '8.0' }, {}, engine({ requires }))).toBeUndefined();
    expect(unfitFor(database, {})).toBeUndefined();
  });
});
