---
title: Your account and API tokens
description: Turn on two-factor authentication, end the sessions you do not recognize, create an API token that does only what it should, and export or delete your account.
---

Your account page has all of this. Open it from your name, at the bottom of the menu.

## Turn on two-factor authentication

Whoever has your password can then do nothing without your phone.

1. Open **Security**, select **Set up two-factor authentication**, and enter your current password.
2. Copy the **Authenticator setup key** into an authenticator application, as a time-based code: six digits, every 30 seconds.
3. Enter the code it shows.
4. Save the recovery codes somewhere else than on that phone. They are shown once, and each one signs you in once without the authenticator.

Turning it on or off, and replacing the recovery codes, signs out your other sessions and stops your API tokens.

If you lose the phone and the recovery codes, nobody can turn it off for you, not even the owner of the organization.

## Check your sessions

**Sessions** lists the browsers signed in to your account, with their address and when each was last active. **Sign out** ends one, and **Sign out every other session** ends all but yours.

A session ends by itself after 12 hours without use, and after 7 days in any case.

## Change your password

Under **Account**, **Change your password** sends a link by email. When the installation sends no email, whoever runs it sets a new one, as [Accounts without email](/start/install/#accounts-without-email) says. A password has 15 characters or more. Changing it signs out your other sessions.

## Create an API token

A token lets the CLI, a script or a CI job act for you, with less than your own rights.

1. Open **API tokens**, then **Create API token**.
2. **Token name**: the tool that uses it. Give each tool its own, so that you can stop one alone.
3. **Expires after**: 1, 7, 30 or 90 days. **The default is 7 days**: after that the tool stops working until you give it a new token.
4. **Access**: an organization, then a project, then an environment. The narrower, the better.
5. **Permissions**: nothing is selected at first. What is offered depends on the access you chose: deploying and setting secrets need an environment.
6. Confirm with your password, and your two-factor code if you have one.

The token is shown once. Copy it into a password manager, or into the secrets of your CI: never in a repository.

On an environment's page, **Create an API token for this environment** opens the same form with the access filled in.

| For                             | Access          | Permissions                                                                                           |
| ------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------- |
| A CI job that deploys           | an environment  | Read environments, applications and deployments; Change applications and deploy them                  |
| A script that also sets secrets | an environment  | the same, and Set and remove secrets                                                                  |
| An AI assistant                 | an environment  | **Select what an AI assistant needs** chooses them, as [its guide](/guides/use-an-ai-assistant/) says |
| An export of the audit log      | an organization | Read and export the audit log                                                                         |

- **A token never does more than you.** If your role shrinks, so does what your tokens can do.
- **It cannot** add people, connect GitHub, add or order a server, open a terminal, upgrade the control plane, or create another token.
- You can have 50 active tokens.

To stop one at once, **Revoke** it. A token that leaked is to be revoked first, then replaced. The administrators of a project see the tokens tied to it, under **API tokens** on its page, and can revoke them.

## Export or delete your account

Both are under **Danger zone**.

- **Export my data** gives a JSON file: your account, its sessions, its tokens, its memberships and its events, without any secret.
- **Delete my account** ends your sessions and your tokens at once. The account is erased seven days later: until then, signing in lets you keep it. If you are the only owner of an organization, hand it over or delete it first.
