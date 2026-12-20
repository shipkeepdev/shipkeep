# ADR 0038: Persistent volumes, managed databases, backups and restores

- Status: Accepted
- Date: 2026-12-19
- Issues: #732 (M5.0, volumes), #228 (M5.1, managed databases), #229 (M5.2, backups), #230 (M5.3, restore anywhere)
- Amends: ADR 0013 (a restore never overwrites, section 7), ADR 0022 (volumes are measured and reserved, section 9), ADR 0026 (backup targets are in the first stable version)
- Decided by the maintainer on 2026-12-19: all of this ships in v0.1.0, before the stable release, in the order of work below. The last section lists the choices accepted with it.

## Context

An application on Shipkeep cannot keep data: what it writes is lost at its next deployment, and a database has to live elsewhere. It is the largest gap with Coolify.

**What main has (2026-12-19).**

- The agent creates and removes managed volumes (`EnsureVolume`, and `RemoveVolume` with a confirmation), and mounts them in containers. Nothing in the control plane asks for it.
- `BackupVolume`, `RestoreVolume`, `DumpDatabase` and `RestoreDatabase` are messages only: the agent answers `action not supported by this agent`. So is `StopStatefulWorkloads`, which belongs to automatic failover and stays out of v0.1.0.
- `shipkeep.yml` describes `volumes` and `databases`, and the control plane refuses both. The scheduler pins a workload to the server of one volume, but is always given none.
- The journal runs one action at a time per server, builds aside (ADR 0032). A one-hour dump would block deployments for an hour.
- Every deployment starts the new containers before it stops the previous ones.
- The Databases page shows sample data under the Preview label.

**Lab (2026-12-19),** with Docker 29.1.3, PostgreSQL 16, MariaDB 11 and Redis 8.10:

- A PostgreSQL container whose `POSTGRES_PASSWORD_FILE` is `/proc/sys/kernel/random/uuid` starts with an administrator password that nobody knows. The administrator is reached through the container's own socket, without a password. Another container is refused. `docker inspect` shows no password, and a restart needs none.
- An application login that is not a superuser creates tables and a trusted extension (`pgcrypto`). `COPY … TO PROGRAM` is refused.
- `pg_dump` run as an exec, then `pg_restore` on standard input under that login, brings back the rows, the extension and the owner in another container. A cut archive ends with an error and, in one transaction, changes nothing.
- MariaDB works the same way with an administrator limited to `localhost`, and accepts two passwords on one login during a rotation.
- Redis starts with the SHA-256 of a password in an ACL file. `redis-cli --rdb -` writes a dump to standard output. Restored into a Redis that starts with its append-only file on, that dump gives **0 keys and no error**; with it off, then turned on, it gives all of them.
- Docker reads and writes a volume through a container that is never started, made from an empty image built on the spot: owners, modes and hard links are kept, with no program run and no image pulled. Written at the volume's path, an archive with a relative link that leaves the volume is refused; written at `/`, it is kept, and a hostile archive stays inside that container.
- Docker answers a name with dots, given as a network alias, on an ordinary bridge network, and reports the size of each volume.

MySQL, MongoDB and a real S3 storage were not tried then. Their pull requests started with the same lab.

**MySQL and MariaDB (2026-12-19),** on MySQL 8.4.13 and 9.7.4 and MariaDB 11.8.10 and 12.3.4:

- Two passwords on one login work on all four, with the engines' clients and the usual drivers of Node.js, Python, Go and PHP. The npm package `mysql`, abandoned, cannot connect to MySQL 8.4 or later.
- A dump with a view, routines, a trigger, an event and hostile names restores under the application's login. Nothing in it runs in the container.
- **There is no transaction around a restore.** One that fails leaves what it had written: the next one goes into a new volume, which section 7 does anyway.
- **One broken view stops the whole dump,** with exit code 2. It has its own reason, so that the page can say what to repair.
- MySQL at rest takes 444 MiB with its performance schema and 209 MiB without; MariaDB takes 100 MiB.

**MongoDB (2026-12-19),** on MongoDB 8.0.40 and 9.0.9, in a virtual machine with Linux 6.12:

- **Both images refuse some kernels.** They exit as they start on Linux 6.19.0 to 7.0.13, which broke the memory allocator that MongoDB carries: earlier images crashed there after a minute. Ubuntu keeps `7.0.0` as the version of its kernel, so the images read the one it was built from in `/proc/version_signature`. Without AVX they die at their first instruction. AVX2 is not needed to start.
- **A dump alone is not consistent.** While transactions moved money between two collections, a total of 20,000,000 came back as 20,000,020 on 8.0 and 20,000,058 on 9.0, without an error. With the oplog, which only a replica set has, it came back exact on both. A set of one member is enough.
- An administrator can be kept to the inside of the container (`authenticationRestrictions`), in two steps: MongoDB lets the first user be made, and not restricted in the same command. Stopped after each step, the next run finished it.
- A login that is dropped is cut at its next command, while a new password on the same login cuts nobody.
- The login of a restore that may only write in the application's database can replay the oplog. The engine refuses an operation on any other database, an account included.
- A collection that is renamed during a dump makes it fail, and an aggregation that ends with `$out` renames one. A dump that outlives the oplog fails too, at its end.
- Each script costs 165 MiB, since `mongosh` runs in the container. At 512 MiB, one of them had a full MongoDB killed. From 768 MiB, 9.0 held under load with a dump and a script beside it.
- The Python and Node.js drivers look for the members of a set by the names it gives. They connect when the address says `directConnection=true`.

