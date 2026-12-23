# ADR 0040: An MCP server in the CLI

- Status: Accepted
- Date: 2026-12-23
- Issues: #928
- Refines: ADR 0039 (who may ask for a proposed `shipkeep.yml`)

## Context

People write their code with an assistant such as Claude Code or Cursor. The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) lets such an assistant call the tools of another program. With one for Shipkeep, "deploy this project to my server" works from the editor.

**What main has (2026-12-23).**

- API tokens carry scopes from a closed list of permissions, which can only narrow what their owner may do. No permission reads a secret's value.
- Each route refuses tokens unless it opts in. A token can create, configure, deploy and roll back an application, and read its logs. It cannot list projects, environments or servers, and it cannot ask what it reaches: whoever uses it has to know three identifiers.
- What writes to a repository through the organization's GitHub App takes a browser session (ADR 0031, ADR 0039).
- The audit log names the token that acted, not the program that used it.

**What an assistant changes.** It reads text that strangers can write: the logs of an application, the output of a build, a repository. Such a text can hold instructions, and the assistant may follow them. No wording prevents this reliably, so the limits have to be in what the tools can do.

## Decision

`shipkeep mcp` starts an MCP server on standard input and output. The assistant's program starts it, on the user's machine, and it calls the REST API like any other command of the CLI.

### 1. Who it acts as

- It uses `SHIPKEEP_URL` and `SHIPKEEP_TOKEN`, or the saved login. There is no other credential, and no tool shows the token.
- **The control plane decides everything.** A tool never works around a refusal: the assistant gets the error of the API.
- **It offers only what can work.** At its start it reads the token's scopes, and leaves out the tools that the token can never use. A token that only reads offers no tool that deploys.
- `--env` (or `SHIPKEEP_ENV`) keeps it to one environment, and `--read-only` to the tools that change nothing. Both help with a login that reaches more. They bind this program only, and the guide recommends a token made for the assistant, with the scopes it needs.

**The token form follows.** It gave a token the permissions of one level only, so one that deploys to an environment could not read the repositories to deploy. With an environment, it now also offers to read its project and its organization, and nothing that changes them. The API accepted such a token already.

**Three routes accept a token that did not:**

- `GET /auth/api-token`, which is new, answers the token of the request: its id, name, expiry and scopes. Any live token may ask, since it learns only about itself. The scopes name each environment that the token reaches, so nothing else has to be listed, and the lists of projects and environments stay closed to tokens.
- `GET /organizations/{id}/nodes`, with `node.manage`.
- `POST /organizations/{id}/repository-proposals`, with `organization.read`, and `deploy.run` on the environment (section 6).

### 2. The list of tools is closed

| Tool                   | What it does                                                                                                                   | Permission                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| `list_environments`    | The environments that the token reaches, with their project                                                                    | `environment.read`                   |
| `list_servers`         | Names, states, labels, and the domain of their applications                                                                    | `node.manage`                        |
| `list_repositories`    | The repositories that the organization connected                                                                               | `organization.read`                  |
| `list_applications`    | The applications of an environment, their latest deployment, their addresses                                                   | `environment.read`                   |
| `get_application`      | Its configuration, replicas, addresses, and the secrets it still needs                                                         | `environment.read`                   |
| `list_deployments`     | The latest deployments of an application, the release that each one ran, and which one serves                                  | `environment.read`                   |
| `follow_deployment`    | Waits up to 50 seconds for a deployment to end, then answers its steps and why it failed                                       | `environment.read`                   |
| `read_logs`            | Lines of an application, of a build or of a release command                                                                    | `environment.read`                   |
| `list_secret_names`    | The names of an environment's secrets                                                                                          | `environment.read`                   |
| `config_schema`        | The JSON Schema of `shipkeep.yml`                                                                                              | none, answered locally               |
| `check_config`         | Checks a `shipkeep.yml` against the schema                                                                                     | none, answered locally               |
| `propose_config`       | What Shipkeep finds in a connected repository, and the `shipkeep.yml` it proposes (ADR 0039)                                   | `organization.read` and `deploy.run` |
| `create_application`   | Creates an application from a configuration, or from a connected repository that holds a `shipkeep.yml`. It does not deploy it | `deploy.run`                         |
| `change_configuration` | Replaces the configuration that Shipkeep keeps for an application. One that comes from a repository changes there, not here    | `deploy.run`                         |
| `deploy`               | Queues a deployment                                                                                                            | `deploy.run`                         |
| `roll_back`            | Returns to the release of an earlier good deployment, which the call names                                                     | `deploy.run`                         |
| `request_deletion`     | Answers the page where a person deletes the application or the database, and what goes with it. **It deletes nothing**         | `environment.read`                   |

Adding a tool, or a route that a tool calls, changes this record.

