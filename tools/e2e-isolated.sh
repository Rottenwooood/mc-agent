#!/usr/bin/env sh
# Manage the isolated Xephyr + PipeWire + systemd-run E2E harness for ClientMod runs.
# Runs long-lived processes as independent user systemd services so ACP 30m scope teardown
# cannot kill active tests, isolates display/mouse (:99) and audio (mc_e2e_sink), and records
# video+audio with ffmpeg.
set -e

REPO=$(cd "$(dirname "$0")/.." && pwd)
UNITS="mc-e2e-ffmpeg mc-e2e-resident mc-e2e-client mc-e2e-server mc-e2e-openbox mc-e2e-xephyr"
SINK_NAME="mc_e2e_sink"

usage() {
  cat <<'EOF'
usage:
  tools/e2e-isolated.sh up <logdir> <video-name> [--seed N] [--spawn X Y Z] [--no-reset] [--difficulty D]
  tools/e2e-isolated.sh stop
  tools/e2e-isolated.sh status
EOF
}

unload_sink() {
  for id in $(pactl list short modules 2>/dev/null | awk -v s="sink_name=$SINK_NAME" '$0 ~ s { print $1 }'); do
    pactl unload-module "$id" 2>/dev/null || true
  done
}

stop_all() {
  # Finalize MP4 cleanly before stopping X11/audio/server.
  systemctl --user stop mc-e2e-ffmpeg.service 2>/dev/null || true
  sleep 1
  "$REPO/tools/agent-down.sh" >/dev/null 2>&1 || true
  "$REPO/tools/server-down.sh" >/dev/null 2>&1 || true
  for u in $UNITS; do
    systemctl --user stop "${u}.service" "${u}.scope" 2>/dev/null || true
    systemctl --user reset-failed "${u}.service" 2>/dev/null || true
  done
  rm -f /tmp/opencode/mc-agent.sock
  unload_sink
  echo "e2e-isolated: stopped"
}

cmd_status() {
  systemctl --user list-units 'mc-e2e-*' --no-pager || true
  curl -s --max-time 2 http://127.0.0.1:8765/health 2>/dev/null && echo "" || echo "server_health=down"
  ls -la /tmp/opencode/mc-agent.sock 2>/dev/null || echo "socket=missing"
}

