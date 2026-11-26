import { describe, expect, it } from 'vitest';
import type { ParamSchema } from '@mc-agent/schema';
import { paramSchemaToJsonSchema, validateFlowParams, validateParamValue } from '@mc-agent/schema';

describe('ParamSchema shared expansion and validation', () => {
  it('expands cardinal_dir to four directions and nullable to anyOf null', () => {
    const schema: ParamSchema = {
      kind: 'object',
      properties: {
        facing: { kind: 'cardinal_dir', required: true, nullable: true },
        count: { kind: 'integer', min: 1, max: 8 },
      },
    };
    const json = paramSchemaToJsonSchema(schema);
    const properties = json.properties as Record<string, Record<string, unknown>>;
    expect(properties.facing?.anyOf).toEqual([
      { type: 'string', enum: ['north', 'east', 'south', 'west'] },
      { type: 'null' },
    ]);
    expect(properties.count).toEqual({ type: 'integer', minimum: 1, maximum: 8 });
    expect(json.required).toEqual(['facing']);
  });

  it('uses the same schema for runtime values, including nested nullable', () => {
    const schema: ParamSchema = {
      kind: 'object',
      properties: {
        facing: { kind: 'cardinal_dir', nullable: true },
        nested: {
          kind: 'object',
          properties: { amount: { kind: 'integer', required: true, nullable: true } },
        },
      },
    };
    expect(validateParamValue(schema, { facing: null, nested: { amount: null } })).toBe(true);
    expect(validateParamValue(schema, { facing: 'up' })).toBe(false);
    expect(validateParamValue(schema, { nested: {} })).toBe(false);
    expect(validateFlowParams({ n: { kind: 'integer', required: true } }, { n: 2 })).toBeNull();
    expect(validateFlowParams({ n: { kind: 'integer', required: true } }, {})).toMatch(/missing/);

    const closed: ParamSchema = { kind: 'object', properties: { amount: { kind: 'integer', required: true, default: 1 } } };
    const json = paramSchemaToJsonSchema(closed);
    expect(json.required).toEqual(['amount']);
    expect(validateParamValue(closed, {})).toBe(false);
    expect(validateParamValue(closed, { amount: 1, extra: true })).toBe(false);
    expect(validateFlowParams({ amount: { kind: 'integer', required: true, default: 1 } }, {})).toMatch(/missing/);

    const block: ParamSchema = { kind: 'block_spec' };
    const waterlogged = {
      id: 'minecraft:oak_stairs',
      props: { facing: 'north', waterlogged: 'true' },
      fluid: { amount: 1, falling: false, source: true },
    };
    expect(validateParamValue(block, waterlogged)).toBe(true);
    const blockJson = paramSchemaToJsonSchema(block);
    const blockProps = blockJson.properties as Record<string, Record<string, unknown>>;
    expect(blockProps.props?.additionalProperties).toEqual({ type: 'string' });
    expect(blockProps.fluid?.required).toEqual(['amount', 'falling', 'source']);
    expect(validateParamValue(block, { ...waterlogged, extra: true })).toBe(false);
    expect(validateParamValue(block, { id: 'minecraft:stone', props: { bad: 1 } })).toBe(false);
  });
});
