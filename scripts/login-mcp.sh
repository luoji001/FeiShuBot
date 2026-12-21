#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -d "/Users/pengzhan/.nvm/versions/node/v26.14.0/bin" ]]; then
  export PATH="/Users/pengzhan/.nvm/versions/node/v26.14.0/bin:$PATH"
elif [[ -d "$HOME/.nvm/versions/node" ]]; then
  LATEST_NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [[ -n "$LATEST_NODE_BIN" ]]; then
    export PATH="$LATEST_NODE_BIN:$PATH"
  fi
fi

if [[ -f "$PROJECT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_DIR/.env"
  set +a
fi

if [[ -z "${FEISHU_APP_ID:-}" || -z "${FEISHU_APP_SECRET:-}" ]]; then
  echo "ERROR: FEISHU_APP_ID and FEISHU_APP_SECRET must be set in $PROJECT_DIR/.env" >&2
  exit 1
fi

DOMAIN_URL="https://open.feishu.cn"
case "${FEISHU_DOMAIN:-feishu}" in
  ""|feishu|FEISHU)
    DOMAIN_URL="https://open.feishu.cn"
    ;;
  lark|LARK)
    DOMAIN_URL="https://open.larksuite.com"
    ;;
  *)
    DOMAIN_URL="${FEISHU_DOMAIN}"
    ;;
esac

MCP_BIN="$PROJECT_DIR/node_modules/.bin/lark-mcp"
if [[ ! -x "$MCP_BIN" ]]; then
  echo "ERROR: $MCP_BIN not found. Run npm install in $PROJECT_DIR first." >&2
  exit 1
fi

exec "$MCP_BIN" login -a "$FEISHU_APP_ID" -s "$FEISHU_APP_SECRET" -d "$DOMAIN_URL" "$@"
