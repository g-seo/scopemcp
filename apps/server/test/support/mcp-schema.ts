import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect } from 'vitest';

const schema = JSON.parse(
  readFileSync(new URL('../fixtures/mcp-2026-07-28-schema.json', import.meta.url), 'utf8'),
);
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(schema, 'mcp');

export function expectMcpSchema(def: string, value: unknown) {
  const validate = ajv.getSchema(`mcp#/$defs/${def}`);
  if (!validate) throw new Error(`Missing MCP schema definition: ${def}`);
  expect(validate(value), ajv.errorsText(validate.errors)).toBe(true);
}
