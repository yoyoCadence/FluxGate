import { Ajv2020 } from 'ajv/dist/2020.js';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';

/**
 * JSON Schema validation used for Task input/output schemas and Tool
 * input/output schemas. App-supplied schemas are plain JSON Schema
 * (draft-07 or 2020-12) so apps in any language can produce them.
 */
export interface SchemaValidationResult {
  ok: boolean;
  errors?: string[];
}

const ajv2020 = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
const ajv7 = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
// @ts-expect-error ajv-formats typing accepts both instances
addFormats(ajv2020);
// @ts-expect-error ajv-formats typing accepts both instances
addFormats(ajv7);

function pickAjv(schema: Record<string, unknown>) {
  const id = typeof schema.$schema === 'string' ? schema.$schema : '';
  return id.includes('2020-12') ? ajv2020 : ajv7;
}

const compiled = new WeakMap<object, ReturnType<Ajv['compile']>>();

export function validateJson(schema: Record<string, unknown>, data: unknown): SchemaValidationResult {
  try {
    let validate = compiled.get(schema);
    if (!validate) {
      validate = pickAjv(schema).compile(schema);
      compiled.set(schema, validate);
    }
    const ok = validate(data) as boolean;
    if (ok) return { ok: true };
    return {
      ok: false,
      errors: (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`)
    };
  } catch (err) {
    return { ok: false, errors: [`schema compile error: ${err instanceof Error ? err.message : String(err)}`] };
  }
}

/** Returns null when the schema itself is valid, otherwise an error message. */
export function checkSchemaCompiles(schema: Record<string, unknown>): string | null {
  try {
    pickAjv(schema).compile(schema);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
