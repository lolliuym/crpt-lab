#!/usr/bin/env bash
# Раздаёт site/ локально и публикует через Serveo. Сайт доступен, пока скрипт работает.
# --auto-update: раз в 30 секунд забирать новые коммиты текущей ветки с GitHub.
# Настройки: PORT, TUNNEL_HOST, SSH_PORT (443, если исходящий порт 22 закрыт).
set -euo pipefail
cd "$(dirname "$0")/../site"

port=${PORT:-3000}
host=${TUNNEL_HOST:-crypto-lab.serveousercontent.com}

python3 -m http.server "$port" --bind 127.0.0.1 &
server=$!
updater=
trap 'kill "$server" $updater 2>/dev/null || true' EXIT

# Если порт занят, туннель открывать нельзя: наружу попадёт чужой сервис.
sleep 1
if ! kill -0 "$server" 2>/dev/null; then
  echo "Не удалось запустить сервер на порту $port. Если порт занят: PORT=3100 $0" >&2
  exit 1
fi

# Только fast-forward: локальные правки и коммиты не перезаписываются.
# Запросы пароля отключены, чтобы фоновый git не перехватывал терминал.
auto_update() {
  export GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes"
  local before after error last_error=
  while true; do
    before=$(git rev-parse --short HEAD)
    if error=$(git pull --ff-only --quiet 2>&1 </dev/null); then
      last_error=
      after=$(git rev-parse --short HEAD)
      [ "$before" = "$after" ] || printf 'Сайт обновлён: %s → %s\r\n' "$before" "$after"
    elif [ "$error" != "$last_error" ]; then
      last_error=$error
      printf 'Не удалось обновить сайт, повторю через 30 секунд: %s\r\n' "$error" >&2
    fi
    sleep "${UPDATE_INTERVAL:-30}"
  done
}
if [ "${1:-}" = "--auto-update" ]; then
  auto_update &
  updater=$!
fi

echo "Открываю https://$host (Ctrl+C — остановить)"
ssh -p "${SSH_PORT:-22}" -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -R "$host:80:127.0.0.1:$port" serveo.net
