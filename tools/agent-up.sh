#!/usr/bin/env sh
# Start the mc-agent resident (the body owner). One resident per server/identity.
# The resident connects the bot, owns the world client + execution + tools, and listens on a
# unix socket; the MCP bridge (apps/agent/dist/main-bridge.js) connects to it.
#
#   tools/agent-up.sh [options]
#
#   --backend mineflayer|client-mod  control backend            (env MCAGENT_CONTROL; default mineflayer)
#   --server  HOST[:PORT]            target server              (env MC_HOST / MC_PORT; default 127.0.0.1:25565)
#   --user    NAME                   bot / player name          (env MC_USER; default Bot)
#   --version MC                     protocol version            (env MC_VERSION; default 1.20.1)
#   --reflex  0|1                    L1 reflex shield            (env MCAGENT_REFLEX; default 1)
#   --data-dir DIR                   L4 data root               (env MCAGENT_DATA_DIR; default ./.mc-agent)
#   --world-id ID                    explicit world memory id   (env MCAGENT_WORLD_ID)
#   -h | --help
#
# Runs in the foreground; background it yourself, e.g.
#   setsid tools/agent-up.sh --server 127.0.0.1:25565 --user Bot > /tmp/opencode/resident.log 2>&1 < /dev/null &
set -e
cd "$(dirname "$0")/.."

BACKEND=${MCAGENT_CONTROL:-mineflayer}
SERVER=${MC_HOST:-127.0.0.1}:${MC_PORT:-25565}
USER=${MC_USER:-Bot}
VERSION=${MC_VERSION:-1.20.1}
REFLEX=${MCAGENT_REFLEX:-1}
DATA_DIR=${MCAGENT_DATA_DIR:-}
WORLD_ID=${MCAGENT_WORLD_ID:-}

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --backend)  BACKEND=$2;  shift 2 ;;
    --server)   SERVER=$2;   shift 2 ;;
    --user)     USER=$2;     shift 2 ;;
    --version)  VERSION=$2;  shift 2 ;;
    --reflex)   REFLEX=$2;   shift 2 ;;
    --data-dir) DATA_DIR=$2; shift 2 ;;
    --world-id) WORLD_ID=$2; shift 2 ;;
    -h|--help)  usage; exit 0 ;;
    *) echo "agent-up: unknown option '$1' (try --help)" >&2; exit 64 ;;
  esac
done

HOST=${SERVER%:*}
PORT=${SERVER##*:}
if [ "$HOST" = "$SERVER" ]; then HOST=$SERVER; PORT=25565; fi

export MCAGENT_CONTROL=$BACKEND MC_HOST=$HOST MC_PORT=$PORT MC_USER=$USER MC_VERSION=$VERSION MCAGENT_REFLEX=$REFLEX
[ -n "$DATA_DIR" ] && export MCAGENT_DATA_DIR=$DATA_DIR
[ -n "$WORLD_ID" ] && export MCAGENT_WORLD_ID=$WORLD_ID

echo "agent-up: backend=$BACKEND server=$HOST:$PORT user=$USER version=$VERSION reflex=$REFLEX dataDir=${DATA_DIR:-default}" >&2
NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ] || [ "$("$NODE_BIN" -p 'parseInt(process.versions.node,10)' 2>/dev/null || echo 0)" -lt 22 ]; then
  for cand in "$HOME"/.nvm/versions/node/v2[2-9].*/bin/node "$HOME"/.nvm/versions/node/v[3-9][0-9].*/bin/node; do
    if [ -x "$cand" ]; then NODE_BIN=$cand; fi
  done
fi
exec "${NODE_BIN:-node}" apps/agent/dist/main-resident.js
