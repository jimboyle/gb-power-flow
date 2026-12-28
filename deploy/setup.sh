#!/usr/bin/env bash
# Puts the map on a Debian/Ubuntu server behind HTTPS. Run on the server, as root:
#   bash deploy/setup.sh example.com
# Installs Node and Caddy if missing, runs server.mjs as a systemd service on 127.0.0.1:5190 and points the domain at it.
# Stops without changing the web setup if something else already serves ports 80/443, port 5190 or the Caddyfile.
# Safe to run again to publish a new version.
set -euo pipefail

DOMAIN=${1:?usage: bash deploy/setup.sh your-domain}
SRC=$(cd "$(dirname "$0")/.." && pwd)
APP=/opt/power-flow
UNIT=/etc/systemd/system/power-flow.service
CADDYFILE=/etc/caddy/Caddyfile
MARK='# managed by power-flow deploy/setup.sh'

stop() { echo "STOPPED: $*" >&2; exit 1; }
listeners() { ss -Hltnp "sport = :$1"; }

[ "$(id -u)" = 0 ] || stop "run this as root"
command -v apt-get >/dev/null || stop "this script only knows Debian and Ubuntu"
for f in index.html na.html server.mjs src/ireland.js LICENSE preview.png data/pop.json; do
  [ -f "$SRC/$f" ] || stop "missing $f next to the script"
done
for name in us ca mx; do
  [ -f "$SRC/server/na/$name.mjs" ] && [ -f "$SRC/data/na/geo-$name.json" ] || stop "missing North America files for $name"
done
[ -f "$SRC/server/na/gas.mjs" ] || stop "missing North American gas server"
ls "$SRC"/static/na-units.*.json "$SRC"/static/na-gas.*.json >/dev/null 2>&1 || stop "run scripts/assemble_na.py"
ls "$SRC"/static/units.*.json >/dev/null 2>&1 || stop "missing static/ next to the script"

# ---- look before touching anything
for port in 80 443; do
  other=$(listeners $port | grep -v '"caddy"' || true)
  [ -z "$other" ] || stop "port $port is already served by something else:"$'\n'"$other"
done
if [ ! -f "$UNIT" ]; then
  other=$(listeners 5190)
  [ -z "$other" ] || stop "port 5190 is already in use:"$'\n'"$other"
fi
had_caddy=no
command -v caddy >/dev/null && had_caddy=yes
# the package's own untouched Caddyfile is safe to replace (e.g. when an earlier run stopped half way)
untouched() { [ "$(md5sum < "$CADDYFILE" | cut -d' ' -f1)" = "$(dpkg-query -W -f='${Conffiles}\n' caddy 2>/dev/null | awk -v f="$CADDYFILE" '$1 == f { print $2 }')" ]; }
if [ $had_caddy = yes ] && [ -s "$CADDYFILE" ] && ! grep -qF "$MARK" "$CADDYFILE" && ! untouched; then
  stop "Caddy is already installed with its own $CADDYFILE. Add this to it by hand instead:"$'\n'"$DOMAIN { reverse_proxy 127.0.0.1:5190 }"
fi

# ---- software
node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' || echo 0; }
apt-get update -qq
[ "$(node_major)" -ge 18 ] || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
[ "$(node_major)" -ge 18 ] || stop "Node 18 or newer is needed and this system's package is older. Install a newer Node, then run this again."
NODE=$(readlink -f "$(command -v node)")
case $NODE in /root/*|/home/*) stop "node is installed under a home folder ($NODE); the service needs a system-wide Node";; esac
[ $had_caddy = yes ] || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy

# ---- the app
install -d -m 755 "$APP" "$APP/data" "$APP/server" "$APP/src" "$APP/static" "$APP/server/na" "$APP/data/na"
for f in index.html na.html server.mjs src/ireland.js LICENSE preview.png data/pop.json; do
  install -m 644 "$SRC/$f" "$APP/$f"
done
# one module per country (server/<cc>.mjs), and the station tables some of them read at run time (data/geo-<cc>.json)
# static/ holds the files the page fetches as it needs them (built by scripts/assemble.py, named by their content)
rm -f "$APP"/server/*.mjs "$APP"/data/geo-*.json "$APP"/static/*.json
for f in "$SRC"/server/na/*.mjs "$SRC"/data/na/geo-*.json "$SRC"/server/*.mjs "$SRC"/data/geo-*.json "$SRC"/static/*.json; do
  if [ -f "$f" ]; then install -m 644 "$f" "$APP/${f#"$SRC"/}"; fi
done

# The ENTSO-E token, if the owner has put one at $KEY (root only, never in the bundle). systemd hands it to the service
# as credential "entsoe"; server/entsoe.mjs reads it from there.
KEY=/etc/power-flow/entsoe.key
CRED=
[ -s "$KEY" ] && CRED="LoadCredential=entsoe:$KEY"
# The GIE key (AGSI+ storage and ALSI LNG, server/gie.mjs), the same way: credential "gie"
GIE_KEY=/etc/power-flow/gie.key
[ -s "$GIE_KEY" ] && CRED="$CRED
LoadCredential=gie:$GIE_KEY"

EIA_KEY=/etc/power-flow/eia.key
[ -s "$EIA_KEY" ] && CRED="$CRED
LoadCredential=eia:$EIA_KEY"

# ERCOT_KEY=, ERCOT_USER=, ERCOT_PASSWORD= lines (ERCOT API Explorer account); ERCOT answers only US addresses
ERCOT_ENV=/etc/power-flow/ercot.env
[ -s "$ERCOT_ENV" ] && CRED="$CRED
LoadCredential=ercot:$ERCOT_ENV"

cat > "$UNIT" <<EOF
[Unit]
Description=Europe and North America energy maps
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$NODE $APP/server.mjs
Environment=PORT=5190
$CRED
DynamicUser=yes
# the last good live replies, so a restart serves figures at once (server.mjs reads STATE_DIRECTORY)
StateDirectory=power-flow
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q power-flow
systemctl restart power-flow

# ---- the web server (Caddy fetches and renews the HTTPS certificate itself)
cat > "$CADDYFILE" <<EOF
$MARK
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:5190
}

www.$DOMAIN {
	redir https://$DOMAIN{uri} permanent
}
EOF
caddy validate --adapter caddyfile --config "$CADDYFILE" >/dev/null
systemctl enable -q caddy
systemctl restart caddy

if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  echo "Opening web ports 80 and 443 in ufw"
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi

sleep 3
curl -fsS -o /dev/null http://127.0.0.1:5190/ || stop "the app did not answer; see: journalctl -u power-flow -n 50"
echo "App is running. Now open https://$DOMAIN/ (the certificate can take a minute)."
echo "If it does not load, allow ports 80 and 443 in your hosting provider's firewall."
