---
title: Introduction
description: Shipkeep deploys applications on servers you own, without leaving the root key in a web panel.
---

Shipkeep is a self-hosted platform that deploys applications to servers you own. You describe each application in a `shipkeep.yml` file, and Shipkeep places it on your servers, routes its domain over HTTPS, and keeps a history of its releases to roll back to.

:::caution[A prerelease]
Shipkeep is in beta. Its prereleases, on the [releases page](https://github.com/shipkeepdev/shipkeep/releases), install on a fresh Ubuntu 24.04 server. A beta can still have a bug that loses data, so keep backups. It deploys container images, and GitHub repositories built with a Dockerfile, Railpack or Nixpacks. It runs on real servers at three hosting providers: a control plane, a server for applications attached to it over the internet, and a single machine installed from scratch. To try a prerelease and say what you found, see [Test a prerelease](/start/test-a-prerelease/). The [README](https://github.com/shipkeepdev/shipkeep#what-works-today) lists what works today, and [Install](/start/install/#what-has-been-tested) says what was tested.
:::

## How it works

A Shipkeep installation has two kinds of machines:

- **The control plane** holds the web UI, the API, the database and the registry that built images are pushed to. You install it once, with Docker Compose.
- **Servers** run your applications. Each one runs the Shipkeep agent, which connects out to the control plane over mutual TLS. The control plane never holds an SSH key to your servers.

One machine can be both, for a small installation.

The agent runs a closed list of typed actions, such as building or pulling an image, starting a container or setting a route. It talks to Docker, Caddy and BuildKit through their APIs and never runs a shell command. If the control plane goes down, your applications and their routes keep working from the agent's own state.

## What you do with it

1. [Install](/start/install/) the control plane, then [add a server](/start/install/#add-a-server) that you have, or [create one at Hetzner](/guides/create-a-server/) from the page.
2. Describe an application in `shipkeep.yml`. This one runs an image:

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

   Or choose a GitHub repository: Shipkeep proposes the file, with `build.type: dockerfile` or `railpack`, and builds the image from the repository.

3. [Deploy it](/start/first-deployment/) from the web UI or with the `shipkeep` CLI, or [from GitHub](/guides/deploy-from-github/) on every push, then follow each step until it is live.

Every change is recorded in the audit log. Anything destructive, such as deleting an application, asks you to confirm it by name.

## Where to go next

- [Install](/start/install/) the control plane, on one machine or on several.
- Create a server [at Hetzner](/guides/create-a-server/), without a terminal, or [at Enzonic or is\*hosting](/guides/create-a-server-at-a-partner/).
- [First deployment](/start/first-deployment/), from the web UI or the CLI.
- [Deploy from GitHub](/guides/deploy-from-github/): build from a repository and deploy on every push.
- [Use an AI assistant](/guides/use-an-ai-assistant/): it deploys, explains a failure and rolls back.
- [Databases](/guides/databases/): create one, connect an application to it, and [back it up](/guides/back-up-and-restore/).
- [Change an application](/guides/change-an-application/), and [watch it](/guides/watch-an-application/): logs, metrics and a terminal.
- [Keep files](/guides/application-volumes/) of an application, and move it to another server.
- [People and roles](/guides/people-and-roles/): who may do what, and the audit log.
- [Concepts](/concepts/overview/): organizations, projects, environments, servers, releases and deployments.