## Decision

### 1. Volumes of an application

- `volumes` in `shipkeep.yml` is applied. Each entry is a volume of the application, found again by its name at every release, and mounted at its path.
- **One writer.** An application with volumes runs one replica. `scale.replicas` above 1 is refused on save, by both validators, with the reason. Two containers on the same files corrupt them, and a volume lives on one server.
- **Stop, then start.** Such an application is deployed with `recreate`, and an explicit `deploy.strategy: rolling` is refused. A new stage, `stopping`, comes before `releasing`:
  1. the new image is built and pulled while the previous container still serves;
  2. the route serves the maintenance page (ADR 0025) once requests have drained, and the previous container stops. It is not removed;
  3. the release command runs with the volumes mounted, then the new container starts and passes its health check;
  4. the route switches and the previous container is removed.
- **The downtime** is the stop (10 s at most), the release command, the start and the health check. The application's page says so before the first deployment with a volume.
- **A failure before the switch** removes the new container, starts the previous one again and puts its route back. What the release command or the new version already wrote to the volume stays: a rollback changes the code, never the data. The deployment page says it.
- `deploy.strategy: recreate` becomes available to any application.
- **Placement.** The first deployment chooses the server and creates the volumes there. Later ones are pinned to it. Moving an application is a restore on another server (section 7).
- **A volume that is gone is never replaced by an empty one.** After a disk is replaced, Docker has no volume of that name and would make a new one, and the application would start without its data, as if all was well. Once its server has a volume, the control plane asks for it as one that must exist, and a deployment that finds it gone starts nothing and says what to do.
- **Removing an entry from the file deletes nothing.** The volume becomes _detached_: listed with its size, attached again if the entry comes back, and deleted only as section 8 says.

### 2. A managed database

- A database belongs to an environment. It is created from the interface, the API or the CLI, not from `shipkeep.yml`: a file in a repository must not be able to delete data by omission. The file only refers to it, `databases: [{ref, env}]`.
- It is one container and one volume, pinned to the server that holds the volume. There is no replica and no automatic failover in v0.1.0 (ADR 0008 keeps that for later).
- It has a name, an engine, a major version, a CPU and a memory limit (1 CPU and 1 GiB by default) and a disk size (section 9). Its container is an allocation like a replica's, so its reservation, address, state, logs and metrics follow the existing paths.
- Its name shares one namespace with the environment's applications, since both are names on its network. The database enforces it, not only the command.
- Creating, starting, stopping, updating and backing up follow the rule of a deployment: developers on unprotected environments, project administrators on protected ones. Deleting and restoring in place need `database.delete` or `volume.delete`, which exist already.

