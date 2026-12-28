---
title: Create a server at Enzonic or is*hosting
description: Order a VPS at Enzonic or is*hosting with the settings Shipkeep needs, run one command on it, and find it in Shipkeep.
---

Order the server on their site, run one command on it, and it appears in **Servers**, ready to deploy. This page says what to choose at each of them.

:::note[Enzonic and is\*hosting sponsor Shipkeep]
Both provide servers to the project. The link to is\*hosting below is an affiliate link: the project's maintainer earns a commission on orders made through it. Shipkeep runs the same way on any Ubuntu 24.04 server: see [Add a server](/start/install/#add-a-server).
:::

New in `v0.1.0-beta.13` in the web interface: **Servers**, **Add a server**, **Create a server**, then the provider. Since `v0.1.0-beta.14`, its servers show there with their prices and the code of the offer. With an older version, choose the same settings and use the command it gives.

This page adds a server to a Shipkeep that already runs. To install Shipkeep itself on a first server, see [Install on is\*hosting](/guides/install-on-ishosting/).

## Order it

|                  | Enzonic                                                                     | is\*hosting                                                                                                        |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Where            | <a href="https://vps.enzonic.com/" rel="sponsored noopener">Enzonic VPS</a> | <a href="https://ishosting.com/affiliate/ODM1MyM2" rel="sponsored noopener">is\*hosting</a>, then its **VPS** page |
| Plan             | **VPS M** (2 vCPU, 4 GB, 60 GB)                                             | **Medium** (3 vCPU, 4 GB, 40 GB)                                                                                   |
| Operating system | **Ubuntu 24.04 LTS**                                                        | **Ubuntu 24.04**, without a control panel                                                                          |
| IPv4 address     | **Dedicated IPv4**, an option of the smaller plans                          | **One**, an option of the plan                                                                                     |
| Offer            | `SHIPKEEP40`: 40% off monthly plans for 6 months                            | `SHIPKEEP20`: 20% off your first VPS                                                                               |

- **4 GB of memory** lets the server build your applications. 2 GB is enough to run ready-made images.
- **The IPv4 address is not optional.** Visitors reach your applications on its ports 80 and 443. At Enzonic, a server without its own shares an address with other customers, and those two ports are not yours there.
- **The offers** are for new customers at is\*hosting, and once per account at Enzonic, where the code does not combine with another offer.

In Shipkeep, open **Servers**, **Add a server**, then **Create a server** and the provider. Its servers show with their prices, and **What you pay** adds up the month, with the IPv4 address when the provider publishes its price. It also shows the code of the offer, to copy, and what the month costs with it. **Order at …** opens the provider's page on the server you chose. The prices are those of the day your version was made: what counts is that page.

You pay the provider, and the server is in your account there. Shipkeep adds nothing to the price, and cannot order, stop or delete the server.

## Run the command

1. Back in Shipkeep, the page shows the command. If you closed it, choose the provider again, then **I already have it: show the command**. It holds no secret, and works for an hour.
2. Open a terminal on the server:
   - **Enzonic:** the **Terminal** tab of the server, in their panel, opens one in your browser. Wait until the dedicated IPv4 is attached: it usually takes minutes, and up to 48 hours when none is free.
   - **is\*hosting:** its address, its user and its password are in your client area. From your computer, `ssh <user>@<address>`.
3. Paste the command. The terminal then shows a code of six letters.
4. Type the code in Shipkeep, check the name and the public address, and confirm.

The public address must be the server's own. At Enzonic, that is the dedicated IPv4.

The page follows the installation, then checks that visitors can reach the server. If it says that they cannot, see [Open ports 80 and 443](/start/install/#open-ports-80-and-443).

## Keep only your SSH key

The first password of a server was made by someone else, and servers on the internet receive password attempts all day. Turn passwords off as soon as your key works. Shipkeep never signs in over SSH, so nothing changes for it.

1. From your computer, copy your key, then check that a new connection no longer asks for the password:

   ```sh
   ssh-copy-id <user>@<address>
   ssh <user>@<address>
   ```

2. On the server, refuse passwords:

   ```sh
   echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/00-keys-only.conf
   sudo sshd -t && sudo systemctl restart ssh
   ```

3. Leave that terminal open, and check from another one that you can still connect.

`sudo sshd -T | grep -i passwordauthentication` must answer `passwordauthentication no`.

## Stop paying for it

Removing a server from Shipkeep leaves it at the provider, which goes on billing it. Move or delete its applications, remove it in the **Danger zone** of its page in **Servers**, then cancel it in your account at the provider.
