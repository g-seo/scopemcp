const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_KEYWORDS = ['type', 'properties', 'required', 'additionalProperties', 'description'];
const PROPERTY_KEYWORDS = ['type', 'format', 'enum', 'description'];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateProperty(schema: unknown, value: unknown, present: boolean): boolean {
  if (
    !isPlainObject(schema) ||
    Object.keys(schema).some((key) => !PROPERTY_KEYWORDS.includes(key))
  ) {
    return false;
  }
  const { type, format, description } = schema;
  const choices = schema.enum;
  if (type !== undefined && type !== 'string' && type !== 'boolean') return false;
  if (format !== undefined && format !== 'uuid') return false;
  if (choices !== undefined && !Array.isArray(choices)) return false;
  if (description !== undefined && typeof description !== 'string') return false;
  if (!present) return true;
  return (
    (type === undefined || typeof value === type) &&
    (format === undefined || (typeof value === 'string' && UUID.test(value))) &&
    (choices === undefined || choices.some((choice) => choice === value))
  );
}

export function validateSelector(schema: Record<string, unknown>, value: unknown): boolean {
  if (!isPlainObject(schema) || !isPlainObject(value) || schema.type !== 'object') return false;
  if (Object.keys(schema).some((key) => !OBJECT_KEYWORDS.includes(key))) return false;
  const { properties = {}, required = [], additionalProperties, description } = schema;
  if (!isPlainObject(properties) || !Array.isArray(required)) return false;
  if (additionalProperties !== undefined && typeof additionalProperties !== 'boolean') return false;
  if (description !== undefined && typeof description !== 'string') return false;
  if (required.some((key) => typeof key !== 'string' || !Object.hasOwn(value, key))) return false;
  if (
    additionalProperties === false &&
    Object.keys(value).some((key) => !Object.hasOwn(properties, key))
  ) {
    return false;
  }
  return Object.entries(properties).every(([key, property]) =>
    validateProperty(property, value[key], Object.hasOwn(value, key)),
  );
}
