# Security Policy

## Reporting a vulnerability

**Please do not open public GitHub issues or pull requests for security vulnerabilities.**

Report suspected vulnerabilities privately through GitHub's **Security → Advisories → Report a vulnerability** form on this repository. Include the affected version or commit, minimal reproduction steps using synthetic config files, and the impact. Do not attach real model configurations, credentials, backups, or unredacted logs.

## Threat model

The extension service runs on the connected OpenChamber server under the server user's account without a sandbox. Its settings select which server config file to read or edit and which `opencode` executable to run with the `models` argument; anyone authorized to operate the extension on that server is trusted with that configured scope.

What counts as a vulnerability here:
- Command injection or arbitrary argument/command execution via configured paths, model IDs, or file contents
- Path traversal or file reads/writes outside the user-configured files and backups
- Cross-site scripting (XSS) or unsafe DOM rendering in the page UI from config, preset, or marketplace metadata
- Unintended exfiltration of local configurations, drafts, or credentials

## Supported versions

Security fixes apply to the latest release on `main`.
