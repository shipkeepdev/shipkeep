// Generates the shipkeep.yml reference of the documentation site from
// packages/config-schema/shipkeep.schema.json (ADR 0027). Run through `pnpm gen`. The output is
// committed and never edited by hand; CI checks that it is current.
//
// The schema says what a field is. What the control plane does with it today is in NOTES and
// DEFAULTS below, which follow SPEC 2.2 and the pipeline: keep them in step with
// `UNAPPLIED` (apps/api/src/modules/apps/domain/application.ts) and the defaults the pipeline uses.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const schemaPath = join(root, 'packages', 'config-schema', 'shipkeep.schema.json');
const outPath = join(
  root,
  'apps',
  'docs',
  'src',
  'content',
  'docs',
  'reference',
  'shipkeep-yml.md',
);

/** What a field does today, when the schema alone would say more than Shipkeep does. */
const NOTES = {
  name: 'It identifies the application: a configuration with another name is refused.',
  'build.type':
    "`image` runs an image that is already built. `dockerfile`, `railpack` and `nixpacks` build the image from the application's GitHub repository, at the commit deployed, on the server of its first replica, and push it to the installation's registry. They work only for an application created from its repository: one created from a pasted file or with the CLI runs an `image`.",
  'build.context':
    'Checked when the file is saved or read: at most 255 bytes, in parts of letters, digits and `. _ @ + -` that do not start with a dot. `.docker`, or a path with a space, is refused. Empty and `.` parts are dropped first, so `./api/` is `api`.',
  'build.dockerfile':
    'Dockerfile builds only: Railpack and Nixpacks write their own, and the schema refuses this field with them. The same limits as `build.context`: `.docker/Dockerfile` is refused.',
  'build.target':
    'Dockerfile builds only. For a Dockerfile that makes several images, one per application: each `shipkeep.yml` names its stage. It comes with the release after `v0.1.0-beta.10`: earlier ones refuse the field. The server that builds needs an agent of that release too: with an older one, the deployment stops before its build and says so.',
  'build.args':
    "Passed to the build. Railpack reads them as build secrets; Nixpacks also sets them in the image's environment, where the running container sees them. Names starting with `BUILDKIT_` are refused: they are BuildKit's own settings.",
  'run.healthcheck':
    'Each replica is probed on `run.port` until it is healthy. A replica that is not healthy before the deadline (the start period plus 2 minutes, at most 30 minutes) fails the deployment, and the previous release keeps serving. An automatic address (`auto_domain`) counts as a domain.',
  'run.healthcheck.interval': 'Between `1s` and `1m`, and at least the timeout.',
  'run.healthcheck.timeout': 'Between `100ms` and `1m`, and at most the interval.',
  'run.healthcheck.start_period': 'At most `10m`.',
  'run.healthcheck.unhealthy_threshold':
    'How many failed probes in a row fail the deployment, once the start period is over. By default 3 with a `path`; without one, the check waits for the port until the deadline. Releases before `v0.1.0-beta.8` accept the field and do not apply it.',
  release:
    'Runs once per release, on the server of the first replica, before that replica starts. A non-zero exit fails the deployment. A rollback does not run it again.',
  'scale.placement.labels':
    'Refused for now: servers have no labels yet. Name the servers in `scale.placement.nodes` instead.',
  'scale.placement.nodes': 'Server names. A replica goes only to one of them.',
  'resources.cpu': 'At most 256 CPUs.',
  'resources.memory': 'Between `6Mi` and `1Ti`.',
  'resources.disk': 'Between `64Mi` and `1Ti`.',
  env: 'With `secrets` and `databases`, at most 256 variables in all, and each name in only one of the three.',
  domains:
    "Each domain gets a certificate once its DNS record points to a server that runs the application. Wildcards are refused until DNS-01 exists, and so is the control plane's own name. At most 31 with `auto_domain`, which adds one.",
  auto_domain: 'New in `v0.1.0-beta.8`: earlier versions refuse the field.',
  secrets:
    'Set the values on the environment first: a deployment that names a secret with no value is refused before it starts.',
  volumes:
    'Files that outlive the container: they are kept through deployments, rollbacks and restarts. A volume is created on the server of the first deployment, and the application then runs there. It has one replica, and each deployment stops it for a moment (`deploy.strategy`). Removing an entry deletes nothing: the volume stays on its server, and is mounted again if the entry comes back.',
  'volumes[].name':
    'The application finds its volume again by this name: another name is another volume, empty.',
  'volumes[].path':
    'Where the volume is mounted, in the release command too. When the volume is empty, Docker copies there what the image holds at this path, with its owner.',
  'volumes[].size':
    'What the volume is expected to hold, between `64Mi` and `16Ti`. The server keeps that room for it: a deployment is refused where it is not free. Nothing stops a volume from growing past its size, so Shipkeep measures it about every ten minutes and warns from 80 %. Past its size, the application keeps running, and its server takes no new application until you raise the size, with a deployment, or remove files.',
  'volumes[].backup':
    'Backs the volume up on a schedule, encrypted, to the S3 storage of the organization. Refused while the organization has none: a backup that never runs must not look like one. Who may deploy never has a good backup removed this way: with a lower `keep` or another `schedule`, the backups made before stay until someone deletes them.',
  'volumes[].backup.schedule':
    'In UTC, such as `0 3 * * *` for every day at 03:00. At most every 15 minutes.',
  'volumes[].backup.keep':
    'How many backups of this schedule stay. The last good one is never removed.',
  'volumes[].backup.pause':
    'Freezes the application while its files are read, 15 minutes at most, so that they agree with each other. Set it for an SQLite database, for example. Without it, the files are read one by one while the application writes them.',
  databases:
    'Each entry gives the application the connection string of a managed database of its environment. The database must exist and run when you deploy. An application goes to the server of its databases when it is first deployed. Once the private network joins your servers, it goes to another one when that server has no room, and stays where it runs when a database moves.',
  'databases[].env':
    'Shipkeep sets this variable, so the name must not be in `env` or `secrets` too. Its value is hidden in the logs, like a secret.',
  previews: 'Refused for now, unless `enabled: false`: preview environments are planned.',
  'deploy.strategy':
    'With `rolling`, the default, the new replicas start, the traffic switches, then the previous ones stop. With `recreate`, the previous ones stop first, so two releases never run together: visitors see a maintenance page from then until the new release is healthy. The image is built and pulled before anything stops. When the deployment fails or is cancelled before the switch, the previous release starts again. An application with `volumes` always uses `recreate`, and an explicit `rolling` is refused: two releases would write the same files.',
  'deploy.keep_images':
    'After a successful deployment, each server removes the older images of the application that nothing uses. The image that runs and the one a rollback takes always stay, so `1` is the same as `2`. A rollback to an older release pulls its image again, if the registry still has it: Shipkeep keeps the images it built for the six releases last deployed with success.',
  compose: 'Compose applications are planned: the control plane does not deploy them yet.',
};

