---
title: Move an application to Shipkeep
description: Move an application from Docker Compose, Coolify or another platform to Shipkeep, by hand, then switch its domain.
---

An application moves when it runs from an image or builds from a GitHub repository, and keeps its data in files, on a [volume](#4-move-its-files), in a [database](/guides/databases/), or in an object store it reaches over the network. An import from Coolify that does this for you is planned. To move an application between two servers of Shipkeep, see [Keep files](/guides/application-volumes/#move-to-another-server).

:::caution[What cannot move yet]

- **The data of a database, in one click.** Shipkeep has no import yet. Keep each database where it runs today, and give the application its address in a secret. Or [copy it](#5-move-its-database) into a new one on Shipkeep with the engine's own tools.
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
2. Close the old application to its users, so that its files no longer change. Leave its container running: the copy below reads from it.
3. Copy the files into the running application. From a computer that reaches both servers over SSH, this sends them from the old container straight into the new one:

   ```sh
   ssh root@old.example.com docker exec OLD_CONTAINER tar czf - -C /app/uploads . \
     | ssh root@new.example.com docker exec -i NEW_CONTAINER tar xzf - -C /app/uploads
   ```

   `docker ps` gives the names of the containers: on Shipkeep, `sk-`, the application's name, then the release. Put each side's own path after `-C`: on Shipkeep, the `path` of the volume. Files with the same name are replaced. Both images need `tar`. Without SSH, use the **Terminal** tab, or an export that the application can import.

4. Check the application on its new name before you switch the domain.

Keep the old copy until a [backup](/guides/application-volumes/#back-it-up) of the new volume has succeeded.

From then on, each deployment of this application stops it for a moment: visitors see a maintenance page while the new release starts, since two releases must never write the same files.

## 5. Move its database

Skip this to keep the database where it is. To move a PostgreSQL database, a small application, only there for the time of the copy, reads the old one and fills the new one.

:::note[What has been tested]
On a real server, a PostgreSQL 17 database of 220,000 rows, with its keys, indexes, view, sequences and an extension, was copied into a PostgreSQL 18 one in 77 seconds, with half a CPU. Both then held the same data. Other engines have not been tried this way yet.
:::

1. [Create the new database](/guides/databases/#create-a-database), such as `shop-db`, in the environment of the application. Give it the version of the old one, or a newer one.
2. Let the old database accept connections from the address of your Shipkeep server, and from no other. Your platform's settings or its server's firewall say how.
3. Under **Variables and secrets**, add the secret `OLD_DATABASE_URL` with the old address, such as `postgresql://user:password@203.0.113.10:5432/shop?sslmode=require`. Without TLS on the old server, `sslmode=require` fails: the password and the data would then cross the internet in clear.
4. Create and deploy this application, with the version of the new database in its image:

   ```yaml
   version: 1
   name: copy-data
   build: { type: image, image: 'postgres:18' }
   run: { port: 8080, command: [sleep, infinity] }
   resources: { cpu: '0.5', memory: 256Mi }
   secrets: [OLD_DATABASE_URL]
   databases:
     - { ref: shop-db, env: DATABASE_URL }
   ```

5. Stop the old application, and the new one if it already uses the old database, so that nothing changes there any more. To rehearse, leave them running.
6. Open the **Terminal** of `copy-data`, and run these two commands, the second one once the first has succeeded:

   ```sh
   pg_dump --format=custom --no-owner --no-privileges --file=/tmp/old.dump "$OLD_DATABASE_URL"
   pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --dbname="$DATABASE_URL" /tmp/old.dump
   ```

   If the second one fails, the new database stays as it was: empty. It needs an empty one, so after a rehearsal, delete the new database and create it again.

7. In the `shipkeep.yml` of your application, take `DATABASE_URL` out of `secrets`, name the new database under `databases`, and deploy. Check the application on its new name.
8. Delete `copy-data` and the secret `OLD_DATABASE_URL`, and close the access you opened in step 2. Set a [backup schedule](/guides/back-up-and-restore/) for the new database.

An extension that the image does not have, such as PostGIS, or that PostgreSQL does not trust, cannot be created there: `pg_restore` then stops and names it. Keep that database where it is.

## 6. Switch the domain

1. A day before, lower the TTL of your domain's DNS record, for example to 300 seconds.
2. Add your domain to `domains`, and deploy that change:
   - For an application that runs an image, save it, then select **Deploy**.
   - For an application from GitHub, the change goes to the repository. By default, the web UI sends it as a pull request (**Open a pull request**): merge it, and wait until the deployment of that commit has succeeded before the next step. In a protected environment, an administrator deploys it with **Deploy**.
3. Point your domain's record at the Shipkeep server. Caddy obtains its certificate as soon as the domain reaches it.
4. Once the record has propagated and traffic reaches Shipkeep, stop the old application, and raise the TTL again.

To go back, start the old application again and point the record at the old platform: nothing on it has changed. What the application wrote on Shipkeep since then stays there.
