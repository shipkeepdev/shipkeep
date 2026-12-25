---
title: Deploy from GitHub
description: Connect GitHub, choose a repository, and deploy it with one confirmation. Shipkeep proposes the shipkeep.yml, then deploys each push to its branch.
---

Choose a repository: Shipkeep reads it, proposes the `shipkeep.yml` it lacks, and deploys it. The file then lives in the repository. Shipkeep builds the image from there, deploys each push to the branch, and writes a change made in the web UI back, as a pull request or a commit.

New in `v0.1.0-beta.8`: before it, the repository had to hold its `shipkeep.yml` first.

:::note[What has been tested]
On real servers, with github.com itself: the organization's App created and installed, a public and a private repository built with their Dockerfile, a push that deploys, and the state shown on the commit. With `v0.1.0-beta.12`, a repository without a `shipkeep.yml` was deployed from this page, built with Railpack, and Shipkeep opened the pull request that adds the file. Nixpacks has built in continuous integration only. The [README](https://github.com/shipkeepdev/shipkeep#what-works-today) keeps this status up to date.
:::

## Before you start

- The control plane answers on a public name, with HTTPS: GitHub sends each push to it.
- You are an owner of the organization, to connect GitHub. Deploying a repository then needs the right to create a project, or to deploy to the environment you choose.
- A server is `ready`, and has the builder, which the installer adds. A server installed before `v0.1.0-alpha.8` gets it with `--migrate yes`, as [Upgrade](/start/install/#upgrade) says; until then a build there fails with "The server's builder does not answer".

GitHub is the only Git provider for now. GitLab, Gitea and Bitbucket are planned.

## 1. Connect GitHub

An organization has a private GitHub App for each GitHub account it deploys from. The App reads only the repositories you install it on. It asks GitHub to read and write the repositories' contents (to read `shipkeep.yml` and write changes back), to open pull requests and to set commit statuses, and it receives their pushes.

1. Open **Integrations**. Under **Connect a GitHub account**, choose where GitHub creates the App: **My GitHub account**, or **A GitHub organization**, whose name you give.
2. Select **Create the GitHub App**, and confirm on GitHub. GitHub then sends you back to Shipkeep, which keeps the App's keys encrypted.
3. Select **Install on repositories**, and choose on GitHub the repositories to deploy from. They then appear under the account.

### Another GitHub account

New in `v0.1.0-beta.12`: before it, an organization had one App, so all its repositories had to belong to one GitHub account.

Select **Connect another GitHub account** and follow the same steps, signed in to GitHub with that account. An organization can have 10. When you choose a repository to deploy, those of every account are listed together.

If the account belongs to a colleague, make them an owner in **Members & access**: they then connect it themselves. Only owners add, replace or remove an App.

### Replace or remove an App

Select **Manage** on the account's row. Both ask for the App's name, and list the applications they concern. Those keep running, but stop following their repositories.

- **Replace** is for an App deleted on GitHub, or whose key may be known to someone else. GitHub creates a new one on the same account or another. Install it, then connect the applications again, on the same page.
- **Remove** erases the App's key and secrets from Shipkeep. The App itself stays on GitHub, where you delete it in its settings.

## 2. Choose the repository

Open **Applications**, then **New application**. Under **GitHub repository**, select **Choose a repository**, then the one to deploy. Shipkeep reads it through GitHub's API: nothing is cloned, and nothing in it runs. The page then shows what it found:

- **The build.** The repository's `Dockerfile`: when there are several, choose one. Without any, [Railpack](https://railpack.com) builds an application in Node.js, Python, Go or PHP.
- **The port.** With a Dockerfile, the one it gives in `EXPOSE`; when it names several, choose the one visitors reach. Without a Dockerfile, the usual one of the language: 3000 for Node.js, 8000 for Python, 8080 for Go and 80 for PHP. Except for PHP, the application receives it in `PORT`, and has to listen on it.
- **The start command**, asked only when nothing in the repository says how a Node.js or Python application starts.
- **The variables** that `.env.example` names, or `.env.sample`, `.env.template`, `.env.dist` or `env.example`. The values written there are never taken into Shipkeep.
- **The files to keep**, from `VOLUME` in the Dockerfile: they go in a [volume](/guides/application-volumes/), which survives each deployment.

When a repository has several applications, choose the one to deploy, and come back for the others. A Compose file is not deployed yet.

If the directory has a `shipkeep.yml`, it is used as it is, and only the secrets it names are asked for.

## 3. Answer what is left

**What happens next** lists what is missing before **Deploy** can be selected.

- **Variables.** Each is a **Secret**, kept encrypted in Shipkeep, a **Plain value**, written in `shipkeep.yml`, the connection string of a [database](/guides/databases/) of the environment, or **Left out**. **Paste a .env** fills them in at once: it is read in your browser, and sent only when you deploy.
- **Where it goes.** An existing project and environment, or new ones. A new environment deploys each push at once, unless you turn **Deploy each push** off: an administrator then deploys each one.
- **How the file is written.** Shipkeep proposes a `shipkeep.yml`, which **See the file** shows. By default it opens a pull request that adds it. A new project can choose **A commit on the branch** instead.

## 4. Deploy it

Select **Deploy**. The project, the environment and the application are created, the file is written on GitHub, and its commit is deployed. You do not need to merge the pull request first. The deployment's page opens:

1. **Build**: the replicas are placed on servers with room for them, then the server of the first one fetches the repository at that commit, builds the image in a rootless BuildKit, and pushes it to the installation's registry. The page shows the build's output as it runs; later, **Details** on the application's **Deployments** tab opens it again.
2. The replicas start, are checked, and take the traffic, as in [First deployment](/start/first-deployment/#3-deploy-it). If nothing answers on the port, the deployment fails, and names the port that does answer when it is a usual one.

A build reaches public addresses only. When it fails, the deployment says why, and the release before it keeps serving.

Until the pull request is merged, the application's page says so, because a push deploys nothing yet. If somebody closes it, or if GitHub refuses the change, the page says why, shows the file to copy, and can open another pull request.

## Its address

An application deployed this way asks for an address (`auto_domain` in its `shipkeep.yml`), unless you turn **Public address** off.

- **HTTPS, under your own domain.** On the server's page, **Domain for applications**, then **Set**. Type a domain such as `apps.example.com`, create the one wildcard record it shows at your DNS provider, and select **Check and save**. Each application of that server then answers at its own name under it, and Caddy obtains the certificate.
- **Plain HTTP, to try it.** Without that domain, it answers on a test address made from the server's public address, through the public service [sslip.io](https://sslip.io). Nothing is encrypted there: use it for tests only.

Both need the server's **Public address**, which its page suggests and an administrator confirms, and ports 80 and 443 open in [its two firewalls](/start/install/#open-ports-80-and-443). When a firewall drops visitors, the application's page says so. To use a name of your own for one application, see [Give it a domain](/start/first-deployment/#4-give-it-a-domain).

## A `shipkeep.yml` of your own

You can write the file yourself, before or after:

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
- `build.target` is the stage of the Dockerfile to build, by the name after `AS` in its `FROM` line. Without it, the last stage is built. New in `v0.1.0-beta.11`: earlier releases refuse the field.
- `build.args` are passed to the build. They are not secrets: their values are in the file.
- `build.type: image` works too: the application then runs the image the file names, and builds nothing.

**Several applications from one Dockerfile.** Give each its own `shipkeep.yml`, in a directory of its own, such as `apps/api/shipkeep.yml` and `apps/worker/shipkeep.yml`. Both build from the root, and each names its stage:

```yaml
version: 1
name: shop-worker
build:
  type: dockerfile
  target: node-app
  args:
    APP: worker
run:
  port: 3001
```

The [reference](/reference/shipkeep-yml/) lists every field. For a file with another name, choose the project and the environment, open **The application is in another directory**, then select **Give its path**.

## 5. Deploy on every push

Once the branch has the file, a push to it deploys the application. Shipkeep asks GitHub for the head of the branch, reads its `shipkeep.yml`, and deploys that commit, so an older push that arrives late deploys nothing.

- In a protected environment, a push deploys nothing by itself: an administrator deploys the commit with **Deploy**.
- While the application is in maintenance, a push deploys nothing either, even in an environment that is not protected. Leaving maintenance serves the same release again: select **Deploy** afterwards to deploy the pushed commit.
- A **Roll back** returns to an earlier release with the image it built, without building again.

## 6. Change `shipkeep.yml` from the web UI

The file in the repository stays the source of truth. On the application's **Configuration** tab, select **Edit shipkeep.yml**, then **Review changes**:

- By default, **Open a pull request** writes the change to a branch of its own, in a pull request into the application's branch. Merging it deploys the change, unless the environment is protected.
- When the project's **Settings** set **Changes to shipkeep.yml** to **Commit directly**, the button is **Commit to** and the branch's name: it writes the change there, and its push deploys it, unless the environment is protected. If GitHub protects the branch, a pull request is opened instead.

## With the CLI

`shipkeep deploy` sends a local `shipkeep.yml`, so it serves applications that run an image, not those from GitHub. For an application from GitHub, `shipkeep status` follows its deployments, and `shipkeep rollback --app <name>` returns to an earlier release. See the [CLI reference](/reference/cli/).
