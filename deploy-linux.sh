#!/usr/bin/env bash
set -Eeuo pipefail

# Miobot v2 root-only Linux all-in-one operations script.
# Default interactive menu:
#   bash deploy-linux.sh
# Command mode:
#   bash deploy-linux.sh install
#   bash deploy-linux.sh rebuild
#   bash deploy-linux.sh git-update
#   bash deploy-linux.sh start|stop|restart|status|logs|health|doctor
# Common overrides:
#   APP_DIR=/opt/miobot-v2 PORT=3018 HOST=0.0.0.0 bash deploy-linux.sh install
#   RUN_TESTS=1 bash deploy-linux.sh rebuild
#   INSTALL_CHROMIUM=1 bash deploy-linux.sh rebuild   # 代码画图/网页截屏需要
#
# Existing systemd installs: git-update/rebuild auto-detect the service
# WorkingDirectory and EnvironmentFile, and preserve existing env values that
# the caller did not explicitly override.
umask 077

# Track whether a value came from the caller. git-update/rebuild must not
# overwrite an existing service layout or env file with generic defaults.
flag_set() { local name="$1"; [[ -v "$name" ]] && printf '1' || printf '0'; }
APP_DIR_SET="$(flag_set APP_DIR)"
SERVICE_NAME_SET="$(flag_set SERVICE_NAME)"
SERVICE_USER_SET="$(flag_set SERVICE_USER)"
SERVICE_GROUP_SET="$(flag_set SERVICE_GROUP)"
ENV_FILE_SET="$(flag_set ENV_FILE)"
HOST_SET="$(flag_set HOST)"
PORT_SET="$(flag_set PORT)"
DATA_DIR_SET="$(flag_set DATA_DIR)"
RUNTIME_DIR_SET="$(flag_set MIOBOT_RUNTIME_DIR)"
CONFIG_PATH_SET="$(flag_set MIOBOT_CONFIG_PATH)"
CANVAS_STATE_SET="$(flag_set MIOBOT_CANVAS_STATE_PATH)"
CANVAS_ASSET_SET="$(flag_set MIOBOT_CANVAS_ASSET_DIR)"
PUBLIC_BASE_URL_SET="$(flag_set MIOBOT_PUBLIC_BASE_URL)"
CANVAS_SYNC_URL_SET="$(flag_set MIOBOT_CANVAS_SYNC_URL)"
SYNC_BOT_GALLERY_SET="$(flag_set MIOBOT_SYNC_BOT_GALLERY)"
CANVAS_SYNC_TIMEOUT_SET="$(flag_set MIOBOT_CANVAS_SYNC_TIMEOUT_MS)"
INLINE_REMOTE_IMAGES_SET="$(flag_set MIOBOT_INLINE_REMOTE_IMAGES)"
INLINE_IMAGE_MAX_BYTES_SET="$(flag_set MIOBOT_INLINE_IMAGE_MAX_BYTES)"
INLINE_IMAGE_TIMEOUT_SET="$(flag_set MIOBOT_INLINE_IMAGE_TIMEOUT_MS)"
LOG_DIR_SET="$(flag_set LOG_DIR)"

APP_NAME="${APP_NAME:-miobot-v2}"
SERVICE_NAME="${SERVICE_NAME:-miobot-v2}"
SERVICE_USER="${SERVICE_USER-${APP_NAME}}"
SERVICE_GROUP="${SERVICE_GROUP-${SERVICE_USER}}"
APP_DIR="${APP_DIR:-/opt/${APP_NAME}}"
PORT="${PORT:-3018}"
HOST="${HOST:-0.0.0.0}"
NODE_MAJOR="${NODE_MAJOR:-22}"
INSTALL_NODE="${INSTALL_NODE:-auto}"
INSTALL_CHROMIUM="${INSTALL_CHROMIUM:-auto}"
PNPM_VERSION="${PNPM_VERSION:-9.14.2}"
STRICT_LOCKFILE="${STRICT_LOCKFILE:-1}"
RUN_TESTS="${RUN_TESTS:-0}"
DATA_DIR="${DATA_DIR:-/var/lib/${APP_NAME}}"
RUNTIME_DIR="${MIOBOT_RUNTIME_DIR:-${DATA_DIR}}"
CONFIG_PATH="${MIOBOT_CONFIG_PATH:-${DATA_DIR}/config.json}"
CANVAS_STATE_PATH="${MIOBOT_CANVAS_STATE_PATH:-${RUNTIME_DIR}/canvas-state.json}"
CANVAS_ASSET_DIR="${MIOBOT_CANVAS_ASSET_DIR:-${RUNTIME_DIR}/canvas-assets}"
PUBLIC_BASE_URL="${MIOBOT_PUBLIC_BASE_URL:-}"
CANVAS_SYNC_URL="${MIOBOT_CANVAS_SYNC_URL:-}"
SYNC_BOT_GALLERY="${MIOBOT_SYNC_BOT_GALLERY:-1}"
CANVAS_SYNC_TIMEOUT_MS="${MIOBOT_CANVAS_SYNC_TIMEOUT_MS:-15000}"
INLINE_REMOTE_IMAGES="${MIOBOT_INLINE_REMOTE_IMAGES:-1}"
INLINE_IMAGE_MAX_BYTES="${MIOBOT_INLINE_IMAGE_MAX_BYTES:-20971520}"
INLINE_IMAGE_TIMEOUT_MS="${MIOBOT_INLINE_IMAGE_TIMEOUT_MS:-15000}"
LOG_DIR="${LOG_DIR:-/var/log/${APP_NAME}}"
ENV_FILE="${ENV_FILE:-/etc/${APP_NAME}.env}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-30}"
GIT_REMOTE="${GIT_REMOTE:-origin}"
GIT_BRANCH="${GIT_BRANCH:-}"
GIT_ALLOW_DIRTY="${GIT_ALLOW_DIRTY:-0}"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_SOURCE="${PROJECT_SOURCE:-$(cd -- "${SCRIPT_DIR}" && pwd)}"
NODE_BIN="${NODE_BIN:-}"
NPM_BIN="${NPM_BIN:-}"
PNPM_BIN="${PNPM_BIN:-}"
SERVICE_MIGRATION_NEEDED=0
EXISTING_SERVICE_USER=""
EXISTING_SERVICE_GROUP=""

log() { printf '\033[1;34m[miobot]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[miobot]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[miobot]\033[0m %s\n' "$*" >&2; exit 1; }
have_cmd() { command -v "$1" >/dev/null 2>&1; }

env_file_value() {
  local key="$1" value=""
  [ -f "$ENV_FILE" ] || return 1
  value="$(awk -v key="$key" 'index($0, key "=") == 1 { value=substr($0, length(key) + 2) } END { printf "%s", value }' "$ENV_FILE")"
  case "$value" in
    \"*\") value="$(printf '%s' "$value" | sed -e 's/^\"//' -e 's/\"$//' -e 's/\\\"/\"/g' -e 's/\\\\/\\/g')" ;;
    \'*\') value="$(printf '%s' "$value" | sed -e "s/^'//" -e "s/'$//")" ;;
  esac
  [ -n "$value" ] && printf '%s' "$value"
}

env_file_quote() {
  local value="$1"
  case "$value" in
    *$'\r'*|*$'\n'*) fail "EnvironmentFile 值不能包含换行。" ;;
  esac
  value="$(printf '%s' "$value" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf '"%s"' "$value"
}

write_env_line() {
  printf '%s=%s\n' "$1" "$(env_file_quote "$2")"
}

# Keep this list in sync with the managed write_env_line calls below. Existing
# EnvironmentFile entries outside this list are preserved verbatim.
is_managed_env_key() {
  case "$1" in
    NODE_ENV|TZ|MIOBOT_HOST|MIOBOT_PORT|MIOBOT_VERIFY_PORT|MIOBOT_ENABLE_BOT|\
    MIOBOT_MEMORY_BACKEND|QDRANT_URL|QDRANT_API_KEY|QDRANT_COLLECTION|\
    MIOBOT_RUNTIME_DIR|MIOBOT_DATA_DIR|MIOBOT_CONFIG_VERSION_FILE|MIOBOT_CONFIG_PATH|\
    MIOBOT_CANVAS_STATE_PATH|MIOBOT_CANVAS_ASSET_DIR|MIOBOT_PUBLIC_BASE_URL|\
    MIOBOT_CANVAS_SYNC_URL|MIOBOT_SYNC_BOT_GALLERY|MIOBOT_CANVAS_SYNC_TIMEOUT_MS|\
    MIOBOT_INLINE_REMOTE_IMAGES|MIOBOT_INLINE_IMAGE_MAX_BYTES|MIOBOT_INLINE_IMAGE_TIMEOUT_MS|\
    MIOBOT_LOG_DIR|MIOBOT_SYSTEM_LOG_PATH|MIOBOT_CANVAS_LOG_PATH|MIOBOT_BOT_LOG_PATH|\
    MIOBOT_CHROMIUM_PATH|DATA_DIR|LOG_DIR|PATH)
      return 0
      ;;
    *) return 1 ;;
  esac
}