/** Defaults the control plane applies to a field left out. */
const DEFAULTS = {
  'build.context': "the repository's root",
  'build.dockerfile': '`Dockerfile`',
  'build.target': "the Dockerfile's last stage",
  'run.healthcheck.interval': '`5s`',
  'run.healthcheck.timeout': '`2s`',
  'run.healthcheck.start_period': '`0s`',
  'run.healthcheck.healthy_threshold': '`1`',
  'run.read_only_root': '`false`',
  'release.timeout': '`10m`',
  'resources.cpu': '`1`',
  'resources.memory': '`512Mi`',
  'resources.disk': '`1Gi`',
  'volumes[].size': '`5Gi`',
  'volumes[].backup.keep': '`14`',
  'volumes[].backup.pause': '`false`',
  'deploy.strategy': '`rolling`, or `recreate` with `volumes`',
  'scale.replicas': '`1`',
  'scale.placement.spread': '`node`',
  'deploy.drain_timeout': '`30s`, at most `5m`',
  'deploy.keep_images': '`5`',
};

const schema = JSON.parse(await readFile(schemaPath, 'utf8'));

/** The node a `$ref` points to, merged with the referring node's own keywords. */
function resolve(node) {
  if (!node?.$ref) return node;
  const target = node.$ref.replace('#/$defs/', '');
  const own = Object.fromEntries(Object.entries(node).filter(([key]) => key !== '$ref'));
  return { ...resolve(schema.$defs[target]), ...own };
}

function code(value) {
  return `\`${typeof value === 'string' ? value : JSON.stringify(value)}\``;
}

