---
title: Install on an is*hosting VPS
description: Order a VPS at is*hosting, point a domain at it, install Shipkeep on that single machine, and deploy a first application.
---

This guide goes from an empty order form to an application served over HTTPS, on one is\*hosting VPS that runs both the control plane and your applications. [Install](/start/install/) stays the reference, for any provider: this page adds what is particular to this one.

:::note[is\*hosting sponsors Shipkeep]
is\*hosting provides the server this guide was written on, and the link to order one, below, is an affiliate link: the project's maintainer earns a commission on orders made through it. Shipkeep runs the same way on any Ubuntu 24.04 server.
:::

## Before you start

- **A domain** whose DNS records you can change. This guide uses `shipkeep.example.com` for Shipkeep, and `app.example.com` for the application.
- **A terminal with SSH** on your computer, and a password manager.
- **Backups in mind.** Shipkeep is in beta, and a bug can still lose data: keep a copy of what you put on this server. [Step 7](#7-keep-it-safe) says how.

## 1. Order the server

Open <a href="https://ishosting.com/affiliate/ODM1MyM2" rel="sponsored noopener">is\*hosting</a> (affiliate link), open its **VPS** page, and configure a Linux VPS:

| Setting          | Choose                           | Why                                                                                                                                                                      |
| ---------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plan             | **Medium** (3 vCPU, 4 GB, 40 GB) | One machine for everything needs at least 2 CPUs and 3 GiB of memory. 1 GiB and half a CPU stay for Shipkeep. Medium exists with Xeon or Ryzen processors: either works. |
| Location         | The one closest to your visitors | Shipkeep does not depend on it.                                                                                                                                          |
| Operating system | **Ubuntu 24.04**, plain          | It is the system the installer supports. The menu can start on an older version, so check it before you order.                                                           |
| Control panel    | None                             | A hosting panel takes ports 80 and 443, which Shipkeep needs. The same goes for the ready-made images.                                                                   |
| IPv4 address     | **One, always**                  | It is an option of the plan. Without it, most visitors cannot reach your applications.                                                                                   |

New is\*hosting customers get 20% off their first VPS with the code `SHIPKEEP20`.

## 2. Sign in to the server

Once the server is ready, its address, its user and its password are in your client area. The user of our server was `root`. Copy your SSH key to it, so that you no longer need the password:

```sh
ssh-copy-id root@<server address>
ssh root@<server address>
```

If you have no SSH key yet, create one on your computer first, with `ssh-keygen -t ed25519`.

Then, on the server, check the system and install its updates:

```sh
. /etc/os-release && echo "$PRETTY_NAME"
apt update && apt upgrade -y
```

The first line must start with `Ubuntu 24.04`: a point release, such as `Ubuntu 24.04.3 LTS`, is the same system. If the updates ask for a restart, run `reboot` and sign in again.

## 3. Point the domains at it

Where your domain's DNS is managed, add two `A` records to the server's IPv4 address:

| Type | Name                   | Value              |
| ---- | ---------------------- | ------------------ |
| `A`  | `shipkeep.example.com` | `<server address>` |
| `A`  | `app.example.com`      | `<server address>` |

Our server had no IPv6 address. If yours has none either, leave no `AAAA` record on these names: visitors and Let's Encrypt would try an address that does not answer.

The installer checks that the first name resolves, so wait until this prints the server's address:

```sh
getent ahostsv4 shipkeep.example.com
```

## 4. Install Shipkeep

1. On the server, download the latest prerelease and check its signature, as steps 1 and 2 of [Install the control plane](/start/install/#install-the-control-plane) say. Go on only after `Verified OK`.
2. Run the installer:

   ```sh
   sudo ./shipkeep-control-plane/install.sh
   ```

3. Answer its questions:
   - **Run applications on this machine too?** Yes, the default.
   - **The DNS name:** `shipkeep.example.com`.
   - **The email address and the password** you will sign in with. Nothing is sent to that address, and the password has 15 characters or more.
   - **The first organization:** your name, or your team's.

The installer adds Docker, starts the control plane, makes the machine its own first server, and waits for the HTTPS certificate. On our server it took 4 minutes, and ended with `Shipkeep is running at https://…`.

If it stops, it says why, and [Troubleshooting](/start/install/#troubleshooting) has the usual reasons. The most common one is a DNS name that does not point at the server yet.

## 5. Sign in and save the key

1. Open `https://shipkeep.example.com` and sign in.
2. Open **Servers**: this machine is listed as `ready`.
3. [Back up the key-encryption key](/start/install/#back-up-the-key-encryption-key) in your password manager. It decrypts every secret Shipkeep stores, and it cannot be recreated.

## 6. Deploy a first application

Follow [First deployment](/start/first-deployment/), with `app.example.com` as the domain. To build your own repository instead, see [Deploy from GitHub](/guides/deploy-from-github/).

A Medium leaves about 3 GiB of memory for your applications and databases. An application takes 512 MiB unless its [`resources`](/reference/shipkeep-yml/) say less, such as 128 MiB for a small web server. While a new version replaces the old one on this machine, both need their room: 1 GiB for an application that takes 512 MiB. A deployment that does not fit is refused, and says what is missing.

## 7. Keep it safe

- **Turn off password sign-in over SSH** once your key works, as the [Ubuntu documentation](https://documentation.ubuntu.com/server/how-to/security/openssh-server/) says. Shipkeep itself never signs in over SSH.
- **Back up off the server,** to an S3-compatible storage at another provider: a copy kept on the same VPS goes away with it. There are two kinds, and you need both.
  - [Nightly backups](/start/install/#nightly-backups) save Shipkeep itself: its settings, its users and its secrets.
  - [Backups of databases and volumes](/guides/back-up-and-restore/) save what your applications store. The nightly ones do not hold it.
- **Upgrade from the web interface.** The server's page in **Servers** offers each new release. See [Upgrade](/start/install/#upgrade).
- **If you filter ports**, on the server or at the provider, leave 80 and 443 open to everyone. Open 7443, and UDP 51820 for the private network, only when you [add a second server](/start/install/#add-a-server).

## What was tried on is\*hosting

On 21 and 22 December 2026, on a Medium VPS in Germany (Ubuntu 24.04, IPv4 only):

- the installation from the bundle of `v0.1.0-beta.5`, in 3 minutes 54 seconds, with its public certificate;
- the upgrade to `0.1.0-beta.6` from the web interface, in 30 seconds, of which the interface was unavailable for about 14 while the application kept answering;
- an upgrade cut in the middle on purpose, then started again by hand: it put the previous release back in 20 seconds, with nothing lost. Since `0.1.0-beta.7`, it starts again by itself;
- a restart of the server, after which everything answered again within 42 seconds.

If something differs on yours, open a [test report](https://github.com/shipkeepdev/shipkeep/issues/new?template=test-report.yml).
