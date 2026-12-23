#!/usr/bin/env bash
# Раздаёт site/ локально и публикует через Serveo. Сайт доступен, пока скрипт работает.
# Настройки: PORT, TUNNEL_HOST, SSH_PORT (443, если исходящий порт 22 закрыт).
set -euo pipefail
cd "$(dirname "$0")/../site"

port=${PORT:-3000}
host=${TUNNEL_HOST:-crypto-lab.serveousercontent.com}

python3 -m http.server "$port" --bind 127.0.0.1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT

# Если порт занят, туннель открывать нельзя: наружу попадёт чужой сервис.
sleep 1
if ! kill -0 "$server" 2>/dev/null; then
  echo "Не удалось запустить сервер на порту $port. Если порт занят: PORT=3100 $0" >&2
  exit 1
fi

echo "Открываю https://$host (Ctrl+C — остановить)"
ssh -p "${SSH_PORT:-22}" -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -R "$host:80:127.0.0.1:$port" serveo.net
