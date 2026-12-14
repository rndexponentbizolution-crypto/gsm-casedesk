#!/bin/sh
# Builds and starts the checked-out version, after backing up what is there.
# Run on the server, from anywhere: deploy/staging/deploy.sh
set -eu
cd "$(dirname "$0")"
[ -f .env ] || { echo "Run: node deploy/staging/setup.mjs <domain>"; exit 1; }
mkdir -p backups
chmod 700 backups

docker compose build --pull
if [ -n "$(docker compose ps -q --status running postgres)" ]; then
  docker compose run --rm -T backup once
fi
docker compose up -d --remove-orphans
# A changed Caddyfile is not noticed by "up".
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile 2>/dev/null || true

echo "Waiting for the API..."
for _ in $(seq 1 60); do
  if [ "$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q api)" 2>/dev/null)" = healthy ]; then
    echo "Up: $(git -C ../.. rev-parse --short HEAD 2>/dev/null || true)"
    exit 0
  fi
  sleep 3
done
docker compose logs --tail 40 api
echo "The API did not become healthy."
exit 1
