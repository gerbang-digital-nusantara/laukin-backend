#!/usr/bin/env bash
# =====================================================================
# Update backend Lauk.in di VPS dari paket source (laukin-backend-src.tar.gz).
#
# CARA PAKAI (di VPS, folder /home/app/laukin-backend):
#   1. Dari Windows:  scp laukin-backend-src.tar.gz root@VPS:/home/app/laukin-backend/
#   2. Di VPS:        cp build/redeploy-vps.sh . 2>/dev/null; bash redeploy-vps.sh
#      (pertama kali skrip ini belum ada di folder — ekstrak dulu:
#       rm -rf build && mkdir build && tar xzf laukin-backend-src.tar.gz -C build && cp build/redeploy-vps.sh . && bash redeploy-vps.sh)
#
# Nama image WAJIB sama dengan yang di docker-compose.yml VPS
# (ghcr.io/gerbang-digital-nusantara/...), bukan fcodex1 — ini yang bikin
# drama update pertama.
# =====================================================================
set -e
IMAGE="ghcr.io/gerbang-digital-nusantara/laukin-backend:latest"
cd "$(dirname "$0")"

echo "==> [1/5] Ekstrak source ke build/ ..."
rm -rf build && mkdir build && tar xzf laukin-backend-src.tar.gz -C build

echo "==> [2/5] Build image: $IMAGE ..."
docker build -t "$IMAGE" build

echo "==> [3/5] Recreate container (image lokal, tanpa pull) ..."
docker compose up -d --force-recreate --pull never

echo "==> [4/5] Migrasi database ..."
docker compose exec -T laukin-backend node dist/migrate.js

echo "==> [5/5] Verifikasi ..."
docker compose exec -T laukin-backend node -e "console.log('kode punya /booking:', require('fs').readFileSync('dist/index.js','utf8').includes('/booking'))"
PORT=$(grep -E '^APP_PORT=' .env 2>/dev/null | cut -d= -f2)
PORT=${PORT:-3085}
curl -s -o /dev/null -w "booking route -> %{http_code} (harus 400)\n" -X POST "http://localhost:${PORT}/booking" || true
echo "==> Selesai."