normalize_path_value() {
  local name="$1" value="$2" normalized
  [ -n "$value" ] || fail "${name} 不能为空。"
  [[ "$value" = /* ]] || fail "${name} 必须是绝对路径：$value"
  [[ "$value" != *[[:space:]]* ]] || fail "${name} 不能包含空白字符。"
  [[ "$value" != *$'\r'* && "$value" != *$'\n'* ]] || fail "${name} 不能包含换行。"
  normalized="$(realpath -m -- "$value" 2>/dev/null)" || fail "${name} 不是有效路径：$value"
  case "$normalized" in
    /|/etc|/usr|/usr/local|/var|/var/lib|/var/log|/home|/root|/opt|/tmp|/bin|/sbin|/lib|/lib64|/boot|/dev|/proc|/sys|/run|/srv|/mnt|/media)
      fail "${name} 指向受保护的系统目录：$normalized" ;;
  esac
  printf '%s' "$normalized"
}

validate_identifier() {
  local name="$1" value="$2"
  [[ "$value" =~ ^[A-Za-z_][A-Za-z0-9_.@-]{0,62}$ ]] || fail "${name} 含有非法字符：$value"
}

validate_account_name() {
  local name="$1" value="$2"
  [[ "$value" =~ ^[A-Za-z_][A-Za-z0-9_.-]{0,31}$ ]] || fail "${name} 必须是有效的 Linux 用户/组名：$value"
  [ "$value" != root ] || fail "${name} 不能是 root；root 仅用于执行部署脚本。"
}

validate_configuration() {
  validate_identifier APP_NAME "$APP_NAME"
  validate_identifier SERVICE_NAME "$SERVICE_NAME"
  validate_account_name SERVICE_USER "$SERVICE_USER"
  validate_account_name SERVICE_GROUP "$SERVICE_GROUP"
  [[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || fail "PORT 必须是 1-65535 的整数。"
  [ -n "$HOST" ] && [ "$(printf '%s' "$HOST" | wc -c)" -le 253 ] || fail "HOST 无效。"
  [[ "$HOST" != *[[:space:]]* && "$HOST" != *$'\r'* && "$HOST" != *$'\n'* ]] || fail "HOST 含有非法字符。"
  APP_DIR="$(normalize_path_value APP_DIR "$APP_DIR")"
  DATA_DIR="$(normalize_path_value DATA_DIR "$DATA_DIR")"
  RUNTIME_DIR="$(normalize_path_value RUNTIME_DIR "$RUNTIME_DIR")"
  CONFIG_PATH="$(normalize_path_value CONFIG_PATH "$CONFIG_PATH")"
  CANVAS_STATE_PATH="$(normalize_path_value CANVAS_STATE_PATH "$CANVAS_STATE_PATH")"
  CANVAS_ASSET_DIR="$(normalize_path_value CANVAS_ASSET_DIR "$CANVAS_ASSET_DIR")"
  LOG_DIR="$(normalize_path_value LOG_DIR "$LOG_DIR")"
  ENV_FILE="$(normalize_path_value ENV_FILE "$ENV_FILE")"
  if [ "$APP_DIR" = "$DATA_DIR" ] || [ "$APP_DIR" = "$RUNTIME_DIR" ] || [ "$DATA_DIR" = "$LOG_DIR" ]; then
    fail "APP_DIR、DATA_DIR、RUNTIME_DIR、LOG_DIR 不能指向同一目录。"
  fi
}

resolved_env_value() {
  local key="$1" current="$2" explicit="$3" existing=""
  if [ "$explicit" = 1 ]; then printf '%s' "$current"; return; fi
  existing="$(env_file_value "$key" || true)"
  if [ -n "$existing" ]; then printf '%s' "$existing"; else printf '%s' "$current"; fi
}

# git-update/rebuild must operate on the directory and env file of the
# already-installed service rather than the generic /opt/miobot-v2 defaults.
detect_runtime_layout() {
  SERVICE_MIGRATION_NEEDED=0
  EXISTING_SERVICE_USER=""
  EXISTING_SERVICE_GROUP=""
  command -v systemctl >/dev/null 2>&1 || return 0
  if ! systemctl cat "$SERVICE_NAME" >/dev/null 2>&1; then
    # No installed service yet. For source-checkout rebuilds, use the script
    # directory instead of the generic /opt/miobot-v2 default.
    case "${ACTION:-}" in
      rebuild|git-update|pull|upgrade|update)
        if [ "$APP_DIR_SET" = 0 ] && [ -f "$SCRIPT_DIR/package.json" ]; then APP_DIR="$SCRIPT_DIR"; fi
        ;;
    esac
    return 0
  fi

  if [ "$APP_DIR_SET" = 0 ]; then
    local wd
    wd="$(systemctl show "$SERVICE_NAME" -p WorkingDirectory --value 2>/dev/null | head -n 1)"
    wd="${wd#~}"
    [ -n "$wd" ] && [ -d "$wd" ] && APP_DIR="$wd"
  fi

  if [ "$ENV_FILE_SET" = 0 ]; then
    local ef
    ef="$(systemctl cat "$SERVICE_NAME" 2>/dev/null | sed -n 's/^EnvironmentFile=//p' | tail -n 1)"
    ef="${ef#-}"
    ef="${ef#\"}"; ef="${ef%\"}"
    [ -n "$ef" ] && ENV_FILE="$ef"
  fi

  # A previous release ran the unit as root. Preserve an existing non-root
  # account when it is already configured, but migrate root/default units to
  # the dedicated account selected above. Explicit SERVICE_USER/GROUP values
  # always win.
  local unit_user unit_group
  unit_user="$(systemctl cat "$SERVICE_NAME" 2>/dev/null | sed -n 's/^[[:space:]]*User=//p' | tail -n 1)"
  unit_group="$(systemctl cat "$SERVICE_NAME" 2>/dev/null | sed -n 's/^[[:space:]]*Group=//p' | tail -n 1)"
  EXISTING_SERVICE_USER="$unit_user"
  EXISTING_SERVICE_GROUP="$unit_group"
  if [ "$SERVICE_USER_SET" = 0 ] && [ -n "$unit_user" ] && [ "$unit_user" != root ]; then
    SERVICE_USER="$unit_user"
  fi
  if [ "$SERVICE_GROUP_SET" = 0 ] && [ -n "$unit_group" ] && [ "$unit_group" != root ]; then
    SERVICE_GROUP="$unit_group"
  fi
  if [ "$SERVICE_GROUP_SET" = 0 ] && [ -z "$unit_group" ] && [ -n "$unit_user" ] && [ "$unit_user" != root ]; then
    SERVICE_GROUP="$SERVICE_USER"
  fi
  if [ -z "$unit_user" ] || [ "$unit_user" = root ] || [ "$unit_user" != "$SERVICE_USER" ] || { [ -n "$unit_group" ] && [ "$unit_group" != "$SERVICE_GROUP" ]; }; then
    SERVICE_MIGRATION_NEEDED=1
    warn "现有服务账户为 ${unit_user:-root}:${unit_group:-默认组}，本次部署将迁移到 ${SERVICE_USER}:${SERVICE_GROUP}。"
  fi

  if [ -f "$ENV_FILE" ]; then
    local v
    [ "$HOST_SET" = 0 ] && { v="$(env_file_value MIOBOT_HOST || true)"; [ -n "$v" ] && HOST="$v"; }
    [ "$PORT_SET" = 0 ] && { v="$(env_file_value MIOBOT_PORT || true)"; [ -n "$v" ] && PORT="$v"; }
    [ "$DATA_DIR_SET" = 0 ] && { v="$(env_file_value DATA_DIR || true)"; [ -n "$v" ] && DATA_DIR="$v"; }
    if [ "$RUNTIME_DIR_SET" = 0 ]; then
      v="$(env_file_value MIOBOT_RUNTIME_DIR || true)"
      if [ -n "$v" ]; then RUNTIME_DIR="$v"; else RUNTIME_DIR="$DATA_DIR"; fi
    fi
    if [ "$CONFIG_PATH_SET" = 0 ]; then
      v="$(env_file_value MIOBOT_CONFIG_PATH || true)"
      if [ -n "$v" ]; then CONFIG_PATH="$v"; else CONFIG_PATH="${DATA_DIR}/config.json"; fi
    fi
    if [ "$CANVAS_STATE_SET" = 0 ]; then
      v="$(env_file_value MIOBOT_CANVAS_STATE_PATH || true)"
      if [ -n "$v" ]; then CANVAS_STATE_PATH="$v"; else CANVAS_STATE_PATH="${RUNTIME_DIR}/canvas-state.json"; fi
    fi
    if [ "$CANVAS_ASSET_SET" = 0 ]; then
      v="$(env_file_value MIOBOT_CANVAS_ASSET_DIR || true)"
      if [ -n "$v" ]; then CANVAS_ASSET_DIR="$v"; else CANVAS_ASSET_DIR="${RUNTIME_DIR}/canvas-assets"; fi
    fi
    [ "$LOG_DIR_SET" = 0 ] && { v="$(env_file_value LOG_DIR || true)"; [ -n "$v" ] && LOG_DIR="$v"; }
    [ "$PUBLIC_BASE_URL_SET" = 0 ] && { v="$(env_file_value MIOBOT_PUBLIC_BASE_URL || true)"; [ -n "$v" ] && PUBLIC_BASE_URL="$v"; }
    [ "$CANVAS_SYNC_URL_SET" = 0 ] && { v="$(env_file_value MIOBOT_CANVAS_SYNC_URL || true)"; [ -n "$v" ] && CANVAS_SYNC_URL="$v"; }
    [ "$SYNC_BOT_GALLERY_SET" = 0 ] && { v="$(env_file_value MIOBOT_SYNC_BOT_GALLERY || true)"; [ -n "$v" ] && SYNC_BOT_GALLERY="$v"; }
    [ "$CANVAS_SYNC_TIMEOUT_SET" = 0 ] && { v="$(env_file_value MIOBOT_CANVAS_SYNC_TIMEOUT_MS || true)"; [ -n "$v" ] && CANVAS_SYNC_TIMEOUT_MS="$v"; }
    [ "$INLINE_REMOTE_IMAGES_SET" = 0 ] && { v="$(env_file_value MIOBOT_INLINE_REMOTE_IMAGES || true)"; [ -n "$v" ] && INLINE_REMOTE_IMAGES="$v"; }
    [ "$INLINE_IMAGE_MAX_BYTES_SET" = 0 ] && { v="$(env_file_value MIOBOT_INLINE_IMAGE_MAX_BYTES || true)"; [ -n "$v" ] && INLINE_IMAGE_MAX_BYTES="$v"; }
    [ "$INLINE_IMAGE_TIMEOUT_SET" = 0 ] && { v="$(env_file_value MIOBOT_INLINE_IMAGE_TIMEOUT_MS || true)"; [ -n "$v" ] && INLINE_IMAGE_TIMEOUT_MS="$v"; }
  fi

  log "运行布局：APP_DIR=${APP_DIR} ENV_FILE=${ENV_FILE}"
  validate_configuration
}


require_root() {
  [ "$(id -u)" -eq 0 ] || fail "请用 root 执行：sudo bash deploy-linux.sh $ACTION"
}

group_exists() {
  local group="$1"
  if have_cmd getent; then
    getent group "$group" >/dev/null 2>&1
  else
    grep -q -- "^${group}:" /etc/group
  fi
}

user_exists() {
  id -u "$1" >/dev/null 2>&1
}

group_gid() {
  local group="$1"
  if have_cmd getent; then
    getent group "$group" | awk -F: 'NR == 1 { print $3; exit }'
  else
    awk -F: -v group="$group" '$1 == group { print $3; exit }' /etc/group
  fi
}

ensure_service_account() {
  validate_account_name SERVICE_USER "$SERVICE_USER"
  validate_account_name SERVICE_GROUP "$SERVICE_GROUP"

  if ! group_exists "$SERVICE_GROUP"; then
    log "创建 systemd 组：$SERVICE_GROUP"
    if have_cmd groupadd; then
      groupadd --system "$SERVICE_GROUP"
    elif have_cmd addgroup; then
      addgroup --system "$SERVICE_GROUP" 2>/dev/null || addgroup -S "$SERVICE_GROUP"
    else
      fail "找不到 groupadd/addgroup，无法创建服务组：$SERVICE_GROUP"
    fi
  fi

  if ! user_exists "$SERVICE_USER"; then
    local nologin
    nologin="$(command -v nologin 2>/dev/null || true)"
    [ -n "$nologin" ] || nologin=/usr/sbin/nologin
    log "创建 systemd 用户：$SERVICE_USER"
    if have_cmd useradd; then
      useradd --system --gid "$SERVICE_GROUP" --home-dir "$APP_DIR" --no-create-home --shell "$nologin" "$SERVICE_USER"
    elif have_cmd adduser; then
      if ! adduser --system --ingroup "$SERVICE_GROUP" --home "$APP_DIR" --no-create-home --shell "$nologin" "$SERVICE_USER" 2>/dev/null; then
        adduser -S -D -H -G "$SERVICE_GROUP" -s "$nologin" "$SERVICE_USER"
      fi
    else
      fail "找不到 useradd/adduser，无法创建服务用户：$SERVICE_USER"
    fi
  fi

  user_exists "$SERVICE_USER" || fail "服务用户创建失败：$SERVICE_USER"
  group_exists "$SERVICE_GROUP" || fail "服务组创建失败：$SERVICE_GROUP"
  local uid gid
  uid="$(id -u "$SERVICE_USER")"
  gid="$(group_gid "$SERVICE_GROUP")"
  [ "$uid" != 0 ] || fail "服务用户不能映射到 root：$SERVICE_USER"
  [ -n "$gid" ] && [ "$gid" != 0 ] || fail "服务组不能映射到 root：$SERVICE_GROUP"
}

service_ownership() {
  local managed path
  for managed in "$APP_DIR" "$DATA_DIR" "$RUNTIME_DIR" "$CANVAS_ASSET_DIR" "$LOG_DIR"; do
    [ -e "$managed" ] || continue
    [ ! -L "$managed" ] || fail "运行目录不能是符号链接：$managed"
    chown -R --no-dereference "${SERVICE_USER}:${SERVICE_GROUP}" "$managed" || fail "无法设置目录归属：$managed"
  done

  for path in "$CONFIG_PATH" "$CANVAS_STATE_PATH" "$ENV_FILE"; do
    [ -e "$path" ] || continue
    [ ! -L "$path" ] || fail "服务文件不能是符号链接：$path"
    chown "${SERVICE_USER}:${SERVICE_GROUP}" "$path" || fail "无法设置文件归属：$path"
  done
  [ ! -e "$ENV_FILE" ] || chmod 0600 "$ENV_FILE"
}

prepare_service_account_migration() {
  [ "${SERVICE_MIGRATION_NEEDED:-0}" = 1 ] || return 0
  service_exists || return 0
  log "停止旧服务以迁移服务账户：${EXISTING_SERVICE_USER:-root}:${EXISTING_SERVICE_GROUP:-默认组} -> $SERVICE_USER:$SERVICE_GROUP"
  systemctl stop "$SERVICE_NAME" || fail "无法停止旧服务，已中止账户迁移：$SERVICE_NAME"
  SERVICE_MIGRATION_NEEDED=0
}

detect_pm() {
  if have_cmd apt-get; then echo apt
  elif have_cmd dnf; then echo dnf
  elif have_cmd yum; then echo yum
  elif have_cmd pacman; then echo pacman
  elif have_cmd apk; then echo apk
  else echo unknown
  fi
}

node_major_version() {
  if ! have_cmd node; then echo 0; return; fi
  node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0
}

resolve_bins() {
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  NPM_BIN="$(command -v npm 2>/dev/null || true)"
  PNPM_BIN="$(command -v pnpm 2>/dev/null || true)"
}

managed_path() {
  local node_dir pnpm_dir prefix
  node_dir="${NODE_BIN:+$(dirname "$NODE_BIN")}"
  pnpm_dir="${PNPM_BIN:+$(dirname "$PNPM_BIN")}"
  prefix=""
  if [ -n "$node_dir" ]; then prefix="$node_dir"; fi
  if [ -n "$pnpm_dir" ] && [ "$pnpm_dir" != "$node_dir" ]; then
    prefix="${prefix:+${prefix}:}${pnpm_dir}"
  fi
  printf '%s%s/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
    "${prefix}" \
    "${prefix:+:}"
}

chromium_path() {
  local candidate
  for candidate in "${MIOBOT_CHROMIUM_PATH:-}" chromium chromium-browser google-chrome google-chrome-stable; do
    [ -n "$candidate" ] || continue
    if command -v "$candidate" >/dev/null 2>&1; then command -v "$candidate"; return 0; fi
  done
  return 1
}

ensure_chromium() {
  local found pm
  found="$(chromium_path || true)"
  if [ -n "$found" ]; then
    log "Chromium 可用：$found"
    return 0
  fi
  if [ "$INSTALL_CHROMIUM" = "0" ] || [ "$INSTALL_CHROMIUM" = "false" ]; then
    warn "未找到 Chromium；代码画图/网页截屏会在运行时提示未安装。"
    return 0
  fi
  if [ "$INSTALL_CHROMIUM" = "auto" ]; then
    warn "未找到 Chromium。需要代码画图/网页截屏时执行：INSTALL_CHROMIUM=1 bash deploy-linux.sh rebuild"
    return 0
  fi
  pm="$(detect_pm)"
  log "安装 Chromium（代码画图/网页截屏依赖，1C2G 机器请确认内存）"
  case "$pm" in
    apt)
      apt-get install -y chromium || apt-get install -y chromium-browser || warn "Chromium 安装失败，请手动安装 chromium 并设置 browserRender.executablePath"
      ;;
    dnf) dnf install -y chromium || warn "Chromium 安装失败" ;;
    yum) yum install -y chromium || warn "Chromium 安装失败" ;;
    pacman) pacman -S --noconfirm --needed chromium || warn "Chromium 安装失败" ;;
    apk) apk add --no-cache chromium || warn "Chromium 安装失败" ;;
    *) warn "未知包管理器，跳过 Chromium 安装" ;;
  esac
  found="$(chromium_path || true)"
  [ -n "$found" ] && log "Chromium 安装完成：$found" || warn "安装后仍未找到 Chromium，请设置 MIOBOT_CHROMIUM_PATH 或 browserRender.executablePath"
}

ensure_os_packages() {
  log "检测并安装系统依赖"
  case "$(detect_pm)" in
    apt)
      export DEBIAN_FRONTEND=noninteractive
      apt-get update
      apt-get install -y ca-certificates curl git rsync bash tar gzip xz-utils build-essential python3 python3-venv python3-pip make g++ ffmpeg
      ;;
    dnf)
      dnf install -y ca-certificates curl git rsync bash tar gzip xz gcc gcc-c++ make python3 python3-pip ffmpeg
      ;;
    yum)
      yum install -y ca-certificates curl git rsync bash tar gzip xz gcc gcc-c++ make python3 python3-pip ffmpeg
      ;;
    pacman)
      pacman -Sy --noconfirm --needed ca-certificates curl git rsync bash tar gzip xz base-devel python python-pip ffmpeg
      ;;
    apk)
      apk add --no-cache ca-certificates curl git rsync bash tar gzip xz build-base python3 py3-pip py3-virtualenv nodejs npm ffmpeg
      ;;
    *)
      fail "不支持的包管理器，请先安装 curl/git/rsync/bash/nodejs/npm/python3/make/g++。"
      ;;
  esac
}

ensure_node() {
  local current_major
  current_major="$(node_major_version)"

  if [ "$current_major" -ge 20 ] && have_cmd npm; then
    resolve_bins
    log "Node.js 可用：$(node -v) (${NODE_BIN})"
    return
  fi

  if [ "$INSTALL_NODE" = "0" ] || [ "$INSTALL_NODE" = "false" ]; then
    fail "Node.js 20+ 不存在，且 INSTALL_NODE=0。"
  fi

  log "安装 Node.js ${NODE_MAJOR}.x"
  case "$(detect_pm)" in
    apt)
      apt-get install -y nodejs npm
      ;;
    dnf)
      dnf install -y nodejs npm
      ;;
    yum)
      yum install -y nodejs npm
      ;;
    apk)
      apk add --no-cache nodejs npm
      ;;
    *)
      fail "无法自动安装 Node.js，请先安装 Node.js 20+。"
      ;;
  esac

  current_major="$(node_major_version)"
  [ "$current_major" -ge 20 ] || fail "Node.js 版本仍低于 20：$(node -v 2>/dev/null || echo not-found)"
  have_cmd npm || fail "npm 不存在，请检查 Node.js 安装。"
  resolve_bins
  log "Node.js 可用：$(node -v) (${NODE_BIN})"
}

ensure_pnpm() {
  log "安装/修复 pnpm ${PNPM_VERSION}"
  npm install -g "pnpm@${PNPM_VERSION}" --force
  resolve_bins
  [ -n "$PNPM_BIN" ] || fail "pnpm 安装失败。"
  log "pnpm 可用：$(pnpm -v) (${PNPM_BIN})"
}

ensure_dirs() {
  log "准备目录"
  validate_configuration
  for managed in "$APP_DIR" "$DATA_DIR" "$RUNTIME_DIR" "$CANVAS_ASSET_DIR" "$LOG_DIR"; do
    [ ! -L "$managed" ] || fail "运行目录不能是符号链接：$managed"
  done
  install -d -m 0755 "$APP_DIR"
  install -d -m 0700 "$DATA_DIR" "$RUNTIME_DIR" "$CANVAS_ASSET_DIR" "$LOG_DIR"
  install -d -m 0700 "$RUNTIME_DIR/memory" "$RUNTIME_DIR/generated-files" "$RUNTIME_DIR/tmp-files"
  # 运行数据含聊天、审批 payload、记忆和 API Key；只允许服务账号读取。
  [ -d "$DATA_DIR" ] && chmod 0700 "$DATA_DIR"
  [ -d "$RUNTIME_DIR" ] && chmod 0700 "$RUNTIME_DIR"
  [ -d "$CANVAS_ASSET_DIR" ] && chmod 0700 "$CANVAS_ASSET_DIR"
  [ -d "$LOG_DIR" ] && chmod 0700 "$LOG_DIR"
  if [ -f "$CONFIG_PATH" ]; then chmod 0600 "$CONFIG_PATH"; fi
  if [ -f "$ENV_FILE" ]; then chmod 0600 "$ENV_FILE"; fi
  ensure_service_account
  service_ownership
}

install_bundled_capabilities() {
  local file target
  install -d -m 0700 "$RUNTIME_DIR/capabilities"
  [ -d "$APP_DIR/plugins" ] || return 0
  for file in "$APP_DIR"/plugins/*.mjs; do
    [ -f "$file" ] || continue
    target="$RUNTIME_DIR/capabilities/$(basename "$file")"
    if [ ! -f "$target" ]; then
      install -m 0600 "$file" "$target"
      log "安装内置能力插件：$(basename "$file")"
    elif ! cmp -s "$file" "$target"; then
      # 内置插件更新时必须刷新；否则 git pull 后生产仍继续加载旧插件。
      backup="$RUNTIME_DIR/capabilities/backups/$(basename "$file").$(date +%Y%m%d%H%M%S).bak"
      install -d -m 0700 "$RUNTIME_DIR/capabilities/backups"
      cp -a "$target" "$backup" 2>/dev/null || true
      install -m 0600 "$file" "$target"
      log "更新内置能力插件：$(basename "$file")（旧版已备份）"
    fi
  done
}

ensure_cjk_fonts() {
  local pm
  pm="$(detect_pm)"
  log "检查中文字体（报告图片依赖 CJK 字体）"
  case "$pm" in
    apt) apt-get install -y fonts-noto-cjk fonts-wqy-zenhei || warn "中文字体安装失败，报告图片可能出现方块；请手动安装 fonts-noto-cjk" ;;
    dnf|yum) dnf install -y google-noto-sans-cjk-fonts || warn "中文字体安装失败，请手动安装 Noto CJK" ;;
    pacman) pacman -S --noconfirm --needed noto-fonts-cjk || warn "中文字体安装失败，请手动安装 noto-fonts-cjk" ;;
    apk) apk add --no-cache font-noto-cjk || warn "中文字体安装失败，请手动安装 font-noto-cjk" ;;
    *) warn "未知包管理器，跳过 CJK 字体安装" ;;
  esac
}


backup_config() {
  if [ ! -f "$CONFIG_PATH" ]; then
    warn "没有发现配置文件，跳过备份：$CONFIG_PATH"
    return
  fi
  local backup_dir backup_file
  backup_dir="${DATA_DIR}/backups"
  backup_file="${backup_dir}/config.$(date +%Y%m%d-%H%M%S).json"
  install -d -m 0700 "$backup_dir"
  cp -a "$CONFIG_PATH" "$backup_file"
  log "已备份配置：$backup_file"
}

backup_runtime_data() {
  local backup_dir stamp
  backup_dir="${DATA_DIR}/backups"
  stamp="$(date +%Y%m%d-%H%M%S)"
  install -d -m 0700 "$backup_dir"
  [ ! -L "$backup_dir" ] || fail "备份目录不能是符号链接：$backup_dir"

  if [ -f "$CONFIG_PATH" ]; then
    cp -a "$CONFIG_PATH" "${backup_dir}/config.${stamp}.json"
    log "已备份配置：${backup_dir}/config.${stamp}.json"
  else
    warn "没有发现配置文件，跳过配置备份：$CONFIG_PATH"
  fi

  if [ -f "$CANVAS_STATE_PATH" ]; then
    cp -a "$CANVAS_STATE_PATH" "${backup_dir}/canvas-state.${stamp}.json"
    log "已备份画布/模板库状态：${backup_dir}/canvas-state.${stamp}.json"
  else
    warn "没有发现画布状态文件，跳过状态备份：$CANVAS_STATE_PATH"
  fi

  if [ -d "$CANVAS_ASSET_DIR" ] && [ -n "$(find "$CANVAS_ASSET_DIR" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
    [ -z "$(find "$CANVAS_ASSET_DIR" -type l -print -quit 2>/dev/null)" ] || fail "画布资源含符号链接，拒绝打包。"
    tar -C "$(dirname "$CANVAS_ASSET_DIR")" -czf "${backup_dir}/canvas-assets.${stamp}.tar.gz" "$(basename "$CANVAS_ASSET_DIR")"
    chmod 0600 "${backup_dir}/canvas-assets.${stamp}.tar.gz"
    log "已备份画布/模板库图片资源：${backup_dir}/canvas-assets.${stamp}.tar.gz"
  fi

  # v3 orchestration / memory / approval runtime state. These files are
  # separate from config.json and canvas-state.json, so a config-only backup
  # would lose in-flight approvals, pending clarifications and long-term memory.
  local runtime_items=() item
  for item in \
    orchestration-approvals.json \
    config-versions.json \
    orchestration-pending-jobs.json \
    orchestration-approval-actions.jsonl \
    orchestration-approval-actions.done.json \
    orchestration-memory-actions.jsonl \
    orchestration-memory-actions.done.json \
    orchestration-memory-results.json \
    orchestration-capability-test-actions.jsonl \
    orchestration-capability-test-actions.done.json \
    orchestration-capability-test-results.json \
    orchestration-traces.jsonl \
    orchestration-suno-callbacks.jsonl \
    audit.jsonl \
    managed-artifacts.json \
    voice-preferences.json \
    pending-files.json \
    metrics.json \
    memory \
    generated-files; do
    [ -e "$RUNTIME_DIR/$item" ] && runtime_items+=("$item")
  done
  if [ "${#runtime_items[@]}" -gt 0 ]; then
    [ -z "$(find "$RUNTIME_DIR" -type l -print -quit 2>/dev/null)" ] || fail "运行状态含符号链接，拒绝打包。"
    local archive="${backup_dir}/orchestration-state.${stamp}.tar.gz"; local tar_status=0; tar --warning=no-file-changed --ignore-failed-read --one-file-system -C "$RUNTIME_DIR" -czf "$archive" -- "${runtime_items[@]}" 2>/dev/null || tar_status=$?; if [ "$tar_status" -gt 1 ]; then fail "运行状态备份失败（tar exit ${tar_status}）：${archive}"; fi; if ! tar -tzf "$archive" >/dev/null 2>&1; then fail "运行状态备份包校验失败：${archive}"; fi; chmod 0600 "$archive"; if [ "$tar_status" -eq 1 ]; then warn "运行状态备份期间有文件仍在写入；已生成可读快照"; fi
    log "已备份编排/记忆/审批运行状态：${backup_dir}/orchestration-state.${stamp}.tar.gz"
  fi
}

migrate_legacy_runtime_config() {
  if [ -f "$CONFIG_PATH" ]; then
    return
  fi

  local candidate
  for candidate in \
    "$APP_DIR/config.json" \
    "$PROJECT_SOURCE/config.json" \
    "$APP_DIR/.runtime/config.json" \
    "$PROJECT_SOURCE/.runtime/config.json"
  do
    if [ -f "$candidate" ]; then
      install -d -m 0700 "$(dirname "$CONFIG_PATH")"
      cp -a "$candidate" "$CONFIG_PATH"
      chmod 0600 "$CONFIG_PATH"
      log "已迁移旧配置：$candidate -> $CONFIG_PATH"
      return
    fi
  done
}

merge_legacy_canvas_state_file() {
  local source_state="$1"
  [ -f "$source_state" ] || return

  if [ ! -f "$CANVAS_STATE_PATH" ]; then
    install -d -m 0700 "$(dirname "$CANVAS_STATE_PATH")"
    cp -a "$source_state" "$CANVAS_STATE_PATH"
    chmod 0600 "$CANVAS_STATE_PATH"
    log "已迁移旧画布/模板库状态：$source_state -> $CANVAS_STATE_PATH"
    return
  fi

  local merge_report
  merge_report="$("${NODE_BIN:-node}" - "$CANVAS_STATE_PATH" "$source_state" <<'NODE'
const fs = require('fs');
const [targetPath, sourcePath] = process.argv.slice(2);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}

function byId(items) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    const id = String(item && item.id || item && item.outputId || '');
    const key = id || JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function interrogationsOf(state) {
  if (Array.isArray(state.interrogations)) return state.interrogations;
  if (Array.isArray(state.project?.interrogations)) return state.project.interrogations;
  return [];
}

const target = readJson(targetPath);
const source = readJson(sourcePath);
const mergedInterrogations = byId([...interrogationsOf(target), ...interrogationsOf(source)]);
const mergedGallery = byId([...(Array.isArray(target.gallery) ? target.gallery : []), ...(Array.isArray(source.gallery) ? source.gallery : [])]);
const mergedAssets = byId([...(Array.isArray(target.assets) ? target.assets : []), ...(Array.isArray(source.assets) ? source.assets : [])]);

const beforeInterrogations = interrogationsOf(target).length;
const beforeGallery = Array.isArray(target.gallery) ? target.gallery.length : 0;
target.version = target.version || source.version || 1;
target.savedAt = new Date().toISOString();
target.gallery = mergedGallery;
target.interrogations = mergedInterrogations;
target.assets = mergedAssets;
target.project = target.project && typeof target.project === 'object' ? target.project : {};
target.project.interrogations = mergedInterrogations;
target.project.history = Array.isArray(target.project.history)
  ? target.project.history
  : (Array.isArray(source.project?.history) ? source.project.history : []);
target.project.updatedAt = target.savedAt;
fs.writeFileSync(targetPath, `${JSON.stringify(target, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({
  addedInterrogations: Math.max(0, mergedInterrogations.length - beforeInterrogations),
  addedGallery: Math.max(0, mergedGallery.length - beforeGallery),
}));
NODE
)"
  log "已合并旧画布/模板库状态：$source_state -> $CANVAS_STATE_PATH ${merge_report}"
}

migrate_legacy_canvas_runtime() {
  local candidate
  for candidate in \
    "$APP_DIR/.runtime" \
    "$PROJECT_SOURCE/.runtime"
  do
    [ -d "$candidate" ] || continue

    if [ -f "$candidate/canvas-state.json" ]; then
      merge_legacy_canvas_state_file "$candidate/canvas-state.json" || true
    fi

    if [ -d "$candidate/canvas-assets" ]; then
      install -d -m 0700 "$CANVAS_ASSET_DIR"
      rsync -a "$candidate/canvas-assets/" "$CANVAS_ASSET_DIR/"
      log "已合并旧画布/模板库图片资源：$candidate/canvas-assets/ -> $CANVAS_ASSET_DIR/"
    fi
  done
}

sync_source() {
  local source_real app_real
  source_real="$(cd -- "$PROJECT_SOURCE" && pwd -P)"
  app_real="$(mkdir -p "$APP_DIR" && cd -- "$APP_DIR" && pwd -P)"

  if [ "$source_real" = "$app_real" ]; then
    warn "源码目录就是 APP_DIR，跳过 rsync：$APP_DIR"
    return
  fi

  log "同步项目到 $APP_DIR"
  # 如果运维把 config/data/runtime 放在 APP_DIR 里面，rsync --delete 不能把它们删掉。
  # 默认路径在 /var/lib 时这几条不会生效；自定义路径时是生产数据保命线。
  local -a protected_excludes=()
  local protected rel
  for protected in "$CONFIG_PATH" "$DATA_DIR" "$RUNTIME_DIR" "$CANVAS_STATE_PATH" "$CANVAS_ASSET_DIR" "$LOG_DIR" "$ENV_FILE"; do
    case "$protected" in
      "$APP_DIR"/*)
        rel="${protected#"$APP_DIR"/}"
        protected_excludes+=("--exclude=/${rel}")
        ;;
    esac
  done
  rsync -a --delete \
    --exclude '.git/' \
    --exclude '.env' \
    --exclude '.env.*' \
    --exclude 'ss/' \
    --exclude '**/ss/' \
    --exclude '*.pem' \
    --exclude '*.key' \
    --exclude '*.p12' \
    --exclude '*.pfx' \
    --exclude 'id_rsa' \
    --exclude 'id_rsa.*' \
    --exclude 'id_ed25519' \
    --exclude 'id_ed25519.*' \
    --exclude 'id_ecdsa' \
    --exclude 'id_ecdsa.*' \
    --exclude '*-deploy-key' \
    --exclude '*-deploy-key.pub' \
    --exclude '/config.json' \
    --exclude '.runtime/' \
    --exclude '.codex/' \
    --exclude '.codex-run/' \
    --exclude '.venv-codex/' \
    --exclude 'node_modules/' \
    --exclude 'web-panel/node_modules/' \
    --exclude 'web-canvas/node_modules/' \
    --exclude 'web-canvas/apps/*/node_modules/' \
    --exclude 'web-canvas/packages/*/node_modules/' \
    --exclude 'web-panel/dist/' \
    --exclude 'web-canvas/apps/web/dist/' \
    "${protected_excludes[@]}" \
    "$source_real/" "$APP_DIR/"
}

find_git_repo_dir() {
  local candidate
  for candidate in "$PROJECT_SOURCE" "$SCRIPT_DIR" "$APP_DIR"; do
    if [ -d "$candidate/.git" ]; then
      (cd -- "$candidate" && pwd -P)
      return 0
    fi
  done
  return 1
}

git_worktree_dirty() {
  local repo_dir="$1"
  [ -n "$(cd -- "$repo_dir" && git status --porcelain)" ]
}

git_status_excluding_lockfiles() {
  local repo_dir="$1" line path
  (cd -- "$repo_dir" && git status --porcelain) | while IFS= read -r line; do
    [ -n "$line" ] || continue
    path="${line:3}"
    case "$path" in
      package-lock.json|web-panel/package-lock.json) ;;
      *) printf '%s\n' "$line" ;;
    esac
  done
}

