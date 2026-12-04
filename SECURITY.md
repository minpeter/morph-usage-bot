# Security Policy

## Security Model

- **Credential storage**: `MORPH_API_KEY` and notification webhooks/tokens live in `/etc/morph-usage-bot/config.env` (`0600`, owned by `morphbot`). Neither the API key nor completion response content is persisted to `state.json` or served over HTTP.
- **Whitelisted persistence**: Only public usage counters (`total`, `days`, `models`, `ultraDailyAllowance`) and sanitized rate-limit response header integers are saved in `state.json`.
- **Central secret redaction**: Registered API keys, bot tokens, webhook URLs, and `WEB_BASIC_AUTH` credentials are replaced with `***` in logs, stored `last_error` messages, probe error summaries, and outbound notifications.
- **Web dashboard protections**:
  - Binds to `127.0.0.1:8788` by default.
  - Optional HTTP Basic Auth (`WEB_BASIC_AUTH=user:pass`) using `hmac.compare_digest` protects `/`, `/api/usage`, `/state.svg`, `/metrics`, and `POST /api/refresh`.
  - Cross-site `POST /api/refresh` requests are blocked via `Sec-Fetch-Site` and `Origin`/`Host` checks, with a 60-second cooldown.
  - Static asset serving resolves symlinks with `os.path.realpath` and rejects directory traversal (`403`).
- **Systemd hardening**: Installed units run as an unprivileged system user (`nologin`) with `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=true`, and write access scoped to `/var/lib/morph-usage-bot`.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on [minpeter/morph-usage-bot](https://github.com/minpeter/morph-usage-bot/security/advisories/new) instead of opening a public issue.
