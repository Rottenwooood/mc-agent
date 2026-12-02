#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."
root=$PWD
. ./env.sh
cd mods/mcagent
if ! test -f run/eula.txt || ! grep -qx 'eula=true' run/eula.txt; then
  echo '[fixtures] Accept the Minecraft EULA in mods/mcagent/run/eula.txt before starting.' >&2
  exit 1
fi
mkdir -p .gradle
dir=$(mktemp -d .gradle/live.XXXXXX)
cp run/eula.txt "$dir/"
cp "$root/tests/live/server.properties" "$root/tests/live/ops.json" "$dir/"
echo "[fixtures] Isolated flat world: $PWD/$dir"
export MCAGENT_FIXTURE_RUN="$dir"
exec ./gradlew runServer --no-daemon --console=plain "$@"