git_stash_lockfile_drift() {
  local repo_dir="$1"
  (cd -- "$repo_dir" && git stash push -m "miobot lockfile drift before update $(date +%Y%m%d-%H%M%S)" -- package-lock.json web-panel/package-lock.json)
}

git_pull_source() {
  have_cmd git || ensure_os_packages

  local repo_dir branch before after upstream
  repo_dir="$(find_git_repo_dir)" || fail "没有找到 Git 仓库，无法一键拉取。请在源码目录执行：git clone https://github.com/mio-cc/miobot-image2.git"

  log "准备拉取 Git 更新：$repo_dir"
  (cd -- "$repo_dir" && git rev-parse --is-inside-work-tree >/dev/null) || fail "不是有效 Git 仓库：$repo_dir"

  if git_worktree_dirty "$repo_dir"; then
    if [ -z "$(git_status_excluding_lockfiles "$repo_dir")" ]; then
      log "检测到仅 package-lock 自动生成改动，自动暂存后继续拉取"
      git_stash_lockfile_drift "$repo_dir"
    elif [ "$GIT_ALLOW_DIRTY" = "stash" ] || [ "$GIT_ALLOW_DIRTY" = "1" ] || [ "$GIT_ALLOW_DIRTY" = "true" ]; then
      log "检测到本地未提交修改，自动 stash 后继续拉取"
      (cd -- "$repo_dir" && git stash push -u -m "miobot auto stash before update $(date +%Y%m%d-%H%M%S)")
    else
      (cd -- "$repo_dir" && git status --short)
      fail "源码目录存在未提交修改，为避免覆盖已停止。确认要自动暂存可执行：GIT_ALLOW_DIRTY=stash bash deploy-linux.sh git-update"
    fi
  fi

  branch="${GIT_BRANCH:-$(cd -- "$repo_dir" && git branch --show-current)}"
  [ -n "$branch" ] || fail "当前 Git 不在分支上，请设置 GIT_BRANCH=main 后重试。"

  before="$(cd -- "$repo_dir" && git rev-parse --short HEAD)"
  log "拉取远端：${GIT_REMOTE}/${branch}（当前 ${before}）"
  (cd -- "$repo_dir" && git fetch --prune "$GIT_REMOTE")
  upstream="$(cd -- "$repo_dir" && git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
  if [ -n "$upstream" ]; then
    (cd -- "$repo_dir" && git pull --ff-only)
  else
    (cd -- "$repo_dir" && git pull --ff-only "$GIT_REMOTE" "$branch")
  fi
  after="$(cd -- "$repo_dir" && git rev-parse --short HEAD)"

  if [ "$before" = "$after" ]; then
    log "Git 已经是最新版本：$after"
  else
    log "Git 已更新：$before -> $after"
  fi

  PROJECT_SOURCE="$repo_dir"
}

