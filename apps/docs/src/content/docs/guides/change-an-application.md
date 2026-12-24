---
title: Change an application
description: Change the port, the domains, the variables, the replicas, the health check or the limits of an application, from forms or in its shipkeep.yml, then deploy the change.
---

The settings of an application are its `shipkeep.yml`. The forms of the web UI write that file for you: whatever you change there, you can read in the file, and the other way round.

## From the forms

1. On the application's page, open **Configuration** and choose a section.
2. Select **Edit settings**, and change what you need. You can go through several sections: the changes are kept together.
3. Select **Review changes**. It shows the lines that change in `shipkeep.yml`, and says what is not valid.
4. Save them:
   - For an application that runs an image, **Save configuration**, then **Deploy**. Saving alone changes nothing on your servers.
   - For an application from GitHub, **Open a pull request**, or **Commit to** the branch when its project says so. Merging or committing deploys the change, unless the environment is [protected](/guides/people-and-roles/#protect-an-environment).

| Section                   | What it holds                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **General**               | The port the application listens on, its start command, its release command, and how a deployment replaces the one before |
| **Source**                | The image, or the directory and the Dockerfile to build                                                                   |
| **Domains**               | The names it answers on, each with its certificate                                                                        |
| **Variables and secrets** | The values that are not secret, and the names of the secrets                                                              |
| **Persistent storage**    | Its [volumes](/guides/application-volumes/) and their backups                                                             |
| **Placement**             | How many replicas, and on which servers                                                                                   |
| **Health check**          | What a new replica must answer before it gets traffic                                                                     |
| **Resource limits**       | CPU, memory and disk of each replica                                                                                      |

## In the file

**Edit shipkeep.yml**, in the same place, opens the file itself, for what the forms do not offer. An application that runs an image can also be changed from your computer, with `shipkeep deploy`. One from GitHub is changed in its repository: a push deploys it.

The [reference](/reference/shipkeep-yml/) lists every field, with its limits.

## Give it a secret

The value never goes in the file.

1. On the environment's page, open **Variables and secrets**. Give a **Name** and a **Value**, then **Set secret**.
2. Add the name to the application, under **Variables and secrets**, and deploy.

To change the value, set it again under the same name, then deploy: a running container keeps the one it started with.

## Run more replicas

Set **Replicas** under **Placement**. Shipkeep spreads them over the servers that have room. Each server sends the traffic it receives to the replicas it runs itself, so point the domain only at servers that run the application.

- A deployment leaves the application on the servers that run it while they have room, so its domain keeps answering. To move it, name another server under **Placement**, deploy, then point the domain at that server.
- An application with a volume runs one replica.
- A server that is lost takes its replicas with it for now: moving them to another one by itself is planned.

## Set a health check

Without one, a replica of an application with a domain gets traffic as soon as its port opens. An application can open its port before it is ready, so give it a **Path** that answers `2xx` or `3xx` when it is, such as `/health`. If it does not answer in time, the deployment fails and the previous release keeps serving.

## Copy a whole environment

To try a change beside production, open the environment's page and select **Clone**. The applications and their configuration are copied into a new environment, and none is deployed.

Domains, the values of the secrets and data are not copied: set the secrets in the new environment before you deploy. An environment that holds an application from GitHub cannot be cloned yet.

## Undo a change

**Deployments**, then **Roll back** beside a release that worked, brings back its image and its configuration. See [Roll back, stop, or put it in maintenance](/start/first-deployment/#6-roll-back-stop-or-put-it-in-maintenance).

For an application from GitHub, the next push deploys the repository as it is: correct the file there too.
