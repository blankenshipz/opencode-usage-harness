# Security and financial boundaries

This is experimental code, not a sandbox or a guarantee against charges. The large-file guard recognizes common read paths; arbitrary programs can read files. Permission policies, operating-system access, and provider billing controls remain important.

Never post credentials, auth databases, chat transcripts, private host addresses, or financial verification files in issues. Report sensitive findings through GitHub private vulnerability reporting when it is enabled on the repository (**Security → Report a vulnerability**), or through a private maintainer contact. If neither is available, open an issue that asks for a private contact and leave out the details.

Shell commands are **auto-approved by default**. In every covered project (by default, directories below your home directory or `/tmp`), the harness plugins answer permission requests themselves and never prompt. Ordinary pushes, deploys, `sudo` and service changes run without confirmation. The hard-deny guard refuses history rewrites and destructive pushes, deletes and overwrites outside the project and scratch space, raw disk writes, and reading, printing or sending secrets. A command it cannot verify does not run, and the agent is asked to rewrite it.

The guard protects against plausible accidents, not against a determined or malicious program. Script files (`bash deploy.sh`, `npm run x`, `make`) are not inspected, and most remote commands run over `ssh` are allowed. Use operating-system accounts, containers and narrowly scoped credentials where you need a real boundary. In a directory that is not covered, the generated `allowlist` policy asks before unfamiliar shell commands. See [shell permissions](docs/SHELL-PERMISSIONS.md) and the [known limits](README.md#hard-deny-known-limits).

A plugin can execute local code with the user's privileges; review release sources before installation.

Integrity manifests detect changed installed files. They do not authenticate a publisher or prevent a malicious owner from changing both source and manifest. The installer does not download or execute remote install scripts. Runtime patch compatibility must be verified separately.

Account attestations are user-supplied, can become stale, and are not an independent billing lock. No provider fallback, purchased-credit use, credit purchases, or auto-top-up configuration is implemented here.

Claude telemetry recovery reuses verified disabled-overage evidence for less than 24 hours from its original successful read. The timestamp never advances on cache hits or failed lookups. Quota telemetry itself is fresh for only 60 seconds and stale quota is not routing evidence. It does not observe account-setting changes instantaneously, so keep usage credits disabled; this bounded recovery is not an account-side billing lock. Unsafe/authentication responses invalidate prior evidence, and expired financial verification cannot authorize inference.
