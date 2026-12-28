---
title: People and roles
description: Add people to your organization, choose what each one may do in a project or an environment, protect production, and read the audit log.
---

People belong to an organization. Two roles, owner and administrator, act everywhere in it. A member sees nothing until you give them a role on a project or an environment.

## Add someone

The person first needs an account, with a verified email address. Shipkeep sends no invitation yet.

- **When the installation sends email**, they sign up themselves.
- **When it does not**, whoever runs the control plane creates the account, as [Accounts without email](/start/install/#accounts-without-email) says.

Then, as an owner or an administrator:

1. Open **Members & access**, then **Add a member**.
2. Give their **Email**, and choose their **Role**: `Owner`, `Admin` or `Member`.
3. Confirm with your password, and your two-factor code if you have one. Then **Add member**.

## Choose their role

| Role in the organization | What it may do                                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner**                | Everything. Alone, an owner connects GitHub, orders servers at a provider or deletes them there, upgrades the control plane, exports or deletes the organization, and makes another owner. An organization always has at least one. |
| **Admin**                | Everything else: adding and removing servers, registries, backup storage, projects, people, and every environment, the protected ones included.                                                                                     |
| **Member**               | Reads the organization's name. The rest comes from the roles below.                                                                                                                                                                 |

For a member, open the project or the environment, then **Members**. Under **Give someone a role**, enter their email and choose:

| Role in a project or an environment             | `viewer` | `developer`      | `admin` |
| ----------------------------------------------- | -------- | ---------------- | ------- |
| See applications, deployments, logs and metrics | yes      | yes              | yes     |
| Deploy, roll back, change the configuration     | no       | not if protected | yes     |
| Set secrets                                     | no       | not if protected | yes     |
| Open a terminal in a container                  | no       | not if protected | yes     |
| Create environments, change their settings      | no       | no               | yes     |
| Delete an application, a volume or a database   | no       | no               | yes     |
| Give roles there, and read its audit events     | no       | no               | yes     |

Creating an environment takes the `admin` role on the whole project. Nobody reads the value of a secret back, not even an owner.

**A role on an environment replaces the one on its project, there.** It can give more, or less: a `developer` of the project with the `viewer` role on `production` only reads there.

## Protect an environment

In a protected environment, only administrators deploy, set secrets and open a terminal, and a push to GitHub deploys nothing by itself. Turn it on when you create the environment, or later on its page, under **Settings**, **Protected**. Production is a good place for it.

## Change a role, or remove someone

- **In the organization**: **Members & access**, then the buttons at the end of the person's line.
- **In a project or an environment**: **Members**, then **Remove role**. To change a role, give the new one.

Any of these ends the person's sessions and stops their API tokens at once. They sign in again with what is left to them.

To hand the organization over, open **Organization**, **Danger zone**, then **Transfer ownership**: an administrator becomes an owner, and you become an administrator.

## Read the audit log

Each change is recorded, with who made it, when, and from where. If it cannot be recorded, the change is refused. Nothing in the interface or the API changes or deletes a line.

Owners and administrators open **Audit log**:

- **People's changes** shows what members, API tokens and the operator of the installation did. **Everything** adds what the agents and Shipkeep did.
- **Filter** by exact action, such as `deployment.created`, by target, by actor, or between two dates.
- Select a line to see its details.
- **assistant (MCP)** and **command line** are what used an API token, when the program said so. The name of the token and who made it are written below.
- **Export as JSON Lines** gives a file with the same filters, for another tool. It holds up to 10,000 events: take a shorter period for older ones.

Reading is not recorded, logs and configurations included.
