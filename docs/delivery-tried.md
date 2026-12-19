# Delivery: tried live

What of the delivery (image, OpsTend adapter, host installer, LXC template, VM image) was
tried outside CI, where, and what was found. The portal's own trials against Foundry are in
[tried.md](tried.md). Every trial below used **fake** settings (`examples/tabletop.env`)
and, because the portal has no server or build yet, the stand-in portal
`scripts/stub-portal`; no license key, Foundry account or real secret was used.

Machines: disposable unprivileged LXCs on the Proxmox host cn-0001, bridge `vmbr9400`
(10.94.0.0/24), tagged `tabletop-test`, created for these trials and destroyed after them.

## Host installer in a fresh Debian 13 LXC

Tried on 2026-12-19 in LXC 9603 (Proxmox's `debian-13-standard_13.6-1`, `nesting=1`), with
the CI bundle `tabletop-0.0.0-ci.tar.gz` of `main` 850070f (SHA-256 `e2e3de47…`).

- `validate`, `plan`: exit 0; `plan` named Node.js 24.24.0 with its pinned SHA-256.
- `apply`: installed curl, Node.js 24.24.0, the user, the release and the unit, started it:
  `changed`; the second `apply`: `unchanged`.
- `health`: `healthy`; `status`: active, enabled, healthy, settings `600 root`, data
  `700 tabletop`, Node v24.24.0.
- `backup --to FILE` (205 bytes: `portal/`, no cache), `restore --from FILE`, `health`:
  `healthy`.
- `systemctl stop tabletop`: `Result=success`, no process of `tabletop` left; started again,
  `healthy`.
- `destroy`: unit, `/opt/tabletop` and `/etc/tabletop` gone, data kept; `destroy --purge`:
  data and user gone.

## LXC template

Tried on 2026-12-19 in LXC 9604 with `pct create` from the CI template
`tabletop-0.0.0-ci-lxc-amd64.tar.zst` of `main` 850070f, as in
[install-host.md](install-host.md) (static address instead of DHCP, which `vmbr9400` does
not offer).

- The container booted with the unit enabled and not started (no settings:
  `ConditionResult=no`), a fresh machine id, and SSH host keys made by Proxmox at create.
- Settings pushed with `pct push … --perms 0600`, then `bin/service apply --config`:
  `changed`, `started tabletop.service`; `health`: `healthy`; the main process
  `/opt/tabletop/node/bin/node dist/main.js` runs as `tabletop`; `/healthz` answers
  `{"ok":true}`.
- Found and fixed (PR #14):
  - every boot waited 2 minutes for `systemd-networkd-wait-online` (networkd does not
    manage the interface; ifupdown does) before tabletop started. Disabling it in the
    template was not enough: the container's first boot (empty machine id) applies the
    presets again, and Debian's enables it. The template now carries a preset that keeps
    it off, as Proxmox's own template does (`00-pve-template.preset`);
  - systemd reported itself degraded: mounts an unprivileged container cannot make, and
    Proxmox warns that systemd 257 needs `nesting=1`. The template masks the same units as
    Proxmox's Debian template, and the guide asks for `nesting=1`.
- Tried again on 2026-12-19 with the template of PR #14's head (merged as 90b3e33), from
  CI run 50542811802 (SHA-256 `308f8e3d…`), in a fresh 9604 from `pct create` with
  `nesting=1`: the first boot reached `running` after 4 s with no failed units,
  wait-online off and a fresh machine id; with the fake settings, `apply` started tabletop
  and `health` said `healthy`, the main process running as `tabletop`; after `pct reboot`,
  `/healthz` answered after 5 s, system `running`, no failed units.

## Image

- Under Podman in an unprivileged LXC (9602): not possible with OpsTend's `--userns=auto`;
  an unprivileged LXC has only 65,536 ids to hand out, too few for another range. OpsTend
  runs Podman on the host. The same run passes in CI on GitHub's runners
  (`scripts/ci-podman.sh`).
- quality-guard (`--gate all-clean`) passed on the delivery files in 9602 (PR #10).

## VM image

Booted in CI's QEMU with cloud-init settings until `/healthz` answers (`scripts/ci-vm.sh`).
Not booted on Proxmox.

## The sign-in host from a workload network

Tried on 2026-12-19, read-only. The fleet's sign-in host resolves to a public address, both
through the fleet's resolver on cn-0001 and through 1.1.1.1; it is not an address of
cn-0001. From LXC 9602 on `vmbr9400`, TLS on 443 verified and authentik's
`/-/health/live/` answered 200. Not tried: from inside OpsTend's egress proxy network.

## Not tried

- The real portal in the image, the bundle or the builds (it has no server or build yet).
- A release, OpsTend finding tabletop, its sandbox, approval and installation.
- The VM image on Proxmox; the arm64 bundle outside CI.
