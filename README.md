# morph-usage-bot

[![CI](https://github.com/minpeter/morph-usage-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/minpeter/morph-usage-bot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/minpeter/morph-usage-bot)](https://github.com/minpeter/morph-usage-bot/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-blue.svg)
![No runtime dependencies](https://img.shields.io/badge/runtime_dependencies-0-brightgreen.svg)

Morph Ultra daily-allowance dashboard and notifier for **Telegram**, **Discord**, and **Slack**. Hard-forked from [agy-usage-bot](https://github.com/minpeter/agy-usage-bot), with the collector, data model, UI, deployment paths, and services made independent.

Uses Morph's official [`GET /api/v1/account/usage`](https://docs.morphllm.com/api-reference/endpoint/account-usage-get) endpoint for account history and official Ultra response headers for live limits. A separate probe sends **one `max_tokens=1` completion request per model every 30 seconds**; page views only read saved samples and generate no inference traffic.

### Web Dashboard

![Morph Ultra Usage Dashboard](docs/dashboard.png)

## What it shows

- **Real-time per-model rate limits**: current-minute uncached-input and output tokens remaining/used, burst reserves/refill state, standard account request limits, and sample age from official response headers. Capacity 429s never become fake zero-usage gauges.
- **Shared Ultra daily allowance**: remaining percentage and USD-equivalent amount, the official limit/spent values, burn rate, predicted depletion, and the next `00:00 UTC` reset.
- **Honest model breakdown**: requests, uncached input, cached input, output tokens, and cache share per model. The shared allowance is not duplicated into fake per-model quotas.
- **Month-to-date totals**: actual spend (included Ultra usage is `$0`), requests, and tokens.
- **24-hour timeline only**: past and projected allowance depletion with the exact daily refill. It deliberately does not extrapolate unreported future weekly resets.
- **Polished web UI**: light/dark/system themes, live favicon gauge, detail history, shareable `/state.svg`, JSON/health endpoints, and cooldown-limited manual refresh.

## Notifications

- First successful poll
- Remaining allowance crosses **20% / 10% / 5%** (per-cycle hysteresis)
- One reminder **1 hour before** the daily reset, checked every 5 minutes
- Allowance resets
- One daily summary after `DAILY_HOUR` (default `09:00` local time)
- Consecutive fetch errors, with credentials redacted from every notification

Otherwise the bot stays quiet.

Example:

```text
Morph Ultra · organization · 12/04 21:00
Ultra Daily 36% (-2.5%/h · 12/05 09:00 · 12h00m)
```

## Quick start

Requirements: Linux with `python3` 3.9+ and systemd, a [Morph API key](https://www.morphllm.com/dashboard/api-keys), and at least one notification target.

```bash
git clone https://github.com/minpeter/morph-usage-bot.git
cd morph-usage-bot
cp .env.example config.env
$EDITOR config.env                 # MORPH_API_KEY + Telegram/Discord/Slack

cd web
bun install --frozen-lockfile
bun run build
cd ..

sudo ENV_FILE=./config.env ./install.sh
sudo -u morphbot /opt/morph-usage-bot/poll.sh --force
```

The dashboard listens on `127.0.0.1:8788` by default. Set `WEB_HOST=0.0.0.0` to expose it on a trusted LAN, and consider `WEB_BASIC_AUTH` outside one.

## Proxmox / SSH deployment

```bash
export CT_EXEC='ssh pve pct exec 114 -- bash -s'
# Or: export CT_EXEC='ssh root@10.0.0.5 bash -s'
export ENV_FILE=/path/to/config.env

./deploy.sh ct       # install/update
./deploy.sh test     # poll once + health check
./deploy.sh status
```

Deployment is idempotent. Services and data are independent of the AGY bot:

```text
/opt/morph-usage-bot/{bot.py,web.py,poll.sh,web-dist/}
/etc/morph-usage-bot/config.env                  # mode 0600
/var/lib/morph-usage-bot/state.json
morph-usage-poll.{service,timer}                 # account usage every 30 minutes
morph-usage-ratelimit.{service,timer}            # one-token-per-model probe every 30 seconds
morph-usage-remind.{service,timer}               # every 5 minutes
morph-usage-web.service
```

## API & Observability

- `GET /api/usage` — sanitized dashboard state (daily allowance, MTD/daily history, live rate-limit samples, redacted `last_error`)
- `GET /metrics` — Prometheus text exposition metrics (`morph_up`, `morph_daily_allowance_*_usd`, `morph_mtd_*`, `morph_ratelimit_*`, `morph_account_*`); protected by `WEB_BASIC_AUTH` when enabled
- `GET /healthz` — aggregate health & freshness metadata (`ok`, `stale`, `accounts`, `accounts_error`, `last_seen_age_secs`)
- `GET /readyz` — readiness probe (`503` when snapshot is stale or all accounts are in error state)
- `POST /api/refresh` — polls Morph; 60-second cooldown and CSRF guard
- `GET /state.svg` — dark share card; `?theme=light` also available

## Docker

Run the web dashboard and poller via Docker Compose using the included [`Dockerfile`](Dockerfile) and [`compose.yml`](compose.yml):

```bash
cp .env.example config.env
$EDITOR config.env
docker compose up -d
```

See [`SECURITY.md`](SECURITY.md) for credential handling, secret redaction, and hardening details.

The `accounts[].morph` object contains the whitelisted `total`, `days`, `models`, and `ultraDailyAllowance` metrics. `accounts[].rate_limits` contains only sanitized response-header values and timestamps—never generated content. Unknown API response fields and credentials are not persisted.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `MORPH_API_KEY` | — | **Required.** Morph bearer token for account usage |
| `MORPH_ACCOUNT_LABEL` | `organization` | Display label; it is not fetched from private account details |
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` | — | Telegram destination |
| `DISCORD_WEBHOOK_URL` | — | Optional Discord destination |
| `SLACK_WEBHOOK_URL` | — | Optional Slack destination |
| `BOT_LANG` | `en` | Notification language, `en` or `ko` |
| `TZ` | `UTC` | IANA timezone for messages and the dashboard |
| `TZ_OFFSET` | — | Numeric UTC offset when `TZ` is unset |
| `DAILY_HOUR` | `9` | Local hour for the daily summary |
| `POLL_INTERVAL_MIN` | `30` | Poll cadence displayed in the UI |
| `WEB_HOST` | `127.0.0.1` | Listen address |
| `WEB_PORT` | `8788` | Listen port |
| `WEB_BASIC_AUTH` | — | Optional `user:password` for HTTP Basic Auth |

## Development and tests

```bash
bash -n deploy.sh install.sh
python3 -m unittest discover -s tests -v

cd web
bun install --frozen-lockfile
bun test
bunx tsc --noEmit
bun run build
```

For Vite hot reload against a local backend:

```bash
MORPH_BOT_ENV=./config.env MORPH_BOT_STATE=/tmp/morph-state.json python3 web.py
VITE_API_TARGET=http://127.0.0.1:8788 bun run dev
```

Morph's current-day figures refresh approximately every 30 minutes; the default poll cadence intentionally matches it. The allowance's `spent` value is **USD-equivalent usage at API list prices**, not the amount charged to the subscription. See [Ultra Plan & Rate Limits](https://docs.morphllm.com/ultra-plan) for Morph's current plan semantics.

## License

[MIT](LICENSE)
