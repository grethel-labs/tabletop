# Security policy

tabletop is in development and has no release; it has not run on a fleet yet.

Report vulnerabilities privately through
[GitHub Security Advisories](https://github.com/grethel-labs/tabletop/security/advisories/new),
with a redacted reproduction. Reports are handled on a best-effort basis. Never post a
license key, a password or a session cookie in an issue.

What the portal guards, and what to report if it does not hold:

- only members of the configured Directory group sign in, by password or OpenID Connect;
- a campaign is visible only to its members;
- players reach a table only through the portal: they are refused Foundry's
  `/play/<n>/join`, `setup`, `auth`, `license`, `create`, `update` and `quit`, and the
  admin reaches only `setup`;
- `/admin` is for the emergency admin only; Foundry's license agreement is accepted only
  there, by the owner, and recorded with who and when;
- the control socket (`<data>/portal/ctl.sock`) is open only to the portal's user (`0600`);
- one license key runs in one Foundry process only;
- no secret appears in a log, an error, the image, a release file or a status output;
- the image runs without root, capabilities or a writable root file system.

Vulnerabilities of Foundry VTT itself go to Foundry Gaming LLC
([foundryvtt.com](https://foundryvtt.com)); those of OpsTend to
[grethel-labs/opstend](https://github.com/grethel-labs/opstend/security).