**Engines,** the Docker official images, versions as of 2026-12-19 ([endoflife.date](https://endoflife.date)), checked again in each engine's pull request:

| Engine     | Majors     | License                                                              |
| ---------- | ---------- | -------------------------------------------------------------------- |
| PostgreSQL | 18, 17, 16 | PostgreSQL License                                                   |
| MySQL      | 9.7, 8.4   | GPL-2.0 (the long-term releases)                                     |
| MariaDB    | 12.3, 11.8 | GPL-2.0 (the long-term releases)                                     |
| Redis      | 8.2        | RSALv2, SSPLv1 or AGPLv3 at the user's choice: used under the AGPLv3 |
| MongoDB    | 9.0, 8.0   | SSPLv1                                                               |

- **Shipkeep redistributes none of them.** Each server pulls the image from Docker Hub, unmodified, and Shipkeep links to none of their code. ADR 0014 covers what Shipkeep ships, so it does not apply.
- **Redis.** Version 7.4 has no open source license and is not offered. An unmodified Redis 8 under the AGPLv3 asks nothing more of the person who runs it.
- **MongoDB.** The SSPL is not an open source license. Its section 13 applies to offering MongoDB itself to third parties as a service; [its FAQ](https://www.mongodb.com/legal/licensing/server-side-public-license/faq) says applications that use it as their database are not concerned. The interface names the license when one is created. Whether Shipkeep Cloud, which manages a MongoDB on the customer's own server, is concerned is a question for a lawyer (last section).

**Versions.**

- A release of the control plane carries a catalogue: for each engine and major, one image by digest, for amd64 and arm64. Renovate updates it, and a test checks that each digest exists for both.
- **What an image needs of its server** is kept with its digest, since the next one may need something else. MongoDB needs a processor with AVX (ARMv8.2-A on arm64), and a kernel that it does not refuse. Placement refuses the other servers and says why. A database whose server has moved to such a kernel says it at its next start.
- **Minor update.** A newer digest shows as an update on the database's page. Applying it is the user's action: the container is replaced on the same volume, with the connections cut meanwhile. If the new one does not become ready, the previous image comes back where the engine supports it.
- **Major version.** Never in place: the data directory's format changes. The user creates a database of the new major, restores the latest backup into it (section 7) and changes the reference. MongoDB has no such way yet: its tool supports a restore into the same major alone.

### 3. Reaching a database

- Its name is `<database>.<env>.<project>.internal`, on the engine's usual port, everywhere and for its whole life.
  - On a routed network (ADR 0034), the private network set gives that name, as for an application, to every server of the environment.
  - On an ordinary network, the container carries the same name as a network alias, which Docker answers on that server only.
- **Without the private network, an application that refers to a database runs on the database's server.** Placement pins it there. When it cannot (a label, no room, a volume elsewhere), the deployment fails naming the database and its server.
- An environment that holds a database keeps its name and its project's slug, as one that holds a `/27` already does (`name_in_private_network`). An environment moves to its routed network with its databases, through the explicit action that SPEC 16 leaves open.
- **Never on a public port.** The contract cannot publish one, and v0.1.0 adds no exception. A person reaches a database through the terminal (SPEC 3.1, `container.exec`), where the engine's own client is.
- Traffic is not encrypted by the engine: it stays on the server's bridge or inside WireGuard. The environment is the boundary: every application in it can open a connection, and needs the password.

### 4. Credentials

- **The application's login** has a password of 32 random bytes, made by the control plane, kept through `EnvelopeService` and written with letters and digits that need no escaping.
- It owns its database and nothing else: it is not the engine's administrator. A stolen connection string cannot run programs in the container or read another database.
- **The administrator** has no password to leak where the engine allows it. Only a process inside the container reaches it.
  - **Redis does not allow it.** It cannot keep a login to the inside of its container, so its administrator has a generated password. It is kept as the application's and travels in the three database actions alone (`administrator_password`). No application gets it, and rotating the application's password does not change it.
  - The environment's network would accept it. Nothing there knows it, and it would open no more than what the administrator can do: read, change or stop that one database, and run no program.
- The password reaches the engine over an exec's standard input, or as a hash. It is never in an argument, an environment variable or `docker inspect` of the database.

| Engine         | Administrator                                     | How the application's password gets there                              |
| -------------- | ------------------------------------------------- | ---------------------------------------------------------------------- |
| PostgreSQL     | Local socket; its password is random and unknown  | SQL on `psql`'s standard input, as a SCRAM verifier the agent computes |
| MySQL, MariaDB | `root` at `localhost` only, without a password    | SQL on the client's standard input                                     |
| Redis          | A generated password, kept like the application's | Its SHA-256 in a file on the volume that Redis includes                |
| MongoDB        | Accepted from `127.0.0.1` and `::1` only          | A script on `mongosh`'s standard input                                 |

- **MongoDB's administrator** is MySQL's `root` again, with a password that only the volume holds. The first script draws it in the container and writes it to a file that the engine's account alone reads (mode 0600), then makes the administrator and restricts it. The scripts read it from there: it is in no argument, no environment, no answer, and the control plane never knows it. MongoDB's own internal user could do the same with the key of the set, and is not used: its documentation keeps it for itself.
- **The key of the set** is a file too (mode 0400), which MongoDB wants before it starts. The agent draws it when it makes the container, writes it on the volume, and never replaces it.
- **MongoDB's shell** sends usage data to its makers and logs its commands by default. Both are off in every container that Shipkeep makes.
- **MongoDB's dumps and restores** each have a login of their own, made for one copy and dropped after it, accepted from the inside alone. A dump's reads the application's database and the oplog; a restore's writes in the application's database. Both tools read its password from a file in the container's memory, which the agent removes: it is in no argument, and a restore's standard input is the archive.
- **Redis's first start** has no login yet. It refuses the network by itself (`protected-mode`), and the first `ConfigureDatabase` comes from inside, as MySQL's `root` does.
- `redis-cli` gets it from the environment of its own exec, which the container's configuration does not keep and `ps` does not show.
- One new action, `ConfigureDatabase`, does this: it makes a database's logins exactly a given set, and nothing else.
- **In an application,** the connection string is a secret under the name of `databases[].env`, for example `postgresql://app:…@billing-db.production.shop.internal:5432/app`. It is built when the container is created and travels like every secret (SPEC 9).
  - SPEC 9's limit applies: Docker keeps an application's environment on the server's disk, readable by root.
  - The log shipper, which redacts whole secret values, also redacts the password inside a connection string.
  - A reference to a database that does not exist blocks the deployment, as a secret that is not set does. A name declared twice, in `env`, `secrets` or `databases`, is refused on save.
- **Rotation** never cuts a running application. The engine accepts the old and the new password together (two passwords in MySQL, MariaDB and Redis, a second login in PostgreSQL and MongoDB), Shipkeep deploys the serving release of each application that refers to the database again, then the old password is removed. After a leak, the user removes it at once and accepts the cut. MySQL and MariaDB do not say which password opened a session: the end of a rotation leaves those that are open, and only a password replaced at once ends them.
- No route shows a password, as for every secret.

### 5. Running, restarting, outages

- A database starts again by itself after a crash or a reboot: its volume holds its logins, so neither Docker nor the agent needs a secret or the control plane (rule 10).
- **Redis keeps its data in memory, and a third of its container's is for it.** A dump or a rewrite of its file can double what is written meanwhile. Once it is full, writes are refused: a database does not drop data (SPEC 5.4).
- It has 120 seconds to stop cleanly. Docker gives less when the machine itself shuts down, and the engine then recovers from its own log at the next start.
- During an outage of the control plane, databases and volumes work as before. What waits is what it decides: creating, updating, rotating, and **backups**, since it signs the uploads.

### 6. Backups

**Where.** A _backup target_ is an S3-compatible bucket of the user's, set on the organization by its administrators. An environment uses the organization's default target or another one.

- Saving it writes, reads back and deletes a small object, with one multipart upload, and names the permission that is missing.
- HTTPS only, at a public address, checked by the control plane before it connects and by the agent before it dials. A storage on a private network needs the operator's setting and one in that agent's local configuration.
- Its credentials are kept through `EnvelopeService`. A server never gets them.

**What.**

| Subject        | Copy                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL     | `pg_dump --format=custom --no-owner --no-privileges`                                                                   |
| MySQL, MariaDB | `mysqldump` or `mariadb-dump` `--single-transaction --quick --routines --triggers --events` (InnoDB tables consistent) |
| MongoDB        | `mongodump --archive --oplog`, from a replica set of one member                                                        |
| Redis          | `redis-cli --rdb -`                                                                                                    |
| A volume       | Docker's archive of it, through a container that is never started                                                      |

- The agent runs the tool as an exec in the database's own container, with arguments from a fixed template of the agent: no shell, no program on the host, no user text but a validated database name. The tool's version is then the engine's.
- **MongoDB runs as a replica set of one member.** Only that has an oplog, and only the oplog makes a dump of one instant. Applications get its transactions and change streams with it. It costs about 45 MiB of memory and a tenth of the disk, between 990 MB and 50 GB. A dump lasts no longer than that holds what applications write meanwhile (SPEC 5.4). A login made while a dump runs would make it impossible to restore, so a rotation waits for the end of a backup. One asked "at once", after a leak, has its server stop the backup, then goes first.
- **A volume in use is copied file by file, not at one instant.** SQLite files can come out broken. `volumes[].backup.pause: true` freezes the container during the copy, which is then what a crash would have left. An agent that stopped meanwhile unfreezes it when it starts. The documentation says to use it for SQLite.

**The path of the data.** The tool's output goes through age, then to the bucket in parts. Nothing is written in clear, or at all, to the server's disk, but for a restore of Redis, which only loads a file: that one is on the database's own volume, where the same data is in clear anyway, until it is loaded.

- **Parts.** One pre-signed PUT stops at 5 GiB, so every backup is a multipart upload. Parts have one size per backup, 16 to 64 MiB from the last measured size, kept in the agent's memory one at a time. 10,000 parts make 156 GiB at 16 MiB and 625 GiB at 64 MiB: a larger one is refused before it starts, or fails saying so.
- **Signing.** A new call of the gateway, `SignTransfer`, gives the agent the URLs of the next parts, 32 at a time for 15 minutes. It answers only for a running backup or restore of that very server, so a stolen URL writes one part of one upload, or reads one encrypted archive.
- **Cancelling** a backup stops it on its server at once, with the gateway's `CancelAction`, which only backups use. A server that hears nothing ends it when its URLs have lapsed, 15 minutes later at most.
- **The control plane completes the upload,** and only after the agent reported that the tool ended with code 0, the size and the SHA-256. A tool that fails halfway leaves no object. Completion and deletion are external operations (ADR 0036).
- **Resuming.** A part is sent again up to 5 times. A dump cannot resume: a second run is another snapshot. When the agent restarts, or gets no URL for 10 minutes, the backup fails, its upload is aborted, and it starts again from the beginning, at most 3 times.
- **A lane of its own.** Copies run beside the server's other actions, one at a time per server, like builds (ADR 0032). Each marks its database or volume: a stop or a removal of it is refused at once, saying that a backup or a restore of it is running. It does not hold its lock. The agent's reconciler takes that lock, one container after another, so it would wait for as long as the copy lasts and repair no other container meanwhile.

**Encryption.**

- Each target has an age **hybrid post-quantum** key pair (ML-KEM-768 with X25519: `age1pq1…`, `AGE-SECRET-KEY-PQ-1…`), made by the control plane.
  - Backups stay in a bucket for years, and a target never changes its key. age [says that its X25519 keys are no longer enough](https://age-encryption.org/pq-warning) for such files: whoever copies one today could open it once a quantum computer exists. Its later versions will refuse to encrypt to them by default.
  - Opening an archive by hand takes **age 1.3 or rage 0.13, or later**. Distributions still package older ones, Ubuntu 24.04 among them. The public key has 1,959 characters; the recovery key has 77.
- The server gets the public key for a backup, and the identity only inside a restore, over mTLS. It keeps neither.
- **The control plane keeps the identity** through `EnvelopeService`, so that restores and restore tests run without a person.
- **The user gets it too, once,** when the target is created: the _recovery key_. Without it, losing the control plane loses every backup. With it, `age` and the engine's own tools restore an archive without Shipkeep.
- **Who can do what:**
  - someone with the bucket alone reads nothing, but can delete or replace objects;
  - someone with the recovery key alone has no archive;
  - **someone who holds the control plane reads every backup of every target, and can delete them.** They could already run containers and dump databases. Against deletion, the documentation shows a bucket with Object Lock, or credentials that cannot delete: the target then says that retention is the bucket's.

**Integrity.**

- The archive's first line, inside the encryption, names the backup, the engine and its major, and carries 32 random bytes the control plane drew for that backup. A restore refuses an archive without them before a byte reaches the engine: anyone with the public key can encrypt a file, but only the agent that made this backup knew them. An older archive put in its place is refused too.
- age refuses a changed or cut archive. The size and the SHA-256 are compared again at the end of a restore.

**Schedules and retention.**

- Cron syntax, in UTC, shown in the reader's time zone beside it. `keep` (14 by default) counts successful backups of the schedule.
- A run missed during an outage of the control plane runs once when it is back. A run due while the previous one lasts is recorded as skipped.
- Retention never deletes the last good backup, nor one made by hand.
- A `backup` in `shipkeep.yml` without any target blocks the deployment with the reason: a backup that never runs must not look like one.

**A failure is visible.** The backup keeps its state and a fixed reason (`storage refused`, `no space in the bucket`, `the dump failed`…). The database's page, the Overview, the API and the CLI show the age of the last good backup, in red when it is older than two intervals, and "never backed up" otherwise. It is audited. Emails come with the alerts (M6.3).

### 7. Restores

- **Into a new database or volume,** in any environment of the organization, on the same server or another. No confirmation: nothing is replaced.
  - The person needs the right to create one there, and the same right (`deploy.run`) in the environment the backup comes from. A right to read that environment is not enough: a developer who only reads production could otherwise restore its data where they may open it. (Corrected while row 20 was built: this text named the first right alone.)
- **In place** never writes over the data. Shipkeep:
  1. asks for the name typed (`database.restore`, `volume.restore`, under the permission of a deletion), and offers a backup first;
  2. restores into a new volume, beside the running database or application, and checks it;
  3. stops the old container and starts one on the new volume, under the same name and with the current logins. For an application, this is a `recreate` deployment;
  4. keeps the old volume, detached and named with its date, until someone deletes it.

  A failure before step 3 changes nothing, and after it the old volume is still there. It needs room for both, and says so before it starts. The server may be another one: that is how an application with a volume moves, and how a database comes back when its server is lost.

- **The agent never overwrites.** `RestoreVolume` and `RestoreDatabase` refuse a target that holds anything, whatever token they carry. ADR 0013 let a token overwrite it. The confirmation stays, and the control plane checks it before the switch.
- **A lost server that returns** still runs the old database, which is no longer the one its name points to. The control plane stops it when the server reconnects. Until then, applications on that server may still write to it: the page says so before the restore. Fencing (ADR 0008) will close this.
- **Restore tests.** A schedule can restore its latest backup every week into a scratch database, without a name on any network, count its tables, collections or keys against the numbers recorded with the backup, then remove it. Off by default, since a bucket can charge for what is read, and proposed when the schedule is created. A test that finds no room says so.
  - It runs on the database's own server, and nowhere else. That server is given the key of the backup target for it, and it has the data already. No other server ever gets that key for a test. Without room there, the test says so.
  - It follows the first good backup of the schedule once a week has passed since the last test, so it needs no second time of its own.
  - Its container has no network at all, and no other container mounts its volume.
  - It takes one processor and 1 GiB at most, or what the engine needs to start. With as much as the database has, most small servers would never have room for a test, and it would slow the database that serves. A backup that needs more memory is reported as such, not as a bad backup.
  - It has three results. One that could not run (no room, a server that went away, an agent that stopped) says nothing of the backup, so it is _skipped_ and not failed. When two tests were due and none passed, the page says that the tests are late, as it does for backups.
  - Its volume is created as _scratch_, a mark Docker cannot change later. `RemoveVolume` needs no token for a scratch volume, and for no other. This is the one exception to rule 7 (a deletion is confirmed by a person): such a volume never held anything but a copy of a backup.

### 8. Deleting

- **A database** goes in two steps on one screen: back it up first (proposed, with the age of the last good backup shown), then type its name.
  - It is refused while a serving release refers to it, naming the applications.
  - Its server must be connected: on that confirmation, the control plane signs the `volume.remove` token for that one volume, and the agent checks it within its 5 minutes. The container goes first, then the volume.
- **A volume** is deleted the same way, only once detached, and not while it is copied. It stays listed until its server says the data is gone, with the reason when it could not.
  - The confirmation is for that volume, by its id. The control plane then signs the one the agent checks, for the volume's name in Docker: the user never sees it.
  - On a server that was removed, only its record can go. The data stays on that disk, and the dialog says so.
- **Backups outlive what they copy.** The dialog counts those that stay in the bucket. They remain listed and restorable until someone deletes them, each with a confirmation.

| What is removed                     | What happens to its data                                                                                                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An application                      | Its volumes are detached and stay. The dialog lists them with their sizes.                                                                                                                                                                                                                             |
| An environment                      | Refused while it holds a database or a volume (there is no such command yet).                                                                                                                                                                                                                          |
| A server                            | The dialog lists the databases and volumes it holds and the age of their backups. The request names each volume by its id: one that misses any is refused with their names. They stay on its disk and keep running (rule 10). Shipkeep marks them _lost_, and their backups can be restored elsewhere. |
| An organization                     | Refused while it has servers (ADR 0037), so nothing is running. The purge deletes the rows and the targets' identities. Objects stay in the customer's bucket, readable with the recovery key alone, which the page says. The export lists them, without keys.                                         |
| A suspended account or organization | Databases keep running, and scheduled backups too: they protect what exists and start no new work. Everything else waits.                                                                                                                                                                              |

### 9. Disk

- Nothing bounds a Docker volume on the default ext4 server, as for the writable layer (ADR 0022). Shipkeep measures, reserves and warns. It does not claim a hard limit.
- **A declared size:** `disk` for a database (10 GiB by default) and `volumes[].size` for a volume (5 GiB by default).
- **Measured.** Every 10 minutes, the agent asks Docker for the size of its volumes and reports them.
- **Reserved.** Placement subtracts from the free disk what each volume has not used yet of its size, plus the 2 GiB margin. A server never promises the same gigabyte twice.
- **At 80 %** of its size, or of the server's disk, the database, its server and the Overview show a warning. **Past its size,** a database is never stopped for it, since that would turn a warning into an outage: its server takes no new placement until the size is raised or the data reduced.
- **When the disk is full,** pulls and builds fail saying so, applications above their budget stop (ADR 0022), and the engine does what it does: PostgreSQL stops rather than lose a write, and starts again once there is room. A backup still works while the engine runs, as it writes nothing on the server.

### 10. Contract changes

Each pull request marked "action" below carries the `security-review` label and malicious inputs for every field (rule 2).

- `ContainerSpec`: `network_aliases` (at most 2, on an ordinary network only, each a label or a name under `.internal`) and `shm_bytes` (PostgreSQL needs more than Docker's 64 MiB; counted in the memory limit).
- `ConfigureDatabase`, a new action: engine, container, database, the whole set of logins. Names match `^[a-z][a-z0-9_]{0,30}$`, passwords a fixed alphabet and length, so that nothing in the SQL needs escaping. For MySQL, MariaDB and Redis, and for them alone, the same name twice is one login with two passwords, the new one first: their rotation has no second login. PostgreSQL refuses it.
- `EnsureVolume.must_exist`: the server made the volume before, so an agent that does not find it creates nothing and fails with `volume_missing`. `EnsureVolume.scratch`, `BackupVolume.pause`.
- `S3Target`: the public key, the identity (redacted), the first line of the archive (redacted), the part size. `presigned_url` and `encryption_key_ref` are deprecated and stay unset.
- `RestoreDatabase`: the archive's size, beside its SHA-256: a restore asks for ranges, and knows an object of another size before it reads it. Its `confirmation_token` is read by nothing. For MySQL and MariaDB, and for them alone, `login` is the application's login (redacted): a restore runs under it, and these engines let only their administrator in without a password. `RestoreVolume` has the same size, and no login.
- `ConfigureDatabase`, `DumpDatabase` and `RestoreDatabase`: `administrator_password` (redacted), for Redis, and refused for the others.
- `NodeFacts`: `kernel_upstream_version` and `cpu_features`, for what an image needs of its server.
- `TransferResult`: the number of parts and the counts for restore tests.
- `gateway.proto`: `SignTransfer`, and the volumes' sizes in state reports.
- The agent gains `filippo.io/age` (BSD-3-Clause) and, for S3, plain HTTPS to signed URLs, without an SDK. The API gains `@aws-sdk/s3-request-presigner` (Apache-2.0).

## Consequences

- An application can keep its data, with a database beside it, backed up to a bucket the user owns and restored anywhere, before v0.1.0.
- **v0.1.0 waits for it.** The release takes longer, and betas carry each step as it lands.
- An application with a volume has downtime at each deployment, and one replica. The answer is to keep state in a database or an object storage.
- A database's server is a single point of failure. What was written since the last backup is lost with it. There is no point-in-time recovery.
- A database and its applications may have to share a server until the private network is up.
- The control plane can read backups. This is weaker than the instance backup (ADR 0026), and is the price of restores without a person. Keeping the recovery key is the user's part.
- A wider agent: one new action, four that existed only in the contract, a cryptographic library and outbound HTTPS to buckets. It stays a closed list of typed actions, without a shell.
- New tables (`databases`, `database_logins`, `volumes`, `backup_targets`, `backup_schedules`, `backups`), all under row security, in the purge and in the export of ADR 0037. SPEC grows with each pull request.

## Alternatives considered

- **Databases declared in `shipkeep.yml`.** One more thing in the file, but a removed line or a reverted commit would then mean a deletion, and two applications could not share one.
- **A database as an ordinary application with a volume.** No new model, but no credentials, no consistent backup and no restore: the user does it all by hand, as with a Compose file.
- **The password in `POSTGRES_PASSWORD` and its equivalents,** as platforms commonly do. It stays in `docker inspect` for ever, and no longer matches after a rotation.
- **The application as the engine's superuser,** as Coolify does. Extensions outside the trusted list would work. A leaked connection string would then run programs in the container.
- **Backups through the control plane.** No signed URL, but it would carry every customer's data, and would be the bottleneck.
- **S3 credentials on the servers.** Simpler uploads, but one compromised server could delete every backup.
- **Many signed URLs inside the action.** No new call, but thousands of URLs valid for hours, for a size nobody knows in advance.
- **A key that only the user holds.** The control plane could then read nothing, but every restore would ask for the key, and no restore test could run. The archive format allows it later, per target.
- **`tar` in a helper container.** It runs a program as root on the user's data and pulls an image for it. The container that never starts does neither.
- **Reading volumes from the host's disk.** The agent runs as `shipkeep`, not as root, and cannot open Docker's data directory.
- **Overwriting on a restore (ADR 0013).** Half the disk, but a failed restore leaves neither the old data nor the new.
- **Stopping a database above its size.** It protects the neighbours by breaking what matters most.
- **Physical backups and WAL archiving.** Point-in-time recovery, for PostgreSQL alone, with far more to keep right. After v0.1.0.
- **Valkey instead of Redis.** BSD-3-Clause and a compatible protocol, but not what people ask for by name, and the dumps of the two no longer load in each other. It can come as a sixth engine on the same templates.

## Order of work

Each row is one pull request under 500 changed lines, generated code aside, or is split. **Action** marks those that change the agent's action list or what an action does. The volumes' issue is #732.

| #   | Task  | Pull request                                                                                                      | Action | Its tests                                                                                  | What it unlocks                         |
| --- | ----- | ----------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------ | --------------------------------------- |
| 1   | M5.0a | The `volumes` table, row security, purge and export; one replica in both validators; affinity for several volumes |        | Shared fixtures, properties of the scheduler, tenant isolation                             | Nothing visible                         |
| 2   | M5.0b | The `stopping` stage, the maintenance page meanwhile, the previous container started again on failure             |        | Planner: never two releases at once; a failure at each stage                               | `deploy.strategy: recreate`             |
| 3   | M5.0c | `EnsureVolume` and mounts in the pipeline; `volumes` accepted                                                     |        | Golden vectors; real Docker: data survives a deployment, a rollback and a restart          | **Applications that keep their data**   |
| 4   | M5.0d | Volume sizes in state reports, reservation, warnings                                                              |        | Invalid sizes in a report; placement on a nearly full server                               | Section 9                               |
| 5   | M5.0e | Detached volumes, `volume.remove`, the dialogs of section 8 (API, web, CLI)                                       |        | Wrong name, replayed token, another tenant's volume                                        | Volumes complete                        |
| 6   | M5.1a | `network_aliases` and `shm_bytes`                                                                                 | Yes    | Malicious aliases and sizes; the routed network refuses them                               | Row 9                                   |
| 7   | M5.1b | `ConfigureDatabase` for PostgreSQL, execs with standard input                                                     | Yes    | Malicious names and passwords; real PostgreSQL; nothing in `inspect`, arguments or logs    | Row 9                                   |
| 8   | M5.1c | The catalogue, the `databases` tables, shared names, allocations of databases                                     |        | Digests for both architectures; a name taken by an application                             | Row 9                                   |
| 9   | M5.1d | Create, start, stop and restart: worker, placement, names on both kinds of network, routes                        |        | Whole life against real agents; restart without the control plane                          | A PostgreSQL through the API            |
| 10  | M5.1e | `databases` accepted: connection string, placement on its server, redaction                                       |        | Missing reference, name conflicts, unreachable server, a password in a log line            | **PostgreSQL from an application**      |
| 11  | M5.1f | Deletion, rotation, minor update                                                                                  |        | Deletion while used; a rotation under load loses no connection                             | Its whole life                          |
| 12  | M5.1g | Databases pages (the mockups' screens 04 and 13), CLI `db`                                                        |        | Browser tests                                                                              | The Preview label goes                  |
| 13  | M5.2a | Backup targets, their keys, the test on save (API, web)                                                           |        | Private, redirected and rebound addresses; secrets in errors                               | Row 16                                  |
| 14  | M5.2b | `SignTransfer`, the copy lane, age and the multipart client in the agent                                          | Yes    | Another server's action, part out of range, forged host, storage that fails midway         | Row 15                                  |
| 15  | M5.2c | `DumpDatabase` for PostgreSQL                                                                                     | Yes    | Malicious names; a dump killed midway never completes                                      | Row 16                                  |
| 16  | M5.2d | "Back up now": states, completion, retries, reasons                                                               |        | The control plane killed at each step; size and SHA-256 compared                           | **A first backup**                      |
| 17  | M5.2e | Schedules, missed runs, retention                                                                                 |        | Clock changes, overlap, the last good backup kept                                          | Nightly backups                         |
| 18  | M5.2f | Backups in the web (screens 04, 13 and 16) and the CLI, the Overview                                              |        | Browser tests                                                                              | Visible failures                        |
| 19  | M5.3a | `RestoreDatabase` for PostgreSQL                                                                                  | Yes    | Forged, older, cut and changed archives; a target that is not empty                        | Row 20                                  |
| 20  | M5.3b | Restore into a new database on any server, and in place                                                           |        | A failure at each step leaves the old database serving; wrong name typed                   | **PostgreSQL restored anywhere**        |
| 21  | M5.3c | Restores in the web and the CLI                                                                                   |        | Browser tests                                                                              | The deletion dialog's "back up first"   |
| 22  | M5.3d | `BackupVolume` and `RestoreVolume`, `pause`, moving an application                                                | Yes    | Hostile archives: absolute paths, links out, devices, sizes; the agent killed while paused | **Volumes backed up and moved**         |
| 23  | M5.3e | Scratch volumes and weekly restore tests                                                                          | Yes    | A scratch mark forged or added later; a test that fails is shown                           | Backups proved                          |
| 24  | M5.1h | MariaDB and MySQL, with their dumps and restores                                                                  | Yes    | The same suite on each; views and routines with a definer                                  | Two engines                             |
| 25  | M5.1i | Redis                                                                                                             | Yes    | The same suite; the append-only trap of the lab                                            | One engine                              |
| 26  | M5.1j | MongoDB                                                                                                           | Yes    | The same suite; the administrator's password nowhere                                       | The five engines                        |
| 27  | M5.3f | Guides, hand restore with the recovery key, acceptance on real servers and a real bucket                          |        | Reboot, full disk, lost server, restore on another                                         | #228, #229 and #230 closed, then v0.1.0 |

- Rows 1 to 5, 6 to 8 and 13 to 14 do not wait for one another.
- **Betas** are worth a tag after 5 (volumes), 12 (PostgreSQL) and 21 (its backups and restores). Each needs the maintainer's go-ahead.
- The agent's rows reach servers through its upgrade (ADR 0028). The control plane sends nothing new to an older agent: it names the servers to upgrade.

## Choices accepted with this decision

The maintainer accepted these on 2026-12-19:

- **Who can open the backups:** the control plane and the user (section 6), not the user alone. Whoever holds the control plane can then read them.
- **MongoDB** is offered on self-hosted installations at once, and on Shipkeep Cloud only once a lawyer has read section 13 of the SSPL.
- **An application with a volume** stops, then starts, at each deployment (section 1).

This ADR also assumes:

- **Redis 8.2 under the AGPLv3,** and Valkey later if asked for.
- **v0.1.0 does not promise databases across servers:** on the same server always, and on others where the private network is up, whose own acceptance (#224, #225) does not hold the release.
- **No email when a backup fails** before the alerts of M6.3: it is shown in red everywhere, and M6.3 comes first after v0.1.0.
- **Three earlier rules bend,** as the sections say: a restore never overwrites (ADR 0013), a scratch volume needs no confirmation (rule 7), and a suspended organization keeps its scheduled backups (ADR 0037).
