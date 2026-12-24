# ADR 0039: One-click deployment from a repository

- Status: Accepted
- Date: 2026-12-23
- Issues: #927
- Refines: ADR 0031 (the first `shipkeep.yml`), ADR 0036 (a new kind of external operation)

## Context

Today, a newcomer who has connected GitHub still has to create a project, then an environment, write a `shipkeep.yml` by hand, declare the server's public address and set up DNS before anything answers. A repository without that file is refused. Other platforms ask for a repository and one confirmation.

**What main has (2026-12-23).**

- The organization's GitHub App can read contents, and write contents and pull requests (ADR 0031). `GithubApi` reads one file at a time and replaces an existing one. It cannot list a repository or create a file.
- A change of `shipkeep.yml` is a durable operation (ADR 0036). It names an application that exists and the blob it replaces.
- A route is written only on the servers that hold a replica, and only when `domains` is set. Every route asks for automatic HTTPS, although the contract and the agent also accept plain HTTP (`TLS_MODE_OFF`).
- Without `run.healthcheck`, a deployment switches traffic without checking that anything listens on `run.port`.
- The public addresses of a server are declared by an administrator, never observed.

**Facts checked.**

- [sslip.io](https://sslip.io) answers `web.203-0-113-7.sslip.io` with `203.0.113.7`, and `web.2001-db8--1.sslip.io` with `2001:db8::1` (2026-12-23).
- It answers with the first address that it can read anywhere in a name (2026-12-23): `web-10-0-0-1.203-0-113-7.sslip.io` is `10.0.0.1`, `web-7f000001.2001-db8--1.sslip.io` has the IPv4 address `127.0.0.1`, and so does `2001-db8-1-2-3-4-5-6`, with `1.2.3.4`. An IPv6 address written with all of its digits is read one way only.
- sslip.io is not in the [Public Suffix List](https://publicsuffix.org/list/) (2026-12-23). For Let's Encrypt, all of its users are therefore one registered domain, and share [50 new certificates every 7 days](https://letsencrypt.org/docs/rate-limits/).
- GitHub returns a repository's whole tree in one call, up to [100,000 entries and 7 MB](https://docs.github.com/en/rest/git/trees), and says when it cut it.

## Decision

One screen: choose a repository, read what Shipkeep found, confirm. Shipkeep then writes `shipkeep.yml` to the repository and deploys that commit.

### 1. Reading the repository

The control plane reads through GitHub's API, with a token for that repository and `contents: read` only, revoked at the end. Nothing is cloned, and nothing of the repository runs.

**Everything read is hostile input.** The bounds, for one reading:

| What                    | Bound                                                                         |
| ----------------------- | ----------------------------------------------------------------------------- |
| Calls to GitHub         | 30, none started after 20 s                                                   |
| The tree                | One recursive call, 8 MiB. Cut or larger: the root directory only             |
| Depth                   | 4 directories below the root                                                  |
| Directories proposed    | 20. Beyond that, the user types the directory                                 |
| Files read              | 20, at most 64 KiB each, from a fixed list of names. A larger one is not read |
| Names taken from a file | 100, at most 128 characters, matching the schema's `envName`                  |
| Readings                | 10 a minute for each organization                                             |

- Symbolic links and submodules are not followed. Hidden directories, `node_modules`, `vendor`, and directories of tests or examples are not proposed.
- The detection is pure domain code: a list of paths and a few texts in, a proposal out.
- The proposal is a typed object. It is written as YAML by the serializer and checked by the schema's validator, as any configuration. No text of the repository is ever pasted into a file, a commit message or a pull request.
- A path or a name that the schema refuses is left out, and the screen says how many were.

**What is recognised.** A directory is an application when it holds one of these, in this order:

1. a `shipkeep.yml`: it is used as it is, and nothing is written;
2. a `Dockerfile`: `build.type: dockerfile`;
3. a manifest of a language that Railpack builds (`package.json`, `requirements.txt`, `pyproject.toml`, `go.mod` and others): `build.type: railpack`. A language is in the list only once it was built and served in the lab with the Railpack version that the agent pins. Nixpacks stays a choice.

One directory is one application, whose file is `<directory>/shipkeep.yml`. With several, the user chooses. A Compose file is mentioned, not used, until Compose applications deploy (M3.8).

**What is taken from the files.**

| Found                                 | Proposed                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `EXPOSE` in the last stage            | `run.port`. Several ports: the user chooses. A variable that the file does not define: asked                          |
| No Dockerfile                         | The language's usual port, and the same value in `env.PORT`, which is what these builders' start commands read        |
| `VOLUME`                              | A volume of the default size. The screen says that each deployment then stops the application for a moment (ADR 0038) |
| `.env.example` and its usual variants | The **names**, each to fill in, take from a managed database of the environment, or leave out                         |

- **What is not recognised is asked, never guessed.** The confirmation stays disabled until each question has an answer.
- **Values of `.env.example` are not shown or copied.** People leave real keys in these files. Shipkeep would copy them to its own answers, and into a file whose history is permanent.
- **A name is a secret unless the user says otherwise.** A secret stays in the control plane. A plain value goes into `shipkeep.yml`, which can be public.
- **`PORT` is written in the file, not injected.** An image that runs two processes can use `PORT` for the inner one. A variable that nobody wrote would break it. The settings form warns when `env.PORT` and `run.port` differ.

### 2. The file, and what is deployed until it is merged

The first `shipkeep.yml` is written as the project's `git_write_mode` says: a pull request by default, or a commit when the user chooses it on the screen.

**The first deployment is of the commit that holds the file.** With a pull request, this is the commit at the head of its branch: the followed branch plus one file. What runs is always a commit with its own configuration, so there is no second copy of the configuration in Shipkeep that the repository does not have.

- **Until the pull request is merged,** a push to the followed branch deploys nothing, because the file is not there. The application's page says so and links to the pull request. Merging it is a push, which deploys like any other.
- **Closed without merging:** what runs keeps running, and the page offers to open it again.
- **A commit on the branch** also comes back as a push. A push whose commit the application already deployed, or is deploying, starts nothing.
- **If the file appeared in the meantime,** GitHub refuses the creation, nothing is overwritten, and the screen shows that file instead.

**Order of the steps (ADR 0036).** A new kind, `repository_config_creation`:

1. **Intent.** One transaction checks permissions, names and quotas. It creates what is missing (project, environment, application and secret values) and records the operation.
2. **Apply.** The file is written on GitHub, outside any transaction. As for a change, an attempt first looks for an earlier one, by its branch or its trailer.
3. **Complete.** One transaction records the commit and the configuration, publishes the events and queues the deployment. When a push already brought that commit, for example because the control plane restarted after the second step, the application may have a deployment of it, finished or not. This step then records that deployment as the operation's own and queues nothing.

When GitHub refuses, the application stays, not deployed. Its page says why, shows the file to copy, and offers to try again. A deployment that cannot be queued, for example because no server has room, says why as any deployment does.

**The project and the environment.** The screen proposes a project named after the repository and an environment `production`, or existing ones. Creating them needs the permissions it needs today (`project.create`, `environment.create`), and the rest needs `deploy.run`. It takes a browser session, like the settings that write to a repository. API tokens are for the ADR of #928.

New environments are protected, so that a push waits for an administrator (SPEC 7). An environment created here has a visible choice, _Deploy each push_, which is on and makes it unprotected. Only an administrator can create it, and the screen says what the choice means. An existing environment keeps its protection.

### 3. An address without touching DNS

**`auto_domain: true`,** a new field of `shipkeep.yml`, `false` by default, gives the application an address on each server that runs it. The proposal contains it, and the user can remove it.

- An application without `domains` has no route today, and some are internal on purpose. The field makes publishing one an explicit line of the file.
- The address itself is not in the file. It depends on the server, and one file can serve several environments, which cannot share an address. The application's page shows it.

**The label.** The application gets a label once: its name, or its name and 6 random characters when another application of the organization has that label, or already claims the hostname it would give. It never changes, so neither does the address while the application stays on its server.

**An automatic address is a claim like any other.** It is recorded in the same table as `domains`, under the same unique constraint, so a hostname belongs to one application whichever came first:

- `domains` cannot claim the automatic address of another application (`domain_taken`).
- An automatic address never takes a hostname that another application claims. This can happen after the label is given, when the server's domain changes or the application moves to another server. The application is then deployed without that address, and its page says that the name is taken and how to free it.
- It is freed like a domain that a configuration drops: once no release that is placed serves it.

In a test address, no label and no IPv6 address may be read as another address: visitors would reach another machine, in plain HTTP. The IPv6 address is written with all of its digits. A label that could be read as an address loses its hyphens and gets `app` at its end.

**Two kinds of address:**

|                    | The server has a domain for applications   | It has none                                       |
| ------------------ | ------------------------------------------ | ------------------------------------------------- |
| Address            | `https://web.apps.example.com`             | `http://web.203-0-113-7.sslip.io`                 |
| What the user does | One DNS record, once: `*.apps.example.com` | Nothing                                           |
| Encryption         | HTTPS, one certificate for each name       | **None**, and the page says so beside the address |
| Meant for          | Anything                                   | A first look                                      |
| With `domains` set | Added to them                              | Not used                                          |

**A domain for applications belongs to a server.** A route exists only on the servers that run the application, and a wildcard record points at fixed addresses. A domain shared by several servers would send visitors to servers that do not know the application. Once every server routes to every application (M4.4), an organization can have one domain.

- It is set by an administrator (`node.manage`), beside the public addresses, and audited. Two servers of an organization cannot have the same one.
- It cannot be the control plane's name or a parent of it: a label could then be the control plane's own name.
- The form shows the exact DNS record to create, and checks it live with a random name under the domain. Saving a domain whose record does not match asks for a confirmation, because a proxy in front of the server can explain it.
- Applications already deployed get their new address at their next deployment.

**Certificates** are HTTP-01, one for each name, as for any domain. The limit is the user's own: 50 new names a week. A certificate makes its name public, in the certificate transparency logs, and the form says so. One wildcard certificate would avoid both, and needs DNS-01, which comes later (M3.6b).

**sslip.io is a third party,** used without an account and only for the test address. Its operator could learn which names are looked up, or answer with another address, and nothing in plain HTTP would show it. It also exposes the server's address to whoever may read the application, which its visitors know anyway. This is why the address is dropped as soon as the application has a real one, and why it is not offered over HTTPS.

**One TLS mode for each route.** The agent gives a route one mode for all of its hosts. The rules above never mix them: a route has HTTPS names, or the one test address. The hosts and the mode are recorded with each replica's allocation, so that a deployment that fails puts back exactly what was there.

**The server's public address.** Both kinds need one, and it is still declared, not observed. The screen suggests one, and an administrator confirms it: the address the agent's connection comes from or, on the control plane's own machine, what the control plane's name resolves to. Only a globally routable address is suggested. Without one, the application is deployed without an address, and the page says what is missing.

### 4. A wrong port says so

- **A route needs something to listen.** An application with a route and no `run.healthcheck` now gets a TCP check of `run.port`, with the existing `HealthCheck` action. A deployment that nothing answers fails, and the previous release keeps serving. Until now it switched, and visitors got an error.
- **`path` becomes optional in `run.healthcheck`.** With it, the check is the HTTP one of today. Without it, it is the TCP check, and `interval`, `timeout`, `start_period` and both thresholds apply to it with the same limits. An application that needs more than two minutes to open its port, and has no page to ask for, declares `start_period` alone. An empty `healthcheck` is refused, since it would say nothing.
- **The failure names both ports.** When the connection is refused, the agent tries a short fixed list of usual ports (80, 3000, 5000, 8000, 8080 and a few others) on the same container, over the same private address. Its answer comes from the closed list of texts, one for each port: "nothing answers on the port the health check reaches; port 8080 does". The deployment then shows it beside `run.port`.
- When no usual port answers either, the reason stays the one of today, which says to listen on `0.0.0.0`.

**No new agent action, and no change to the protobuf contract.** The schema of `shipkeep.yml` gains one field, `auto_domain`, and stops requiring `run.healthcheck.path`. Every file that is valid today stays valid and means the same.

### 5. Order of the work

1. The detection, with hostile repositories as tests.
2. GitHub: the bounded tree and the creation of a file.
3. Servers: the domain for applications, the suggested address, the DNS check.
4. `auto_domain`: schema, both validators, labels, routes.
5. The TCP check, its settings without a `path`, and the port that answers.
6. The operation: project, environment, application, file, deployment.
7. The screen, validated by the maintainer on desktop and on a phone.
8. The documentation, and the acceptance on a fresh installation: a Dockerfile, a Node.js and a Python application.

## Consequences

- From a connected GitHub, a repository goes to a running application with one confirmation, and its configuration is in the repository from the first deployment.
- With one DNS record a server, every application has HTTPS from its first deployment.
- An application with `domains` whose port never opens now fails its deployment instead of answering with errors. The release notes say it.
- An application that moves to another server changes its automatic address. A deployment keeps it on its server while there is room (SPEC 6), and the page recommends a real domain for anything lasting.
- Applications under one domain can set cookies for each other, as under any shared parent. The documentation says to keep applications that do not trust each other on domains of their own. The control plane's session cookie has the `__Host-` prefix, which no other name can set.
- THREAT_MODEL gains three threats: a hostile repository read by the detection, a test address without encryption, and a server's domain for applications.

## Alternatives considered

- **Deploying the proposal from the database until the merge.** Pushes would deploy at once, but the configuration would live in two places, one of them hidden, against the second property of the project.
- **Waiting for the merge.** Simple and safe, but the newcomer leaves Shipkeep before anything answers.
- **Committing to the branch by default.** One step less, and it writes to somebody's main branch without review. It stays a choice.
- **HTTPS on sslip.io.** Its users share one limit of certificates, so it would work on some days only.
- **A wildcard DNS service of the project's own.** It would be a service to run for every installation, and the same shared limit until it is in the Public Suffix List.
- **Writing the automatic address in `domains`.** The file would hold the address of a server, and two environments could not use it.
- **Cloning the repository on a server and running a builder's own detection.** More languages recognised, but code nobody has reviewed would be parsed on a server before anyone confirmed, and it needs a new agent action.
- **Injecting `PORT` in every container.** Shorter files, and a variable that nobody wrote can break images that work today.
- **Copying the values of `.env.example`.** Less to type, and a real key left there would reach a file that is public for ever.
