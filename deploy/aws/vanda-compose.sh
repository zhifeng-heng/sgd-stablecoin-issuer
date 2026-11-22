#!/bin/bash
# docker compose for the deployed stack on the AWS host, with both compose files, from anywhere:
#   sudo /data/vanda/bin/vanda-compose.sh ps
#   sudo /data/vanda/bin/vanda-compose.sh logs --tail 100 issuer
set -euo pipefail
cd "${VANDA_STACK:-/data/vanda/stack}"
exec docker compose -f docker-compose.yml -f docker-compose.aws.yml "$@"
