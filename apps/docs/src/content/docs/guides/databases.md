---
title: Databases
description: Create a PostgreSQL, MySQL, MariaDB, Redis or MongoDB database, connect your application to it, then resize it, update it, change its password or delete it.
---

Shipkeep runs databases on your servers, next to your applications. Each one is a container of the engine's official image, with a volume for its data. Shipkeep makes its password, gives it to the applications that need it, and [backs the data up](/guides/back-up-and-restore/) to a storage of yours.

:::note[What has been tested]
New in `v0.1.0-beta.4`. It is tested with real engines, a real Docker and an S3 storage, in continuous integration. With `v0.1.0-beta.6`, on a real server with a real S3-compatible bucket, every engine was backed up; PostgreSQL was restored into a new database and in place, MySQL, MariaDB and Redis in place, and MongoDB into a new database, each read back with what it held at the backup.
:::

| Engine     | Versions   | Least memory | Least disk |
| ---------- | ---------- | ------------ | ---------- |
| PostgreSQL | 18, 17, 16 | 256 MiB      | 1 GiB      |
| MySQL      | 9.7, 8.4   | 512 MiB      | 1 GiB      |
| MariaDB    | 12.3, 11.8 | 256 MiB      | 1 GiB      |
| Redis      | 8.2        | 512 MiB      | 1 GiB      |
| MongoDB    | 9.0, 8.0   | 1 GiB        | 5 GiB      |

