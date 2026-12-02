# Live fixtures

These are opt-in tests against the real Minecraft 1.20.1 Fabric server and
observer. Do not point them at a world you care about. `server.sh` starts a fresh,
loopback-only flat world on `25567`, with the observer on `8765`. The world and
server logs are retained under `mods/mcagent/.gradle/live.*`. Stop an existing
observer on `8765` first. The launcher reuses the EULA acceptance from the
development server; it does not change that server's world or properties.

```sh
# Terminal 1 (add --offline if Gradle's dependencies are already cached):
sh tests/live/server.sh

# Terminal 2, with Node 24 and workspace dependencies installed:
pnpm build
node tests/live/run.mjs --list
node tests/live/run.mjs
node tests/live/run.mjs OBS CONF-05
```

For ClientMod, first connect a real Fabric client with this project's mod to
`127.0.0.1:25567`. For example, using a local Fabric profile:

```sh
MCAGENT_SERVER=127.0.0.1:25567 sh tools/client-up.sh --username LiveClient
node tests/live/run.mjs --backend client-mod
```

Keep the test client rendering normally during timing checks such as `WORK-11`.
Use a dedicated client profile with `enableVsync:false` and
`pauseOnLostFocus:false` in `options.txt`, and keep the display awake. If driver
calls slow to roughly one second each after display power saving, rerun with
the display awake; the timing thresholds still apply.

Run backends sequentially because they reset the same arena. The operator
`LiveSetup` prepares the world outside the tested player and the MCP surface.
End-to-end actions use `ResidentRuntime.call`; driver conformance can also
call the real BodyPort directly. Server facts and SSE events verify results.
The runner prints per-ID results and exits nonzero on failure. A failed
prerequisite or arena reset aborts the run; it does not count as a passing case.
The `--list` output is the implemented subset, not the full validation plan.
