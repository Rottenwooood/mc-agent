#!/usr/bin/env bash
# Run in a dedicated terminal until all rehearsals finish.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$HOME/.opencode/bin:$HOME/.nvm/versions/node/v26.5.0/bin:$PATH"
for port in 25567 8765 8766; do
  if ss -H -ltn "sport = :$port" | grep -q .; then echo "busy port $port" >&2; exit 1; fi
done
source ./env.sh
pnpm build
(cd mods/mcagent && ./gradlew build --offline --no-daemon --console=plain -q)
profile=$(mktemp -d /tmp/mc-rehearsal.XXXXXXXX)
mkdir "$profile/mods"
cp mods/mcagent/build/libs/mcagent-0.1.0.jar "$HOME/.local/share/red.ghs.axolotl/profiles/1.20.1-Fabric 0.19.5/mods"/fabric-api-*.jar "$profile/mods/"
printf '%s\n' version:3465 enableVsync:false pauseOnLostFocus:false renderDistance:6 simulationDistance:5 maxFps:120 soundCategory_master:0.85 soundCategory_music:0.0 guiScale:3 fov:0.35 tutorialStep:none chatVisibility:0 chatOpacity:0.0 hideBundleTutorial:true skipMultiplayerWarning:true onboardAccessibility:false > "$profile/options.txt"
display=${MCAGENT_DISPLAY:-:97}
sink="mc_rehearsal_${display#:}"
module=$(pactl load-module module-null-sink "sink_name=$sink" rate=48000 channels=2)
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  wait || true
  pactl unload-module "$module" || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM
setsid Xephyr "$display" -screen 1920x1080 -noreset -no-host-grab -title mc-agent-rehearsal -nolisten tcp >"$profile/display.log" 2>&1 &
pids+=("$!")
setsid sh tests/live/server.sh --offline >"$profile/server.log" 2>&1 &
pids+=("$!")
echo "Temporary client and logs: $profile"
for i in {1..100}; do
  kill -0 "${pids[@]}"
  if grep -q 'server started; observer' "$profile/server.log"; then break; fi
  sleep 1
done
grep -q 'server started; observer' "$profile/server.log"
setsid env DISPLAY="$display" ALSOFT_DRIVERS=pulse PULSE_SINK="$sink" node tools/launch-client.mjs --profile "$profile" --server 127.0.0.1:25567 --username LiveClient --width 1920 --height 1080 >"$profile/client.log" 2>&1 &
pids+=("$!")
for i in {1..100}; do
  kill -0 "${pids[@]}"
  if grep -q 'LiveClient joined' "$profile/server.log"; then break; fi
  sleep 1
done
grep -q 'LiveClient joined' "$profile/server.log"
# OpenAL can ignore the requested sink. Match only our own client JVM.
for i in {1..30}; do
  jvm=$(pgrep -P "${pids[2]}" -x java | head -1 || true)
  input=$(pactl --format=json list sink-inputs | python3 -c 'import sys,json;print(next((s["index"] for s in json.load(sys.stdin) if s["properties"].get("application.process.id")==sys.argv[1]),""))' "$jvm")
  if [[ -n "$jvm" && -n "$input" ]]; then break; fi
  sleep 0.5
done
[[ -n "$input" ]] || { echo 'No game audio input' >&2; exit 1; }
pactl move-sink-input "$input" "$sink"
DISPLAY="$display" python3 tools/rehearsal/window.py
echo "Ready on $display ($sink)"
wait -n
