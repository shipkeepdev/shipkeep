---
title: Restore by hand
description: Open a backup without Shipkeep, with the recovery key and the age program, then restore a PostgreSQL, MySQL or MariaDB database, or the files of a volume.
sidebar:
  order: 5
---

Use this page when the control plane is lost. As long as it runs, [Back up and restore](/guides/back-up-and-restore/) does all of this for you.

A backup is one file in your bucket, encrypted with [age](https://github.com/FiloSottile/age). Inside is what the engine's own tool wrote. So three things are enough: the bucket, the recovery key, and the tools of the engine.

## What you need

- **The recovery key**, in a file. It is the file you downloaded when you added the storage, `shipkeep-recovery-key-….txt`, or a file that holds the key you copied, `AGE-SECRET-KEY-PQ-1…`.
- **A way to read the bucket**: your provider's web page, or an access key that can list and read it.
- **age 1.3 or later.** Earlier versions do not know this kind of key. Check with `age --version`, since your distribution may have an older one. The [releases of age](https://github.com/FiloSottile/age/releases) have it for every system.
- **A Linux machine with Docker**, and free disk for three times the size of the backup.

Work in an empty directory that only you can read. The files you are about to make hold your data in clear.

```sh
mkdir -m 700 restore && cd restore
umask 077
cp ~/shipkeep-recovery-key-example.txt key.txt
```

## 1. Find the backup

Each database and each volume has its own folder, under the folder you gave the storage:

```text
databases/<database>-<id>/<time>-<backup id>-<attempt>.dump.age
volumes/<application>-<volume>-<id>/<time>-<backup id>-<attempt>.tar.age
```

The time is in UTC, such as `20261219T020000Z`. Take the latest, or the last one before the mistake you want to undo.

Download it from your provider's web page, as `backup.age`. Or use `curl`, which signs S3 requests itself. Put your access key in a file, and change the region:

```sh
cat > s3.conf <<'EOF'
aws-sigv4 = "aws:amz:eu-west-3:s3"
user = "YOUR_ACCESS_KEY_ID:YOUR_SECRET_KEY"
EOF
```

List the backups, then download one:

```sh
bucket=https://s3.eu-west-3.amazonaws.com/example-backups
curl -fsS -K s3.conf "$bucket?list-type=2&prefix=shipkeep%2Fdatabases%2F" | grep -o '<Key>[^<]*'
curl -f -K s3.conf -o backup.age "$bucket/shipkeep/databases/orders-db-…/20261219T020000Z-….dump.age"
```

One answer has at most 1,000 names. With more, put the folder of one database in `prefix`, with `%2F` for each `/`.

## 2. Decrypt it

```sh
age --decrypt --identity key.txt --output backup.clear backup.age
```

If `age` ends with an error, stop there. The file is incomplete or was changed, or the key is another storage's. Take an earlier backup.

The first line says what the backup is. The rest is the backup itself:

```sh
head -n 1 backup.clear
tail -n +2 backup.clear > backup.data
```

The line looks like `shipkeep-backup 1 019d… postgresql-17 fa4e…`: here, a PostgreSQL 17 database. `volume` means the files of a volume. Go on with the section it names.

## 3. PostgreSQL

Start a server of the same version, or a later one. For version 18, use `/var/lib/postgresql` instead of `/var/lib/postgresql/data`.

```sh
echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)" > restored.env
docker run -d --name restored --env-file restored.env -v restored-data:/var/lib/postgresql/data postgres:17
until docker exec restored pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done
```

Make the login and the database. The first command asks for a new password:

```sh
docker exec -it restored createuser -U postgres --pwprompt app
docker exec restored createdb -U postgres --owner app app
```

Restore into it, under that login, so that the application owns its data:

```sh
docker exec -i restored pg_restore -U app --dbname app --no-owner --no-privileges --exit-on-error --single-transaction < backup.data
```

It prints nothing when it went well. Look at what came back:

```sh
docker exec restored psql -U app app -c '\dt+'
```

## 4. MySQL and MariaDB

Start a server of the same version. For MariaDB, use `mariadb:11.8`, `mariadb-admin` and `mariadb` instead of `mysql:8.4`, `mysqladmin` and `mysql`.

```sh
cat > restored.env <<EOF
MYSQL_ROOT_PASSWORD=$(openssl rand -hex 16)
MYSQL_DATABASE=app
MYSQL_USER=app
MYSQL_PASSWORD=$(openssl rand -hex 16)
EOF
docker run -d --name restored --env-file restored.env -v restored-data:/var/lib/mysql mysql:8.4 --max-allowed-packet=1G
until docker exec restored mysqladmin ping -h 127.0.0.1 --silent; do sleep 1; done
```

Restore as `root`, since views, triggers and routines name the login that made them:

```sh
docker exec -i restored sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --binary-mode --max-allowed-packet=1G --default-character-set=utf8mb4 app' < backup.data
```

Keep these options. `--binary-mode` turns off the commands of the client itself, so that it only runs SQL. `--max-allowed-packet=1G`, on the server and on the client, lets large rows in.

It prints nothing when it went well. Look at what came back:

```sh
docker exec restored sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -uapp app -e "SHOW TABLES"'
```

The login is `app`, and its password is `MYSQL_PASSWORD` in `restored.env`.

## 5. The files of a volume

The backup is a `tar` archive. List it, then unpack it into a new Docker volume:

```sh
tar -tvf backup.data | head
docker run --rm -i -v restored-files:/data debian:trixie-slim tar --numeric-owner -xpf - -C /data < backup.data
```

Use GNU `tar` as root, as here. It keeps the owner, the rights and the date of each file. The `tar` of BusyBox and Alpine loses some of them.

Give that volume to the application's container, at the path its `shipkeep.yml` says.

## 6. Connect your application

The container of a restored database opens no port. Put your application's container on the same Docker network, or add `-p 127.0.0.1:5432:5432` to its `docker run` (3306 for MySQL and MariaDB). The login and the database are both called `app`, as before. Only the password changed.

## 7. Clean up

Once the application works, save the passwords of `restored.env` in a safe place. Then delete the files in clear and the keys you copied here:

```sh
cd .. && rm -r restore
```
