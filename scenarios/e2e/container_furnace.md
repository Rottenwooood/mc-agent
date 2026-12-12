# Fixed E2E Protocol: Container Sorting, Window 0 InventoryScreen & Furnace Watch

## Arena Setup
- Setup commands: `scenarios/e2e/container_furnace.txt`
- Seed: `1001`, Difficulty: `peaceful`, `keepInventory: true`, Night Vision: infinite, Audio: PipeWire `mc_e2e_sink` stereo

## Fixed Steps (Do NOT deviate)
1. **Observe & Inspect**:
   - `obs__look` and `obs__query({ op: "inventory", args: { detail: "slots" } })` to verify empty initial inventory and locate chests `[2,120,-2]`, `[2,120,0]`, `[2,120,2]` and furnace `[2,120,4]`.
   - Open North Chest `[2,120,-2]`, inspect contents, shift-click all items out (`cobblestone×64`, `cooked_beef×16`, `oak_log×16`, `coal×8`, `iron_sword×1`), close window.
   - Open Mid Chest `[2,120,0]`, inspect contents, shift-click all items out (`raw_iron×4`, `torch×16`), close window.
   - Open South Chest `[2,120,2]`, shift-click `cobblestone×64`, `oak_log×16`, `torch×16` into it, close window.
2. **Window 0 Player Inventory Visualization**:
   - With no container open (`windowId: 0`), use `body__window` `click` (`swap_hotbar`) to arrange hotbar: slot 0 = `iron_sword`, slot 1 = `cooked_beef×16`, slot 2 = `raw_iron×4`, slot 3 = `coal×8` (triggers automatic `InventoryScreen` open/close).
   - Verify via `obs__query({ op: "inventory", args: { detail: "slots" } })`.
3. **Furnace Smelt via Event-Driven `watchId` (DO NOT open furnace window, DO NOT hardcode fixed timer waits)**:
   - Call `act__work` `smelt_load` on `[2,120,4]` with `raw_iron×4` and `coal×8`.
   - Read the returned `data.watchId` (automatically registered by `smelt_load`).
   - Do **NOT** open the furnace UI window and do **NOT** call `watch.await({ until: false, maxTicks: ... })`.
   - Wait directly on the registered watch: `watch({ op: "await", args: { ids: [watchId], maxTicks: 1200 } })`.
   - Immediately upon wakeup (`reason: "matched"`), call `act__work` `smelt_take` on `[2,120,4]` to collect all `iron_ingot×4`.
4. **Final Verification**:
   - `obs__query({ op: "inventory", args: { detail: "slots" } })` confirming `iron_sword×1`, `cooked_beef×16`, `iron_ingot×4`.
   - Open South Chest `[2,120,2]`, inspect contents (`cobblestone×64`, `oak_log×16`, `torch×16`), then close window.