[Redis](#redis) and [MongoDB](#mongodb) have a few things of their own, at the end of this page.

:::caution[One server holds the data]
A database runs on one server, without a replica. If that server is lost, you lose what was written since the last backup. Set a backup schedule on the first day.
:::

## Create a database

You need a project and an environment, as in [First deployment](/start/first-deployment/#1-create-a-project-and-an-environment), and a server that is `ready`.

1. Open **Databases**, then **New database**.
2. Choose the **Engine** and the **Version**.
3. Give it a **Name**, such as `orders-db`. The name is part of its address, so it never changes.
4. Choose the **Environment**. Leave **Server** on **Chosen automatically**, or choose the one that will keep the data.
5. Set its **CPU**, its **Memory** and its **Disk**. The server keeps that memory and that disk for it. The CPU is the most it may use: the server keeps a quarter of it, and shares the rest.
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
redis://app:…@sessions.production.shop.internal:6379/0
mongodb://app:…@catalogue.production.shop.internal:27017/app?directConnection=true
```

MariaDB uses `mysql://` too. The **Connection** section of the database's page has the address, the lines to copy and the applications that use it.

- **You never see the password.** Neither the interface, the CLI nor the API shows it. The logs of the application hide it.
- **The database must exist and run** when you deploy.
- **The login is `app`,** which owns the database `app` and is not the engine's administrator. In PostgreSQL, it can add the extensions that PostgreSQL trusts, such as `pgcrypto`, and no other.

## Who reaches it

- The applications of the same environment, with the password.
- Nobody on the internet: no port is open. Your own computer does not reach it either.
- Not the applications of another environment.

An application runs on the server of its databases, since each query to another server crosses the network between them. When that server has no room, the deployment fails and says why.

Once your servers are joined by the [private network](/concepts/overview/#private-network-between-servers), an application can also run on another server and reach its databases from there:

- when the server of its databases has no room;
- when it has several replicas, which are spread over your servers;
- when a database moves: the application stays where its domain points. To bring it closer, name the database's server under **Placement**, deploy, then point the domain at that server.

Shipkeep opens no terminal in a database yet. To run SQL by hand, open the **Terminal** of an application that uses the database and has a client in its image, such as `psql "$DATABASE_URL"`.

## Start, stop and watch it

The database's page has **Restart** at the top, and **Stop** under **Danger zone**. A stopped database keeps its data, its address, its password and its place on the server: **Start** brings it back. The applications that use it lose their connection meanwhile.

- **Logs** shows what the engine writes, with a search. Lines are kept for 30 days.
- **Metrics** draws its CPU and its memory, and **Storage** says how full its disk is.

With the CLI: `shipkeep db list`, then `shipkeep db stop orders-db`, `db start` or `db restart`.

## When the disk fills up

Shipkeep measures each database about every ten minutes.

- **From 80 % of its size,** its page, its server and the **Overview** show a warning.
- **Past its size,** the database keeps running. Its server takes nothing new.
- **When the disk of the server itself is full,** the engine can no longer write.

Give it a larger disk, as below, or delete data you do not need.

## Change its size

Open **Limits**, then **Change the size**. Give it another **CPU**, **Memory** or **Disk**, and select **Change the size** again.

- **Another CPU or memory restarts the database.** The applications lose their connections meanwhile. It keeps its data, its address and its password, and the engine uses the memory it now has. If it does not accept connections within 10 minutes, it comes back with the size it had.
- **Another disk stops nothing.** It is what the server keeps for the data, so a larger one reopens a server that a full database had closed. It cannot be smaller than the data.
- **The server must have the room.** Shipkeep checks it before anything stops, and says what is missing. For a larger server, first [restore a backup in place](/guides/back-up-and-restore/#restore-in-place) on that one.

A database that is stopped gets its new CPU and memory with its next start.

With the CLI:

```sh
shipkeep db resize orders-db --memory 4Gi --cpu 2
shipkeep db resize orders-db --disk 40Gi
```

## Update

When a newer minor version exists, the database's page says so. Select **Update**, then **Update now**. The database restarts, and the applications lose their connections meanwhile. If the new version does not run, the previous one comes back, with the data as it was.

With the CLI: `shipkeep db update orders-db`.

A new major version, such as PostgreSQL 17 to 18, is another database: restore a backup into a new one with that version, then change `ref` in `shipkeep.yml`. [MongoDB](#mongodb) is the exception.

## Change the password

Open **General**, then **Change** beside the password. There are two ways:

- **Without cutting the linked apps.** The old password works until each application has been deployed again with the new one. Shipkeep deploys them for you.
- **It leaked.** The old password is refused at once. The applications are without the database until they have been deployed again, which starts right after.

With MySQL, MariaDB and Redis, the first way leaves the connections that are already open. After a leak, always choose the second.

With the CLI: `shipkeep db rotate-password orders-db`, with `--immediately` after a leak.

If an application cannot be deployed again, the old password stays valid, and the page names the application with the reason. Fix it, then finish the change from there.

## Delete

First remove the database from the `shipkeep.yml` of the applications that use it, and deploy them. Shipkeep refuses to delete a database in use.

Then open **Danger zone** and select **Delete**. The dialog proposes a last backup, then asks for the name of the database. Its data is deleted from the server, and nothing brings it back. Its backups stay in your storage, and you can restore them from the **Deleted** tab of the **Databases** page.

With the CLI: `shipkeep db delete orders-db --confirm orders-db`.

## Redis

**Its data stays in memory.** A third of the memory you give it is for the data. The rest serves while it copies that data to the disk or to a backup. When that third is full, Redis refuses writes and still reads: Shipkeep never lets it drop data. So for 1 GiB of data, give it a little more than 3 GiB of memory. Its disk must be about a third larger than its memory: the form says how much. When you change its memory, what its data may fill follows.

**What it writes survives a restart.** Redis writes each change to its disk. After a crash, at most the last second is lost.

Name `REDIS_URL` in `shipkeep.yml`, the usual name. The address ends with `/0`, since Redis numbers its databases.

## MongoDB

**It does not run on every server.** It needs a processor with AVX, or ARMv8.2-A on ARM. The current versions do not start on Linux 6.19.0 to 7.0.13, either. Shipkeep reads both on your servers, and says so in the form.

**It is a replica set of one member,** so transactions and change streams work. Keep the end of the address, `?directConnection=true`: without it, the client looks for the database at an address that only its container has. Name `MONGODB_URI` in `shipkeep.yml`.

**Its backups depend on how much you write.** A backup must end before MongoDB forgets the changes made since it began. MongoDB keeps about a tenth of the disk of them. With the default of 10 GiB, an application that writes 1 MB each second leaves 18 minutes for a backup. When that is too short, the backup fails and says so: make it when less is written. MongoDB makes that room once, so another disk does not change it: for more of it, restore a backup into a new database with a larger disk.

**A backup and a change of the password wait for each other.** After a leak, choose **It leaked**: Shipkeep cancels the backup first.

**Its major version cannot be changed yet.** MongoDB supports the restore of a backup into the same version alone, so Shipkeep offers no other. Choose 9.0 for a new application. 8.0 is supported until October 2029.

**Its license is not an open source one.** The SSPL asks nothing of an application that keeps its data in MongoDB. It does of whoever offers MongoDB itself to others as a service.