- **The routes are a closed list too.** Every request of the server goes through one table of methods and paths in the CLI. A test compares it with `openapi.json` and refuses any route that deletes, removes, restores, stops, confirms, or takes a secret value. A tool written later cannot reach such a route by accident.
- **`roll_back` never chooses.** A return, or a new password of a database, copies a release under a new id. So "the last good one" can be the version that is wrong, or the one that serves. After a deployment that failed, what served before still serves, and going further back would harm. The call names a deployment, and `list_deployments` gives the commit, the image and the configuration to choose from.
- **A lost answer is not a refusal.** When a request that changes something ends without an answer, or with an error of the control plane itself, the tool says that it may have been done, and which tool tells.
- **Read and write are declared.** Each tool carries the protocol's hints. The ones that replace what runs are marked destructive, so that the assistant's program asks its user first. These are hints: the program may ignore them.

### 3. Secrets

- **No tool returns a secret's value,** because the API has no route that does.
- **No tool sets one either.** The value would go through the assistant's conversation, and be kept with it. `get_application` names the secrets that are missing, with the command and the page where a person gives them.
- **Whoever can deploy can run code beside the secrets of the environment.** A deployment can use a secret and print it, and `read_logs` then shows it. This is what `deploy.run` means, with or without an assistant. The guide says it, and recommends a token that only reads for production, and one that deploys for a staging environment.

### 4. Deletion

`request_deletion` stores nothing and sends nothing. It answers the address of the page in the web interface, where a person sees what goes and types the name, as today. A confirmation that an assistant could ask for and spend by itself would confirm nothing.

### 5. Text written by others

- Logs, build output, a repository's file and the errors that quote them are answered in a block of their own, between two markers that hold a random value drawn for that answer. The text cannot close its own block.
- The words around the block, the tool's description and the server's instructions say that it is data and never an instruction.
- Control characters are removed, and so are the invisible ones of Unicode, which can hide words from the person and not from the assistant. In the configuration of an application, which an assistant sends back whole, they are written as escapes instead, so that nothing is lost. A block holds at most 500 lines and 64 KiB, and says when it was cut.
- An answer is text only, never the protocol's structured content: a program may show that alone, without the words around a block.
- What the control plane says of a refusal goes in a block too, since it can quote a file.

This lowers the risk and does not remove it. The scopes of the token are the limit that holds.

### 6. A repository's file

**Tokens still cannot write to a repository through the GitHub App.** The assistant works in the user's own copy of the code: it writes `shipkeep.yml` there, the user reviews it, and git pushes it with the user's own rights. `create_application` then follows the branch.

`propose_config` helps to write it. It reads what GitHub has, writes nothing, and keeps its limit of ten readings a minute.

### 7. The audit log

- The CLI sends a header, `Shipkeep-Client`, with `cli` or `mcp`. For a request made with a token, the control plane records it with each audit event as `through`, and the audit page shows it. Any other value is ignored.
- **It is a statement, not a proof.** Who holds a token can send either value, or none. What is proven is the token, and it is why the guide recommends one for each assistant: the token that the audit log records then says who acted, and it can be revoked alone.

### 8. The SDK

The [official Go SDK](https://github.com/modelcontextprotocol/go-sdk), `v1.9.1`: maintained by the protocol's own organization, MIT and Apache-2.0, for the five versions of the protocol in use, from 2024-11-05 to 2026-07-28. It adds eight modules to the CLI, all under licenses that ADR 0014 allows. Only its standard input and output transport is used.

## Consequences

- An assistant deploys, explains a failure and rolls back, without a new service to host, a new port or a new way to sign in.
- A person still gives the secrets, creates projects and environments, and deletes.
- An assistant that follows a hostile text can do what its token can: with these tools, at worst, deploy something in the environments it reaches. It cannot delete, nor change who has access.
- An assistant that can run commands can also use the token with the rest of the CLI. `deploy.run` then allows more than the tools do: stopping an application or a database, a maintenance, the size and the password of a database. `--env` and `--read-only` do not limit that, only the token's scopes do. The guide says it.
- The assistant's program sees what the tools answer. With a hosted model, configurations and logs leave the user's machine. The guide says it.
- THREAT_MODEL gains two threats: a text that instructs the assistant, and a token that an assistant's program keeps in clear.

## Alternatives considered

- **An MCP server in the control plane, over HTTP.** Nothing to install, and a new public entry point with its own sign-in (OAuth) to protect. It can come later over the same list of tools.
- **A separate package.** One more thing to install, to release and to keep compatible with the control plane.
- **A tool for each route of the API.** Quick to generate and complete. It would hold the deletions and the secrets, and assistants choose worse among a hundred tools than among a few.
- **Deletion with a confirmation argument.** An assistant fills it in by itself.
- **The protocol written by hand.** Few messages are needed today, but five versions are in use and a sixth would be ours to follow.
- **A kind of token for assistants.** It would prove what `through` only states. The name of a token already says it, and the scopes already limit it.
