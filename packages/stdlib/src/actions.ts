// Cohesive L2 action exports split by domain: nav, block, inv, work, farm, and entity.

export { goto, pickNextTravelWaypoint } from './nav.js';
export { placeBlock, mineBlock, useBlockAction, fluidBlock } from './block.js';
export { distribute, transfer, equip, collect, consume, drop } from './inv.js';
export { craft, smeltLoad, smeltTake, stripLog, enchant, anvil, trade, station } from './work.js';
export { farmTill, farmPlant, farmHarvest } from './farm.js';
export { combat, interactEntity } from './entity.js';
