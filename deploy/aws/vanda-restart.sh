#!/bin/bash
# Runs on the AWS host at the end of every deploy (scripts/aws/deploy.sh sends it): restarts
# vanda.service, which runs vanda-up.sh, and prints that run's log so the deploy shows it.
set -uo pipefail
rc=0
systemctl restart vanda.service || rc=$?
journalctl -u vanda.service -o cat --no-pager _SYSTEMD_INVOCATION_ID="$(systemctl show -p InvocationID --value vanda.service)"
exit "$rc"