cmd_up() {
  LOGDIR=${1:-}
  VIDEO=${2:-}
  [ -n "$LOGDIR" ] && [ -n "$VIDEO" ] || { usage >&2; exit 64; }
  shift 2

  SEED="5001"
  SPAWN_X=""
  SPAWN_Y=""
  SPAWN_Z=""
  RESET=1
  DIFFICULTY=""

  while [ $# -gt 0 ]; do
    case "$1" in
      --seed) SEED=$2; shift 2 ;;
      --spawn) SPAWN_X=$2; SPAWN_Y=$3; SPAWN_Z=$4; shift 4 ;;
      --no-reset) RESET=0; shift ;;
      --difficulty) DIFFICULTY=$2; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "e2e-isolated: unknown option '$1'" >&2; exit 64 ;;
    esac
  done

  mkdir -p "$LOGDIR" /tmp/opencode
  stop_all >/dev/null 2>&1 || true

  RUN="$REPO/mods/mcagent/run"
  if [ "$RESET" = "1" ]; then
    rm -rf "$RUN/world" "$RUN/world_nether" "$RUN/world_the_end"
  fi
  if grep -q '^level-seed=' "$RUN/server.properties"; then
    sed -i "s/^level-seed=.*/level-seed=$SEED/" "$RUN/server.properties"
  else
    echo "level-seed=$SEED" >> "$RUN/server.properties"
  fi
  if [ -n "$DIFFICULTY" ]; then
    if grep -q '^difficulty=' "$RUN/server.properties"; then
      sed -i "s/^difficulty=.*/difficulty=$DIFFICULTY/" "$RUN/server.properties"
    else
      echo "difficulty=$DIFFICULTY" >> "$RUN/server.properties"
    fi
  fi

  # Isolated virtual audio sink so game audio does not disturb desktop speakers or mix desktop audio.
  pactl load-module module-null-sink "sink_name=$SINK_NAME" "sink_properties=device.description=$SINK_NAME" >"$LOGDIR/null-sink.id"

  HOST_FOCUS_BEFORE=$(DISPLAY=:0 xdotool getwindowfocus 2>/dev/null || echo "none")

  systemd-run --user --unit=mc-e2e-xephyr \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/xephyr99.log" \
    --property=StandardError=file:"$LOGDIR/xephyr99.log" \
    /usr/bin/Xephyr :99 -screen 854x480 -ac -noreset -no-host-grab -title mc-agent-isolated

  for _ in $(seq 1 30); do
    DISPLAY=:99 xdpyinfo >/dev/null 2>&1 && break
    sleep 0.3
  done
  XWIN=$(DISPLAY=:0 xdotool search --name "mc-agent-isolated" 2>/dev/null | head -n1 || true)
  if [ -n "$XWIN" ]; then DISPLAY=:0 xdotool windowminimize "$XWIN" 2>/dev/null || true; fi

  systemd-run --user --unit=mc-e2e-openbox \
    --setenv=DISPLAY=:99 \
    --setenv=SESSION_MANAGER= \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/openbox99.log" \
    --property=StandardError=file:"$LOGDIR/openbox99.log" \
    /usr/bin/openbox

  systemd-run --user --unit=mc-e2e-server \
    --setenv=PATH="$PATH" \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/mc-server.log" \
    --property=StandardError=file:"$LOGDIR/mc-server.log" \
    /bin/sh "$REPO/tools/server-up.sh"

  for _ in $(seq 1 90); do
    if curl -s --max-time 2 http://127.0.0.1:8765/health >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  curl -s --max-time 2 http://127.0.0.1:8765/health >/dev/null

  NODE_BIN=$(command -v node)
  systemd-run --user --unit=mc-e2e-client \
    --setenv=DISPLAY=:99 \
    --setenv=PULSE_SINK="$SINK_NAME" \
    --setenv=PATH="$PATH" \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/mc-client.log" \
    --property=StandardError=file:"$LOGDIR/mc-client.log" \
    "$NODE_BIN" "$REPO/tools/launch-client.mjs" --server 127.0.0.1:25565 --username Agent --width 854 --height 480

  for _ in $(seq 1 60); do
    if ss -tln | grep -q ':8766 ' && grep -q 'Agent joined the game' "$LOGDIR/mc-server.log"; then
      break
    fi
    sleep 1
  done

  # OpenAL on PipeWire may bind the default hardware sink instead of PULSE_SINK;
  # explicitly move Minecraft's java sink-input(s) onto the isolated null sink so ffmpeg captures game audio.
  for sid in $(LC_ALL=C pactl list sink-inputs 2>/dev/null | awk '/^Sink Input #/{id=substr($3,2)} /application\.name = "java"/{if(id!="") print id}'); do
    pactl move-sink-input "$sid" "$SINK_NAME" 2>/dev/null || true
  done

  setup_cmd() {
    "$NODE_BIN" "$REPO/tools/setup-bot.mjs" "$REPO/packages/adapters/mineflayer" cmd "$1"
  }

  setup_cmd "/gamemode survival Agent"
  setup_cmd "/clear Agent"
  setup_cmd "/advancement revoke Agent everything"
  setup_cmd "/gamerule spawnRadius 0"
  setup_cmd "/gamerule keepInventory true"
  if [ -n "$SPAWN_X" ]; then
    setup_cmd "/tp Agent ${SPAWN_X}.5 $SPAWN_Y ${SPAWN_Z}.5"
    setup_cmd "/setworldspawn $SPAWN_X $SPAWN_Y $SPAWN_Z"
    setup_cmd "/spawnpoint Agent $SPAWN_X $SPAWN_Y $SPAWN_Z"
  fi
  setup_cmd "/time set 1000"
  setup_cmd "/weather clear"
  setup_cmd "/effect clear Agent"
  setup_cmd "/effect give Agent minecraft:instant_health 1 10"
  setup_cmd "/effect give Agent minecraft:saturation 1 10"
  setup_cmd "/effect give Agent minecraft:night_vision infinite 0 true"

  systemd-run --user --unit=mc-e2e-ffmpeg \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/ffmpeg.log" \
    --property=StandardError=file:"$LOGDIR/ffmpeg.log" \
    /usr/bin/ffmpeg -y \
      -f x11grab -draw_mouse 0 -framerate 15 -video_size 854x480 -i :99 \
      -f pulse -i "${SINK_NAME}.monitor" \
      -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p \
      -c:a aac -b:a 128k \
      -movflags +frag_keyframe+empty_moov+default_base_moof \
      "$LOGDIR/${VIDEO}.mp4"

  systemd-run --user --unit=mc-e2e-resident \
    --setenv=PATH="$PATH" \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/resident.log" \
    --property=StandardError=file:"$LOGDIR/resident.log" \
    /bin/sh "$REPO/tools/agent-up.sh" --backend client-mod --user Agent

  for _ in $(seq 1 20); do
    [ -S /tmp/opencode/mc-agent.sock ] && break
    sleep 0.5
  done

  HOST_FOCUS_AFTER=$(DISPLAY=:0 xdotool getwindowfocus 2>/dev/null || echo "none")
  echo "e2e-isolated: up video=$LOGDIR/${VIDEO}.mp4 host_focus=${HOST_FOCUS_BEFORE}->${HOST_FOCUS_AFTER}"
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  stop) stop_all ;;
  status) cmd_status ;;
  *) usage >&2; exit 64 ;;
esac
