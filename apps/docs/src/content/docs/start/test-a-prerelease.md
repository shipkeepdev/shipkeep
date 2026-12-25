---
title: Test a prerelease
description: Install a Shipkeep prerelease on servers you can afford to lose, try what the first stable version covers, and report what you find.
---

Before a stable version, Shipkeep publishes prereleases: betas while features land, then a release candidate (`-rc`), which becomes the stable version unless someone finds a blocking bug in it. This page is for anyone who wants to try one and say what happened. A report that says "everything worked" counts too: it tells which systems and providers Shipkeep has run on.

## Before you start

- **Servers you can afford to lose.** A fresh Ubuntu 24.04 virtual server is the simplest. A prerelease can have a bug that loses data: put nothing on it that you cannot rebuild.
- **A domain or a subdomain** whose DNS records you can change, for HTTPS.
- **About an hour** for the installation and a first deployment.
- **The latest prerelease**, from the [releases page](https://github.com/shipkeepdev/shipkeep/releases). Its notes say what changed and list the known issues: those need no new report.

## Install

Follow [Install](/start/install/), in either form:

- [One machine for everything](/start/install/#one-machine-for-everything): the control plane and the applications on one server, with at least 2 CPUs and 3 GiB of memory.
- A control plane, then one or more servers added as [Add a server](/start/install/#add-a-server) says.

Check the bundle's signature as step 2 of the installation says. If the check fails, stop there and report it.

## What to try

The first stable version covers the list below. Try what fits your use, in any order:

- The installation itself, in the form you chose.
- [Adding a server](/start/install/#add-a-server), by typing the code its terminal shows, or [creating one at Hetzner](/guides/create-a-server/), which bills you for it.
- [Deploying a container image](/start/first-deployment/), and [deploying from a GitHub repository](/guides/deploy-from-github/), above all one that has no `shipkeep.yml` yet.
- [An AI assistant](/guides/use-an-ai-assistant/) that deploys, explains a failure and rolls back.
- [A domain with HTTPS](/start/first-deployment/#4-give-it-a-domain) and [secrets](/start/first-deployment/#5-add-secrets).
- [Rolling back, stopping and starting](/start/first-deployment/#6-roll-back-stop-or-put-it-in-maintenance) an application, then deleting it.
- The application's **Logs** tab.
- A second server, then [moving an application](/guides/move-an-application/) to it.
- [A volume](/guides/application-volumes/) for an application.
- [A managed database](/guides/databases/): PostgreSQL, MySQL, MariaDB, MongoDB or Redis.
- [A backup](/guides/back-up-and-restore/) to your own S3 storage, and its restore on another server.
- [An upgrade](/start/install/#upgrade) to the next prerelease, once one is out.

## Report what you find

Open a [test report](https://github.com/shipkeepdev/shipkeep/issues/new?template=test-report.yml). It asks for the version, the form of installation, the system and the provider, what you tried and what happened. When something breaks, write one report per problem, with the steps that led to it.

- **Never paste a secret**: a join token, a password, the key-encryption key, a `.env` file, a private key, S3 credentials or a database URL with its password. Shipkeep keeps its own secrets out of its logs, but read what you paste.
- **A security vulnerability never goes in a public issue.** Report it privately, as the [security policy](https://github.com/shipkeepdev/shipkeep/security/policy) says.
- **A question** goes in the [Discussions](https://github.com/shipkeepdev/shipkeep/discussions).

Each report gets an answer. A bug it finds is fixed in a later prerelease, and the report says which one.
