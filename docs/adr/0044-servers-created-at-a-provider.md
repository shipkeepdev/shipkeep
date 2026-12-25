# ADR 0044: Creating a server at a provider

- Status: Proposed
- Date: 2026-12-24
- Builds on: ADR 0043 (a server presents itself, and an administrator confirms it)

## Context

Someone without a server leaves Shipkeep to get one: an account, a choice among dozens of types, an SSH key, a firewall, then a terminal. The first person outside the project to deploy spent 34 of their 42 minutes there.

Providers sell servers through an API that takes a first-boot script. Since ADR 0043 the command that adds a server holds no secret and works as such a script. What is missing is the order itself.

An order spends the money of the person who owns the account, and a server goes on costing until somebody deletes it, even stopped or forgotten.

## Decision

**An owner connects a provider, chooses a server with its price in view, and confirms the order. The server arrives by itself.** Hetzner Cloud comes first. Nothing is asked of a provider until an organization connects it.

### The key

1. An owner pastes a key of the provider (`integration.manage`, with password and second factor). It is encrypted for the organization (SPEC 9), never shown again, never logged and never sent to a server.
2. The page asks for a project of its own at the provider. A Hetzner key opens one project and nothing else: a leaked key then reaches the servers Shipkeep created, and not the others.
3. The key is tried before it is kept, for reading and for writing. A key that only reads is refused at once, not at the first order. Trying it creates nothing at the provider.
4. Removing the key deletes it here. The servers stay, and the page says that they still cost.

### The order

5. Places, types and prices come from the provider when the page opens. Shipkeep keeps no price list. A type that cannot run Shipkeep, or that the place no longer has, cannot be chosen.
6. The page shows what will be paid each month as the provider computes it, public IPv4 address included, says whether tax is in it, and that the provider sends the bill.
7. Ordering takes an owner (`billing.manage`), their password and second factor. The confirmation names the type, the place and the price. The control plane reads the price again right before it orders, and refuses if it went up.
8. **An order is sent once.** It is recorded first, and the server carries the record's identifier as a label. When the answer is lost, the control plane looks for that label. It never sends the order again by itself. An organization has one order in progress at a time, until the provider's answer is known. When no server carries the label ten minutes later, nothing was bought. When the key that could tell is gone, the page says that it does not know.

### The server

9. The order opens a pairing, and its command is the first-boot script. The provider keeps that script and the server can read it, so it holds no secret.
10. **The order is the confirmation.** The name, the password and the second factor were given with it, so nobody types a code. The control plane accepts the server that presents itself from the IPv4 address or the IPv6 network that the provider gave to the server ordered. It reads that address from the provider, never from the server. A request from any other address waits for its code, as before.
11. The page follows the order until the server is ready. A server that has not presented itself within the hour is shown as such, with two ways out: delete it at the provider, or connect it by hand.
12. The control plane holds no SSH key. The owner can choose public keys that the provider already has. Without one, the provider makes a root password; the control plane drops it from the answer unread.

### The end

13. Removing a server from Shipkeep does not delete it at the provider. The page says that it still costs, and offers the deletion apart, unchecked, with its own confirmation token (rule 7).
14. Only a server that Shipkeep ordered can be deleted, found by its identifier at the provider and its label together.
15. **A server is deleted at its provider only once it has left Shipkeep.** Its removal here names the volumes it holds, and nothing goes around that. A server connected by hand is still the one that was ordered: the address it enrolls from tells, even when nobody declared it. The deletion takes an owner, as the order did. It is asked again until the provider answers, and is called done only when the provider deleted the server, or when the key it was ordered with no longer shows it: another key may open another project.

### The calls

The control plane calls one fixed HTTPS host per provider, follows no redirect, and bounds the time and the size of each answer. The list of calls is closed: read places, types, prices and public keys, try a key, order a server, read it, delete it. Errors become sentences of ours; the provider's text is never shown as it is, since it may repeat a request.

Another provider is another adapter behind the same port. It qualifies when its API takes a first-boot script, gives the price and gives the server's address.

### The providers that do not qualify

16. **A provider whose API takes no first-boot script is guided.** The page says what to choose there and links to it, then gives the command of ADR 0043. The control plane calls nothing at that provider and holds no key for it. It can neither order there nor delete.
17. A provider that sponsors the project is named as such beside the choice. The link on the page is a plain one, without an affiliate code. Offers are in the documentation, which changes without a release.

## Alternatives considered

- **Accepting whichever server knows the reference.** The provider keeps the first-boot script, and any program on the server can read it. The address is what a stranger cannot take.
- **Typing the code for an ordered server too.** The code is in a terminal that nobody has opened. It stays as the way out when the address does not match, as behind a proxy that hides it.
- **A join token in the first-boot script.** It would be a secret kept by the provider, valid when the server happens to start (ADR 0043).
- **SSH from the control plane**, as other platforms do once the server exists. The control plane holds no SSH key (rule 4).
- **Ordering through an API that takes no first-boot script.** The server would arrive empty, and somebody would still open a terminal on it: a key that spends money, kept to save one form.
- **Letting administrators order.** They manage servers, but the bill is the owner's. Opening this later takes nothing from anyone; closing it would.
- **Deleting at the provider by default.** It would save money, and one day lose somebody's data.

## Consequences

- From an account at the provider to a server ready to deploy without opening a terminal.
- The control plane holds a key that can spend money. Whoever takes both the database and the KEK can order servers with it, up to the limit the provider sets on the account. The threat model names it.
- Prices, types and places are always the provider's own, so the page needs the provider to answer. Adding an existing server never depends on it.
- An installation that connects no provider makes no new outbound call.
