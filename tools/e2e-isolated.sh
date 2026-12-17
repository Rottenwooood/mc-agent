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
  # Built-in E2E datapack: silently guarantees infinite Night Vision on join, respawn,
  # dimension change, or milk consumption with zero-tick delay and zero chat spam.
  NV_DP="$RUN/world/datapacks/mc_e2e_nightvision"
  mkdir -p "$NV_DP/data/minecraft/tags/functions" "$NV_DP/data/mc_e2e/functions"
  cat >"$NV_DP/pack.mcmeta" <<'EOF'
{"pack":{"pack_format":15,"description":"mc-agent E2E persistent night vision"}}
EOF
  cat >"$NV_DP/data/minecraft/tags/functions/tick.json" <<'EOF'
{"values":["mc_e2e:tick"]}
EOF
  cat >"$NV_DP/data/mc_e2e/functions/tick.mcfunction" <<'EOF'
effect give @a[name=Agent,nbt=!{ActiveEffects:[{Id:16}]}] minecraft:night_vision infinite 0 true
EOF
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

  NODE_BIN=$(command -v node 2>/dev/null || true)
  if [ -z "$NODE_BIN" ] || [ "$("$NODE_BIN" -p 'parseInt(process.versions.node,10)' 2>/dev/null || echo 0)" -lt 22 ]; then
    for cand in "$HOME"/.nvm/versions/node/v2[2-9].*/bin/node "$HOME"/.nvm/versions/node/v[3-9][0-9].*/bin/node; do
      if [ -x "$cand" ]; then NODE_BIN=$cand; fi
    done
  fi
  [ -x "$NODE_BIN" ] || { echo "e2e-isolated: Node >= 22 required, got '$NODE_BIN'" >&2; exit 1; }
  PATH="$(dirname "$NODE_BIN"):$PATH"
  export PATH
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
  if [ "$RESET" = "1" ]; then
    setup_cmd "/clear Agent"
    setup_cmd "/advancement revoke Agent everything"
  fi
  setup_cmd "/gamerule spawnRadius 0"
  setup_cmd "/gamerule keepInventory true"
  if [ -n "$SPAWN_X" ]; then
    setup_cmd "/tp Agent ${SPAWN_X}.5 $SPAWN_Y ${SPAWN_Z}.5"
    setup_cmd "/setworldspawn $SPAWN_X $SPAWN_Y $SPAWN_Z"
    setup_cmd "/spawnpoint Agent $SPAWN_X $SPAWN_Y $SPAWN_Z"
  fi
  if [ "$RESET" = "1" ]; then
    setup_cmd "/time set 1000"
    setup_cmd "/weather clear"
    setup_cmd "/effect clear Agent"
    setup_cmd "/effect give Agent minecraft:instant_health 1 10"
    setup_cmd "/effect give Agent minecraft:saturation 1 10"
  fi
  setup_cmd "/effect give Agent minecraft:night_vision infinite 0 true"

  systemd-run --user --unit=mc-e2e-ffmpeg \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/ffmpeg.log" \
    --property=StandardError=file:"$LOGDIR/ffmpeg.log" \
    /usr/bin/ffmpeg -y \
      -f x11grab -draw_mouse 0 -framerate "${MCAGENT_FPS:-60}" -video_size 854x480 -i :99 \
      -f pulse -i "${SINK_NAME}.monitor" \
      -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p \
      -c:a aac -b:a 128k \
      -movflags +frag_keyframe+empty_moov+default_base_moof \
      "$LOGDIR/${VIDEO}.mp4"

  rm -f /tmp/opencode/mc-agent.sock
  systemd-run --user --unit=mc-e2e-resident \
    --setenv=PATH="$PATH" \
    ${MCAGENT_DATA_DIR:+--setenv=MCAGENT_DATA_DIR="$MCAGENT_DATA_DIR"} \
    ${MCAGENT_WORLD_ID:+--setenv=MCAGENT_WORLD_ID="$MCAGENT_WORLD_ID"} \
    --property=WorkingDirectory="$REPO" \
    --property=MemoryHigh=5G \
    --property=MemoryMax=7G \
    --property=StandardOutput=file:"$LOGDIR/resident.log" \
    --property=StandardError=file:"$LOGDIR/resident.log" \
    /bin/sh "$REPO/tools/agent-up.sh" --backend client-mod --user Agent

  for _ in $(seq 1 30); do
    [ -S /tmp/opencode/mc-agent.sock ] && break
    sleep 0.5
  done
  if [ ! -S /tmp/opencode/mc-agent.sock ] || ! systemctl --user is-active --quiet mc-e2e-resident.service; then
    echo "e2e-isolated: FATAL resident failed to start (missing socket or unit exited)" >&2
    cat "$LOGDIR/resident.log" >&2 || true
    exit 1
  fi

  HOST_FOCUS_AFTER=$(DISPLAY=:0 xdotool getwindowfocus 2>/dev/null || echo "none")
  echo "e2e-isolated: up video=$LOGDIR/${VIDEO}.mp4 host_focus=${HOST_FOCUS_BEFORE}->${HOST_FOCUS_AFTER}"
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  stop) stop_all ;;
  status) cmd_status ;;
  *) usage >&2; exit 64 ;;
esac
