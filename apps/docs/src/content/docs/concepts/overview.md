---
title: Overview
description: Organizations, projects, environments, servers, applications, releases and deployments, and how they fit together.
---

## Where things live

- **Organization**: the top level. It owns its members, its projects, its servers and its GitHub Apps. You belong to one or more organizations, each with a role.
- **Project**: a group of environments for one product or one client. Its settings say how a change to a repository's `shipkeep.yml`, made in the web UI, reaches the repository: a pull request by default, or a commit.
- **Environment**: an isolated target inside a project, such as `production` or `staging`. It has its own applications, secrets and domains. A protected environment accepts deployments from administrators only, and a push to GitHub does not deploy there by itself.
- **Server**: a machine you own that runs the Shipkeep agent, enrolled in one organization. You [add one](/start/install/#add-a-server) that you have, or [create one](/guides/create-a-server/) at a provider. The control plane places applications on the servers that have room for them, and a server builds the images of the applications it runs.
- **Application**: a deployable unit inside an environment, described by its `shipkeep.yml`. It comes from one of two sources:
  - **An image.** The file names a container image and is kept by the control plane. You paste it in the web UI, or send it with the CLI.
  - **A GitHub repository.** The file lives in the repository, on a branch. Shipkeep builds the image from the repository with its Dockerfile, Railpack or Nixpacks, or runs the image the file names, and deploys each push to that branch. See [Deploy from GitHub](/guides/deploy-from-github/).

  Compose applications are planned.

- **Database**: a PostgreSQL, MySQL, MariaDB, Redis or MongoDB server inside an environment, which Shipkeep creates, backs up and restores. It runs on one server, with its data in a volume. Applications name it under `databases` in their `shipkeep.yml`, and receive its connection string. See [Databases](/guides/databases/).

## From a configuration to running containers

- **Release**: an immutable pair of an image digest and the configuration resolved for it, with the commit it was read at for an application from GitHub. Every deployment of a new configuration or a new image makes a release, which you can return to later.
- **Deployment**: the process that turns a release into running replicas. You can follow each of its steps, from `queued` to `succeeded`:
  1. For an image, its tag is resolved to a digest, so that every replica runs the same image.
  2. Replicas are placed on servers that have room for the memory and CPU they ask for.
  3. For an application from GitHub, the server of the first replica builds the image at the release's commit, in a rootless BuildKit, and pushes it to the installation's registry. The build's output shows as it runs.
  4. The `release` command, when the file has one, runs once, on the server of the first replica.
  5. Each server pulls the image, creates and starts the containers, and checks their health.
  6. When every replica is healthy, the routes switch to them, then the previous replicas are drained and stopped.
- **Failure**: a deployment that fails before the switch leaves the previous release serving, untouched. A failure during the switch puts the previous routes back.
- **Volume**: files that outlive the containers of an application, named under `volumes` in its `shipkeep.yml`. They are kept through deployments, failed ones included, rollbacks and restarts.
  - A volume is on one server, the one of the first deployment, so the application runs there, with one replica.
  - Each deployment stops the previous release before it starts the new one, so that two never write the same files. Visitors see a maintenance page meanwhile. If the new release fails, the previous one starts again, with the files as they are: a deployment never takes data back.
  - Removing the entry, or deleting the application, deletes no file: the volume stays on its server.
  - `shipkeep volume list` shows what stayed, with its size, and `shipkeep volume remove` deletes one with its files, once nothing uses it and its exact name is given. Nothing brings them back.
  - `backup`, beside its name, copies it to an S3 storage of yours on a schedule. A backup can be restored in place or on another server, which is how such an application moves. See [Keep files](/guides/application-volumes/).
- **Rollback**: deploys an earlier release that succeeded, the same way, with its image and its configuration. It builds nothing and does not run the release command again.
  - For an application from GitHub, the installation's registry keeps the images of the six releases most recently deployed with success, and of any release a deployment still runs. A daily job removes the others.
  - A rollback to a release whose image was removed is refused before it starts, and says so: the next deployment builds a new image. It is refused even when a server still holds the image. After a restore of the control plane on a new machine, no built image remains until then.
- **Stop**: removes the application's routes and replicas and frees their room on the servers. The releases and the history stay, and deploying starts it again.
- **Maintenance**: visitors get a maintenance page served by Caddy, while the replicas keep running. Deploying is refused until maintenance is left, and a push to GitHub deploys nothing meanwhile: leaving maintenance serves the same release again, so deploy the pushed commit afterwards.

## Routing and HTTPS

Each server runs Caddy, which the agent drives through its admin API. When an application has domains, or an address of its own under its server's domain (`auto_domain`), its route on each server sends their traffic to that server's healthy replicas. Caddy obtains the certificates, once each domain's DNS record points to the server.

A server routes a domain to its own replicas only: point the domain at servers that run the application.

The routes live on the servers. If the control plane goes down, applications keep serving from what each agent stored.

## Private network between servers

New in `v0.1.0-beta.3` ([ADR 0033](https://github.com/shipkeepdev/shipkeep/blob/main/docs/adr/0033-wireguard-mesh.md), [ADR 0034](https://github.com/shipkeepdev/shipkeep/blob/main/docs/adr/0034-private-traffic-between-servers.md)). It ran between two real servers of two hosting providers, on two continents.

- The servers of an organization are joined in a WireGuard network. They need UDP port 51820 open between them, as [Add a server](/start/install/#add-a-server) says.
- The containers of one environment reach each other across servers by name, as `<application>.<environment>.<project>.internal`.
- Over this network, an environment reaches only itself: through internal names and the mesh, an application of `production` never reaches one of `staging`. This isolation covers the private network only: traffic that leaves it, to a public domain for example, reaches any application that serves one, whatever its environment.

Routing a domain through any server to a replica on another, and moving replicas off a server that fails, are planned, as the [roadmap](https://github.com/shipkeepdev/shipkeep/blob/main/docs/PLAN.md) says.

## Secrets

Secrets are set per environment, by name, and are write-only: nobody reads a value back, not even an owner. They are encrypted at rest, and their values reach the agent only inside the encrypted action that starts a container. `shipkeep.yml` lists the names an application uses, never the values. Build arguments are not secrets: their values are written in `shipkeep.yml`.

## Roles and safety

- Organization roles are `owner`, `admin` and `member`. Members get `admin`, `developer` or `viewer` on a project or an environment. [People and roles](/guides/people-and-roles/) says what each one may do.
- Only an owner connects a GitHub account or a provider of servers, and orders a server there or deletes it.
- Every change is recorded in the audit log, with who made it.
- Anything destructive, such as deleting an application or removing a server, asks you to confirm it by typing its name.
- [API tokens](/guides/account-and-tokens/#create-an-api-token) carry scopes, which can only narrow what their owner may do.

## What is not there yet

Failover between servers, preview environments, alerts and notifications, variables shared between environments and Compose applications are planned. The menu lists some of them under **Coming soon**. The [roadmap](https://github.com/shipkeepdev/shipkeep/blob/main/docs/PLAN.md) says what comes in which order.
