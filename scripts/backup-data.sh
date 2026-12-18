#!/usr/bin/env bash
# Miobot 数据备份脚本（T2.7）：打包关键状态文件。
# 用法: bash scripts/backup-data.sh [dataDir] [outDir] [--with-memory]
# 默认 dataDir=$MIOBOT_DATA_DIR 或 /var/lib/miobot-v2；输出到 dataDir/backups/。
set -euo pipefail
umask 077

DATA_DIR="${1:-${MIOBOT_DATA_DIR:-${MIOBOT_RUNTIME_DIR:-/var/lib/miobot-v2}}}"
OUT_DIR="${2:-$DATA_DIR/backups}"
WITH_MEMORY="${3:-}"
if [ -n "$WITH_MEMORY" ] && [ "$WITH_MEMORY" != --with-memory ]; then
  echo '第三个参数只能是 --with-memory' >&2
  exit 1
fi

validate_directory() {
  local value="$1" current="$1"
  case "$value" in
    /*) ;;
    *) echo '备份路径必须是绝对路径' >&2; return 1 ;;
  esac
  if [[ "$value" =~ [[:cntrl:]] ]] || [[ "/$value/" == *'/../'* ]] || [[ "/$value/" == *'/./'* ]]; then
    echo '备份路径包含非法字符或相对路径段' >&2; return 1
  fi
  while [ "${value%/}" != "$value" ]; do value="${value%/}"; done
  case "$value" in
    ''|/|/etc|/usr|/usr/local|/var|/var/lib|/var/log|/var/tmp|/home|/root|/opt|/tmp|/bin|/sbin|/lib|/lib64|/boot|/dev|/proc|/sys|/run|/srv|/mnt|/media)
      echo '拒绝把系统目录作为备份目录' >&2; return 1 ;;
  esac
  while [ "$current" != / ] && [ -n "$current" ]; do
    if [ -L "$current" ]; then echo '备份路径不能经过符号链接' >&2; return 1; fi
    current="$(dirname -- "$current")"
  done
}
validate_directory "$DATA_DIR"
validate_directory "$OUT_DIR"

if [ ! -d "$DATA_DIR" ]; then
  echo "数据目录不存在: $DATA_DIR" >&2
  exit 1
fi
install -d -m 0700 -- "$OUT_DIR"
DATA_DIR="$(cd -- "$DATA_DIR" && pwd -P)"
OUT_DIR="$(cd -- "$OUT_DIR" && pwd -P)"

STAMP=$(date +%Y%m%d-%H%M%S)
TARGET="$(mktemp "$OUT_DIR/miobot-data-$STAMP-XXXXXX.tar.gz")"
backup_complete=0
trap '[ "$backup_complete" = 1 ] || rm -f -- "$TARGET"' EXIT
FILES=(config.json sessions.json pending-jobs.json approvals.json voice-preferences.json suno-song-history.json
  config-versions.json canvas-state.json orchestration-approvals.json orchestration-pending-jobs.json
  orchestration-approval-actions.jsonl orchestration-approval-actions.done.json
  orchestration-memory-actions.jsonl orchestration-memory-actions.done.json orchestration-memory-results.json
  managed-artifacts.json pending-files.json mcp-credentials.json)
INCLUDE=()
for f in "${FILES[@]}"; do
  if [ -L "$DATA_DIR/$f" ]; then echo '拒绝备份符号链接状态文件' >&2; exit 1; fi
  [ -f "$DATA_DIR/$f" ] && INCLUDE+=("$f")
done
if [ "$WITH_MEMORY" = "--with-memory" ] && [ -d "$DATA_DIR/memory" ]; then
  if [ -L "$DATA_DIR/memory" ] || [ -n "$(find "$DATA_DIR/memory" -type l -print -quit)" ]; then
    echo '拒绝备份含符号链接的记忆目录' >&2; exit 1
  fi
  INCLUDE+=("memory")
fi
if [ "${#INCLUDE[@]}" -eq 0 ]; then
  echo "未发现任何关键状态文件，跳过备份" >&2
  exit 1
fi

tar -czf "$TARGET" --one-file-system -C "$DATA_DIR" -- "${INCLUDE[@]}"
tar -tzf "$TARGET" >/dev/null
chmod 600 "$TARGET"
backup_complete=1
echo "备份完成: $TARGET ($(du -h "$TARGET" | cut -f1)) 包含: ${INCLUDE[*]}"

# 保留最近 7 份
count=0
while IFS= read -r name; do
  # Only our timestamped backup names are eligible for retention cleanup.
  [[ "$name" =~ ^miobot-data-[0-9]{8}-[0-9]{6}(-[A-Za-z0-9]{6})?\.tar\.gz$ ]] || continue
  count=$((count + 1))
  if [ "$count" -gt 7 ]; then rm -f -- "$OUT_DIR/$name"; fi
done < <(find "$OUT_DIR" -maxdepth 1 -type f -name 'miobot-data-*.tar.gz' -printf '%f\n' | sort -r)
echo "已清理旧备份（保留最近 7 份）"
