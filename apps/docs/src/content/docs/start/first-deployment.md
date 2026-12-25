---
title: First deployment
description: Create a project and an environment, deploy a container image, give it a domain, and roll it back, from the web UI or the CLI.
---

This page deploys a public container image, `nginx:1.27`, and gives it a domain with HTTPS. To build an application from a GitHub repository and deploy it on every push, go to [Deploy from GitHub](/guides/deploy-from-github/) instead: one page creates the project, the environment and the application.

## Before you start

- The control plane is [installed](/start/install/), and you can sign in.
- **Servers** lists at least one server as `ready`. On [one machine for everything](/start/install/#one-machine-for-everything), the machine of the control plane is that server already. Otherwise, [add one](/start/install/#add-a-server) that you have, or [create one](/guides/create-a-server/) at Hetzner.

Public images, from Docker Hub or another public registry, need no setting. For a private registry, add its credentials under **Organization**, **Registries** first.

## 1. Create a project and an environment

Applications live in an environment, inside a project. Only a deployment from GitHub creates them for you.

1. Open **Projects**, then **New project**. Give it a **Name** and an **Identifier**, such as `storefront`, then **Create project**.
2. On the project's page, open **New environment**. Name it, for example `production`.
   - Tick **Protected: only administrators deploy and set secrets** for an environment where only administrators should deploy.
   - Then **Create environment**.

## 2. Create the application

1. Open **Applications**, then **New application**. Choose the environment in the list at the top, then **From a shipkeep.yml** and **Paste the file**.
2. The form opens alone, with a `shipkeep.yml` to start from:

   ```yaml
   version: 1
   name: my-app
   build:
     type: image
     image: nginx:1.27
   run:
     port: 80
     healthcheck:
       path: /
   # domains: [app.example.com]
   # secrets: [DATABASE_URL]
   ```

   - `name` is the application's name in its environment: 3 to 40 lowercase letters, digits and dashes.
   - `run.port` is the port the container listens on.
   - `run.healthcheck.path` is checked on each replica before traffic switches to it.

3. Select **Create and deploy**. The file is checked first, and the reasons appear under **The configuration is invalid** if it is not valid.

## 3. Deploy it

Creating the application deploys it at once, and that deployment's page opens. Each step shows as it happens, and **Cancel deployment** stops it. To deploy again later, select **Application** on that page, then **Deploy** on the application's page. Its **Deployments** tab lists every deployment, and **Details** opens one's timeline, with the action each server ran:

1. **Queued**: the image tag is resolved to a digest.
2. **Placement**: the replicas are placed on servers with room for them.
3. **Starting**: each server pulls the image and starts the containers.
4. **Health check**: each replica answers on `run.healthcheck.path`. Without that path, its `run.port` must open. An application with neither a health check nor a domain waits for nothing.
5. **Switchover**: the routes switch to the new replicas. Then **Draining** stops the previous ones, if any.

A `release` command in the file adds a **Release command** step, which runs it once before the replicas start.

The status turns **live** once it succeeded. If a step fails, the deployment says why, and the release before it keeps serving. When nothing answers on `run.port` but the application listens on another usual port, such as 3000 or 8080, the deployment names it.

## 4. Give it a domain

For an address without a DNS record for each application, set the server's **Domain for applications** once, and add `auto_domain: true` to the file: [Its address](/guides/deploy-from-github/#its-address) says how. For a name of its own:

1. On a public DNS server, point the domain at the server's public address, with an `A` or `AAAA` record. The server must answer on ports 80 and 443: [two firewalls](/start/install/#open-ports-80-and-443) can close them.
2. On **Servers**, an administrator records that address under **Public address**, with **Set**, then **Save addresses**. The **Domains** section of the application's **Configuration** tab then tells whether the domain points at a server that runs it.
3. On the application's **Configuration** tab, open **Domains**, then **Edit settings**, and **Add a domain**. Select **Review changes**, **Save configuration**, then **Deploy**. Saving alone does not apply a change. In the file, it reads:

   ```yaml
   domains:
     - shop.example.com
   ```

[Change an application](/guides/change-an-application/) says how the other settings work.

If the application is **live** but its page never loads, look at the top of the application's page: it says when nothing answers from the internet, and which ports to open.

Caddy obtains the certificate from Let's Encrypt once the domain answers, and renews it about 30 days before it expires. Wildcard domains are not supported yet.

## 5. Add secrets

Secrets belong to the environment, and an application names the ones it uses:

1. On the environment's page, open **Variables and secrets**. Give a **Name**, such as `DATABASE_URL`, and a **Value**, then **Set secret**. A value can never be read back, only replaced.
2. On the application's **Configuration** tab, under **Variables and secrets**, **Add a secret** with that name, save, and deploy. In the file, it reads:

   ```yaml
   secrets:
     - DATABASE_URL
   ```

Each name becomes an environment variable of the container. A deployment that names a secret with no value is refused before it starts.

## 6. Roll back, stop, or put it in maintenance

- **Roll back**: on the **Deployments** tab, **Roll back** deploys an earlier release that succeeded, the same way. A server keeps the application's last five images ([`deploy.keep_images`](/reference/shipkeep-yml/#deploykeep_images)). It pulls an older one again, which needs a registry that still has it: a rollback to an image the registry no longer holds is refused, and the next deployment builds a new one.
- **Stop**: on the **Configuration** tab, the **Danger zone** has **Stop**, then **Stop it now**. It removes the application's routes and replicas, and frees their room on the servers. Its releases stay, and **Start** deploys the last one again.
- **Maintenance**: in the same place, **Enable**, then **Enable it now**, shows visitors a maintenance page while the replicas keep running. Deploying is refused until you **Disable** it.

## With the CLI

The `shipkeep` CLI does the same from a terminal or a CI job.

1. **Create an API token.** On the environment's page, under **Use from the CLI**, select **Create an API token for this environment**. It opens **API tokens** on your account page, with the environment chosen.
   - Check the organization, the project and the environment.
   - Tick **Read environments, applications and deployments**, **Change applications and deploy them**, and **Set and remove secrets**.
   - The token is shown once. Copy it and keep it in a password manager.
2. **Sign in.** The token is read from a prompt or from standard input, never from a flag:

   ```sh
   shipkeep login --url https://shipkeep.example.com
   ```

3. **Write a `shipkeep.yml`**, or let `init` write one:

   ```sh
   shipkeep init --name my-app --image nginx:1.27 --port 80
   ```

4. **Deploy.** The organization, project and environment are given as identifiers.
   - The environment's page shows them under **Use from the CLI**.
   - Instead of flags, you can set `SHIPKEEP_ORG`, `SHIPKEEP_PROJECT` and `SHIPKEEP_ENV`: **Copy export command** copies the line that sets all three, to paste in your shell.

   ```sh
   shipkeep deploy --org <organization> --project <project> --env <environment>
   ```

   `deploy` creates the application the first time and saves its configuration after that, then deploys it and follows it until it succeeds or fails. It sends a file that runs an image: an application from GitHub takes its configuration from its repository instead.

5. **Follow and roll back.** These commands need the same identifiers as `deploy`, which saves only the address and the token: set the three variables once in your shell, or pass `--org`, `--project` and `--env` to each.
   - `shipkeep status` lists the applications of the environment, with their last deployment and their running replicas.
   - `shipkeep logs my-app --follow` shows the latest lines the application wrote, then the new ones.
   - `shipkeep rollback` returns to the last good deployment of another version.
   - `shipkeep secrets set DATABASE_URL` reads the value from a hidden prompt or a pipe.

In automation, `SHIPKEEP_URL` and `SHIPKEEP_TOKEN` replace the saved login.
