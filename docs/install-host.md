# Installing tabletop on a host, an LXC or a VM

`bin/service` installs a release of tabletop on Debian 13 under systemd, the way the other
Grethel Labs services do (design interface I6). Each release has three ways in: the host
bundle, a Proxmox LXC template and a cloud VM image. All three install the same thing; the
LXC template and the VM image already ran `bin/service apply --stage` and hold no settings.

Under OpsTend none of this is needed: see [integration/opstend/README.md](../integration/opstend/README.md).

## What gets installed

| Path | What it is |
| --- | --- |
| `/opt/tabletop/<version>` | the release: `dist/`, production `node_modules`, `bin/`, the marks the portal serves in `assets/brand/`; `/opt/tabletop/current` points to the active one |
| `/opt/tabletop/node-v24.24.0` | Node.js from nodejs.org, checked against `container/node.sha256`; `/opt/tabletop/node` points to it |
| `/etc/tabletop/tabletop.env` | the settings, `0600`, owned by root |
| `/var/lib/tabletop` | the data (`0700`, user `tabletop`); `cache/` in it holds the Foundry downloads |
| `/var/lib/tabletop-backups` | the backup `upgrade` makes before it changes anything |
| `tabletop.service` | the unit: user `tabletop`, read-only system, `KillMode=control-group` (Foundry's processes stop with it), stop within 35 s, no restart after exit 2 |

The portal listens on port 8080, plain HTTP. Put a reverse proxy with HTTPS in front and
set `TABLETOP_TRUSTED_PROXIES` to its address, and `TABLETOP_PUBLIC_URL` to the address
people open.

## The settings file

Start from [examples/tabletop.env](../examples/tabletop.env): every value in it is fake.
One `KEY=value` per line, no quotes, no backslashes, no spaces around the value. The
settings are described in the [README](../README.md#settings). Outside OpsTend the portal
needs either the Directory (`TABLETOP_LDAP_*`) or OpenID Connect (`TABLETOP_OIDC_*`, with
`TABLETOP_PUBLIC_URL`) to sign people in.

`bin/service validate --config FILE` checks the file without changing anything. It names a
wrong setting, never its value.

## From the host bundle

```bash
tar -xzf tabletop-<version>.tar.gz
cd tabletop-<version>
bin/service validate --config /root/tabletop.env
bin/service plan --config /root/tabletop.env
sudo bin/service apply --config /root/tabletop.env
bin/service health
```

`apply` downloads Node.js if needed (with `curl`, `xz-utils` and `ca-certificates`, which it
installs when missing), creates the user, copies the release, writes the settings and the
unit, starts it and waits for `/healthz`. Run it again and it changes nothing.

## From the LXC template

```bash
pct create <id> local:vztmpl/tabletop-<version>-lxc-amd64.tar.zst \
  --unprivileged 1 --features nesting=1 --ostype debian --hostname tabletop \
  --cores 2 --memory 2560 --rootfs local-lvm:20 \
  --net0 name=eth0,bridge=<bridge>,ip=dhcp
pct start <id>
```

The unit does not start while `/etc/tabletop/tabletop.env` is missing or empty. Copy your
settings file in and apply it:

```bash
pct push <id> /root/tabletop.env /root/tabletop.env --perms 0600
pct exec <id> -- /opt/tabletop/current/bin/service apply --config /root/tabletop.env
pct exec <id> -- rm /root/tabletop.env
```

The template has an empty machine id and no SSH host keys; each container gets its own.
`nesting=1` is what Proxmox asks for with Debian 13's systemd 257; without it the
container runs, but systemd reports itself degraded.
How the template was tried on Proxmox: [delivery-tried.md](delivery-tried.md).

## From the VM image

`tabletop-<version>-vm-amd64.qcow2` is Debian 13's generic cloud image with the release
installed. The builder downloads and checks Node.js before staging the VM with networking
disabled. The first regular apply installs any missing curl, xz and CA packages, applies
the settings and starts the service. Give it the settings with cloud-init:

```yaml
#cloud-config
write_files:
  - path: /etc/tabletop/tabletop.env
    owner: root:root
    permissions: '0600'
    encoding: b64
    content: <base64 of your settings file>
runcmd:
  - [/opt/tabletop/current/bin/service, apply, --config, /etc/tabletop/tabletop.env]
```

Cloud-init user data is readable by root on the VM and kept by the hypervisor; if that is
not acceptable, write the file by hand after the first boot instead.

The image is booted in CI's QEMU this way on every pull request and release; it has not
been booted on Proxmox.

## Running it

| Command | What it does |
| --- | --- |
| `bin/service status` | installed version, unit state, health, mode of the settings file |
| `bin/service health` | exit 0 when `/healthz` answers `{"ok":true}` |
| `sudo bin/service backup --to FILE` | stops the portal, writes the data without the cache, starts it again |
| `sudo bin/service restore --from FILE` | puts a backup back, keeps the cache; goes back if the portal is not healthy afterwards |
| `sudo bin/service upgrade --config FILE` | from the new release's folder: backs up, installs, goes back to the previous release if it is not healthy |
| `sudo bin/service destroy` | stops and removes the release and the unit; the data stays |
| `sudo bin/service destroy --purge` | also removes the data, the backups and the user |

Add `--format json` for one JSON object instead of text. Exit codes: `0` done, `2` invalid
settings or arguments, `1` anything else (also an unhealthy portal, or an upgrade that went
back).
