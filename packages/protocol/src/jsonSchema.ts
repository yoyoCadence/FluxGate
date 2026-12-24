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

type Validator = ReturnType<Ajv['compile']>;

/**
 * Each schema compiles in an Ajv instance of its own. Ajv registers every `$id` it compiles, so with one shared
 * instance a schema that declares `$id` compiled only once: the next compile of the same schema (a task read from
 * the database again, or checked on write and then validated on run) failed with "already exists", and two apps
 * using the same `$id` for different schemas collided.
 */
function compile(schema: Record<string, unknown>): Validator {
  const id = typeof schema.$schema === 'string' ? schema.$schema : '';
  const ajv = id.includes('2020-12')
    ? new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true })
    : new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  // @ts-expect-error ajv-formats typing accepts both instances
  addFormats(ajv);
  return ajv.compile(schema);
}

// Same object → same validator; an equal schema in a new object (read from the database again) is matched by its text.
const byObject = new WeakMap<object, Validator>();
const byText = new Map<string, Validator>();
const MAX_BY_TEXT = 500;

function validatorFor(schema: Record<string, unknown>): Validator {
  let validate = byObject.get(schema);
  if (validate) return validate;
  const text = JSON.stringify(schema);
  validate = byText.get(text);
  if (!validate) {
    validate = compile(schema);
    if (byText.size >= MAX_BY_TEXT) byText.delete(byText.keys().next().value as string);
    byText.set(text, validate);
  }
  byObject.set(schema, validate);
  return validate;
}

export function validateJson(schema: Record<string, unknown>, data: unknown): SchemaValidationResult {
  try {
    const validate = validatorFor(schema);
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
    validatorFor(schema);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
