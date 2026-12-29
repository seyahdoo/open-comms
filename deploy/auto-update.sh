#!/usr/bin/env bash
# Keeps a server on the newest version of the main branch.
#
#   sudo bash deploy/auto-update.sh install   checks for a new version every minute (needs systemd)
#   bash deploy/auto-update.sh                checks once
#
# Follow it with: journalctl -u open-comms-update
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

start() {
  docker compose build --quiet && docker compose up -d --remove-orphans --wait --wait-timeout 120
}

update() {
  git fetch --quiet origin main
  local old new failed
  old=$(git rev-parse HEAD)
  new=$(git rev-parse origin/main)
  [ "$old" != "$new" ] || return 0

  # A version that failed is tried again after an hour, in case the cause was temporary.
  failed=$(git rev-parse --git-dir)/auto-update-failed
  if [ -n "$(find "$failed" -mmin -60 2>/dev/null)" ] && [ "$(cat "$failed")" = "$new" ]; then
    return 0
  fi

  echo "updating ${old:0:7} to ${new:0:7}"
  # Stops here if this copy has commits or edits of its own that are in the way.
  git merge --quiet --ff-only "$new"
  if start; then
    echo "now running ${new:0:7}"
    # The replaced images of this app, which would fill the disk over time.
    docker image prune --force --filter label=com.docker.compose.project="$(project)" >/dev/null
  else
    echo "${new:0:7} does not work, going back to ${old:0:7}" >&2
    echo "$new" >"$failed"
    git reset --quiet --keep "$old"
    start
    return 1
  fi
}

project() {
  docker compose config --format json | sed -n 's/^  "name": "\(.*\)",\{0,1\}$/\1/p'
}

install() {
  cat >/etc/systemd/system/open-comms-update.service <<EOF
[Unit]
Description=Update Open Comms to the newest version
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=HOME=$HOME
ExecStart=/usr/bin/env bash "$PWD/deploy/auto-update.sh"
EOF
  cat >/etc/systemd/system/open-comms-update.timer <<EOF
[Unit]
Description=Look for a new version of Open Comms every minute

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now open-comms-update.timer
  systemctl start open-comms-update.service
  echo "Automatic updates are on."
}

# An update can replace this file, so bash must have read all of it before starting.
main() {
  case "${1:-}" in
    install) install ;;
    "") update ;;
    *) echo "usage: $0 [install]" >&2 && exit 2 ;;
  esac
  exit
}
main "$@"
