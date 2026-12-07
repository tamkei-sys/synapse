#!/usr/bin/env bash
# Install (or refresh) the daily backup timer on the host (ADR-0014 addendum):
#
#   bash /opt/synapse/app/infra/vps-docker/install-backup-timer.sh
#
# Copies the two unit files into /etc/systemd/system and enables the timer.
# Safe to re-run after a deploy that changed them. Needs root.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

install -m 0644 "$HERE/synapse-backup.service" /etc/systemd/system/synapse-backup.service
install -m 0644 "$HERE/synapse-backup.timer" /etc/systemd/system/synapse-backup.timer
systemctl daemon-reload
systemctl enable --now synapse-backup.timer

systemctl list-timers synapse-backup.timer --no-pager
