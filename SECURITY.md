# Security Policy

`@oibus/pi` is developed and maintained by [Optimistik](https://optimistik.com) for
[OIBus](https://github.com/OptimistikSAS/OIBus).

## Supported versions

Security fixes are released in a new version of the latest major line, published on npm. They are not backported to
older versions: upgrade to the latest release to get them.

## Reporting a vulnerability

**Do not report a vulnerability through a public GitHub issue or pull request.**

Report it privately, in one of these ways:

- **GitHub private vulnerability reporting** (preferred): open the
  [new advisory form](https://github.com/OptimistikSAS/oibus-pi/security/advisories/new) of this repository. Only its
  maintainers can read the report.
- **Email**: write to [oibus@optimistik.com](mailto:oibus@optimistik.com).

Include the version of the package, of PI AF Client and of Windows concerned, what an attacker can do and what access they
need first, and the steps to reproduce the issue. Remove any secret first, and do not attach any AVEVA file.

Reports are handled as described in the
[security policy of OIBus](https://github.com/OptimistikSAS/OIBus/blob/main/SECURITY.md), which also covers coordinated
disclosure and credit.

A vulnerability in AVEVA software, such as PI AF Client or the PI Data Archive, is to be reported to AVEVA: this package
does not include any of it.
