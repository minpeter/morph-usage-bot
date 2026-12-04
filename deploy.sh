#!/usr/bin/env bash
# Idempotent deployment onto a Proxmox CT or SSH host. Everything runs remotely.
#
#   CT_EXEC='ssh pve pct exec 114 -- bash -s' ENV_FILE=./config.env ./deploy.sh ct
#   CT_EXEC='ssh root@10.0.0.5 bash -s'       ENV_FILE=./config.env ./deploy.sh ct
#
# Steps: ct | test | status | all (= ct test)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STEP="${1:-all}"
ENV_FILE="${ENV_FILE:-$HERE/../secrets/morph-usage.env}"
BOT_USER="${BOT_USER:-morphbot}"

die() { echo "deploy: $*" >&2; exit 1; }
need() { [ -n "${!1:-}" ] || die "$1 is required (see header of deploy.sh)"; }
ct() { bash -c "$CT_EXEC"; }
need CT_EXEC

step_ct() {
  [ -f "$ENV_FILE" ] || die "config env file not found: $ENV_FILE"
  grep -q '^MORPH_API_KEY=.' "$ENV_FILE" || die "$ENV_FILE must define MORPH_API_KEY"
  grep -qE '^(TELEGRAM_BOT_TOKEN|DISCORD_WEBHOOK_URL|SLACK_WEBHOOK_URL)=.' "$ENV_FILE" || \
    die "$ENV_FILE must define at least one notification channel"

  local b64bot b64web b64env b64dist=""
  b64bot="$(base64 -w0 "$HERE/bot.py")"
  b64web="$(base64 -w0 "$HERE/web.py")"
  b64env="$(base64 -w0 "$ENV_FILE")"
  if [ -f "$HERE/web/dist/index.html" ]; then
    b64dist="$(tar -C "$HERE/web/dist" -czf - . | base64 -w0)"
  fi

  ct <<EOF
set -eu
command -v python3 >/dev/null || { echo "python3 missing on target" >&2; exit 1; }
id $BOT_USER >/dev/null 2>&1 || useradd --system --user-group --home /var/lib/morph-usage-bot --create-home --shell /usr/sbin/nologin $BOT_USER

install -d -m 755 -o root -g root /opt/morph-usage-bot
echo '$b64bot' | base64 -d > /opt/morph-usage-bot/bot.py.new
echo '$b64web' | base64 -d > /opt/morph-usage-bot/web.py.new
chown root:root /opt/morph-usage-bot/bot.py.new /opt/morph-usage-bot/web.py.new
chmod 755 /opt/morph-usage-bot/bot.py.new /opt/morph-usage-bot/web.py.new
mv -f /opt/morph-usage-bot/bot.py.new /opt/morph-usage-bot/bot.py
mv -f /opt/morph-usage-bot/web.py.new /opt/morph-usage-bot/web.py

cat > /opt/morph-usage-bot/poll.sh.new <<'POLL'
#!/usr/bin/env bash
set -euo pipefail
exec /opt/morph-usage-bot/bot.py --poll-accounts "\$@"
POLL
chown root:root /opt/morph-usage-bot/poll.sh.new
chmod 755 /opt/morph-usage-bot/poll.sh.new
mv -f /opt/morph-usage-bot/poll.sh.new /opt/morph-usage-bot/poll.sh

if [ -n '$b64dist' ]; then
  rm -rf /opt/morph-usage-bot/web-dist.new
  mkdir -p /opt/morph-usage-bot/web-dist.new
  echo '$b64dist' | base64 -d | tar -C /opt/morph-usage-bot/web-dist.new -xzf -
  chown -R root:root /opt/morph-usage-bot/web-dist.new
  chmod -R a+rX /opt/morph-usage-bot/web-dist.new
  rm -rf /opt/morph-usage-bot/web-dist.old
  [ -d /opt/morph-usage-bot/web-dist ] && mv /opt/morph-usage-bot/web-dist /opt/morph-usage-bot/web-dist.old || true
  mv /opt/morph-usage-bot/web-dist.new /opt/morph-usage-bot/web-dist
  rm -rf /opt/morph-usage-bot/web-dist.old
fi

install -d -m 750 -o root -g $BOT_USER /etc/morph-usage-bot
install -d -m 750 -o $BOT_USER -g $BOT_USER /var/lib/morph-usage-bot
umask 077
echo '$b64env' | base64 -d > /etc/morph-usage-bot/config.env.new
chown $BOT_USER:$BOT_USER /etc/morph-usage-bot/config.env.new
chmod 600 /etc/morph-usage-bot/config.env.new
mv -f /etc/morph-usage-bot/config.env.new /etc/morph-usage-bot/config.env
rm -f /etc/morph-usage-bot/telegram.env
umask 022

cat > /etc/systemd/system/morph-usage-poll.service <<UNIT
[Unit]
Description=Poll Morph Ultra usage and send notifications
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$BOT_USER
ExecStart=/opt/morph-usage-bot/poll.sh
TimeoutStartSec=90
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/morph-usage-bot
MemoryMax=256M
UNIT

cat > /etc/systemd/system/morph-usage-poll.timer <<UNIT
[Unit]
Description=Poll Morph Ultra usage every 30 minutes

[Timer]
OnBootSec=2min
OnCalendar=*:0/30
Persistent=true
RandomizedDelaySec=20

[Install]
WantedBy=timers.target
UNIT

cat > /etc/systemd/system/morph-usage-ratelimit.service <<UNIT
[Unit]
Description=Probe live Morph per-model rate-limit headers
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$BOT_USER
ExecStart=/opt/morph-usage-bot/bot.py --probe-rate-limits
TimeoutStartSec=180
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/morph-usage-bot
MemoryMax=256M
UNIT

cat > /etc/systemd/system/morph-usage-ratelimit.timer <<UNIT
[Unit]
Description=Probe Morph rate limits every 30 seconds

[Timer]
OnBootSec=15s
OnUnitActiveSec=30s
AccuracySec=1s

[Install]
WantedBy=timers.target
UNIT

cat > /etc/systemd/system/morph-usage-remind.service <<UNIT
[Unit]
Description=Check saved Morph state for 1-hour pre-reset reminders
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$BOT_USER
ExecStart=/opt/morph-usage-bot/bot.py --check-reminders
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/morph-usage-bot
MemoryMax=256M
UNIT

cat > /etc/systemd/system/morph-usage-remind.timer <<UNIT
[Unit]
Description=Check Morph reset reminders every 5 minutes

[Timer]
OnBootSec=1min
OnCalendar=*:0/5
AccuracySec=30s

[Install]
WantedBy=timers.target
UNIT

cat > /etc/systemd/system/morph-usage-web.service <<UNIT
[Unit]
Description=Morph Ultra usage web dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$BOT_USER
ExecStart=/opt/morph-usage-bot/web.py
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/morph-usage-bot
MemoryMax=256M

[Install]
WantedBy=multi-user.target
UNIT

chmod 644 /etc/systemd/system/morph-usage-poll.{service,timer} /etc/systemd/system/morph-usage-ratelimit.{service,timer} /etc/systemd/system/morph-usage-remind.{service,timer} /etc/systemd/system/morph-usage-web.service
systemctl daemon-reload
systemctl enable --now morph-usage-poll.timer morph-usage-ratelimit.timer morph-usage-remind.timer morph-usage-web.service
systemctl restart morph-usage-web.service
EOF
  echo "deploy: installed bot.py, web.py, poll.sh, config.env, timers, and web service"
}

step_test() {
  ct <<EOF
set -eu
runuser -u $BOT_USER -- /opt/morph-usage-bot/poll.sh
curl -fsS --max-time 10 http://127.0.0.1:8788/healthz
EOF
}

step_status() {
  ct <<'EOF'
systemctl list-timers morph-usage-poll.timer morph-usage-ratelimit.timer morph-usage-remind.timer --no-pager || true
systemctl status morph-usage-poll.service morph-usage-ratelimit.service morph-usage-remind.service morph-usage-web.service --no-pager -n 10 || true
EOF
}

case "$STEP" in
  ct) step_ct ;;
  test) step_test ;;
  status) step_status ;;
  all) step_ct; step_test ;;
  *) die "unknown step: $STEP (expected ct, test, status, or all)" ;;
esac
