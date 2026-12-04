#!/usr/bin/env bash
# Direct installer for any systemd Linux host.
#   sudo ENV_FILE=./config.env ./install.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOT_USER="${BOT_USER:-morphbot}"
ENV_FILE="${ENV_FILE:-}"
die() { echo "install: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root"
command -v python3 >/dev/null || die "python3 is required"
command -v systemctl >/dev/null || die "systemd is required"
id "$BOT_USER" >/dev/null 2>&1 || \
  useradd --system --user-group --home /var/lib/morph-usage-bot --create-home --shell /usr/sbin/nologin "$BOT_USER"

install -d -m 755 -o root -g root /opt/morph-usage-bot
install -m 755 -o root -g root "$HERE/bot.py" /opt/morph-usage-bot/bot.py
install -m 755 -o root -g root "$HERE/web.py" /opt/morph-usage-bot/web.py
cat > /opt/morph-usage-bot/poll.sh <<'POLL'
#!/usr/bin/env bash
set -euo pipefail
exec /opt/morph-usage-bot/bot.py --poll-accounts "$@"
POLL
chown root:root /opt/morph-usage-bot/poll.sh
chmod 755 /opt/morph-usage-bot/poll.sh

if [ -f "$HERE/web/dist/index.html" ]; then
  rm -rf /opt/morph-usage-bot/web-dist.new /opt/morph-usage-bot/web-dist.old
  cp -r "$HERE/web/dist" /opt/morph-usage-bot/web-dist.new
  chown -R root:root /opt/morph-usage-bot/web-dist.new
  chmod -R a+rX /opt/morph-usage-bot/web-dist.new
  if [ -d /opt/morph-usage-bot/web-dist ]; then mv /opt/morph-usage-bot/web-dist /opt/morph-usage-bot/web-dist.old; fi
  mv /opt/morph-usage-bot/web-dist.new /opt/morph-usage-bot/web-dist
  rm -rf /opt/morph-usage-bot/web-dist.old
elif { [ ! -f /opt/morph-usage-bot/web-dist/index.html ] || [ "${FETCH_WEB_DIST:-0}" = "1" ]; } && command -v curl >/dev/null 2>&1; then
  rm -rf /opt/morph-usage-bot/web-dist.new /opt/morph-usage-bot/web-dist.old
  mkdir -p /opt/morph-usage-bot/web-dist.new
  DL_TMP="$(mktemp -d)"
  REL_BASE="https://github.com/minpeter/morph-usage-bot/releases/latest/download"
  if curl -fsSL --max-time 30 "$REL_BASE/web-dist.tar.gz" -o "$DL_TMP/web-dist.tar.gz" \
      && curl -fsSL --max-time 15 "$REL_BASE/SHA256SUMS.txt" -o "$DL_TMP/SHA256SUMS.txt" \
      && (cd "$DL_TMP" && if command -v sha256sum >/dev/null 2>&1; then sha256sum -c SHA256SUMS.txt >/dev/null; else shasum -a 256 -c SHA256SUMS.txt >/dev/null; fi) \
      && tar -C /opt/morph-usage-bot/web-dist.new -xzf "$DL_TMP/web-dist.tar.gz" 2>/dev/null \
      && [ -f /opt/morph-usage-bot/web-dist.new/index.html ]; then
    chown -R root:root /opt/morph-usage-bot/web-dist.new
    chmod -R a+rX /opt/morph-usage-bot/web-dist.new
    if [ -d /opt/morph-usage-bot/web-dist ]; then mv /opt/morph-usage-bot/web-dist /opt/morph-usage-bot/web-dist.old; fi
    mv /opt/morph-usage-bot/web-dist.new /opt/morph-usage-bot/web-dist
    rm -rf /opt/morph-usage-bot/web-dist.old
  else
    rm -rf /opt/morph-usage-bot/web-dist.new
  fi
  rm -rf "$DL_TMP"
fi

install -d -m 750 -o root -g "$BOT_USER" /etc/morph-usage-bot
install -d -m 750 -o "$BOT_USER" -g "$BOT_USER" /var/lib/morph-usage-bot
if [ -z "$ENV_FILE" ] && [ -f "$HERE/config.env" ]; then ENV_FILE="$HERE/config.env"; fi
if [ -n "$ENV_FILE" ]; then
  [ -f "$ENV_FILE" ] || die "ENV_FILE not found: $ENV_FILE"
  grep -q '^MORPH_API_KEY=.' "$ENV_FILE" || die "$ENV_FILE must define MORPH_API_KEY"
  umask 077
  install -m 600 -o "$BOT_USER" -g "$BOT_USER" "$ENV_FILE" /etc/morph-usage-bot/config.env
  umask 022
elif [ ! -f /etc/morph-usage-bot/config.env ]; then
  umask 077
  install -m 600 -o "$BOT_USER" -g "$BOT_USER" "$HERE/.env.example" /etc/morph-usage-bot/config.env
  umask 022
  echo "install: created /etc/morph-usage-bot/config.env — add MORPH_API_KEY and a notifier"
fi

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
Description=Check saved Morph state for pre-reset reminders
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

chmod 644 /etc/systemd/system/morph-usage-poll.{service,timer} /etc/systemd/system/morph-usage-ratelimit.{service,timer} \
  /etc/systemd/system/morph-usage-remind.{service,timer} /etc/systemd/system/morph-usage-web.service
systemctl daemon-reload
systemctl enable --now morph-usage-poll.timer morph-usage-ratelimit.timer morph-usage-remind.timer morph-usage-web.service
systemctl restart morph-usage-web.service

echo "install: done"
echo "  test:       sudo -u $BOT_USER /opt/morph-usage-bot/bot.py --test"
echo "  force poll: sudo -u $BOT_USER /opt/morph-usage-bot/poll.sh --force"
echo "  dashboard:  http://127.0.0.1:8788"
