# ADR 0042: Several GitHub Apps per organization

- Status: Accepted
- Date: 2026-12-24
- Amends: ADR 0031 (an organization had one GitHub App)

## Context

Each organization creates its own GitHub App (ADR 0031). The App is private, so only the GitHub account it was created on can install it, and an organization had one App. All its repositories therefore had to belong to one GitHub account.

People do not work that way. A team invites someone whose repositories are on another account. A freelancer deploys their own projects beside those of a client's GitHub organization. The only way out was to move the repositories to one GitHub organization, or to make a second Shipkeep organization, with its own servers.

## Decision

**An organization has several GitHub Apps, each private, one for each GitHub account it deploys from.** The manifest flow, the permissions, the webhook URL and the storage of the secrets stay those of ADR 0031.

- **Adding.** An owner starts the flow again. It needs no confirmation, since it takes nothing away. An organization has at most 10 Apps.
- **Each installation belongs to one App.** `github_installations` names it. A token for an installation is asked for with the key of that App and no other.
- **Webhooks.** Every App of an organization delivers to the same URL. The control plane looks for the App whose secret signed the body, among those of the organization. A delivery then speaks for that App alone: it cannot change an installation of another one, nor push through it.
- **Whose an installation is.** The first App that speaks of an installation has it recorded as its own, which is a claim and no proof: a signature does not show that GitHub installed that App. When another App then delivers for it, the control plane asks GitHub as that App. An installation has one App, so if GitHub answers, the record is corrected, a removal included; otherwise the delivery changes nothing. GitHub is not asked while nothing is contested.
- **Coming back from GitHub.** The identifier in the URL is still only a question. The control plane asks as the App the installation is recorded for, then as each other App of the organization, the latest first, until one is answered: GitHub answers an App about its own installations only.
- **Replacing** names the App it replaces, beside the typed confirmation, and leaves the others as they are.
- **Removing.** An owner removes an App with its name typed (`github_app.remove`). Its key and secrets are deleted and its installations end, in one transaction. Applications that follow their repositories keep running, as when an App is replaced (#844).
- **One App that fails does not hide the others.** When an App was deleted on GitHub, or GitHub does not answer for it, the repositories of the others are still listed.
- **Flows.** Each owner has their own flow under way, so two people can connect their accounts at the same time.
- **Who.** Only owners add, replace and remove Apps (`integration.manage`), as before.

The database holds these rules too. The runtime role deletes an App only when a confirmed flow replaces it, or when a confirmation of its removal was spent, and it changes none.

## Alternatives considered

- **A public App.** One App would serve every account. But anyone on GitHub could then install it, and GitHub would send the control plane the pushes of strangers. Each would have to be told apart from the organization's own accounts, on a route that takes no session.
- **One webhook URL per App.** The URL would name the App, and no search would be needed. But the manifest carries the URL before GitHub has given the App an identifier, and the Apps that exist already deliver to the organization's URL.
- **Choosing the App by the `X-GitHub-Hook-Installation-Target-ID` header.** GitHub does not sign it. Ten signatures of a body of at most 1 MiB cost a few milliseconds, so there is nothing to gain by relying on it.
- **Letting admins add an App.** They can deploy already, and an App they add brings only repositories of an account they control. It is left out for now, because it widens who may connect an outside service. It can be added without changing the data.

## Consequences

- Someone who joins an organization connects their own GitHub account once an owner has made them an owner. Otherwise the owner shares a GitHub organization with them, as before.
- Whoever holds an App's webhook secret can sign what they like with it. What they sign reaches the installations of that App only: one it claims from another App comes back to that App with its next delivery, or when an owner comes back from GitHub.
- An installation's App is known from the first delivery, or from GitHub's answer, which prevails. The installations recorded before this decision belong to the App that was in place, the only one there was.
- GitLab, Gitea and Bitbucket (#841) will be further sources beside these Apps.
