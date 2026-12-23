---
title: Use an AI assistant
description: Let Claude Code, Cursor or another assistant deploy your project to your servers, explain a failed deployment and roll back, over the Model Context Protocol.
---

The `shipkeep` CLI holds a server for the [Model Context Protocol](https://modelcontextprotocol.io) (MCP), which most coding assistants speak. Yours can then deploy the project you are working on, say why a deployment failed, and return to the release before.

It runs on your machine, started by the assistant's program, and does only what the API token you give it allows. None of its tools deletes anything, and none gives or takes the value of a secret.

:::note[What has been tested]
New in `v0.1.0-beta.8`. The program is tested against a real control plane and its database in continuous integration, and what reads GitHub against a stand-in. On a real server, a script that speaks the protocol as an assistant does deployed an application, saw a wrong release fail while the one before kept serving, and rolled back. No assistant has been used there yet. The [README](https://github.com/shipkeepdev/shipkeep#what-works-today) keeps this status up to date.
:::

## 1. Make a token for it

Open your account page, then **API tokens**, and create one for this assistant alone.

1. **Token name.** The assistant's name. With a token of its own, you can stop this assistant without stopping the others.
2. **Access.** Your organization, then a project, then one environment. Start with one that serves nobody, such as `staging`.
3. **Expires after.** 7 days by default: then the assistant stops working, until you give it a new token. Choose up to 90 days.
4. **Permissions.** Choose **Select what an AI assistant needs**. It selects four rights: read and change the applications of this environment, and read its project and your organization. For an assistant that only reads, clear _Change applications and deploy them_.

Add nothing else. No tool sets a secret or deletes anything, so the token would hold these rights for nothing. [Your account and API tokens](/guides/account-and-tokens/#create-an-api-token) says the rest about tokens.

:::caution[Who can deploy can read the secrets]
A deployment can use the secrets of its environment, and print them in its logs. This is true of a person and of an assistant alike. For production, give a token that only reads.
:::

## 2. Log in

Install the CLI from the [latest release](https://github.com/shipkeepdev/shipkeep/releases), then:

```sh
shipkeep login --url https://shipkeep.example.com
```

It asks for the token, and keeps it in a file that only you can read. The assistant's own configuration then holds no token.

If you use the CLI with another token already, give this one to the assistant's program instead, in the variables `SHIPKEEP_URL` and `SHIPKEEP_TOKEN`. Most programs keep them in clear in their configuration file: never commit that file.

## 3. Add it to your assistant

With Claude Code:

```sh
claude mcp add --scope user shipkeep -- shipkeep mcp
```

Other programs take the same command in a configuration file, whose place their documentation gives. Most use this form:

```json
{
  "mcpServers": {
    "shipkeep": {
      "type": "stdio",
      "command": "shipkeep",
      "args": ["mcp"]
    }
  }
}
```

Two flags, added after `mcp`, keep these tools to less than the token allows: `--env` with the identifier of one environment, and `--read-only`. They do not limit the token itself.

## 4. Ask

> Deploy this project to staging with Shipkeep.

The assistant asks Shipkeep what it finds in the repository, and writes the `shipkeep.yml` in your copy of the code. You review it and push it. The assistant then creates the application, deploys it, follows the deployment and gives you the address. The repository has to be [connected to your organization](/guides/deploy-from-github/#1-connect-github) first. An application that runs an existing image needs no repository.

> The last deployment of web failed. Why?

It reads the steps, the cause and the output of the build or of the application.

> The new version of web behaves badly. Go back to the one before.

It lists the deployments, with the commit and the image of each, and says which one it returns to. The next push to the branch deploys the current code again, so correct it first. After a deployment that _failed_, there is nothing to return from: what ran before still serves.

When the application needs a secret, the assistant names it, with the command and the page where you give its value. Do not paste it in the conversation.

## What it cannot do

- **Delete.** Asked for it, it gives you the page where you do it yourself.
- **Read or set a secret's value.**
- **Create a project, an environment or a server, or change who has access.**
- **Write to your repository.** You push, with your own rights.

The [decision record](https://github.com/shipkeepdev/shipkeep/blob/main/docs/adr/0040-mcp-server-in-the-cli.md) lists its 17 tools. One of them, which lists your servers, needs a right that can also remove them: the selection leaves it out.

## What to know before you use it

- **A text can mislead an assistant.** Logs, build output and repositories can hold words written by strangers, and an assistant may take them for instructions. Shipkeep marks such text as data, which lowers the risk and does not remove it. What holds is the token: with these tools, at worst, the assistant deploys something in the environments that it reaches.
- **An assistant that can run commands has all of the token.** Most coding assistants can. After `shipkeep login`, they can also run the rest of the CLI, and `--read-only` changes nothing to that. With _Change applications and deploy them_, that includes stopping an application or a database of this environment, and changing a database's size or password. It does not include deleting them or their data. For an assistant that should only read, clear this right on the token.
- **What it reads leaves your machine** when its model runs elsewhere: configurations, names and logs.
- **Its program decides what to ask you.** Shipkeep says which tools replace what runs, and most programs then ask before they use one. Do not allow these without being asked.

## See what it did, and stop it

The audit log shows **assistant (MCP)** for each thing it changed, with the name of its token and who made it. The program says that it is an assistant by itself: only the token is proven.

To stop it at once, revoke the token on your account page.
