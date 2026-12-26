const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_KEYWORDS = ['type', 'properties', 'required', 'additionalProperties', 'description'];
const PROPERTY_KEYWORDS = [
  'type',
  'format',
  'enum',
  'description',
  'pattern',
  'minLength',
  'maxLength',
];
const patterns = new Map<string, RegExp | null>();

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function compilePattern(pattern: string): RegExp | null {
  let compiled = patterns.get(pattern);
  if (compiled === undefined) {
    try {
      compiled = new RegExp(pattern, 'u');
    } catch {
      compiled = null;
    }
    if (patterns.size < 256) patterns.set(pattern, compiled);
  }
  return compiled;
}

function isLength(value: unknown): value is number | undefined {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function validateProperty(schema: unknown, value: unknown, present: boolean): boolean {
  if (
    !isPlainObject(schema) ||
    Object.keys(schema).some((key) => !PROPERTY_KEYWORDS.includes(key))
  ) {
    return false;
  }
  const { type, format, description, pattern, minLength, maxLength } = schema;
  const choices = schema.enum;
  if (type !== undefined && type !== 'string' && type !== 'boolean') return false;
  if (format !== undefined && format !== 'uuid') return false;
  if (choices !== undefined && !Array.isArray(choices)) return false;
  if (description !== undefined && typeof description !== 'string') return false;
  if (pattern !== undefined && typeof pattern !== 'string') return false;
  if (!isLength(minLength) || !isLength(maxLength)) return false;
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) return false;
  const constrained = pattern !== undefined || minLength !== undefined || maxLength !== undefined;
  // String constraints on a non-string type can never match, so the schema is invalid.
  if (constrained && type !== undefined && type !== 'string') return false;
  const regex = pattern === undefined ? undefined : compilePattern(pattern);
  if (regex === null) return false;
  if (!present) return true;
  if (constrained) {
    // Fail closed: string constraints reject every non-string value.
    if (typeof value !== 'string') return false;
    const length = [...value].length;
    if (minLength !== undefined && length < minLength) return false;
    if (maxLength !== undefined && length > maxLength) return false;
    if (regex && !regex.test(value)) return false;
  }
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
