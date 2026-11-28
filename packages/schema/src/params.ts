// The single ParamSchema expander and runtime value checker (spec §3.6, §8.1).
// Static validation, Flow runtime args, and MCP input schemas all call these functions.

import type { ParamSchema } from './flow.js';
import { isTagSelector } from './helpers.js';

export type JsonSchema = Record<string, unknown>;

/** Expand a closed ParamSchema into the JSON Schema used by MCP inputSchema. */
export function paramSchemaToJsonSchema(schema: ParamSchema): JsonSchema {
  const inner = innerSchema(schema);
  if (!schema.nullable) return withMeta(inner, schema);
  return {
    anyOf: [inner, { type: 'null' }],
    ...(schema.description !== undefined ? { description: schema.description } : {}),
    ...(schema.default !== undefined ? { default: schema.default } : {}),
  };
}

/** Validate one runtime argument value against the same closed ParamSchema. */
export function validateParamValue(schema: ParamSchema, value: unknown): boolean {
  if (value === null) return schema.nullable === true;
  switch (schema.kind) {
    case 'string':
      return typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        && (schema.min === undefined || value >= schema.min)
        && (schema.max === undefined || value <= schema.max);
    case 'integer':
      return Number.isInteger(value)
        && (schema.min === undefined || (value as number) >= schema.min)
        && (schema.max === undefined || (value as number) <= schema.max);
    case 'boolean':
      return typeof value === 'boolean';
    case 'vec3':
      return Array.isArray(value) && value.length === 3 && value.every((v) => typeof v === 'number' && Number.isFinite(v));
    case 'cardinal_dir':
      return typeof value === 'string' && ['north', 'east', 'south', 'west'].includes(value);
    case 'block_spec':
      return isRecord(value)
        && Object.keys(value).every((key) => key === 'id' || key === 'props' || key === 'fluid')
        && typeof value.id === 'string'
        && (value.props === undefined || (isRecord(value.props) && Object.values(value.props).every((v) => typeof v === 'string')))
        && (value.fluid === undefined || validFluid(value.fluid));
    case 'selector':
      return isTagSelector(value);
    case 'target':
    case 'guard_spec':
      return isRecord(value);
    case 'array':
      return Array.isArray(value)
        && (schema.maxItems === undefined || value.length <= schema.maxItems)
        && value.every((item) => validateParamValue(schema.items, item));
    case 'object':
      if (!isRecord(value)) return false;
      for (const key of Object.keys(value)) {
        if (!(key in schema.properties)) return false;
      }
      for (const [key, property] of Object.entries(schema.properties)) {
        const current = value[key];
        if (current === undefined) {
          if (property.required) return false;
          continue;
        }
        if (!validateParamValue(property, current)) return false;
      }
      return true;
    default:
      return false;
  }
}

/** Check a complete Flow argument map; missing optional values are allowed. */
export function validateFlowParams(
  params: Record<string, ParamSchema> | undefined,
  args: Record<string, unknown>,
): string | null {
  for (const [name, schema] of Object.entries(params ?? {})) {
    if (args[name] === undefined) {
      if (schema.required) return `missing parameter ${name}`;
      continue;
    }
    if (!validateParamValue(schema, args[name])) return `invalid parameter ${name}`;
  }
  return null;
}

function innerSchema(schema: ParamSchema): JsonSchema {
  switch (schema.kind) {
    case 'string':
      return {
        type: 'string',
        ...(schema.enum ? { enum: [...schema.enum] } : {}),
      };
    case 'number':
    case 'integer':
      return {
        type: schema.kind === 'integer' ? 'integer' : 'number',
        ...(schema.min !== undefined ? { minimum: schema.min } : {}),
        ...(schema.max !== undefined ? { maximum: schema.max } : {}),
      };
    case 'boolean':
      return { type: 'boolean' };
    case 'vec3':
      return { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
    case 'cardinal_dir':
      return { type: 'string', enum: ['north', 'east', 'south', 'west'] };
    case 'block_spec':
      return {
        type: 'object',
        properties: {
          id: { type: 'string' },
          props: { type: 'object', additionalProperties: { type: 'string' } },
          fluid: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['water', 'lava', 'other'] },
              amount: { type: 'number' },
              falling: { type: 'boolean' },
              source: { type: 'boolean' },
            },
            required: ['amount', 'falling', 'source'],
            additionalProperties: false,
          },
        },
        required: ['id'],
        additionalProperties: false,
      };
    case 'target':
      return {
        type: 'object',
        description: 'Target: {kind:"cell",pos:[x,y,z]}, {kind:"block",match:{kind:"block",id:"minecraft:..."},radius?:n}, or {kind:"object",handle:"obj:..."}',
        additionalProperties: true,
      };
    case 'selector':
      return {
        type: 'object',
        description: 'TagSelector: {kind:"block",id}|{kind:"tag",tag}|{kind:"any_of",ids}',
        additionalProperties: true,
      };
    case 'guard_spec':
      return { type: 'object', additionalProperties: true };
    case 'array':
      return {
        type: 'array',
        items: paramSchemaToJsonSchema(schema.items),
        ...(schema.maxItems !== undefined ? { maxItems: schema.maxItems } : {}),
      };
    case 'object': {
      const properties = Object.fromEntries(
        Object.entries(schema.properties).map(([key, value]) => [key, paramSchemaToJsonSchema(value)]),
      );
      const required = Object.entries(schema.properties)
        .filter(([, value]) => value.required === true)
        .map(([key]) => key);
      return {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      };
    }
    default:
      return {};
  }
}

function validFluid(value: unknown): boolean {
  return isRecord(value)
    && Object.keys(value).every((key) => key === 'kind' || key === 'amount' || key === 'falling' || key === 'source')
    && (value.kind === undefined || value.kind === 'water' || value.kind === 'lava' || value.kind === 'other')
    && typeof value.amount === 'number' && Number.isFinite(value.amount)
    && typeof value.falling === 'boolean'
    && typeof value.source === 'boolean';
}

function withMeta(schema: JsonSchema, source: ParamSchema): JsonSchema {
  return {
    ...schema,
    ...(source.description !== undefined ? { description: source.description } : {}),
    ...(source.default !== undefined ? { default: source.default } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
