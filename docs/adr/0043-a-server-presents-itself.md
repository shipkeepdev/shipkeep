# ADR 0043: A server presents itself, and an administrator confirms it

- Status: Accepted
- Date: 2026-12-24
- Amends: ADR 0039 (the address of a server was suggested once it had joined)

## Context

A server joins with a join token. The administrator types a password, gets a token and a command, runs the command on the server, waits for the packages, then pastes the token into a hidden prompt. Back on the page, nothing says what is happening on the server.

People stumble on each step. The token expires after 15 minutes, while the server is still being put in order. A paste that shows nothing looks like a paste that failed. The server is then named after its host name, often the name of an image, and its public address is still to be set. An installation that stops halfway cannot be run again. And a token cannot go into the first-boot script of a cloud provider, which keeps that script.

The command itself is six dense lines that end in `sudo`. Someone careful wonders what it hides, and nothing on the page answers.

## Decision

**The command holds no secret. The server presents itself, and an administrator confirms it on the page.** The join token stays, for scripts and for the control plane's own machine.

1. **Opening.** "Add a server" opens a pairing: a random reference of 128 bits that the command carries, valid for one hour. It lets a server ask, and nothing more. Opening one takes `node.manage` and a session, no password.
2. **Presenting.** The installer checks the server first. Once nothing is in its way, it draws a secret of 32 bytes, keeps it in a file only root reads, and sends its hash with what the server is: host name, system, architecture, processors, memory and disk. The control plane answers with a code of six consonants, `KTR-HXB`, which it draws itself. The terminal shows the code, and the installer waits: nothing is installed yet.
3. **Confirming.** The page shows the server and the address the request came from, and says that the code is in the terminal: it does not have it. The administrator types the code, adjusts the name and the public address, then types their password and second factor, as for a join token. The confirmation is audited with what they saw.
4. **Installing.** The installer learns the answer by asking every few seconds with its secret. It installs, and says which step it is at, from a closed list, so the page follows. Last, it exchanges its secret for a join token, single use and valid for 15 minutes, and the agent enrolls with it as before. The enrollment gives the node the name and the address that were confirmed.
5. **Going on after a stop.** Until its agent is enrolled, the server keeps the secret and the list of what the installer put in place. The same command, run again, goes on from there without a new confirmation, for as long as the pairing lasts: an hour from the confirmation. After that a new command starts a new pairing on the same server. Anything the installer did not put there itself is still refused.

**The command can be read.** Four short lines: a new directory, the download, the check of the SHA-256, the start. The page opens the script itself, which is `deploy/install.sh` of the control plane's version, byte for byte, so anyone can compare it with the public repository. It also says what the command does before and after the confirmation. The gateway's address, the fingerprint of the CA and the checksums of the agent leave the command: the installer asks the panel for them, and refuses them unless they match the digest that the command carries beside the reference. What was pinned stays pinned.

The agent, its certificates and the protocol do not change.

### What keeps a stranger's server out

A server that joins receives applications and their secrets. The danger is an administrator who confirms a server that is not theirs (RFC 8628, section 5.4).

- The control plane draws the code, never the server, and sends it to that server alone. A stranger who learned the reference has another code, so the code of the administrator's terminal cannot confirm the stranger's server, however little attention is paid. Five wrong codes end the pairing.
- Three servers at most can present themselves to one pairing. When there are several, the page says so and shows them side by side. The code typed decides which one it is, and confirming it refuses the others.
- The page shows the address the request came from, which the server cannot choose, apart from what the server says of itself.
- Confirming takes the password and the second factor, and the page says that a machine is about to join.
- The routes a server calls take no account. They answer nothing useful without a live reference or the server's own secret, both stored hashed. They have a limit per network, a body of 4 KiB at most and a closed schema. What the server says of itself is bounded, printable text.
- The secret never appears in an argument, a URL or a log. A pairing ends with its server's enrollment, its refusal or its hour. Its rows are deleted when the organization opens another one later; the audit log keeps what was confirmed.

## Alternatives considered

- **Showing the code on the page, to compare with the terminal's.** It saves typing six letters, but someone in a hurry confirms without comparing.
- **A token in the command.** One paste instead of two, and no confirmation. But the token would stay in the shell's history, in the list of processes and in the provider's first-boot script, and whoever read it there could join a server.
- **Access over SSH from the control plane.** Common elsewhere: the person pastes a key into the server, then its address into the page. The control plane holds no SSH key (rule 4).
- **Confirming after the agent has enrolled**, as some private networks do. The server would hold a certificate and a place in the organization before anyone agreed, and each route of the gateway would have to refuse it.
- **Installing while waiting for the confirmation.** It would save a minute or two, but a refused server would be left with Docker, Caddy and accounts it never needed.

## Consequences

- One paste, one confirmation, and a server that arrives with its name and its address.
- The control plane gains routes that anyone on the internet can call. The threat model names them.
- An administrator can still be talked into typing a stranger's code, as they can be into handing over a join token today.
- The command no longer has to be fresh: it works for an hour, and the join token is made only when it is needed.
- The same command can go into a provider's first-boot script, since it gives nothing away. The server then waits for its confirmation.
- Whoever sees the command can ask to join until it ends. They gain nothing by it, but can take one of the three places: the administrator then opens another pairing.
- Creating the server itself at a provider (#267) can build on this: the created server presents itself like any other.
