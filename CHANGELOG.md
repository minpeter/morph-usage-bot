# Changelog

All notable changes to `morph-usage-bot` are documented in this file.

## [1.0.0] - 2026-12-04

### Added
- Standalone Morph Ultra daily `$70` allowance monitor and Telegram/Discord/Slack notifier with 1-hour pre-reset reminders and daily summaries.
- 30-second live per-model rate-limit header probe (`Kimi K3.1 Pro`, `DeepSeek V3.2`) tracking current-minute input/output tokens, burst reserve gauges, account-wide ceilings, and `daily_limit` vs `capacity` HTTP 429 distinction.
- Open-canvas React + Geist web dashboard featuring Daily Budget hero, Live Rate Limits section, Month-to-date summary + per-model breakdown (with `days` rollup fallback), Daily history table, 24-hour burn-down timeline, live favicon gauge, and shareable `/state.svg`.
- Prometheus `/metrics` endpoint covering daily allowance, MTD spend/requests/tokens, per-model rate limits, burst reserves, and probe statuses.
- Enhanced `/healthz` freshness metadata and `/readyz` readiness probe (`503` when stale or all accounts erroring).
- Redacted `last_error` / `last_error_at` tracking surfaced in the dashboard and detail dialog.
- `Dockerfile`, `compose.yml`, automated tag release workflow (`web-dist.tar.gz`), `install.sh` prebuilt `web-dist` release download fallback, `SECURITY.md`, Dependabot, `ruff` + `shellcheck` CI, and systemd unit hardening.
