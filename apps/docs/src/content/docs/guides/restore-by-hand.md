---
title: Restore by hand
description: Open a backup without Shipkeep, with the recovery key and the age program, then restore a PostgreSQL, MySQL, MariaDB, Redis or MongoDB database, or the files of a volume.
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

## 5. Redis

Redis only loads a backup when it starts without its append-only file. Start it that way first, with the backup in its volume. This needs about as much memory as the database had.

```sh
docker volume create restored-data
docker run --rm -i -v restored-data:/data redis:8.2 sh -c 'cat > /data/dump.rdb' < backup.data
docker run -d --name loading -v restored-data:/data redis:8.2 redis-server --appendonly no --save ''
until docker exec loading redis-cli ping | grep -q PONG; do sleep 1; done
```

Then have it write that file, wait until it has, and stop it:

```sh
docker exec loading redis-cli config set appendonly yes
until docker exec loading redis-cli info persistence | grep -q 'aof_rewrite_in_progress:0'; do sleep 1; done
docker exec loading redis-cli info persistence | grep aof_last_bgrewrite_status
docker stop loading && docker rm loading
```

The line before the last must say `ok`. Do not go on otherwise: Redis would start empty, without a word.

A backup of Redis holds no login. Make one, then start the server that your application will use:

```sh
echo "REDIS_PASSWORD=$(openssl rand -hex 16)" > restored.env
docker run --rm --env-file restored.env -v restored-data:/data redis:8.2 sh -c 'umask 077; printf "user default off\nuser app on >%s ~* &* +@all\n" "$REDIS_PASSWORD" > /data/users.acl; chown redis /data/users.acl; rm /data/dump.rdb'
docker run -d --name restored -v restored-data:/data redis:8.2 redis-server --appendonly yes --save '' --aclfile /data/users.acl
```

Wait until it has read everything, then look at what came back:

```sh
until docker exec --env-file restored.env restored sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" exec redis-cli --user app ping' | grep -q PONG; do sleep 1; done
docker exec --env-file restored.env restored sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" exec redis-cli --user app info keyspace'
```

The login is `app`, and its password is `REDIS_PASSWORD` in `restored.env`.

## 6. MongoDB

MongoDB needs a processor with AVX, and the versions below do not start on Linux 6.19.0 to 7.0.13. If the container stops at once, `docker logs restored` says so: use another machine.

Start a server of the same version, `mongo:9.0` or `mongo:8.0`: MongoDB supports no other. It is a replica set of one member, as it was, so that transactions work:

```sh
cat > restored.env <<EOF
MONGO_INITDB_ROOT_USERNAME=root
MONGO_INITDB_ROOT_PASSWORD=$(openssl rand -hex 16)
APP_PASSWORD=$(openssl rand -hex 16)
EOF
docker run --rm -v restored-data:/data/db mongo:9.0 bash -c 'umask 077; openssl rand -base64 756 > /data/db/restored.key; chown mongodb /data/db/restored.key'
docker run -d --name restored --env-file restored.env -v restored-data:/data/db mongo:9.0 --replSet restored --keyFile /data/db/restored.key
until docker exec restored mongosh --quiet --nodb --eval '
  const root = "mongodb://root:" + process.env.MONGO_INITDB_ROOT_PASSWORD + "@127.0.0.1/?directConnection=true";
  const set = { _id: "restored", members: [{ _id: 0, host: "127.0.0.1:27017" }] };
  const admin = new Mongo(root).getDB("admin");
  admin.runCommand({ replSetInitiate: set });
  while (!admin.hello().isWritablePrimary) sleep(500);
' 2> /dev/null; do sleep 2; done
```

Restore into it:

```sh
docker exec -i restored sh -c 'umask 077; echo "password: $MONGO_INITDB_ROOT_PASSWORD" > /dev/shm/root.yaml; exec mongorestore --config /dev/shm/root.yaml --username root --authenticationDatabase admin --archive --oplogReplay --stopOnError --bypassDocumentValidation' < backup.data
```

Keep these options. `--oplogReplay` applies what was written while the backup was made: without it, the data is of no single moment. `--bypassDocumentValidation` lets in the documents that were there before the rules of their collection.

A line with `Failed:` means that the restore stopped there, and that the data is not whole. Otherwise the last line says how many documents came back. Make the login, and look at them:

```sh
docker exec restored mongosh --quiet --nodb --eval '
  const root = "mongodb://root:" + process.env.MONGO_INITDB_ROOT_PASSWORD + "@127.0.0.1/?directConnection=true";
  const app = new Mongo(root).getDB("app");
  require("fs").unlinkSync("/dev/shm/root.yaml");
  app.createUser({ user: "app", pwd: process.env.APP_PASSWORD, roles: ["readWrite", "dbAdmin"] });
  for (const name of app.getCollectionNames().filter((name) => !name.startsWith("system.")))
    print(name, app.getCollection(name).countDocuments());
'
```

The login is `app`, and its password is `APP_PASSWORD` in `restored.env`. The address of your application must end with `/app?directConnection=true`, as before.

## 7. The files of a volume

The backup is a `tar` archive. List it, then unpack it into a new Docker volume:

```sh
tar -tvf backup.data | head
docker run --rm -i -v restored-files:/data debian:trixie-slim tar --numeric-owner -xpf - -C /data < backup.data
```

Use GNU `tar` as root, as here. It keeps the owner, the rights and the date of each file. The `tar` of BusyBox and Alpine loses some of them.

Give that volume to the application's container, at the path its `shipkeep.yml` says.

## 8. Connect your application

The container of a restored database opens no port. Put your application's container on the same Docker network, or add `-p 127.0.0.1:5432:5432` to its `docker run` (3306 for MySQL and MariaDB, 6379 for Redis, 27017 for MongoDB). The login and the database are both called `app`, as before, but for Redis, whose databases have numbers. Only the password changed.

## 9. Clean up

Once the application works, save the passwords of `restored.env` in a safe place. Then delete the files in clear and the keys you copied here:

```sh
cd .. && rm -r restore
```
