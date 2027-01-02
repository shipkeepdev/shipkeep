# ADR 0045: The map of an environment

- Status: Accepted
- Date: 2027-01-01
- Builds on: ADR 0034 (private networks), ADR 0038 (volumes, databases and backups)

## Context

The page of an environment lists its applications in a table, without its databases. Nothing says which application uses which database, which server holds what, or what would stop with a server. People open each page and keep the rest in their head.

Other platforms answer with a canvas where people draw the links. Such a drawing describes an intention: a link creates no access, and nothing removes it when the configuration changes. Shipkeep does not need it. Each `shipkeep.yml` names the domains and the databases of its application, and the control plane knows where every replica runs.

## Decision

**An environment opens on a map that the control plane works out from what is declared and what runs. Nobody draws it, so it cannot be out of date.** Cards and a list remain as two other views of the same answer.

### What is on it

1. Domains, then applications, then databases, each with its state, its servers and, for a database or a volume, its last backup.
2. **A link exists only because something states it**: a domain in `domains`, a database in `databases`, or an environment variable whose value names another service of the environment, by a domain or by its name on the private network (ADR 0034). The configuration read is that of the release that runs, or the current one when none does.
3. A link made by a variable carries the name of the variable. Its value never leaves the control plane, and a secret is never read to find a link.
4. The map guesses nothing. An IP address, a mailbox, a word that happens to be the name of a service and a name outside the environment make no link. A link says that one service names another, not that requests go that way.

### How it is read

5. One endpoint returns the whole map under `environment.read`. A link is given only when both of its ends are, so it never points to something missing. The answer is bounded, and says when it is cut.
6. The servers named are those that hold something of this environment, with their name and whether they answer. Their capacity and addresses stay under `node.manage`.
7. Traffic is not part of it. Each measured figure comes from the metrics API, and its absence never hides the map. Only traffic that is measured is drawn: requests reach an application through its domain, and nothing measures what goes from an application to a database.

### What would stop with a server

8. Someone chooses a server, and the map shows what would stop, what would go on elsewhere, and what would be lost since the last backup. The control plane answers with the scheduler that places real deployments (SPEC 6), fed with the present state and that server taken out.
9. It is a question: nothing is locked, moved, written or audited. The page says so, and says that Shipkeep does not move applications by itself yet.
10. What has data on that server, a database or an application with volumes, is never shown as movable. Its way back is its last backup, or nothing when there is none.
11. It takes `deploy.run`. The reasons why another server would refuse an application are those a deployment already gives to the same people.

### Where things are

12. The layout is automatic and always the same for the same environment. People may move cards. Each person's positions stay in their browser, change nothing for the others, and one button goes back to the automatic layout. A position has no meaning, so the control plane neither stores nor audits it.
13. The map is never the only way to learn something. The other views and the details of each service say the same in words, links included, for keyboards, screen readers and small screens. A card can be moved without dragging it.

## Consequences

- One request replaces one per application, and the lists know at last whether the replicas run, not only how the last deployment ended.
- The simulation is as right as the scheduler. When automatic failover comes, it will show what will happen, with the same code.
- Dependencies outside Shipkeep do not appear. That is a limit to state on the page, not to fill with guesses.
- Someone who changes browser finds the automatic layout again.

## Alternatives considered

- **Links drawn by hand.** They tell what someone once meant, and mislead when it matters, during an outage.
- **Positions kept by the control plane.** They would follow a person from one browser to another, at the price of a table and of an audit event for each card moved (rule 6). It can be added later without changing the map.
- **A graph library.** The layout is three columns with links between them. A dependency would add weight, and runtime styles that the Content-Security-Policy refuses, for zooming and editing that nobody needs here.
