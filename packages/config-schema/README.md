# config-schema

This library was generated with [Nx](https://nx.dev).

## Building

Run `nx build config-schema` to build the library.

## Running unit tests

Run `nx test config-schema` to execute the unit tests via [Vitest](https://vitest.dev/).

## Adding a configuration fixture

A fixture is a small `shipkeep.yml` document that the schema must either accept or reject. Start from one of these examples:

- Passing: [`minimal-dockerfile.yml`](fixtures/valid/minimal-dockerfile.yml), the fields of a small Dockerfile application.
- Failing: [`missing-name.yml`](fixtures/invalid/missing-name.yml), a similar document without the required `name`.

The `golden fixtures` suite in [`validate.spec.ts`](src/lib/validate.spec.ts) reads `fixtures/valid` and `fixtures/invalid` and makes one test for each file name ending in `.yml`. You don't need to register a new file. A `.yaml` file or a file in a subfolder is not picked up.

To add a case:

1. Put the file in `fixtures/valid` or `fixtures/invalid`, according to the result you expect.
2. Name it after what it tests, in lowercase words joined with hyphens, like `healthcheck-without-path.yml` or `port-out-of-range.yml`.
3. From the repository root, run:

   ```bash
   pnpm nx test config-schema
   ```

4. Check that your file is covered by the right assertion on the result of `parseShipkeepConfig`:
   - `accepts valid/<file name>` expects `ok: true`.
   - `rejects invalid/<file name>` expects `ok: false` and at least one issue, each with a non-empty message.

The invalid assertion does not check why the document was rejected, so a typo elsewhere in the file also makes it pass. Change only the thing you are testing from a valid document.

The Go validator reads the same fixtures (see [`validate_test.go`](../../lib/config/validate_test.go)), so both validators must agree on your case. With Go installed, check it from the repository root with `go test ./lib/config/`.
