// Enough of JSON Schema (2020-12, as OpenAPI 3.1 uses it) to hold a request
// to a contract this repository vendors: contracts/push-apn-relay/v1.json.
//
// WHY NOT A LIBRARY. This repository has one runtime dependency on purpose and
// no schema validator among its dev dependencies, and the contract uses a
// small, fixed set of keywords. A keyword this does not know is a FAILURE, not
// a pass: a validator that skipped what it did not understand would call any
// request valid against a contract that grew a rule, which is the one thing
// this exists to catch.

const KNOWN = new Set([
  '$ref', 'type', 'const', 'enum', 'required', 'properties', 'additionalProperties', 'propertyNames',
  'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'minimum', 'oneOf', 'anyOf', 'not',
  // Words for people, which constrain nothing.
  'description', 'summary', 'title',
]);

/**
 * Every way `value` breaks `schema`, as `path: what`, or none.
 *
 * @param {any} document  the whole contract, for `$ref`
 * @param {any} schema
 * @param {unknown} value
 * @param {string} [path]
 * @returns {string[]}
 */
export function violations(document, schema, value, path = '$') {
  /** @type {string[]} */
  const out = [];
  for (const key of Object.keys(schema)) if (!KNOWN.has(key)) out.push(`${path}: the schema uses ${key}, which this validator does not check`);
  if (schema.$ref) {
    const target = String(schema.$ref).replace(/^#\//, '').split('/').reduce((/** @type {any} */ at, k) => at?.[k], document);
    if (!target) return [...out, `${path}: ${schema.$ref} names nothing`];
    out.push(...violations(document, target, value, path));
  }
  if (schema.type !== undefined && !isType(value, schema.type)) return [...out, `${path}: not ${schema.type}`];
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) out.push(`${path}: not ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((/** @type {unknown} */ e) => JSON.stringify(e) === JSON.stringify(value))) out.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) out.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) out.push(`${path}: longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) out.push(`${path}: does not match ${schema.pattern}`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) out.push(`${path}: below ${schema.minimum}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => out.push(...violations(document, schema.items, v, `${path}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = /** @type {Record<string, unknown>} */ (value);
    for (const key of schema.required ?? []) if (!(key in record)) out.push(`${path}: missing ${key}`);
    for (const [key, v] of Object.entries(record)) {
      const declared = schema.properties?.[key];
      if (declared) out.push(...violations(document, declared, v, `${path}.${key}`));
      else if (schema.additionalProperties === false) out.push(`${path}: ${key} is not allowed`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') out.push(...violations(document, schema.additionalProperties, v, `${path}.${key}`));
      if (schema.propertyNames) out.push(...violations(document, schema.propertyNames, key, `${path} key ${JSON.stringify(key)}`));
    }
  }
  if (schema.oneOf) {
    const passing = schema.oneOf.map((/** @type {any} */ s) => violations(document, s, value, path));
    const count = passing.filter((/** @type {string[]} */ v) => !v.length).length;
    if (count !== 1) {
      out.push(`${path}: matches ${count} of oneOf, not exactly one`);
      if (count === 0) out.push(...passing.flat());
    }
  }
  if (schema.anyOf && !schema.anyOf.some((/** @type {any} */ s) => !violations(document, s, value, path).length)) out.push(`${path}: matches none of anyOf`);
  if (schema.not && !violations(document, schema.not, value, path).length) out.push(`${path}: matches what it must not`);
  return out;
}

/** @param {unknown} value @param {string} type */
function isType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (type === 'null') return value === null;
  return typeof value === type;
}
