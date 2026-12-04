# Changelog

All notable changes to `morph-usage-bot` are documented in this file.

## [1.1.3] - 2026-12-04

### Fixed
- Omit `morph_account_last_seen_timestamp_seconds` for accounts with `last_seen == 0` (pending) so staleness alerts do not report a 1970 epoch age.
- Pass `./config.env` via `env_file` in `compose.yml` so `0600` host config files work cleanly with the non-root `morphbot` container user.
- Remove unused `hideLabel` branch in `web/src/App.tsx` and unused `bucketSortScore` helper in `web/src/lib/format.ts`.
- Serve a 180×180 PNG `apple-touch-icon.png` for iOS Safari home screen compatibility.

## [1.1.2] - 2026-12-04

### Changed
- Upgraded web dashboard stack to Vite 8, `@vitejs/plugin-react` 6, TypeScript 7, and `lucide-react` 1.87; upgraded Docker runtime base image to `python:3.15-slim`.
- Added PWA web app manifest (`manifest.webmanifest`), `theme-color`, and app icon.
- Added Docker image build smoke check to CI and multi-arch (`linux/amd64`, `linux/arm64`) GHCR publishing to Release workflow.

## [1.0.0] - 2026-12-04

### Added
- Standalone Morph Ultra daily `$70` allowance monitor and Telegram/Discord/Slack notifier with 1-hour pre-reset reminders and daily summaries.
- 30-second live per-model rate-limit header probe (`Kimi K3.1 Pro`, `DeepSeek V4.1 Flash`) tracking current-minute input/output tokens, burst reserve gauges, account-wide ceilings, and `daily_limit` vs `capacity` HTTP 429 distinction.
- Open-canvas React + Geist web dashboard featuring Daily Budget hero, Live Rate Limits section, Month-to-date summary + per-model breakdown (with `days` rollup fallback), Daily history table, 24-hour burn-down timeline, live favicon gauge, and shareable `/state.svg`.
- Prometheus `/metrics` endpoint covering daily allowance, MTD spend/requests/tokens, per-model rate limits, burst reserves, and probe statuses.
- Enhanced `/healthz` freshness metadata and `/readyz` readiness probe (`503` when stale or all accounts erroring).
- Redacted `last_error` / `last_error_at` tracking surfaced in the dashboard and detail dialog.
- `Dockerfile`, `compose.yml`, automated tag release workflow (`web-dist.tar.gz`), `install.sh` prebuilt `web-dist` release download fallback, `SECURITY.md`, Dependabot, `ruff` + `shellcheck` CI, and systemd unit hardening.