npm_install_dir() {
  local dir="$1"
  if [ "$STRICT_LOCKFILE" = "1" ] || [ "$STRICT_LOCKFILE" = "true" ]; then
    (cd "$dir" && NODE_ENV=development npm ci --include=dev)
  else
    (cd "$dir" && NODE_ENV=development npm install --include=dev)
  fi
}

install_dependencies() {
  export PATH="$(managed_path)"

  log "安装根项目依赖"
  npm_install_dir "$APP_DIR"

  log "安装后台前端依赖"
  npm_install_dir "$APP_DIR/web-panel"

  log "安装画布前端依赖"
  if [ "$STRICT_LOCKFILE" = "1" ] || [ "$STRICT_LOCKFILE" = "true" ]; then
    # 排除 @gpt-image-canvas/api：v2 从不启动它（画布后端已由 packages/canvas-service 取代），
    # 但它带着 sharp / better-sqlite3 这类原生依赖，装不上就等于整个画布部署失败。
    # 用排除式过滤而不是正向 --filter，后者会把 root 一起排掉，shared 的 tsc 会找不到。
    (cd "$APP_DIR/web-canvas" && NODE_ENV=development pnpm install --frozen-lockfile --filter '!@gpt-image-canvas/api')
  else
    (cd "$APP_DIR/web-canvas" && NODE_ENV=development pnpm install --no-frozen-lockfile --filter '!@gpt-image-canvas/api')
  fi
}

