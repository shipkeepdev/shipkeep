---
title: Databases
description: Create a PostgreSQL, MySQL or MariaDB database, connect your application to it, then update it, change its password or delete it.
sidebar:
  order: 2
---

Shipkeep runs databases on your servers, next to your applications. Each one is a container of the engine's official image, with a volume for its data. Shipkeep makes its password, gives it to the applications that need it, and [backs the data up](/guides/back-up-and-restore/) to a storage of yours.

:::note[New, and not tried on real servers yet]
This came after `v0.1.0-beta.3`. It is tested with real engines, a real Docker and an S3 storage, in continuous integration. It has not run on a real server with a real provider yet.
:::

| Engine     | Versions   | Least memory |
| ---------- | ---------- | ------------ |
| PostgreSQL | 18, 17, 16 | 256 MiB      |
| MySQL      | 9.7, 8.4   | 512 MiB      |
| MariaDB    | 12.3, 11.8 | 256 MiB      |

:::caution[One server holds the data]
A database runs on one server, without a replica. If that server is lost, you lose what was written since the last backup. Set a backup schedule on the first day.
:::

## Create a database

You need a project and an environment, as in [First deployment](/start/first-deployment/#1-create-a-project-and-an-environment), and a server that is `ready`.

1. Open **Databases**, then **New database**.
2. Choose the **Engine** and the **Version**.
3. Give it a **Name**, such as `orders-db`. The name is part of its address, so it never changes.
4. Choose the **Environment**. Leave **Server** on **Chosen automatically**, or choose the one that will keep the data.
5. Set its **CPU**, its **Memory** and its **Disk**. The server keeps that much for it.
6. Select **Create the database**.

Its page opens, and says **live** once it accepts connections.

With the CLI:

```sh
shipkeep db engines
shipkeep db create orders-db --engine postgresql --version 18 --disk 20Gi
```

A `shipkeep.yml` creates no database, and deletes none: a file in a repository must not be able to delete data.

## Connect an application

Name the database in the application's `shipkeep.yml`, with the variable that your code reads:

```yaml
databases:
  - ref: orders-db
    env: DATABASE_URL
```

Deploy. The application finds the whole connection string in that variable:

```text
postgresql://app:…@orders-db.production.shop.internal:5432/app
mysql://app:…@shop-db.production.shop.internal:3306/app
```

MariaDB uses `mysql://` too. The **Connection** section of the database's page has the address, the lines to copy and the applications that use it.

- **You never see the password.** Neither the interface, the CLI nor the API shows it. The logs of the application hide it.
- **The database must exist and run** when you deploy.
- **The login is `app`,** which owns the database `app` and is not the engine's administrator. In PostgreSQL, it can add the extensions that PostgreSQL trusts, such as `pgcrypto`, and no other.

## Who reaches it

- The applications of the same environment, with the password.
- Nobody on the internet: no port is open. Your own computer does not reach it either.
- Not the applications of another environment.

An application and its databases run on the same server, unless your servers are joined by the [private network](/concepts/overview/#private-network-between-servers). When they cannot share one, the deployment fails and says why.

Shipkeep opens no terminal in a database yet. To run SQL by hand, open the **Terminal** of an application that uses the database and has a client in its image, such as `psql "$DATABASE_URL"`.

## When the disk fills up

Shipkeep measures each database about every ten minutes.

- **From 80 % of its size,** its page, its server and the **Overview** show a warning.
- **Past its size,** the database keeps running. Its server takes nothing new.
- **When the disk of the server itself is full,** the engine can no longer write.

The size of a database cannot be changed. Delete data you do not need, or [restore a backup into a new database](/guides/back-up-and-restore/#restore-into-a-new-database) with a larger disk. The same goes for its CPU and its memory.

## Update

When a newer minor version exists, the database's page says so. Select **Update**, then **Update now**. The database restarts, and the applications lose their connections meanwhile. If the new version does not run, the previous one comes back, with the data as it was.

With the CLI: `shipkeep db update orders-db`.

A new major version, such as PostgreSQL 17 to 18, is another database: restore a backup into a new one with that version, then change `ref` in `shipkeep.yml`.

## Change the password

Open **General**, then **Change** beside the password. There are two ways:

- **Without cutting the linked apps.** The old password works until each application has been deployed again with the new one. Shipkeep deploys them for you.
- **It leaked.** The old password is refused at once. The applications are without the database until they have been deployed again, which starts right after.

With MySQL and MariaDB, the first way leaves the connections that are already open. After a leak, always choose the second.

With the CLI: `shipkeep db rotate-password orders-db`, with `--immediately` after a leak.

If an application cannot be deployed again, the old password stays valid, and the page names the application with the reason. Fix it, then finish the change from there.

## Delete

First remove the database from the `shipkeep.yml` of the applications that use it, and deploy them. Shipkeep refuses to delete a database in use.

Then open **Danger zone** and select **Delete**. The dialog proposes a last backup, then asks for the name of the database. Its data is deleted from the server, and nothing brings it back. Its backups stay in your storage, and you can restore them from the bottom of the **Databases** page.

With the CLI: `shipkeep db delete orders-db --confirm orders-db`.
