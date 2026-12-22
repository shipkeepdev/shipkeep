---
title: Keep files
description: Give an application volumes that outlive its containers, back them up, restore them, and move the application to another server.
sidebar:
  order: 4
---

What a container writes is lost when it is replaced, at the next deployment. To keep files, such as uploads, give the application a volume.

For a database, do not use a volume of your own: [create a database](/guides/databases/) instead. The files of a running database are no good backup of it.

:::note[New, and not tried on real servers yet]
New in `v0.1.0-beta.4`. It is tested with real engines, a real Docker and an S3 storage, in continuous integration. With `v0.1.0-beta.6`, on a real server with a real S3-compatible bucket, a volume was backed up and restored in place, with the same files byte for byte.
:::

## Add a volume

In the application's `shipkeep.yml`:

```yaml
volumes:
  - name: uploads
    path: /var/www/uploads
    size: 10Gi
```

Deploy. Shipkeep creates the volume on the server of that deployment. From then on:

- **The application runs on that server,** with one replica.
- **Each deployment stops it for a moment.** Visitors see a maintenance page until the new release is healthy. Two releases never write the same files.
- **The files stay** through deployments, rollbacks and restarts. A rollback changes the code, never the files.

`size` is what the server keeps for the volume. Nothing stops a volume from growing past it. Shipkeep measures it about every ten minutes and warns from 80 %. Past its size, the application keeps running and its server takes nothing new. Raise `size` and deploy, or remove files.

The [reference](/reference/shipkeep-yml/#volumes) lists every field.

## Back it up

First [connect a storage](/guides/back-up-and-restore/#1-connect-a-storage). Then add a schedule to the volume, and deploy:

```yaml
volumes:
  - name: uploads
    path: /var/www/uploads
    size: 10Gi
    backup:
      schedule: '0 3 * * *'
      keep: 14
      pause: true
```

- `schedule` has the five fields of `cron`, in UTC: here, every day at 03:00.
- `keep` is how many backups stay, 14 by default.
- `pause` freezes the application while its files are read, 15 minutes at most. Without it, the files are read one by one while the application writes them. Set it for files that must agree with each other, such as an SQLite database.

The application's **Configuration** tab shows the backups, under **Persistent storage**. To make one now, select **Back up now** there, or use the CLI:

```sh
shipkeep volume list
shipkeep volume backup VOLUME_ID
```

The **Overview** shows the volumes whose backups are late, in red: two of their due times have passed without a good one.

### What is not backed up

- What the application writes outside its volumes.
- Its image and its `shipkeep.yml`. They are in your registry and your repository.
- The values of its secrets. They are in the [backup of Shipkeep itself](/start/install/#back-up-and-restore).
- Volumes without `backup`. Only a backup you ask for copies them.

## Restore

An administrator of the environment can restore.

1. Open the application's **Configuration** tab, then **Persistent storage**.
2. Select **Restore** beside a backup.
3. If the last good backup is too old, select **Back it up first** and wait until it has ended.
4. Type the name of the application, then select **Restore in place**.

The application goes on while the backup is brought back into a new volume. Shipkeep then deploys the application on it, and visitors see the maintenance page meanwhile. If that fails, the application starts again with the files it had.

The previous files stay on a detached volume, named with the date, until you delete it.

```sh
shipkeep volume restore cms --latest --confirm cms
```

`--from uploads=BACKUP_ID` takes an earlier backup instead of the latest one.

## Move to another server

An application with volumes moves with its backups. This is also how it comes back when its server is lost.

1. To lose nothing, stop the application, then back up each of its volumes.
2. Under **Persistent storage**, select **Move to another server**.
3. Choose the **Server**, and a backup for every volume.
4. Type the name of the application, then select **Move the app**.
5. Point its domains at the new server. Shipkeep changes no DNS record, and nobody reaches the application until then.

```sh
shipkeep volume restore cms --latest --server SERVER_ID --confirm cms
```

What the application wrote after those backups stays on the previous server, on detached volumes. If that server is lost, it is lost with it.

## Delete a volume

Removing a volume from `shipkeep.yml`, or deleting the application, deletes no file. The volume becomes detached, and stays on its server. If the application names it again, it finds its files as they were.

To delete the files, open the environment's page. **Volumes nothing uses** lists the detached volumes: select **Delete**. Shipkeep says how old the last good backup is, and how many stay in the bucket. Select **Back it up first** to make a last one, then type the name of the volume. Nothing brings the files back, except a backup.

```sh
shipkeep volume remove VOLUME_ID --confirm uploads
```
