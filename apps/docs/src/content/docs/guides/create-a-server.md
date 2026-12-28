---
title: Create a server at Hetzner
description: Connect your Hetzner project, order a server with its price in view, and find it ready in Shipkeep, without a terminal.
---

Without a server yet, order one from Shipkeep. It is created in your own Hetzner account, installs itself, and appears in **Servers**, ready to deploy. Hetzner bills you; Shipkeep takes nothing on it.

New in `v0.1.0-beta.13`; since `v0.1.0-beta.14`, the servers and their prices show before you connect your account. Hetzner Cloud is the only provider that Shipkeep orders from by itself so far. For a server at [Enzonic or is\*hosting](/guides/create-a-server-at-a-partner/), at another provider, or that you already have, you run a command on it: see [Add a server](/start/install/#add-a-server).

## Before you start

- You are an **owner** of the organization: an order spends money, so administrators cannot place one.
- You have an account at [Hetzner](https://console.hetzner.com/), with a way to pay.
- Your control plane is reached from the internet at an address in HTTPS: the new server calls it. It reaches `api.hetzner.cloud` on port 443, to order.

## 1. Connect Hetzner

1. In the Hetzner console, create a project for Shipkeep alone. A key opens its project only, so your other servers stay out of reach.
2. To enter the server yourself later, add your SSH public key to that project, under **Security**. Shipkeep has no SSH access to your servers.
3. Under **Security**, **API tokens**, create a token with the **Read & Write** permission.
4. In Shipkeep, open **Servers**, **Add a server**, then **Create a server** and **Hetzner**. Choose a server, then **Connect Hetzner to order it**. The prices there are those of the day your version was made: you see today's in the next step, before you order.
5. Paste the token, type your password, and your second factor if your account has one. Then **Connect Hetzner**.

The key is tried at once, and nothing is ordered. It is then encrypted for your organization, and never shown again.

## 2. Order the server

1. Choose a **Place** and a **Server**. Both come from Hetzner when the page opens, with their prices. A server that the place has no more of is **Sold out**. The one marked **Recommended** is the cheapest with 4 GB of memory or more, among those the place still has.
2. Give it a **Name**, and choose **Your SSH key**, or **None**.
3. Read **What you pay Hetzner**. It is the most that Hetzner bills for a month, public IPv4 address included, first without tax, then with it. Hetzner bills by the hour, even a server that is switched off, until it is deleted.
4. Type your password, then select **Order at … a month**.

Shipkeep reads the price again before it orders, and stops if it went up. It sends an order once: when Hetzner is slow to answer, it looks for the server, and never buys a second one by itself.

## 3. Wait for it

The page follows the server: created, started, installed, connected, then reached from the internet. There is no code to type, since the server is recognized by the address that Hetzner gave it. You can close the page.

Then continue with your [first deployment](/start/first-deployment/).

### If it does not arrive

- **A server answered from another address.** If it is yours, choose **Type its code**. The code is at the end of its log: `sudo tail /var/log/cloud-init-output.log`, over SSH or in the console of the Hetzner site.
- **Nothing came within the hour, or the installation stopped.** The server exists, and Hetzner bills it. The page offers two ways out: **Connect it by hand**, with a command to run on it, or delete it at Hetzner.
- **You closed the page.** **Servers** lists it under **Ordered at Hetzner, not in the list**, until it is connected or deleted.

## Delete it

Removing a server from Shipkeep leaves it at Hetzner, where it goes on costing. To stop paying for a server that you ordered here:

1. In **Servers**, open the server, then **Danger zone**, and select **Remove**. The page names the volumes that it stores.
2. Tick **Delete it at Hetzner too**, and type the server's name.

Its disk is erased with everything on it. Shipkeep asks again until Hetzner answers, and says **Deleted at Hetzner** only then. If the server is protected in the Hetzner console, Hetzner refuses: remove the protection there, and try again.

Shipkeep only deletes servers that it ordered.

## Disconnect Hetzner

In **Create a server**, **Hetzner**, open **Change the Hetzner key**, then **Disconnect Hetzner**. The key is deleted here, and your servers stay. Delete the token in the Hetzner console too. Without a key, Shipkeep can no longer delete a server there: do it in the console.
