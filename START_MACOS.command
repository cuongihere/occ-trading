#!/bin/bash
set -u
cd "$(dirname "$0")" || exit 1
export DATA_DIR="${DATA_DIR:-$HOME/Library/Application Support/OCC-Futures}"
export OCC_SUPERVISED=1
mkdir -p "$DATA_DIR" || exit 1
chmod 700 "$DATA_DIR"
if [ ! -x ./runtime/node ]; then
  echo "Không tìm thấy runtime. Hãy giải nén đầy đủ bản macOS."
  exit 1
fi
echo "OCC đang chạy. Dùng Hệ thống > Dừng app để thoát."
if [ "${OCC_NO_BROWSER:-0}" != 1 ]; then
  (sleep 3; open "http://127.0.0.1:${PORT:-8080}/binance") &
fi
child=""
trap 'if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; wait "$child"; fi; exit' INT TERM HUP
while true; do
  ./runtime/node server.mjs &
  child=$!
  wait "$child"
  result=$?
  child=""
  [ "$result" = 75 ] || exit "$result"
done
