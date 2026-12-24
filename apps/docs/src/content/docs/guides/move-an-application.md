---
title: Move an application to Shipkeep
description: Move an application from Docker Compose, Coolify or another platform to Shipkeep, by hand, then switch its domain.
---

An application moves when it runs from an image or builds from a GitHub repository, and keeps its data in files, on a [volume](#4-move-its-files), in a [database](/guides/databases/), or in an object store it reaches over the network. An import from Coolify that does this for you is planned. To move an application between two servers of Shipkeep, see [Keep files](/guides/application-volumes/#move-to-another-server).

:::caution[What cannot move yet]

- **The data of a database.** Shipkeep does not import an existing database yet. Keep each one where it runs today, and give the application its address in a secret. Or [create an empty one](/guides/databases/) on Shipkeep, and let the application fill it, with its own import or a tool in its image.
- **Files that several replicas share.** An application with a volume runs one replica, on one server. To run more, keep the files in an object store.
- **Builds from another forge.** Shipkeep builds from GitHub only; GitLab, Gitea and Bitbucket are planned. From another forge, build the image in your CI, push it to a registry, and deploy that image.
- **Compose files.** Shipkeep runs one container per application. Move each service you need as an application of its own.
  :::

## 1. Choose where the image comes from

- **The application already runs from an image**, such as a Compose `image:` line: use that reference, and prefer a fixed tag to `latest`. Shipkeep resolves the tag to a digest at each deployment, so all replicas run the same image. Public images need no setting. For a private registry, add its credentials under **Organization**, **Registries**.
- **Your platform builds it from a GitHub repository**, such as Coolify with a Dockerfile or Nixpacks: let Shipkeep build it the same way. [Deploy from GitHub](/guides/deploy-from-github/) reads the repository, asks for what is missing and writes the `shipkeep.yml` for you. The table below then says how to complete it. To choose Nixpacks, write the file yourself, with `build.type: nixpacks`.

## 2. Write its `shipkeep.yml`

How the settings of a Compose service map:

| Docker Compose                           | `shipkeep.yml`                                                                                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image: ghcr.io/acme/web:1.4.2`          | `build: { type: image, image: ghcr.io/acme/web:1.4.2 }`                                                                                                   |
| `build:` with `context` and `dockerfile` | `build: { type: dockerfile, context: ., dockerfile: Dockerfile }`, in an application from its GitHub repository                                           |
| `build.args`                             | `build.args`, which are not secret                                                                                                                        |
| `build.target`                           | `build.target`, the stage of the Dockerfile to build                                                                                                      |
| `ports: ["8080:3000"]`                   | `run.port: 3000`: the port inside the container. Nothing is published on the server; Caddy routes the domains.                                            |
| `command: ["node", "server.js"]`         | `run.command: [node, server.js]`, always a list: no shell is involved.                                                                                    |
| `environment:` that are not secret       | `env:`                                                                                                                                                    |
| `environment:` that are passwords, keys  | `secrets:`, with the names only. Set the values on the environment.                                                                                       |
| `healthcheck:` with `curl` on a path     | `run.healthcheck.path`, probed over HTTP on `run.port`.                                                                                                   |
| `deploy.replicas`                        | `scale.replicas`                                                                                                                                          |
| `deploy.resources.limits`                | `resources.cpu` and `resources.memory`. The server keeps that memory for each replica, and a quarter of that CPU.                                         |
| Traefik or Caddy labels for a domain     | `domains:`                                                                                                                                                |
| `volumes: ["data:/var/lib/app"]`         | `volumes: [{ name: data, path: /var/lib/app }]`. A host directory cannot be mounted.                                                                      |
| `depends_on:` a database                 | Keep the database where it is, and pass its address as a secret, such as `DATABASE_URL`. Or create a new one on Shipkeep, and name it under `databases:`. |

For example, a web service that reads its database from `DATABASE_URL`:

```yaml
version: 1
name: web
build:
  type: image
  image: ghcr.io/acme/web:1.4.2
run:
  port: 3000
  healthcheck:
    path: /health
env:
  NODE_ENV: production
secrets:
  - DATABASE_URL
resources:
  cpu: '0.5'
  memory: 512Mi
domains:
  - new.example.com
```

The [reference](/reference/shipkeep-yml/) lists every field, and what Shipkeep does with it today.

## 3. Deploy it next to the old one

1. Set the secrets on the environment, under **Variables and secrets**.
2. Point a new name, such as `new.example.com`, at a Shipkeep server, and list only that name under `domains`.
3. Deploy, as in [First deployment](/start/first-deployment/) or [Deploy from GitHub](/guides/deploy-from-github/). Caddy obtains a certificate for the new name.
4. Check the application on `https://new.example.com`, while the old one still serves your domain.

The database is shared during this time, so both copies must agree on its schema. A `release` command, such as a migration, runs before each new release takes the traffic.

## 4. Move its files

Skip this for an application that keeps no files. Shipkeep has no import for a volume yet, so you copy the files yourself. [Keep files](/guides/application-volumes/) says how volumes work, and how to back them up.

1. Deploy the application once on Shipkeep, with its `volumes`. This creates the volume, on one server: the application runs there from now on.
2. Stop the old application, so that its files no longer change.
3. Copy the files into the running application, from its **Terminal** tab or with a tool of its own, such as an export it can import. The volume's name on the server is `sk-vol-…`, as `docker volume ls` shows there.
4. Check the application on its new name before you switch the domain.

Keep the old copy until a [backup](/guides/application-volumes/#back-it-up) of the new volume has succeeded.

From then on, each deployment of this application stops it for a moment: visitors see a maintenance page while the new release starts, since two releases must never write the same files.

## 5. Switch the domain

1. A day before, lower the TTL of your domain's DNS record, for example to 300 seconds.
2. Add your domain to `domains`, and deploy that change:
   - For an application that runs an image, save it, then select **Deploy**.
   - For an application from GitHub, the change goes to the repository. By default, the web UI sends it as a pull request (**Open a pull request**): merge it, and wait until the deployment of that commit has succeeded before the next step. In a protected environment, an administrator deploys it with **Deploy**.
3. Point your domain's record at the Shipkeep server. Caddy obtains its certificate as soon as the domain reaches it.
4. Once the record has propagated and traffic reaches Shipkeep, stop the old application, and raise the TTL again.

To go back, point the record at the old platform again: nothing on it has changed.
