---
title: Watch an application
description: Follow a deployment, read and search the logs, see CPU, memory, requests and response time, and open a terminal in the container.
---

Everything on this page is on the application's own page, in its tabs. Nothing is to be installed: each server's agent sends the logs and the measurements to the control plane, over the connection it already has.

## Follow a deployment

**Deployments** lists them all, newest first, with who or what started each one. **Details** opens one:

- its steps, with the time each took, and the action that each server ran;
- the output of the build, then of the `release` command, as they run;
- when it failed, the reason in words.

While one runs, **Cancel deployment** stops it. Before the traffic switches, a deployment that fails or is cancelled leaves the previous release serving.

To see what each server was asked to do, whatever the deployment, open **Configuration**, then **Agent actions**.

## Read the logs

**Logs** shows what the application writes to its standard output and its standard error, newest first. New lines appear by themselves, until you select **live** to pause.

- **All**, **stdout** and **stderr** choose the stream. Each line says which replica wrote it: `r0` is the first.
- **Search the logs** finds the lines that contain a text. Capital letters count.
- The page shows the last hour. Lines are kept for 30 days, and the [API](https://github.com/shipkeepdev/shipkeep/blob/main/docs/SPEC.md) reads any period among them.

An application that writes its logs to a file shows nothing here: make it write to its standard output.

When the control plane is down, nothing is lost at once: each agent sends the lines it has not sent yet when it connects again, as long as Docker still holds them on the server.

:::caution[Secrets in the logs]
The value of a secret, and the password inside a connection string, are replaced by `[redacted]` before a line leaves the server. This does not cover a value of fewer than 8 characters, nor one that the application changes before it prints it, in Base64 for example. Everyone who can see the environment can read its logs.
:::

## See the metrics

**Metrics** draws four charts, over 1 hour, 24 hours or 7 days:

- **CPU**, in cores, and **Memory**;
- **Requests** per second, with the 5xx errors in red;
- **Response time**, on average.

The agents measure every 30 seconds, and the measurements are kept for 30 days. Requests and response time come from Caddy, so an application without an address has none.

A server's page has its CPU, its memory, its disk and its network. A database's page has its CPU and its memory, and its own **Logs**.

There are no alerts yet: nothing warns you by email or in a chat when an application stops or a disk fills up. They are planned. The **Overview** and each server's page show the warnings meanwhile.

## Open a terminal

**Terminal**, then **Connect**, opens a shell in the first replica: to run a migration by hand, look at a file, or reach a database with the client that the image holds.

- It goes through the agent, never through SSH, and no port is opened.
- The image must have `sh`. The smallest ones, such as `scratch` and distroless images, have none.
- Each line you type runs as a command. A program that takes over the screen, such as `vim` or `top`, does not work there.
- A session ends after 30 minutes. You can have four at once.
- The audit log records that a session was opened, and by whom. It does not record what was typed.

In a [protected environment](/guides/people-and-roles/#protect-an-environment), only an administrator opens one. An API token never does.

What you change in the container is lost at the next deployment, outside a [volume](/guides/application-volumes/).

There is no terminal on the server itself, by design: the agent runs a closed list of actions, and none of them gives a shell on the host.
