#!/usr/bin/env bash
# Let only the reverse proxy reach the dashboard's published port.
#
# Docker publishes the container port on every interface, and its own firewall
# rules are evaluated before ufw's, so `ufw deny 3000` does nothing. This puts
# the rule where Docker looks (the DOCKER-USER chain) and installs a small
# systemd unit so it is put back after a reboot or a Docker restart.
#
#   sudo bash deploy/restrict-port.sh <proxy-address> [port]   allow only that address (IPv4, or IPv4 CIDR)
#   sudo bash deploy/restrict-port.sh status [port]            show the rules in place
#   sudo bash deploy/restrict-port.sh remove [port]            take the rules and the unit away
#
# Connections from this host itself (127.0.0.1, health checks) are not affected.
# IPv6 connections to the port are refused outright: the proxy is addressed by IPv4.
set -euo pipefail

UNIT=/etc/systemd/system/mdmlens-port-guard.service
APPLY=/usr/local/sbin/mdmlens-port-guard
TAG=mdmlens-port-guard
die() { echo "restrict-port: $*" >&2; exit 1; }

[[ $# -ge 1 ]] || die "usage: restrict-port.sh <proxy-address>|status|remove [port]"
action=$1
port=${2:-3000}
[[ $port =~ ^[0-9]{1,5}$ ]] && (( port >= 1 && port <= 65535 )) || die "port must be a number from 1 to 65535"

# Every rule this script adds carries the comment $TAG, so it only ever removes its own.
flush() {
  local cmd=$1 chain=$2 line
  "$cmd" -S "$chain" 2>/dev/null | grep -- "--comment $TAG" | while read -r line; do
    # shellcheck disable=SC2086
    "$cmd" ${line/-A /-D } || true
  done
}
flush_all() {
  flush iptables DOCKER-USER; flush iptables INPUT
  flush ip6tables DOCKER-USER; flush ip6tables INPUT
}

if [[ $action == status ]]; then
  for cmd in iptables ip6tables; do
    for chain in DOCKER-USER INPUT; do
      "$cmd" -S "$chain" 2>/dev/null | grep -- "--comment $TAG" | sed "s/^/$cmd /" || true
    done
  done
  systemctl is-enabled "$(basename "$UNIT")" 2>/dev/null | sed 's/^/unit: /' || echo "unit: not installed"
  exit 0
fi

[[ $EUID -eq 0 ]] || die "run with sudo"
command -v iptables >/dev/null || die "iptables is not installed"

if [[ $action == remove ]]; then
  systemctl disable --now "$(basename "$UNIT")" 2>/dev/null || true
  rm -f "$UNIT" "$APPLY"
  systemctl daemon-reload
  flush_all
  echo "restrict-port: rules and unit removed; port $port is open to every address again"
  exit 0
fi

proxy=$action
[[ $proxy =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]] || die "'$proxy' is not an IPv4 address or CIDR"
iptables -S DOCKER-USER >/dev/null 2>&1 || die "no DOCKER-USER chain: is Docker running?"

# The script the unit runs. Written out in full so a reboot needs nothing from the repo.
cat > "$APPLY" <<EOF
#!/usr/bin/env bash
# Installed by deploy/restrict-port.sh. Allows only $proxy to reach published port $port.
set -u
TAG=$TAG
flush() {
  local cmd=\$1 chain=\$2 line
  "\$cmd" -S "\$chain" 2>/dev/null | grep -- "--comment \$TAG" | while read -r line; do
    "\$cmd" \${line/-A /-D } || true
  done
}
for i in \$(seq 1 30); do iptables -S DOCKER-USER >/dev/null 2>&1 && break; sleep 2; done
flush iptables DOCKER-USER; flush iptables INPUT; flush ip6tables DOCKER-USER; flush ip6tables INPUT
# Published ports are forwarded to the container: match on the port the caller
# asked for (before Docker rewrote it), and drop anyone who is not the proxy.
iptables -I DOCKER-USER -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL ! -s $proxy -m comment --comment \$TAG -j DROP
# Same port when Docker hands it to its user-space forwarder instead.
iptables -I INPUT -p tcp --dport $port ! -s $proxy ! -i lo -m comment --comment \$TAG -j DROP
if command -v ip6tables >/dev/null; then
  ip6tables -S DOCKER-USER >/dev/null 2>&1 &&
    ip6tables -I DOCKER-USER -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -m comment --comment \$TAG -j DROP
  ip6tables -I INPUT -p tcp --dport $port ! -i lo -m comment --comment \$TAG -j DROP
fi
exit 0
EOF
chmod 0755 "$APPLY"

cat > "$UNIT" <<EOF
[Unit]
Description=MDMLens: only the reverse proxy may reach port $port
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$APPLY

[Install]
WantedBy=multi-user.target docker.service
EOF

systemctl daemon-reload
systemctl enable "$(basename "$UNIT")" >/dev/null
systemctl restart "$(basename "$UNIT")"

echo "restrict-port: port $port now accepts connections from $proxy only (and from this host itself)."
echo "restrict-port: check from another machine that http://<this host>:$port/ no longer answers,"
echo "restrict-port: and that the dashboard still loads through the proxy. Undo with: sudo bash deploy/restrict-port.sh remove"
