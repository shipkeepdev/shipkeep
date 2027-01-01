/** What an application declares that may name another service of its environment. */
export interface LinkedApplication {
  readonly id: string;
  readonly name: string;
  readonly domains: readonly string[];
  readonly databases: readonly { readonly ref: string; readonly env: string }[];
  /** Its plain variables. A secret is not among them: none is read to find a link. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** One service names another. Nothing says that requests go that way, nor how many. */
export interface ServiceLink {
  /** The application that names the other. */
  readonly from: string;
  /** The application or the database it names. */
  readonly to: string;
  /** The names of the variables that say so, never their values. */
  readonly variables: readonly string[];
}

/**
 * The links of an environment (ADR 0045): a database in `databases`, or a variable whose value names
 * another service, by a domain of an application or by its name on the private network (ADR 0034).
 * Both ends are among what is given, whatever a configuration says, and nothing is guessed.
 */
export function serviceLinks(
  applications: readonly LinkedApplication[],
  databases: readonly { readonly id: string; readonly name: string }[],
  zone: string | undefined,
): ServiceLink[] {
  const services = [...applications, ...databases];
  /** `web`, which only an address may mean: alone, it is a word like another. */
  const short = new Map(services.map(({ id, name }) => [name, id]));
  const full = new Map(
    applications.flatMap(({ id, domains }) => domains.map((name) => [name, id])),
  );
  if (zone) for (const { id, name } of services) full.set(`${name}.${zone}`, id);
  const databaseIds = new Map(databases.map(({ id, name }) => [name, id]));

  return applications.flatMap(({ id: from, databases: declared, env }) => {
    const variables = new Map<string, Set<string>>();
    const link = (to: string | undefined, variable: string) => {
      if (to === undefined || to === from) return;
      variables.set(to, (variables.get(to) ?? new Set()).add(variable));
    };
    for (const { ref, env: variable } of declared) link(databaseIds.get(ref), variable);
    for (const [variable, value] of Object.entries(env)) {
      const { addressed, bare } = hostsIn(value ?? '');
      for (const host of addressed) link(named(full, host) ?? short.get(host), variable);
      for (const host of bare) link(named(full, host), variable);
    }
    return [...variables].map(([to, names]) => ({ from, to, variables: [...names].sort() }));
  });
}

/** By its own name, or by the wildcard that covers it: one label, as Caddy serves it. */
function named(names: ReadonlyMap<string, string>, host: string): string | undefined {
  return names.get(host) ?? names.get(`*${host.slice(Math.max(host.indexOf('.'), 0))}`);
}

/**
 * The hosts a value names: those of its addresses (`scheme://[user@]host[:port][,host…]`), and those
 * written without a scheme. It reads the value a fixed number of times, however it is made.
 */
function hostsIn(value: string): { addressed: string[]; bare: string[] } {
  const addresses = value.split('://').slice(1);
  const addressed = addresses.flatMap((rest, index) => {
    const [authority] = rest.split(/[\s/?#"'<>|]/, 1);
    const hosts = authority.slice(authority.lastIndexOf('@') + 1).split(',');
    // `http://a,http://b`: nothing ends the first address but the scheme of the next one.
    if (authority === rest && index < addresses.length - 1) hosts.pop();
    return hosts.map(hostname);
  });
  const bare = value
    .split(/[\s,;|"'<>()[\]{}=]/)
    // With an `@` it is a mailbox, or the rest of an address read above.
    .filter((word) => word.includes('.') && !word.includes('://') && !word.includes('@'))
    .map(hostname);
  return { addressed, bare };
}

/** Without its port, its path nor the dot of the root, and in the case names are kept in. */
function hostname(text: string): string {
  const [host] = text.split(/[:/?#]/, 1);
  return (host.endsWith('.') ? host.slice(0, -1) : host).toLowerCase();
}
