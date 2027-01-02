# `@shipkeep/api-client`

Typed HTTP client for the Shipkeep control plane REST API, built on `openapi-fetch` and the generated OpenAPI types in `src/gen/openapi.ts`.

## Public construction signature

```ts
import {
  createShipkeepClient,
  isProblemDetails,
  type ProblemDetails,
  type ShipkeepClient,
  type ShipkeepClientOptions,
} from '@shipkeep/api-client';

// createShipkeepClient(options?: ShipkeepClientOptions): ShipkeepClient
```

`baseUrl` is the control plane **origin only** (for example `https://shipkeep.example.com`, or omitted / `''` for same-origin browser calls). Do **not** include `/api/v1` in `baseUrl`: every operation key in the generated OpenAPI `paths` type already starts with `/api/v1` (such as `'/api/v1/health'` or `'/api/v1/api-tokens'`), and the client appends that path to `baseUrl`.

## First call in the browser (session cookie)

`createShipkeepClient` sets `credentials: 'include'` by default. In a browser session authenticated against the control plane, omit `apiToken` so requests rely on the session cookie:

```ts
import { createShipkeepClient, isProblemDetails } from '@shipkeep/api-client';

// Omit baseUrl when running on the same origin as the control plane,
// or supply the origin alone when calling from another allowed origin.
const client = createShipkeepClient({
  baseUrl: 'https://shipkeep.example.com',
});

const { data, error } = await client.GET('/api/v1/health');
if (error) {
  if (isProblemDetails(error)) {
    console.error(error.code, error.title);
  }
} else {
  console.log(data.status, data.version);
}
```

## First call in Node.js (bearer token from the environment)

For server-side scripts or automation, pass an API token read from an environment variable via `apiToken`. The client sends `Authorization: Bearer <token>` and `Accept: application/json`:

```ts
import { createShipkeepClient, isProblemDetails } from '@shipkeep/api-client';

const apiToken = process.env.SHIPKEEP_API_TOKEN;
if (!apiToken) {
  throw new Error('Set SHIPKEEP_API_TOKEN in the environment before calling the API.');
}

const client = createShipkeepClient({
  baseUrl: 'https://shipkeep.example.com',
  apiToken,
});

const { data, error } = await client.GET('/api/v1/api-tokens', {
  params: { query: { limit: 10 } },
});

if (error) {
  if (isProblemDetails(error)) {
    console.error(`${error.status} (${error.code}): ${error.title}`);
  }
} else {
  console.log(data.items.map((token) => token.name));
}
```

## Setup and unit tests

From the repository root, install workspace dependencies once with `pnpm install` (Node 22, as pinned in `.nvmrc`). No Docker container, database, or code generation step is needed to run the package unit tests because `src/gen/openapi.ts` is committed:

```bash
pnpm nx test api-client
```

## Building

Run `pnpm nx build api-client` (or `nx build api-client`) to build the library.

## Running unit tests

Run `pnpm nx test api-client` (or `nx test api-client`) to execute the unit tests via [Vitest](https://vitest.dev/).
