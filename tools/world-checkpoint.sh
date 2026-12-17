#!/usr/bin/env sh
# Save and restore real Minecraft world + mc-agent memory checkpoints for staged E2E runs.
#
# usage:
#   tools/world-checkpoint.sh save <checkpoint-dir> <data-dir>
#   tools/world-checkpoint.sh restore <checkpoint-dir> <data-dir>
set -e
REPO=$(cd "$(dirname "$0")/.." && pwd)
RUN="$REPO/mods/mcagent/run"

CMD=${1:-}
CPDIR=${2:-}
DATADIR=${3:-}

[ -n "$CMD" ] && [ -n "$CPDIR" ] && [ -n "$DATADIR" ] || {
  echo "usage: $0 save|restore <checkpoint-dir> <data-dir>" >&2
  exit 64
}

case "$CMD" in
  save)
    rm -rf "$CPDIR"
    mkdir -p "$CPDIR"
    for w in world world_nether world_the_end; do
      if [ -d "$RUN/$w" ]; then
        cp -a "$RUN/$w" "$CPDIR/$w"
      fi
    done
    if [ -d "$DATADIR" ]; then
      cp -a "$DATADIR" "$CPDIR/agent-data"
    fi
    echo "world-checkpoint: saved -> $CPDIR"
    ;;
  restore)
    [ -d "$CPDIR/world" ] || { echo "world-checkpoint: missing $CPDIR/world" >&2; exit 2; }
    rm -rf "$RUN/world" "$RUN/world_nether" "$RUN/world_the_end"
    for w in world world_nether world_the_end; do
      if [ -d "$CPDIR/$w" ]; then
        cp -a "$CPDIR/$w" "$RUN/$w"
      fi
    done
    rm -rf "$DATADIR"
    if [ -d "$CPDIR/agent-data" ]; then
      cp -a "$CPDIR/agent-data" "$DATADIR"
    else
      mkdir -p "$DATADIR"
    fi
    echo "world-checkpoint: restored <- $CPDIR"
    ;;
  *)
    echo "unknown command: $CMD" >&2
    exit 64
    ;;
esac
