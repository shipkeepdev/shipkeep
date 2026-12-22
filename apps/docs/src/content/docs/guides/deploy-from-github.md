---
title: Deploy from GitHub
description: Connect the organization's GitHub App, build an application from its repository with a Dockerfile, Railpack or Nixpacks, and deploy each push to its branch.
sidebar:
  order: 1
---

An application created from a GitHub repository takes its `shipkeep.yml` from that repository. Shipkeep builds its image from the repository, deploys each push to its branch, and writes a change made in the web UI back to the repository, as a pull request or a commit.

:::note[What has been tested]
On real servers, with github.com itself: the organization's App created and installed, a public and a private repository built with their Dockerfile, a push that deploys, and the state shown on the commit. Railpack and Nixpacks have built in continuous integration only, and a pull request opened from the web UI has been tested against a stand-in for GitHub. The [README](https://github.com/shipkeepdev/shipkeep#what-works-today) keeps this status up to date.
:::

## Before you start

- The control plane answers on a public name, with HTTPS: GitHub sends each push to it.
- You are an owner of the organization, to connect GitHub. Creating an application from a repository and deploying it then need the right to deploy to its environment, as for any application.
- A project and an environment exist, as in [First deployment](/start/first-deployment/#1-create-a-project-and-an-environment), and a server is `ready`.
- The servers have the builder, which the installer adds. A server installed before `v0.1.0-alpha.8` gets it with `--migrate yes`, as [Upgrade](/start/install/#upgrade) says; until then a build there fails with "The server's builder does not answer".

GitHub is the only Git provider for now. GitLab, Gitea and Bitbucket are planned.

## 1. Connect GitHub

Each organization has its own private GitHub App, which reads only the repositories you install it on. It asks GitHub to read and write the repositories' contents (to read `shipkeep.yml` and write changes back), to open pull requests and to set commit statuses, and it receives their pushes.

1. Open **Integrations**. Under **GitHub App**, choose where GitHub creates it: **My GitHub account**, or **A GitHub organization**, whose name you give.
2. Select **Create the GitHub App**, and confirm on GitHub. GitHub then sends you back to Shipkeep, which keeps the App's keys encrypted.
3. Select **Install on repositories**, and choose on GitHub the repositories to deploy from. They then appear under **Repositories**.

## 2. Put a `shipkeep.yml` in the repository

The file names the application and says how to build it:

```yaml
version: 1
name: web
build:
  type: dockerfile
  context: .
  dockerfile: Dockerfile
run:
  port: 3000
  healthcheck:
    path: /health
```

- `build.type` is `dockerfile`, `railpack` or `nixpacks`. Railpack and Nixpacks find out how to build the code themselves, and take no `dockerfile`.
- `build.context` is the directory the build reads, the repository's root by default. `build.dockerfile` is read inside it, `Dockerfile` by default.
- `build.args` are passed to the build. They are not secrets: their values are in the file.
- `build.type: image` works too: the application then runs the image the file names, and builds nothing.

The [reference](/reference/shipkeep-yml/) lists every field.

## 3. Create the application

1. Open **Applications**, then **New application**. Choose the environment in the list at the top, then **GitHub repository** and **Configure**. The form **From a GitHub repository** opens alone.
2. Choose the **Repository**. The **Branch** is its default branch, and **Path of shipkeep.yml** is `shipkeep.yml`: change them if your file is elsewhere.
3. Select **Create and deploy**. Shipkeep reads the file at the head of the branch and checks it.

## 4. Deploy it

Creating the application deploys it at once, and that deployment's page opens. It deploys the commit the file was read at. To deploy again later, select **Application** on that page, then **Deploy** on the application's page:

1. **Build**: the replicas are placed on servers with room for them, then the server of the first one fetches the repository at that commit, builds the image in a rootless BuildKit, and pushes it to the installation's registry. The deployment's page shows the build's output as it runs; later, **Details** on the application's **Deployments** tab opens it again.
2. The replicas start, are checked, and take the traffic, as in [First deployment](/start/first-deployment/#3-deploy-it).

A build reaches public addresses only. When it fails, the deployment says why, and the release before it keeps serving.

## 5. Deploy on every push

From then on, a push to the branch deploys it. Shipkeep asks GitHub for the head of the branch, reads its `shipkeep.yml`, and deploys that commit, so an older push that arrives late deploys nothing.

- In a protected environment, a push deploys nothing by itself: an administrator deploys the commit with **Deploy**.
- While the application is in maintenance, a push deploys nothing either, even in an environment that is not protected. Leaving maintenance serves the same release again: select **Deploy** afterwards to deploy the pushed commit.
- A **Roll back** returns to an earlier release with the image it built, without building again.

## 6. Change `shipkeep.yml` from the web UI

The file in the repository stays the source of truth. On the application's **Configuration** tab, select **Edit shipkeep.yml**, then **Review changes**:

- By default, **Open a pull request** writes the change to a branch of its own, in a pull request into the application's branch. Merging it deploys the change, unless the environment is protected.
- When the project's **Settings** set **Changes to shipkeep.yml** to **Commit directly**, the button is **Commit to** and the branch's name: it writes the change there, and its push deploys it, unless the environment is protected. If GitHub protects the branch, a pull request is opened instead.

## With the CLI

`shipkeep deploy` sends a local `shipkeep.yml`, so it serves applications that run an image, not those from GitHub. For an application from GitHub, `shipkeep status` follows its deployments, and `shipkeep rollback --app <name>` returns to an earlier release. See the [CLI reference](/reference/cli/).
