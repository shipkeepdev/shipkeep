---
title: Back up and restore
description: Connect an S3 storage, back your databases up on a schedule, restore one into a new database or in place, and test the backups every week.
---

Shipkeep backs your databases up to an S3 storage of yours. Each backup is encrypted on the server of the database, before it leaves it. The storage only holds encrypted files, and your servers never get its access key.

This page is about databases. For the files of an application, see [Keep files](/guides/application-volumes/). To back up Shipkeep itself, see [Back up](/start/install/#back-up-and-restore).

:::note[What has been tested]
New in `v0.1.0-beta.4`. It is tested with real engines, a real Docker and an S3 storage, in continuous integration. With `v0.1.0-beta.6`, on a real server with a real S3-compatible bucket, every engine was backed up; PostgreSQL was restored into a new database and in place, MySQL, MariaDB and Redis in place, and MongoDB into a new database, each read back with what it held at the backup.
:::

## 1. Connect a storage

Any S3-compatible storage works: AWS, Scaleway, Backblaze and others. Use another provider than the one of your servers, or at least another region.

Make a bucket for the backups, and an access key for that bucket only. The key needs these permissions:

- `s3:PutObject` and `s3:GetObject`
- `s3:DeleteObject`
- `s3:AbortMultipartUpload`
- `s3:ListMultipartUploadParts` and `s3:ListBucketMultipartUploads`

Then, as an owner or an administrator of the organization:

1. Open **Integrations**, then **S3 storage**, and select **Add storage**.
2. Give it a **Name**, the **Endpoint**, the **Region**, the **Bucket** and, if you want one, a **Folder in the bucket**. The endpoint is the S3 address your provider gives, without the bucket.
3. Give the **Access key ID** and the **Secret key**.
4. Select **Test and save**. Shipkeep writes a small object, reads it back and deletes it. If a permission is missing, it says which one.

The first storage becomes the default one, where every backup goes. With several, **Make default** on another one sends the next backups there. Those already made stay where they are, and can still be restored.

If the test cannot find the bucket, the provider may want it in the host name: tick **The provider wants the bucket in the host name (virtual-hosted style)**.

### Save the recovery key

Shipkeep then shows the **recovery key**, once. It opens every backup sent to this storage, [without Shipkeep](/guides/restore-by-hand/). If the control plane is lost, nothing else opens them.

Select **Download as a file**, and keep the file in a password manager or another safe place. Do not keep it on the machine of the control plane, nor in the bucket. Then tick **I saved the recovery key outside this installation.** and select **Done**.

If you lost it before the first backup, delete the storage and add it again.

Backups outlive the organization: when you delete it, they stay in your buckets. Shipkeep then no longer has the keys that open them, and only the recovery key of each storage does. Check that you still have it before you delete an organization.

### Protect the backups from deletion

Whoever holds the access key can delete the backups. To prevent it, give the bucket a lifecycle rule or Object Lock, and a key without `s3:DeleteObject`. Then tick **The bucket removes old backups itself**. Shipkeep then deletes no backup: the rules of the bucket do.

### A storage on a private network

A storage must have a public address, unless whoever runs the installation opens a private one. That takes two settings: `SHIPKEEP_BACKUP_PRIVATE_NETWORKS` in the `.env` of the control plane, and `backup.private_networks` in the configuration of the agent on each server. It must answer over HTTPS in both cases.

## 2. Set a schedule

On the database's page, open **Backups**, then **Set a schedule**:

1. Choose **How often**, and the **Time (UTC)**. The page shows your own time beside it. **Another rhythm** takes the five fields of `cron`.
2. Choose the **Backups kept**, 14 by default. The older ones are deleted each time a new one succeeds. The last good one never is, nor those you make by hand.
3. Tick **Restore one into a scratch database every week, to check that it comes back**, if you want [weekly restore tests](#test-the-backups-every-week).
4. Select **Save the schedule**.

With the CLI, for every day at 02:00 UTC:

```sh
shipkeep backup schedule orders-db --cron "0 2 * * *" --keep 14 --restore-tests
```

The page shows the age of the last good backup, in red when two of them were missed. The **Overview** shows it too.

To back up now, for example before a risky change, select **Back up** at the top of the page, or run `shipkeep backup create orders-db`.

## Restore into a new database

This is the safe way: nothing is replaced.

1. On the database's page, open **Backups**, and select **Restore** beside a backup.
2. Leave **To a new database**. Select **Change its name, place or size** if you want another name, environment, server, version or size.
3. Select **Create** and the name.

The new database accepts connections once all of its data is there. To use it, change `ref` in the `shipkeep.yml` of your application, and deploy.

```sh
shipkeep backup list --database orders-db
shipkeep backup restore BACKUP_ID --as orders-test
```

The backups of a deleted database are on the **Databases** page, in the **Deleted** tab.

## Restore in place

The database keeps its name and its address, and goes back to the time of the backup. What was written since is no longer served. An administrator of the environment can do it.

1. Select **Restore** beside a backup, then **In place**.
2. Choose the **Server**, or leave it as it is.
3. Type the name of the database, then select **Restore in place**.

Shipkeep first restores the backup beside the database, which goes on. It then stops the database for the time of a restart, and starts it on the restored data. If that fails, the database starts again on the data it had.

The previous data stays on a detached volume, named with the date, until you delete it. So the server needs room for both.

```sh
shipkeep backup restore BACKUP_ID --in-place --confirm orders-db
```

## When a server is lost

Restore the last good backup in place, and choose another **Server**. The applications that use the database follow it there. Before anything starts, Shipkeep names those that cannot.

You lose what was written since that backup. With a backup every hour, that is about one hour. Shipkeep has no point-in-time recovery yet.

If the lost server comes back, its applications may write to the old database for a moment. Shipkeep stops that database as soon as the server connects.

## Test the backups every week

A backup is proved by a restore. With restore tests on, Shipkeep takes one backup a week, restores it into a scratch database, counts its tables (the keys of Redis, the collections of MongoDB), then deletes that database. The test runs on the database's own server, without a network, with 1 GiB of memory at most, or all that a Redis has.

It is off by default, since the whole backup is read from the bucket each time, and some storages charge for that.

| The page says                 | What it means                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **encrypted, verified**       | This backup came back, with as many tables as the database had.                                                                             |
| **would not come back**       | Restoring this backup failed, and the line says why. Do not count on it. Make another one, and look at the reason before you need it.       |
| **The last test was not run** | The server had no room, or went away. It says nothing about the backup. The next weekly test tries again.                                   |
| **no test has passed lately** | Two tests were due and none passed. Nothing proves your backups. Free some room on the server, or restore one into a new database yourself. |

The files of a volume have no restore test: no engine can say that they are complete.
