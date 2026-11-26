// Small shared read helpers for the server-authoritative v2 observer wire.
// Block values are BlockSpec objects: { id, props }. Cells add { spec }.

export const blockId = (spec) => spec && typeof spec === 'object' ? spec.id : null;
export const cellBlockId = (cell) => blockId(cell?.spec);
export const itemId = (stack) => stack && typeof stack === 'object' ? stack.item : null;
export const isAir = (id) => id === 'minecraft:air';
export const isLogRemoval = (event, actor, logs) =>
  event?.actor === actor && logs.has(blockId(event?.before)) && isAir(blockId(event?.after));
