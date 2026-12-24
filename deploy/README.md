# Node installer acceptance (M8.3a)

The control plane serves this installer to servers: install the control plane from a signed release bundle as [docs/INSTALL.md](../docs/INSTALL.md) says, then use the command its **Servers** page shows. Installer artifacts are public and must not be edited after the release is built.

Use a disposable Ubuntu 24.04 amd64/arm64 VM with systemd, sudo, iproute2, outbound HTTPS and gateway access, and free ports 80/443. No SSH credentials are needed by the control plane.

1. In Servers, choose **Add a server**, run the displayed checksum-verified command on the VM, then type on the page the code its terminal shows, with your password (ADR 0043). For a script, **Use a token, for a script** gives a join token to paste into the installer's hidden stdin prompt. Never put the token in argv or shell history.
2. Refresh Servers until the node is `ready`. Check `systemctl is-active shipkeep-agent shipkeep-caddy shipkeep-egress shipkeep-build docker` and that `/run/shipkeep-build/buildkitd.sock` exists; on failure inspect `journalctl -u shipkeep-agent` without printing the token file. Check that `docker info` reports `http://127.0.0.1:7480` as both proxies and no `No Proxy`, that `nft list table inet shipkeep_egress` lists the guard, and that a deployment of a public image succeeds with `journalctl -u shipkeep-egress` showing its tunnels.
3. Check `/etc/shipkeep` is owned by `shipkeep:shipkeep` with mode 0700, `agent.yaml` is 0600, and successful enrollment has removed `join-token` (0600 while pending).
4. Check the admin socket is `shipkeep-caddy:shipkeep` mode 0660, with no TCP admin listener. Through the agent, deploy a route, then update it a second time: every update reloads Caddy, and the socket must stay at 0660. Restart `shipkeep-caddy`, then `kill -9` it, and verify after each that it comes back and the route still serves. Reboot and repeat.
5. Running the command again must refuse the existing installation. Record OS, architecture, commit, service status and routing results without credentials.
6. Migration (#490), on a VM set up with the `v0.1.0-alpha.3` installer and enrolled, with an application deployed and its route serving. It ran in the lab ([What has been tested](../docs/INSTALL.md#what-has-been-tested)); the real-server acceptance of v0.1.0 does not repeat it, since no real server runs `v0.1.0-alpha.3` (the maintainer's decision of 2026-12-21):
   - Upgrade the control plane, then run the command from Servers with `--migrate yes`. Check that the node keeps its id and `ready` state, that `/var/lib/shipkeep/credentials.json` and the journal are unchanged, and that `systemctl cat shipkeep-agent` shows the `upgrade-guard` step.
   - Check that Docker reports the egress proxy, and that the route serves its own application after Docker's restart.
   - Run the migration a second time: Docker does not restart.
   - Interrupt a run after `Recording the routes` and run it again.
   - Upgrade the agent from Servers.

A failed run is not cleaned up automatically, and reruns then refuse with "Existing Shipkeep installation". To start over on a disposable machine, run what follows as root. **It deletes everything Shipkeep holds there, without asking**: the applications, their volumes, the databases and, on the machine of a control plane, its database and its keys. Remove the server in **Servers** first when its control plane stays.

1. Stop the services, then the containers. The third line is for the machine of a control plane: `/opt/shipkeep` is where its installer puts it, so write the directory you gave to `--dir` if you gave one, here and in step 3. The fourth removes the other containers, networks and volumes of the agent, and nothing of yours:

   ```sh
   systemctl disable --now shipkeep-upgrade.timer shipkeep-upgrade.path shipkeep-registry-gc.timer shipkeep-backup.timer shipkeep-watch.timer shipkeep-agent shipkeep-caddy shipkeep-egress shipkeep-build
   systemctl stop shipkeep-upgrade.service shipkeep-registry-gc.service shipkeep-backup.service shipkeep-watch.service
   (cd /opt/shipkeep && docker compose down --volumes --remove-orphans)
   docker rm -f $(docker ps -aq --filter label=sk.managed=true); docker network ls --quiet --filter label=sk.managed=true | xargs -r docker network rm; docker volume prune --all --force --filter label=sk.managed=true
   ```

2. Remove the builds' filesystem, the private network and the firewall tables:

   ```sh
   systemctl disable --now 'var-lib-shipkeep\x2dbuild.mount'
   systemctl disable --now shipkeep-build.slice shipkeep-workloads.slice shipkeep-controlplane.slice; systemctl disable shipkeep.slice
   ip link delete shipkeep0; nft delete table inet shipkeep_mesh; nft delete table inet shipkeep_egress
   ```

3. Remove the files, then the accounts:

   ```sh
   rm -f /etc/systemd/system/shipkeep* '/etc/systemd/system/var-lib-shipkeep\x2dbuild.mount' /var/lib/shipkeep-build.img
   rm -f /etc/systemd/system/docker.service.d/shipkeep-egress.conf /etc/systemd/system/nftables.service.d/shipkeep-egress.conf
   rm -f /etc/shipkeep-egress.nft /etc/shipkeep-nftables.nft /etc/shipkeep-nftables-stop.nft /etc/shipkeep-caddy.json /etc/tmpfiles.d/shipkeep.conf /etc/sysctl.d/60-shipkeep-caddy.conf
   rm -rf /etc/shipkeep /etc/shipkeep-build /opt/shipkeep /run/shipkeep /run/shipkeep-build /usr/local/libexec/shipkeep-egress /usr/local/libexec/shipkeep-build /usr/local/libexec/shipkeep-upgrade
   rm -rf /var/lib/shipkeep /var/lib/shipkeep-caddy /var/lib/shipkeep-build /var/lib/shipkeep-upgrade
   systemctl daemon-reload; systemctl reset-failed
   for name in shipkeep-caddy shipkeep-egress shipkeep-build shipkeep; do userdel "$name"; done
   for name in shipkeep-egress shipkeep-build shipkeep; do groupdel "$name"; done
   ```

4. Remove Caddy, with its package source, and restart the machine, which gives Docker and the kernel their own settings back:

   ```sh
   apt-get purge -y caddy && rm -f /etc/apt/sources.list.d/shipkeep-caddy.sources /etc/apt/keyrings/shipkeep-caddy.gpg
   systemctl reboot
   ```

Errors about something that does not exist are expected: which parts are there depends on the kind of installation and on where the run stopped. Docker stays, with `bridge-accept-fwmark` in `/etc/docker/daemon.json`, which the installers accept.

To enroll a development agent, issue a join token in Servers (the page shows the manual setup without HTTPS), save it as a 0600 file, set `control_plane.join_token_file` and run `go run ./agent/cmd/shipkeep-agent --dev`.

Local checks: `shellcheck deploy/*.sh` and `bash deploy/install_test.sh`, plus the repository checks in `CLAUDE.md`. Container checks cannot replace the real VM enrollment/reboot acceptance; M8.3a remains unchecked until that evidence exists.