/** "string", "integer from 1 to 10", "one of `a`, `b`"... */
function typeOf(node) {
  const n = resolve(node);
  if (n.const !== undefined) return `exactly ${code(n.const)}`;
  if (n.enum) return `one of ${n.enum.map(code).join(', ')}`;
  const types = [n.type].flat().filter(Boolean);
  if (types.includes('array')) return `list of ${typeOf(n.items ?? {})}`;
  if (types.includes('object') && n.patternProperties && !n.properties) {
    const [pattern, value] = Object.entries(n.patternProperties)[0];
    return `map of names matching ${code(pattern)} to ${typeOf(value)}`;
  }
  if (types.length === 0 && n.oneOf) return n.oneOf.map(typeOf).join(' or ');
  return types.join(' or ') || 'value';
}

/** Bounds and formats of a node, in words. */
function limits(node) {
  const n = resolve(node);
  const out = [];
  if (n.minimum !== undefined && n.maximum !== undefined)
    out.push(`from ${n.minimum} to ${n.maximum}`);
  else if (n.minimum !== undefined) out.push(`at least ${n.minimum}`);
  else if (n.maximum !== undefined) out.push(`at most ${n.maximum}`);
  if (n.pattern) out.push(`matches ${code(n.pattern)}`);
  if (n.maxLength !== undefined) out.push(`at most ${n.maxLength} characters`);
  if (n.maxItems !== undefined) out.push(`at most ${n.maxItems} items`);
  if (n.maxProperties !== undefined) out.push(`at most ${n.maxProperties} entries`);
  if (n.uniqueItems) out.push('no duplicates');
  return out;
}

/** Every field under `node`, depth first, with its dotted path. */
function fields(node, path, required, out) {
  const n = resolve(node);
  for (const [name, child] of Object.entries(n.properties ?? {})) {
    const childPath = path ? `${path}.${name}` : name;
    out.push({ path: childPath, node: child, required: required.includes(name) });
    const c = resolve(child);
    if (c.properties) fields(c, childPath, c.required ?? [], out);
    const items = c.items ? resolve(c.items) : undefined;
    if (items?.properties) fields(items, `${childPath}[]`, items.required ?? [], out);
  }
  return out;
}

/** A field: its heading (none for a top-level one, whose section heading names it), then facts. */
function entry({ path, node, required }, top) {
  const n = resolve(node);
  const lines = top ? [] : [`### \`${path}\``, ''];
  let facts = `**Type:** ${[typeOf(n), ...limits(n)].join(', ')}.`;
  if (required) facts += ' **Required.**';
  if (DEFAULTS[path]) facts += ` **Default:** ${DEFAULTS[path]}.`;
  lines.push(facts, '');
  if (n.description) lines.push(n.description, '');
  if (NOTES[path]) lines.push(`> ${NOTES[path]}`, '');
  return lines.join('\n');
}

const all = fields(schema, '', schema.required ?? [], []);
const sections = Object.keys(schema.properties).map((top) => {
  const own = all.filter(
    (f) => f.path === top || f.path.startsWith(`${top}.`) || f.path.startsWith(`${top}[]`),
  );
  return [`## \`${top}\``, '', ...own.map((field) => entry(field, field.path === top))].join('\n');
});

const page = `---
title: shipkeep.yml
description: Every field of shipkeep.yml, generated from its JSON Schema, with what the control plane does with it today.
tableOfContents:
  maxHeadingLevel: 2
---

<!-- Generated by tools/gen/config-reference.mjs from packages/config-schema/shipkeep.schema.json. Do not edit: run \`pnpm gen\`. -->

${schema.description}

An application created from a GitHub repository reads the file from the branch and the path chosen when it was created, \`shipkeep.yml\` at the root by default. One created from a pasted file or with the CLI keeps it in the control plane.

The file is checked against its [JSON Schema](https://github.com/shipkeepdev/shipkeep/blob/main/packages/config-schema/shipkeep.schema.json) by the web UI, the CLI and the control plane, when it is saved or read from its repository. Durations are written like \`30s\`, \`10m\` or \`1m30s\`, and sizes like \`512Mi\` or \`2Gi\`.

A minimal application:

\`\`\`yaml
version: 1
name: storefront
build:
  type: image
  image: nginx:1.27
run:
  port: 80
\`\`\`

${sections.join('\n')}`;

await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, page);
