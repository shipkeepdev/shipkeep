<p align="center">
  <a href="https://shipkeep.dev"><img src="docs/assets/readme-banner.jpg" alt="Shipkeep: your servers, your keys. The open source PaaS that deploys to your machines, without a root key in a panel." width="100%"></a>
</p>

<p align="center">
  <a href="https://demo.shipkeep.dev"><img alt="Open live demo" src="https://img.shields.io/badge/Open_live_demo-E0282E?style=for-the-badge"></a>
  <a href="https://github.com/shipkeepdev/shipkeep"><img alt="Star on GitHub" src="https://img.shields.io/badge/%E2%98%85_Star_on_GitHub-24292F?style=for-the-badge"></a>
</p>

<p align="center">
  <a href="https://shipkeep.dev"><strong>Website</strong></a> ·
  <a href="https://docs.shipkeep.dev"><strong>Documentation</strong></a> ·
  <a href="docs/PRODUCT.md"><strong>Product brief</strong></a> ·
  <a href="docs/ARCHITECTURE.md"><strong>Architecture</strong></a> ·
  <a href="docs/PLAN.md"><strong>Roadmap</strong></a> ·
  <a href="CONTRIBUTING.md"><strong>Contributing</strong></a> ·
  <a href="https://github.com/shipkeepdev/shipkeep/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22+no%3Aassignee+comments%3A0"><strong>Good first issues</strong></a> ·
  <a href="https://github.com/shipkeepdev/shipkeep/discussions"><strong>Discussions</strong></a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-E0282E"></a>
  <img alt="Status: in development" src="https://img.shields.io/badge/status-in%20development-F5A524">
  <a href="https://github.com/shipkeepdev/shipkeep/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/shipkeepdev/shipkeep/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Written in TypeScript and Go" src="https://img.shields.io/badge/built%20with-TypeScript%20%2B%20Go-2A2A2E">
  <a href="https://github.com/sponsors/samuelmbabhazi"><img alt="Sponsor" src="https://img.shields.io/badge/sponsor-%E2%99%A5-E0282E?logo=githubsponsors&logoColor=white"></a>
</p>

<p align="center">
  <sub>Infrastructure sponsored by</sub><br>
  <a href="https://ishosting.com/en/vps">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sponsors/ishosting-on-dark.svg">
      <img alt="is*hosting" src="docs/assets/sponsors/ishosting-on-light.svg" height="24" align="middle">
    </picture>
  </a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://enzonic.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sponsors/enzonic-on-dark.svg">
      <img alt="Enzonic" src="docs/assets/sponsors/enzonic-on-light.svg" height="36" align="middle">
    </picture>
  </a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://hostman.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sponsors/hostman-on-dark.svg">
      <img alt="Hostman" src="docs/assets/sponsors/hostman-on-light.svg" height="26" align="middle">
    </picture>
  </a>
</p>

<p align="center">
  <sub>Supported by</sub>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://neon.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sponsors/neon-on-dark.svg">
      <img alt="Neon" src="docs/assets/sponsors/neon-on-light.svg" height="18" align="middle">
    </picture>
  </a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://thelemail.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sponsors/thelemail-on-dark.svg">
      <img alt="Thelemail" src="docs/assets/sponsors/thelemail-on-light.svg" height="15" align="middle">
    </picture>
  </a>
</p>

# Shipkeep

**Your own cloud on your own servers, without leaving the root key in a web panel.**

Shipkeep is a self-hosted platform to deploy applications, databases and services on servers you own: git push to deploy, automatic HTTPS, managed databases with encrypted backups, logs and metrics, without Kubernetes. Failover, preview environments and alerts are planned.

https://github.com/user-attachments/assets/af5009a6-ff20-4fd9-a226-5a3cb39449a0

<p align="center">
  <sub>From an empty server to a live application over HTTPS: 5 min 37 s. Everything is real, filmed in a few takes that the clock adds up. Only the waits are sped up, and GitHub and the DNS record were set up beforehand.</sub>
</p>