build_project() {
  export PATH="$(managed_path)"

  log "构建根项目"
  (cd "$APP_DIR" && NODE_ENV=development npm run build)

  if [ "$RUN_TESTS" = "1" ] || [ "$RUN_TESTS" = "true" ]; then
    log "运行测试"
    (cd "$APP_DIR" && NODE_ENV=development npm test)
  fi

  # 后台前端的 vite outDir 直接就是 apps/panel/static/admin（见 web-panel/vite.config.ts），
  # 不再需要构建完再 rsync 一次——少一步也就少一个「构建了但线上还是旧版」的坑。
  log "构建后台前端"
  install -d -m 0755 "$APP_DIR/apps/panel/static/admin"
  (cd "$APP_DIR/web-panel" && NODE_ENV=development npm run build)

  log "构建画布前端"
  (cd "$APP_DIR/web-canvas" && pnpm --filter @gpt-image-canvas/shared build)
  (cd "$APP_DIR/web-canvas" && pnpm --filter @gpt-image-canvas/web build)
  install -d -m 0755 "$APP_DIR/apps/panel/static/canvas"
  rsync -a --delete "$APP_DIR/web-canvas/apps/web/dist/" "$APP_DIR/apps/panel/static/canvas/"
}

write_env_file() {
  resolve_bins
  [ -n "$NODE_BIN" ] || fail "找不到 node。"
  [ -n "$PNPM_BIN" ] || fail "找不到 pnpm。"
  ensure_service_account
  install -d -m 0755 "$(dirname "$ENV_FILE")"
  [ ! -L "$ENV_FILE" ] || fail "EnvironmentFile 不能是符号链接：$ENV_FILE"
  [ ! -e "$ENV_FILE" ] || [ -f "$ENV_FILE" ] || fail "EnvironmentFile 必须是普通文件：$ENV_FILE"

  local env_host env_port env_data_dir env_runtime_dir env_config_path
  local env_canvas_state env_canvas_assets env_public_base env_canvas_sync
  local env_sync_gallery env_canvas_sync_timeout env_inline_remote
  local env_inline_max env_inline_timeout env_log_dir env_enable_bot
  local env_memory_backend env_qdrant_url env_qdrant_key env_qdrant_collection

  env_host="$(resolved_env_value MIOBOT_HOST "$HOST" "$HOST_SET")"
  env_port="$(resolved_env_value MIOBOT_PORT "$PORT" "$PORT_SET")"
  env_data_dir="$(resolved_env_value DATA_DIR "$DATA_DIR" "$DATA_DIR_SET")"
  env_runtime_dir="$(resolved_env_value MIOBOT_RUNTIME_DIR "$RUNTIME_DIR" "$RUNTIME_DIR_SET")"
  env_config_path="$(resolved_env_value MIOBOT_CONFIG_PATH "$CONFIG_PATH" "$CONFIG_PATH_SET")"
  env_canvas_state="$(resolved_env_value MIOBOT_CANVAS_STATE_PATH "$CANVAS_STATE_PATH" "$CANVAS_STATE_SET")"
  env_canvas_assets="$(resolved_env_value MIOBOT_CANVAS_ASSET_DIR "$CANVAS_ASSET_DIR" "$CANVAS_ASSET_SET")"
  env_public_base="$(resolved_env_value MIOBOT_PUBLIC_BASE_URL "$PUBLIC_BASE_URL" "$PUBLIC_BASE_URL_SET")"
  env_canvas_sync="$(resolved_env_value MIOBOT_CANVAS_SYNC_URL "$CANVAS_SYNC_URL" "$CANVAS_SYNC_URL_SET")"
  env_sync_gallery="$(resolved_env_value MIOBOT_SYNC_BOT_GALLERY "$SYNC_BOT_GALLERY" "$SYNC_BOT_GALLERY_SET")"
  env_canvas_sync_timeout="$(resolved_env_value MIOBOT_CANVAS_SYNC_TIMEOUT_MS "$CANVAS_SYNC_TIMEOUT_MS" "$CANVAS_SYNC_TIMEOUT_SET")"
  env_inline_remote="$(resolved_env_value MIOBOT_INLINE_REMOTE_IMAGES "$INLINE_REMOTE_IMAGES" "$INLINE_REMOTE_IMAGES_SET")"
  env_inline_max="$(resolved_env_value MIOBOT_INLINE_IMAGE_MAX_BYTES "$INLINE_IMAGE_MAX_BYTES" "$INLINE_IMAGE_MAX_BYTES_SET")"
  env_inline_timeout="$(resolved_env_value MIOBOT_INLINE_IMAGE_TIMEOUT_MS "$INLINE_IMAGE_TIMEOUT_MS" "$INLINE_IMAGE_TIMEOUT_SET")"
  env_log_dir="$(resolved_env_value LOG_DIR "$LOG_DIR" "$LOG_DIR_SET")"
  env_memory_backend="$(env_file_value MIOBOT_MEMORY_BACKEND || true)"; [ -n "$env_memory_backend" ] || env_memory_backend="${MIOBOT_MEMORY_BACKEND:-orama}"
  env_qdrant_url="$(env_file_value QDRANT_URL || true)"; [ -n "$env_qdrant_url" ] || env_qdrant_url="${QDRANT_URL:-}"
  env_qdrant_key="$(env_file_value QDRANT_API_KEY || true)"; [ -n "$env_qdrant_key" ] || env_qdrant_key="${QDRANT_API_KEY:-}"
  env_qdrant_collection="$(env_file_value QDRANT_COLLECTION || true)"; [ -n "$env_qdrant_collection" ] || env_qdrant_collection="${QDRANT_COLLECTION:-miobot_memory}"

  if [ -n "${MIOBOT_ENABLE_BOT+x}" ]; then
    env_enable_bot="$MIOBOT_ENABLE_BOT"
  else
    env_enable_bot="$(env_file_value MIOBOT_ENABLE_BOT || true)"
    [ -n "$env_enable_bot" ] || env_enable_bot="1"
  fi

  local env_name env_tmp env_line env_key
  for env_name in env_host env_port env_data_dir env_runtime_dir env_config_path env_canvas_state env_canvas_assets env_public_base env_canvas_sync env_sync_gallery env_canvas_sync_timeout env_inline_remote env_inline_max env_inline_timeout env_log_dir env_enable_bot env_memory_backend env_qdrant_url env_qdrant_key env_qdrant_collection; do
    case "${!env_name}" in
      *$'\r'*|*$'\n'*) fail "${env_name} 不能包含换行，避免破坏 systemd EnvironmentFile。" ;;
    esac
  done

  log "写入环境文件：$ENV_FILE"
  (
    env_tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
    trap 'rm -f -- "$env_tmp"' EXIT
    chmod 0600 "$env_tmp"

    if [ -f "$ENV_FILE" ]; then
      while IFS= read -r env_line || [ -n "$env_line" ]; do
        env_key=""
        if [[ "$env_line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)= ]]; then
          env_key="${BASH_REMATCH[1]}"
        fi
        if [ -n "$env_key" ] && is_managed_env_key "$env_key"; then
          continue
        fi
        printf '%s\n' "$env_line" >> "$env_tmp"
      done < "$ENV_FILE"
    fi

    {
      write_env_line NODE_ENV production
      write_env_line TZ Asia/Shanghai
      write_env_line MIOBOT_HOST "$env_host"
      write_env_line MIOBOT_PORT "$env_port"
      write_env_line MIOBOT_VERIFY_PORT "$env_port"
      write_env_line MIOBOT_ENABLE_BOT "$env_enable_bot"
      write_env_line MIOBOT_MEMORY_BACKEND "$env_memory_backend"
      write_env_line QDRANT_URL "$env_qdrant_url"
      write_env_line QDRANT_API_KEY "$env_qdrant_key"
      write_env_line QDRANT_COLLECTION "$env_qdrant_collection"
      write_env_line MIOBOT_RUNTIME_DIR "$env_runtime_dir"
      write_env_line MIOBOT_DATA_DIR "$env_runtime_dir"
      write_env_line MIOBOT_CONFIG_VERSION_FILE "$env_runtime_dir/config-versions.json"
      write_env_line MIOBOT_CONFIG_PATH "$env_config_path"
      write_env_line MIOBOT_CANVAS_STATE_PATH "$env_canvas_state"
      write_env_line MIOBOT_CANVAS_ASSET_DIR "$env_canvas_assets"
      write_env_line MIOBOT_PUBLIC_BASE_URL "$env_public_base"
      write_env_line MIOBOT_CANVAS_SYNC_URL "$env_canvas_sync"
      write_env_line MIOBOT_SYNC_BOT_GALLERY "$env_sync_gallery"
      write_env_line MIOBOT_CANVAS_SYNC_TIMEOUT_MS "$env_canvas_sync_timeout"
      write_env_line MIOBOT_INLINE_REMOTE_IMAGES "$env_inline_remote"
      write_env_line MIOBOT_INLINE_IMAGE_MAX_BYTES "$env_inline_max"
      write_env_line MIOBOT_INLINE_IMAGE_TIMEOUT_MS "$env_inline_timeout"
      write_env_line MIOBOT_LOG_DIR "$env_log_dir"
      write_env_line MIOBOT_SYSTEM_LOG_PATH "$env_log_dir/system.ndjson"
      write_env_line MIOBOT_CANVAS_LOG_PATH "$env_log_dir/canvas.ndjson"
      write_env_line MIOBOT_BOT_LOG_PATH "$env_log_dir/system.ndjson"
      write_env_line MIOBOT_CHROMIUM_PATH "$(chromium_path || true)"
      write_env_line DATA_DIR "$env_data_dir"
      write_env_line LOG_DIR "$env_log_dir"
      write_env_line PATH "$(managed_path)"
    } >> "$env_tmp"
    chmod 0600 "$env_tmp"
    mv -f -- "$env_tmp" "$ENV_FILE"
  )
  service_ownership
}

write_systemd_unit() {
  have_cmd systemctl || fail "当前系统没有 systemd/systemctl。"
  resolve_bins
  [ -n "$NODE_BIN" ] || fail "找不到 node。"
  ensure_service_account
  service_ownership

  local unit_path="/etc/systemd/system/${SERVICE_NAME}.service"
  [ ! -L "$unit_path" ] || fail "systemd 单元不能是符号链接：$unit_path"

  log "写入 systemd 服务：${SERVICE_NAME}.service"
  cat > "$unit_path" <<EOF
[Unit]
Description=Miobot v2 Admin, Canvas and Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${APP_DIR}
EnvironmentFile=-${ENV_FILE}
ExecStart=${NODE_BIN} scripts/miobot-service.mjs
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=20
SyslogIdentifier=${SERVICE_NAME}
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$unit_path"

  systemctl daemon-reload
  systemctl enable "$SERVICE_NAME" >/dev/null
}

service_exists() {
  command -v systemctl >/dev/null 2>&1 && systemctl cat "${SERVICE_NAME}.service" >/dev/null 2>&1
}

service_start() {
  detect_runtime_layout
  if service_exists; then
    if [ "$SERVICE_MIGRATION_NEEDED" = 1 ]; then
      prepare_service_account_migration
      ensure_node
      ensure_pnpm
      ensure_dirs
      write_env_file
      write_systemd_unit
    else
      ensure_dirs
    fi
  else
    ensure_node
    ensure_pnpm
    ensure_dirs
    write_env_file
    write_systemd_unit
  fi
  systemctl start "$SERVICE_NAME"
  health_check
}

service_stop() {
  detect_runtime_layout
  service_exists || { warn "服务不存在：${SERVICE_NAME}"; return; }
  systemctl stop "$SERVICE_NAME"
}

service_restart() {
  detect_runtime_layout
  if service_exists; then
    if [ "$SERVICE_MIGRATION_NEEDED" = 1 ]; then
      prepare_service_account_migration
      ensure_node
      ensure_pnpm
      ensure_dirs
      write_env_file
      write_systemd_unit
    else
      ensure_dirs
    fi
  else
    ensure_node
    ensure_pnpm
    ensure_dirs
    write_env_file
    write_systemd_unit
  fi
  systemctl restart "$SERVICE_NAME"
  health_check
}

service_status() {
  detect_runtime_layout
  if have_cmd systemctl && service_exists; then
    systemctl status "$SERVICE_NAME" --no-pager
  else
    warn "服务不存在：${SERVICE_NAME}"
  fi
}

service_logs() {
  detect_runtime_layout
  have_cmd journalctl || fail "journalctl 不存在。"
  journalctl -u "$SERVICE_NAME" -n "${LINES:-200}" -f
}

health_check() {
  local url ok
  url="http://localhost:${PORT}/canvas-api/health"
  ok=0
  log "健康检查：$url"
  for _ in $(seq 1 "$HEALTH_TIMEOUT"); do
    if curl -fsS "$url" >/dev/null 2>&1; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" = "1" ]; then
    log "健康检查通过：$url"
    return 0
  fi
  warn "健康检查未通过。查看日志：journalctl -u ${SERVICE_NAME} -n 120 --no-pager"
  return 1
}

doctor() {
  resolve_bins
  cat <<EOF
Miobot Linux Doctor
-------------------
User:             $(id -un) (uid=$(id -u))
OS:               $(uname -a)
Package manager:  $(detect_pm)
App name:         ${APP_NAME}
Service:          ${SERVICE_NAME}
Service user:      ${SERVICE_USER}
Service group:     ${SERVICE_GROUP}
App dir:          ${APP_DIR}
Source dir:       ${PROJECT_SOURCE}
Data dir:         ${DATA_DIR}
Runtime dir:      ${RUNTIME_DIR}
Config path:      ${CONFIG_PATH}
Canvas state:     ${CANVAS_STATE_PATH}
Canvas assets:    ${CANVAS_ASSET_DIR}
Napcat image base: ${PUBLIC_BASE_URL:-未设置（生成图会回退 base64，不阻断回复）}
Canvas sync URL:  ${CANVAS_SYNC_URL:-自动（http://127.0.0.1:${PORT}/canvas-api/bot/gallery）}
Input image inline: ${INLINE_REMOTE_IMAGES} (max ${INLINE_IMAGE_MAX_BYTES} bytes, timeout ${INLINE_IMAGE_TIMEOUT_MS}ms)
Log dir:          ${LOG_DIR}
System log:       ${LOG_DIR}/system.ndjson
Canvas log:       ${LOG_DIR}/canvas.ndjson
Env file:         ${ENV_FILE}
Host/Port:        ${HOST}:${PORT}
Node:             ${NODE_BIN:-not-found} $(node -v 2>/dev/null || true)
npm:              ${NPM_BIN:-not-found} $(npm -v 2>/dev/null || true)
pnpm:             ${PNPM_BIN:-not-found} $(pnpm -v 2>/dev/null || true)
systemctl:        $(command -v systemctl 2>/dev/null || echo not-found)
curl:             $(command -v curl 2>/dev/null || echo not-found)
rsync:            $(command -v rsync 2>/dev/null || echo not-found)
Config exists:    $([ -f "$CONFIG_PATH" ] && echo yes || echo no)
Config mode:      $([ -f "$CONFIG_PATH" ] && stat -c '%a' "$CONFIG_PATH" 2>/dev/null || echo n/a)
Data dir mode:    $([ -d "$DATA_DIR" ] && stat -c '%a' "$DATA_DIR" 2>/dev/null || echo n/a)
Runtime dir mode: $([ -d "$RUNTIME_DIR" ] && stat -c '%a' "$RUNTIME_DIR" 2>/dev/null || echo n/a)
Canvas state:     $([ -f "$CANVAS_STATE_PATH" ] && echo yes || echo no)
Canvas assets:    $([ -d "$CANVAS_ASSET_DIR" ] && echo yes || echo no)
Bot v2 build:     $([ -f "$APP_DIR/dist/apps/bot/src/start.js" ] && echo yes || echo no)
Admin static:     $([ -f "$APP_DIR/apps/panel/static/admin/index.html" ] && echo yes || echo no)
Canvas static:    $([ -f "$APP_DIR/apps/panel/static/canvas/index.html" ] && echo yes || echo no)
Runtime state:    $(find "$RUNTIME_DIR" -maxdepth 1 -type f \( -name 'orchestration-*.json*' -o -name 'orchestration-*.jsonl' -o -name 'audit.jsonl' -o -name 'managed-artifacts.json' -o -name 'voice-preferences.json' \) 2>/dev/null | wc -l) file(s)
MIOBOT_DATA_DIR:  ${MIOBOT_DATA_DIR:-未设置（使用 MIOBOT_RUNTIME_DIR）}
Config versions:  $([ -f "${MIOBOT_CONFIG_VERSION_FILE:-$RUNTIME_DIR/config-versions.json}" ] && echo yes || echo no)
Service exists:   $(service_exists && echo yes || echo no)
EOF
  if have_cmd systemctl && service_exists; then
    echo "Service active:   $(systemctl is-active "$SERVICE_NAME" 2>/dev/null || true)"
    echo "Service enabled:  $(systemctl is-enabled "$SERVICE_NAME" 2>/dev/null || true)"
  fi
  if have_cmd ss; then
    echo "Port listening:"
    ss -lntp 2>/dev/null | grep -E ":${PORT}\\b" || true
  fi
}

install_all() {
  require_root
  detect_runtime_layout
  prepare_service_account_migration
  ensure_os_packages
  ensure_chromium
  ensure_cjk_fonts
  ensure_node
  ensure_pnpm
  ensure_dirs
  # Automatic backups are disabled: large canvas-asset copies on every update fill the disk.
  # Use the panel backup page or: bash deploy-linux.sh backup-data
  sync_source
  install_bundled_capabilities
  migrate_legacy_runtime_config
  migrate_legacy_canvas_runtime
  install_dependencies
  build_project
  write_env_file
  write_systemd_unit
  service_restart
  print_summary
}

rebuild_all() {
  require_root
  detect_runtime_layout
  prepare_service_account_migration
  ensure_os_packages
  ensure_chromium
  ensure_cjk_fonts
  ensure_node
  ensure_pnpm
  ensure_dirs
  # Automatic backups are disabled: large canvas-asset copies on every update fill the disk.
  # Use the panel backup page or: bash deploy-linux.sh backup-data
  sync_source
  install_bundled_capabilities
  migrate_legacy_runtime_config
  migrate_legacy_canvas_runtime
  install_dependencies
  build_project
  write_env_file
  write_systemd_unit
  service_restart
  print_summary
}

git_update_all() {
  require_root
  detect_runtime_layout
  git_pull_source
  # 旧脚本函数体已加载，git pull 后必须重新执行新脚本才能拿到新的字体/插件钩子。
  if [ -f "$SCRIPT_DIR/deploy-linux.sh" ]; then
    log "重新加载更新后的 deploy-linux.sh，然后执行 rebuild"
    exec bash "$SCRIPT_DIR/deploy-linux.sh" rebuild "$@"
  fi
  rebuild_all
}

env_only() {
  require_root
  detect_runtime_layout
  prepare_service_account_migration
  ensure_os_packages
  ensure_chromium
  ensure_cjk_fonts
  ensure_node
  ensure_pnpm
  ensure_dirs
  migrate_legacy_runtime_config
  migrate_legacy_canvas_runtime
  write_env_file
  write_systemd_unit
  doctor
}

restore_config() {
  require_root
  local source="${1:-}"
  [ -n "$source" ] || fail "用法：bash deploy-linux.sh restore-config /path/to/config.json"
  [ -f "$source" ] || fail "配置文件不存在：$source"
  ensure_dirs
  backup_config
  cp -a "$source" "$CONFIG_PATH"
  chmod 0600 "$CONFIG_PATH"
  ensure_service_account
  service_ownership
  log "已恢复配置到：$CONFIG_PATH"
  service_restart
}

restore_runtime_data() {
  require_root
  local source="${1:-}"
  [ -n "$source" ] || fail "用法：bash deploy-linux.sh restore-data /path/to/orchestration-state.tar.gz"
  [ -f "$source" ] || fail "运行状态归档不存在：$source"
  detect_runtime_layout
  ensure_dirs
  service_stop
  backup_runtime_data
  log "恢复编排/记忆/审批运行状态：$source"
  tar -C "$RUNTIME_DIR" -xzf "$source"
  find "$RUNTIME_DIR" -maxdepth 1 -type f \
    \( -name 'orchestration-*' -o -name 'config-versions.json' -o -name 'audit.jsonl' -o -name 'managed-artifacts.json' -o -name 'voice-preferences.json' -o -name 'pending-files.json' \) \
    -exec chmod 0600 {} + 2>/dev/null || true
  chmod 0700 "$RUNTIME_DIR" "$RUNTIME_DIR/memory" "$RUNTIME_DIR/generated-files" "$RUNTIME_DIR/tmp-files" 2>/dev/null || true
  service_ownership
  service_start
  log "运行状态恢复完成。"
}

uninstall_service() {
  require_root
  if have_cmd systemctl && service_exists; then
    systemctl stop "$SERVICE_NAME" || true
    systemctl disable "$SERVICE_NAME" || true
    rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
    systemctl daemon-reload
  fi
  rm -f "$ENV_FILE"
  if [ "${PURGE_DATA:-0}" = "1" ]; then
    rm -rf "$APP_DIR" "$DATA_DIR" "$LOG_DIR"
    warn "已删除 APP_DIR/DATA_DIR/LOG_DIR。"
  else
    warn "已移除服务，保留应用和数据目录。如需删除数据：PURGE_DATA=1 bash deploy-linux.sh uninstall"
  fi
}

print_summary() {
  cat <<EOF

完成。

访问地址：
  http://<服务器IP>:${PORT}/canvas/
  http://<服务器IP>:${PORT}/admin/

常用命令：
  bash deploy-linux.sh status
  bash deploy-linux.sh logs
  bash deploy-linux.sh restart
  bash deploy-linux.sh rebuild

配置持久化：
  ${CONFIG_PATH}
画廊/模板库持久化：
  ${CANVAS_STATE_PATH}
  ${CANVAS_ASSET_DIR}

服务：
  ${SERVICE_NAME}
  服务账户：
    ${SERVICE_USER}:${SERVICE_GROUP}

EOF
}

usage() {
  cat <<EOF
Miobot v2 Linux 运维脚本（root-only）

用法：
  bash deploy-linux.sh <命令>

命令：
  install         首次部署：检测环境 -> 安装依赖 -> 构建 -> 写 systemd -> 启动
  deploy          同 install
  git-update      一键拉取 Git 更新：git pull -> 同步源码/依赖/构建 -> 重启（不自动备份大数据）
  pull            同 git-update
  rebuild         一键重构：同步源码 -> 依赖 -> 构建 -> 重启（不自动备份大数据，不拉 Git）
  env             只检测/安装系统环境并写 systemd/env
  doctor          打印环境诊断，不改动系统
  start           启动服务
  stop            停止服务
  restart         重启服务
  status          查看服务状态
  logs            追踪日志，LINES=300 可调整初始行数
  health          健康检查
  backup-config   仅备份 ${CONFIG_PATH}
  backup-data     备份配置、画廊、模板库状态、图片资源和编排运行状态
  restore-config  恢复配置：restore-config /path/to/config.json
  restore-data    恢复编排/记忆/审批运行状态：restore-data /path/to/orchestration-state.tar.gz
  uninstall       移除 systemd 服务；PURGE_DATA=1 时同时删应用和数据

常用变量：
  APP_DIR=${APP_DIR}
  SERVICE_USER=${SERVICE_USER}
  SERVICE_GROUP=${SERVICE_GROUP}
  PORT=${PORT}
  HOST=${HOST}
  DATA_DIR=${DATA_DIR}
  MIOBOT_RUNTIME_DIR=${RUNTIME_DIR}
  MIOBOT_DATA_DIR=${RUNTIME_DIR}
  MIOBOT_CONFIG_PATH=${CONFIG_PATH}
  MIOBOT_CANVAS_STATE_PATH=${CANVAS_STATE_PATH}
  MIOBOT_CANVAS_ASSET_DIR=${CANVAS_ASSET_DIR}
  MIOBOT_PUBLIC_BASE_URL=${PUBLIC_BASE_URL:-http://host.docker.internal:3018}
  MIOBOT_SYNC_BOT_GALLERY=${SYNC_BOT_GALLERY}
  MIOBOT_CANVAS_SYNC_TIMEOUT_MS=${CANVAS_SYNC_TIMEOUT_MS}
  MIOBOT_INLINE_REMOTE_IMAGES=${INLINE_REMOTE_IMAGES}
  MIOBOT_BOT_RUNTIME=v2
  MIOBOT_WEB_RUNTIME=v2
  RUN_TESTS=1
  STRICT_LOCKFILE=1
  GIT_REMOTE=${GIT_REMOTE}
  GIT_BRANCH=main
  GIT_ALLOW_DIRTY=stash

示例：
  bash deploy-linux.sh install
  bash deploy-linux.sh git-update
  bash deploy-linux.sh rebuild
  PORT=3018 HOST=0.0.0.0 bash deploy-linux.sh install
EOF
}

run_action() {
  ACTION="${1:-help}"
  shift || true
  case "$ACTION" in
    install|deploy) install_all "$@" ;;
    git-update|pull|git-pull|upgrade|update) git_update_all "$@" ;;
    rebuild|build) rebuild_all "$@" ;;
    env|doctor-fix) env_only "$@" ;;
    doctor|check) doctor "$@" ;;
    start) require_root; service_start "$@" ;;
    stop) require_root; service_stop "$@" ;;
    restart) require_root; service_restart "$@" ;;
    status) service_status "$@" ;;
    logs|log|tail) service_logs "$@" ;;
    health) health_check "$@" ;;
    backup-config) require_root; ensure_dirs; backup_config "$@" ;;
    backup-data|backup) require_root; ensure_dirs; backup_runtime_data "$@" ;;
    restore-config|restore) restore_config "$@" ;;
    restore-data|restore-runtime) require_root; restore_runtime_data "$@" ;;
    uninstall|remove) uninstall_service "$@" ;;
    help|-h|--help) usage ;;
    *) usage; fail "未知命令：$ACTION" ;;
  esac
}

pause_menu() {
  printf '\n按回车返回菜单...'
  read -r _ || true
}

interactive_menu() {
  while true; do
    clear 2>/dev/null || true
    cat <<EOF
========================================
 Miobot v2 Linux 一体化运维菜单（root）
========================================
 当前配置：
   应用目录： ${APP_DIR}
   服务名称： ${SERVICE_NAME}
   监听端口： ${PORT}
   配置文件： ${CONFIG_PATH}
   画布状态： ${CANVAS_STATE_PATH}

  1) 首次部署 / 安装环境 / 构建 / 启动
  2) 启动服务
  3) 停止服务
  4) 重启服务
  5) 查看服务状态
  6) 查看实时日志
  7) 一键拉取 Git 更新 / 重新构建 / 重启
  8) 一键重构 / 重新构建 / 重启（不拉 Git）
  9) 环境检测
 10) 健康检查
 11) 备份配置/画廊/模板库
 12) 只修复环境和 systemd 配置
 13) 卸载 systemd 服务（默认保留数据）
  0) 退出

EOF
    printf '请输入序号：'
    read -r choice || exit 0
    case "$choice" in
      1) run_action install; pause_menu ;;
      2) run_action start; pause_menu ;;
      3) run_action stop; pause_menu ;;
      4) run_action restart; pause_menu ;;
      5) run_action status; pause_menu ;;
      6) run_action logs ;;
      7) run_action git-update; pause_menu ;;
      8) run_action rebuild; pause_menu ;;
      9) run_action doctor; pause_menu ;;
      10) run_action health; pause_menu ;;
      11) run_action backup-data; pause_menu ;;
      12) run_action env; pause_menu ;;
      13) run_action uninstall; pause_menu ;;
      0|q|Q|exit) exit 0 ;;
      *) warn "无效序号：$choice"; pause_menu ;;
    esac
  done
}

if [ "$#" -eq 0 ]; then
  interactive_menu
else
  run_action "$@"
fi