> [!NOTE]
> **Shipkeep is in beta.** Its latest prerelease, the fifteenth beta, [`v0.1.0-beta.15`](https://github.com/shipkeepdev/shipkeep/releases/tag/v0.1.0-beta.15), installs on a fresh Ubuntu 24.04 server. A beta can still have a bug that loses data, so keep backups. It deploys images, and GitHub repositories built with a Dockerfile, Railpack or Nixpacks, beside managed databases with encrypted backups. Besides our test lab and continuous integration, it now runs on real servers at three hosting providers: a control plane, a server for applications attached to it over the internet, and a single machine installed from scratch, with upgrades from the web interface. [What works today](#what-works-today) says where it stands, and the [installation procedure](docs/INSTALL.md) says what was tested. It is built in the open under [Apache-2.0](LICENSE), and [contributions are welcome](CONTRIBUTING.md).

## Why Shipkeep

|                         |                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Secure by design**    | No SSH root key on the control plane, and no shell command built from strings. An agent on each server calls out over mTLS and runs a closed list of typed actions. |
| **Config in your repo** | Each application is described by a versioned `shipkeep.yml`. The UI writes to that file instead of hiding state.                                                    |
| **Real multi-node**     | Placement on several servers and a private WireGuard network between them, without Kubernetes. Health-based failover and replicated routing are planned.            |
| **Safe by default**     | Snapshots before upgrades, resumable operations, and explicit confirmation for anything destructive.                                                                |

<p align="center">
  <img src="docs/assets/demo.webp" alt="Shipkeep's web UI: the applications list, then a first deployment of an nginx application followed step by step until it is live, then the servers page with two ready servers and the metrics of one." width="100%">
  <br>
  <sub>From the first deployment to live server metrics. The wait plays at 10× speed.</sub>
</p>

<details>
<summary>How we recorded this deployment</summary>

A first deployment in the web UI, recorded on 17 December 2026 from <code>main</code> (7e4016a), before <code>v0.1.0-beta.4</code>, on a test lab of two Ubuntu 24.04 containers: one runs the control plane, installed from v0.1.0-beta.2 and upgraded to <code>main</code>, the other is the server, enrolled with the command the Servers page shows. Everything shown is real: both machines with their agents (the control plane machine runs one of its own), a real image started, and the server's CPU, memory, disk and network as its agent measured them. The wait during the deployment plays 10 times faster.

</details>

## How it works

```mermaid
flowchart LR
  you["You: web UI, CLI, git push"] --> cp["Control plane"]
  a1["Agent, server A"] -- "outbound mTLS" --> cp
  a2["Agent, server B"] -- "outbound mTLS" --> cp
  a1 --> w1["Docker and Caddy"]
  a2 --> w2["Docker and Caddy"]
```

To add a server, run one command on it. The command holds no secret: the terminal shows a code, and you type it on the page. Or order the server from the page, at Hetzner, or with a guide at Enzonic or is\*hosting.

Agents connect out to the control plane, so it never needs a key to your servers. Running applications and routing keep working if the control plane goes down.

Describe an application in a file:

```yaml
# shipkeep.yml
version: 1
name: storefront
build:
  type: image
  image: nginx:1.27
run:
  port: 80
```

Then deploy it with the CLI. The API token is read from a prompt or a pipe, never from a flag:

```bash
shipkeep login --url https://shipkeep.example.com
shipkeep deploy --org <id> --project <id> --env <id>
shipkeep status --org <id> --project <id> --env <id>
```

## What works today

| Area                                                                                                                                                         | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Accounts, two-factor authentication, API tokens, roles, audit log                                                                                            | Built, tested against a real database and browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Web UI: organizations, members, servers, applications, deployments with their live build output, logs, metrics, secrets, audit                               | Built, tested in a real browser, except following a deployment to its end                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| CLI: `login`, `init`, `deploy`, `rollback`, `status`, `logs`, `secrets`, `db`, `backup`, `volume`, `server remove`                                           | Built, tested against the real API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| An AI assistant, such as Claude Code or Cursor, deploys, explains a failure and rolls back, through `shipkeep mcp`                                           | New in `v0.1.0-beta.8`. Tested against the real API ([guide](apps/docs/src/content/docs/guides/use-an-ai-assistant.md)), and on a real server by a script that speaks the protocol as an assistant does. **Not yet by an assistant there**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Deploy from GitHub: connect a repository, deploy on every push, send a `shipkeep.yml` change back as a commit or a pull request                              | New in `v0.1.0-alpha.8`, tested with a real database and browser against a stand-in for GitHub. Since `v0.1.0-beta.4`, GitHub's current tokens are accepted and a deployment's state shows on its commit. With `v0.1.0-beta.5`, a public repository on github.com built and deployed on a real server, then again on a push, with its state on the commit. A private one too, with the organization's own GitHub App. New in `v0.1.0-beta.8`: Shipkeep reads the repository, asks for what is missing, writes its `shipkeep.yml` and deploys, from one screen, tested in a browser against a stand-in. With `v0.1.0-beta.12`, an outside tester did it with a github.com repository, on a real server. New in `v0.1.0-beta.12`: several GitHub accounts in one organization, tested the same way. **Not yet with two real accounts** |
| Builds: a Dockerfile, Railpack or Nixpacks, in a rootless BuildKit on the application's server, pushed to the installation's registry                        | New in `v0.1.0-alpha.8`. Node, Python, Go and PHP samples build against a real BuildKit in CI, and a Dockerfile that reaches for the host is refused. With `v0.1.0-beta.5`, Dockerfiles of github.com repositories on a real server. With `v0.1.0-beta.12`, Railpack too. **Nixpacks not yet on a real server**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Agent, deployment pipeline, rollback, routing through Caddy                                                                                                  | Run end to end in containers on one machine: deployments, a rollback and a restart of the server's container succeed. Since `v0.1.0-beta.5`, on real servers too, with public certificates and a failure injected at each step before the switch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Logs, metrics and container exec                                                                                                                             | Built. Logs and metrics run on real servers. **A terminal in a container not yet there**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Instance backup and restore, to a file or to S3, encrypted                                                                                                   | Run with the published `v0.1.0-alpha.5` in the test lab. Since `v0.1.0-alpha.8`, an archive is restored only under the name it was created with                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Installation: the control plane on its own machine or with the applications, servers with one command                                                        | Run with the published prerelease in the test lab, see the [installation procedure](docs/INSTALL.md). On real servers at three hosting providers, with public certificates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Adding a server: a command that holds no secret and a code to type, or a server ordered from the page at Hetzner, and with a guide at Enzonic or is\*hosting | New in `v0.1.0-beta.13`; since `v0.1.0-beta.14`, a catalogue of the servers with their prices. Tested in a browser, and the installer against a stand-in for the control plane ([guide](docs/INSTALL.md#add-a-server)). A real server was added with the code on 28 December 2026, ready in about three minutes. **Not yet with a real order at Hetzner**                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Agent upgrades from the web UI, from signed releases                                                                                                         | Built and tested in CI. In the test lab, three agents upgraded from the published `v0.1.0-beta.2` to `v0.1.0-beta.3` while their application kept answering. Since `v0.1.0-beta.4`, on real servers too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Compose applications                                                                                                                                         | Validator built, not connected yet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Private network between servers: a WireGuard mesh per organization, routed container networks, internal DNS                                                  | New in `v0.1.0-beta.3`, run between two real servers of two hosting providers since `v0.1.0-beta.9`: an application on one read its database on the other                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A control plane for other people: quotas, account and organization deletion and export, terms and DPA, operator commands                                     | New in `v0.1.0-beta.3`, tested against a real database. Each part is off until set ([operations](docs/OPERATIONS.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Databases: PostgreSQL, MySQL, MariaDB, Redis and MongoDB. Volumes of applications. Encrypted backups to S3, restores and their tests                         | New in `v0.1.0-beta.4`. Tested with the real engines, Docker, an S3 storage and a browser ([guide](apps/docs/src/content/docs/guides/databases.md)). With `v0.1.0-beta.6`, on a real server with a real bucket: every engine and a volume backed up and restored, on schedules that rotate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Control plane upgrade: one command, or a button on the page of its server; the release of before comes back by itself when the new one fails its check       | New in `v0.1.0-beta.4`. Run in CI on real containers from the published `v0.1.0-beta.3`, in both forms, through failures and a power cut. On a real server, each release from `v0.1.0-beta.3` to `v0.1.0-beta.15`, by hand or from the web interface                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Failover, previews, alerts                                                                                                                                   | Planned, see the [roadmap](docs/PLAN.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Continuous integration runs on every pull request: lint, unit, integration and browser tests, plus security scanners.

## Help wanted

Shipkeep is young, and a few people make a real difference now. What helps most:

- **Install it on a fresh server, and tell us what breaks.** Real servers on real providers are what the project has seen least. Follow the [installation procedure](docs/INSTALL.md), then [open a bug](https://github.com/shipkeepdev/shipkeep/issues/new?template=bug.yml) with what you ran and what you saw.
- **Start with a small issue.** Issues labelled [`good first issue`](https://github.com/shipkeepdev/shipkeep/labels/good%20first%20issue) are self-contained and say where to look.
- **Take on a larger piece.** The agent is written in Go, the control plane in TypeScript with NestJS, the web UI in Angular. Open work includes [GitLab, Gitea and Bitbucket](https://github.com/shipkeepdev/shipkeep/issues/841), [a terminal in a database's container](https://github.com/shipkeepdev/shipkeep/issues/853) and [labels on servers](https://github.com/shipkeepdev/shipkeep/issues/856). Issues labelled [`help wanted`](https://github.com/shipkeepdev/shipkeep/labels/help%20wanted) are the pieces where help is most needed. Comment on the issue first, so that we agree on the approach before you write code.
- **Challenge the security model.** Read the [threat model](docs/THREAT_MODEL.md) and tell us where it is wrong. Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) explains.
- **Ask, suggest and discuss** in [Discussions](https://github.com/shipkeepdev/shipkeep/discussions): ideas, questions and use cases are welcome.
- **Write to us** at [support@shipkeep.dev](mailto:support@shipkeep.dev) for help, or [contact@shipkeep.dev](mailto:contact@shipkeep.dev) for anything else.

## Contributors

Small changes make a difference on a real server and on a first checkout. Thank you to everyone whose work is in Shipkeep, in order of arrival:

<!-- contributors:start, written by tools/docs/readme-contributors.mjs -->
<p>
  <a href="https://github.com/iyuzhang"><img src="https://avatars.githubusercontent.com/u/17938626?s=112" width="56" height="56" alt="iyuzhang" title="iyuzhang"></a>
  <a href="https://github.com/shravansumanthanan"><img src="https://avatars.githubusercontent.com/u/142528134?s=112" width="56" height="56" alt="shravansumanthanan" title="shravansumanthanan"></a>
  <a href="https://github.com/ningsiyuan1024"><img src="https://avatars.githubusercontent.com/u/255516746?s=112" width="56" height="56" alt="ningsiyuan1024" title="ningsiyuan1024"></a>
  <a href="https://github.com/afifm561"><img src="https://avatars.githubusercontent.com/u/160358296?s=112" width="56" height="56" alt="afifm561" title="afifm561"></a>
  <a href="https://github.com/Innocent-Akim"><img src="https://avatars.githubusercontent.com/u/51681130?s=112" width="56" height="56" alt="Innocent-Akim" title="Innocent-Akim"></a>
  <a href="https://github.com/flaviomartil"><img src="https://avatars.githubusercontent.com/u/60192455?s=112" width="56" height="56" alt="flaviomartil" title="flaviomartil"></a>
  <a href="https://github.com/pkray2012"><img src="https://avatars.githubusercontent.com/u/262010918?s=112" width="56" height="56" alt="pkray2012" title="pkray2012"></a>
  <a href="https://github.com/ShehrozSamar"><img src="https://avatars.githubusercontent.com/u/157927605?s=112" width="56" height="56" alt="ShehrozSamar" title="ShehrozSamar"></a>
  <a href="https://github.com/imanhaikal"><img src="https://avatars.githubusercontent.com/u/74957143?s=112" width="56" height="56" alt="imanhaikal" title="imanhaikal"></a>
  <a href="https://github.com/Ibeuk"><img src="https://avatars.githubusercontent.com/u/210017932?s=112" width="56" height="56" alt="Ibeuk" title="Ibeuk"></a>
  <a href="https://github.com/j-w-i"><img src="https://avatars.githubusercontent.com/u/64947174?s=112" width="56" height="56" alt="j-w-i" title="j-w-i"></a>
  <a href="https://github.com/cxi09l"><img src="https://avatars.githubusercontent.com/u/169540007?s=112" width="56" height="56" alt="cxi09l" title="cxi09l"></a>
  <a href="https://github.com/Memedunth"><img src="https://avatars.githubusercontent.com/u/163700077?s=112" width="56" height="56" alt="Memedunth" title="Memedunth"></a>
  <a href="https://github.com/anshikamishra28"><img src="https://avatars.githubusercontent.com/u/226091828?s=112" width="56" height="56" alt="anshikamishra28" title="anshikamishra28"></a>
  <a href="https://github.com/anmolverma1309"><img src="https://avatars.githubusercontent.com/u/186503192?s=112" width="56" height="56" alt="anmolverma1309" title="anmolverma1309"></a>
  <a href="https://github.com/Nitjsefnie"><img src="https://avatars.githubusercontent.com/u/75166987?s=112" width="56" height="56" alt="Nitjsefnie" title="Nitjsefnie"></a>
  <a href="https://github.com/knightrider-GH"><img src="https://avatars.githubusercontent.com/u/181629571?s=112" width="56" height="56" alt="knightrider-GH" title="knightrider-GH"></a>
  <a href="https://github.com/Rishabh4453"><img src="https://avatars.githubusercontent.com/u/228556593?s=112" width="56" height="56" alt="Rishabh4453" title="Rishabh4453"></a>
  <a href="https://github.com/simran611"><img src="https://avatars.githubusercontent.com/u/254257538?s=112" width="56" height="56" alt="simran611" title="simran611"></a>
  <a href="https://github.com/nikhiljangid120"><img src="https://avatars.githubusercontent.com/u/161968345?s=112" width="56" height="56" alt="nikhiljangid120" title="nikhiljangid120"></a>
  <a href="https://github.com/SaltGardenia"><img src="https://avatars.githubusercontent.com/u/177207606?s=112" width="56" height="56" alt="SaltGardenia" title="SaltGardenia"></a>
  <a href="https://github.com/mxdn-xujie"><img src="https://avatars.githubusercontent.com/u/187758950?s=112" width="56" height="56" alt="mxdn-xujie" title="mxdn-xujie"></a>
</p>
<!-- contributors:end -->

[Meet the contributors](https://github.com/shipkeepdev/shipkeep/graphs/contributors) · [Find an unclaimed first issue](https://github.com/shipkeepdev/shipkeep/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22+no%3Aassignee+comments%3A0) · [Read the contribution guide](CONTRIBUTING.md)

## Run Shipkeep locally

You need:

- [Node.js 22](https://nodejs.org/), version 22.22.3 or newer (`.nvmrc`), and pnpm 11. Corepack, included with Node.js, installs the right pnpm version.
- [Docker](https://docs.docker.com/get-docker/) with Compose v2, for PostgreSQL and the other local services.

Then follow these steps:

1. **Get the code.**

   ```bash
   git clone https://github.com/shipkeepdev/shipkeep.git
   cd shipkeep
   ```

2. **Install the dependencies.**

   ```bash
   corepack enable
   pnpm install
   ```

3. **Create your configuration file.** It is required, and the values in it work as they are for local development.

   ```bash
   cp .env.example .env
   ```

4. **Start Shipkeep,** and leave this terminal open. The first run downloads the Docker images and takes a few minutes.

   ```bash
   pnpm dev
   ```

   This starts the local services in Docker, applies the database migrations, then starts the API, the web UI with hot reload and a local mail server.

5. **Create your account.** Open <http://localhost:4200/auth/register> and sign up. The verification email appears in the terminal running `pnpm dev`; nothing is really sent. Open its link, paste the code and enter your password.

6. **Create your first organization** when the web UI asks for one. You can then add projects, applications and servers.

To stop, press `Ctrl+C`, then run `pnpm dev:infra:down`. Your data is kept. `pnpm dev:infra:reset` also deletes it.

| Service     | Address                               |
| ----------- | ------------------------------------- |
| Web UI      | <http://localhost:4200>               |
| API health  | <http://localhost:3000/api/v1/health> |
| API docs    | <http://localhost:3000/api/v1/docs>   |
| Agent (TLS) | port 7443                             |

If something goes wrong:

- **`The datasource.url property is required`:** the `.env` file is missing (step 3).
- **`decryption failed` at startup:** `deploy/dev/secrets/kek` no longer matches the database. Resetting the local services fixes it, but deletes all your local data: the Docker volumes with the database, logs, metrics and registry images. Only reset a local development environment whose data you can lose.
  - **To keep your local data,** stop before the reset if the local database holds anything you still need. Press `Ctrl+C`, then run `pnpm dev:infra:down`, which stops the services and keeps the volumes. If you still have the key file that matched the database, put it back at `deploy/dev/secrets/kek` and run `pnpm dev` again.
  - **If you can lose your local data,** run `pnpm dev:infra:reset`, then `pnpm dev`.
- **`Service Unavailable` when signing up, or no email in the terminal:** check that `.env` has the `SMTP_*` lines from `.env.example`, then restart `pnpm dev`.
- **A Docker service port is already taken:** set the matching `SHIPKEEP_DEV_*_PORT` in `.env`. For PostgreSQL, also change the port in both database URLs.
- **Port 3000 or 4200 is already taken:** stop the program using it. The web UI and its proxy to the API expect these two ports.
- **Port 1465 is already taken:** change `SMTP_PORT` in `.env`.
- **`Cannot connect to the Docker daemon`:** start Docker, then run `pnpm dev` again.

To send real emails instead, change the `SMTP_*` lines in `.env`. To connect an agent, see [Run an agent](CONTRIBUTING.md#run-an-agent).

## Contribute

1. **Pick an issue.** The [`good first issue`](https://github.com/shipkeepdev/shipkeep/labels/good%20first%20issue) label is the best place to start. Comment on the issue to say you are working on it.
2. **Fork the repository** on GitHub, then clone your fork and add this repository as `upstream`:

   ```bash
   git clone https://github.com/<your-username>/shipkeep.git
   cd shipkeep
   git remote add upstream https://github.com/shipkeepdev/shipkeep.git
   ```

3. **Set up the project.** Run `corepack enable` and `pnpm install`, then [install gitleaks](https://github.com/gitleaks/gitleaks#installing), which the commit hook needs. To run the application, also follow steps 3 to 6 above. Unit tests don't need Docker.
4. **Create a branch** from the latest `main`:

   ```bash
   git fetch upstream
   git switch -c fix/123-short-name upstream/main
   ```

5. **Make your change** and add tests. Read the [rules every change must respect](CONTRIBUTING.md#rules-that-every-change-must-respect) first.
6. **Run the checks:**

   ```bash
   pnpm lint
   pnpm test
   ```

   If you changed Go code, also run `go test ./agent/... ./cli/... ./lib/...` and `golangci-lint run ./agent/... ./cli/... ./lib/...`.

7. **Commit with a sign-off.** The `-s` flag is required, and the message follows [Conventional Commits](https://www.conventionalcommits.org/):

   ```bash
   git commit -s -m "fix(web): describe your change"
   ```

8. **Push and open a pull request** against `main`. Fill in the template and add `Closes #123`.

   ```bash
   git push -u origin fix/123-short-name
   ```

9. **Wait for the checks and a review.** Once both pass, a maintainer squash-merges your pull request.

[CONTRIBUTING.md](CONTRIBUTING.md) has the full rules, all the commands and the test setup.

## Documentation

The user documentation is at [docs.shipkeep.dev](https://docs.shipkeep.dev): installation, a first deployment, deploying from GitHub, the concepts, and the `shipkeep.yml` and CLI references. It is built from [`apps/docs`](apps/docs) and from `docs/INSTALL.md`. The documents below are the project's own.

- [Product brief](docs/PRODUCT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Technical specification](docs/SPEC.md)
- [Threat model](docs/THREAT_MODEL.md)
- [Implementation plan](docs/PLAN.md)
- [Installation procedure](docs/INSTALL.md), and what has been tested so far
- [Architecture decision records](docs/adr/)
- [Contributing guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md)
- [Route and role matrix](docs/generated/route-role-matrix.md) (generated)
- [Rules for AI coding assistants](CLAUDE.md)
- [Maintaining the repository](docs/MAINTAINING.md)

## Authorization

Every API route and the permission it requires are listed in the
[route and role matrix](docs/generated/route-role-matrix.md), together with the
allow/deny decision for each role (owner, admin, member, and the project- and
environment-scoped roles) on tenant routes; role cells are blank for non-tenant
routes such as anonymous and account routes. The matrix is generated from the
registered routes and the domain policy by `apps/api/src/route-role-matrix.spec.ts`,
so it always reflects what the code enforces rather than a hand-maintained copy. Its
decisions describe the spec's protected-environment fixture (environment routes are
evaluated with `protected: true`), not every resource configuration: for example, a
developer denial for `secret.write` there does not apply to unprotected environments.
To refresh it after changing routes or policy, run `pnpm nx test api -- -u`, then
review the diff before committing.
