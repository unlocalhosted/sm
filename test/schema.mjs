// A small JSON Schema (draft-04) checker, enough for the SARIF 2.1.0 schema in fixtures/ (it uses type, $ref, properties,
// additionalProperties, required, items, minItems, uniqueItems, minimum, maximum, pattern, enum, anyOf, oneOf).
// No dependency: the repository has none to spare. Returns the list of problems, empty when the value is valid.
import { readFileSync } from 'node:fs';
import { FIXTURES } from './helpers.mjs';

const root = JSON.parse(readFileSync(new URL('sarif-schema-2.1.0.json', `file://${FIXTURES}`), 'utf8'));

const kind = (/** @type {any} */ v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const isType = (/** @type {any} */ v, /** @type {string} */ t) => kind(v) === t || (t === 'number' && typeof v === 'number') || (t === 'integer' && Number.isInteger(v));

/** @param {any} value @param {any} schema @param {string} at @param {string[]} out */
function check(value, schema, at, out) {
  if (schema.$ref) return check(value, schema.$ref.slice('#/definitions/'.length).split('/').reduce((/** @type {any} */ o, k) => o[k], root.definitions), at, out);
  if (schema.type && !(Array.isArray(schema.type) ? schema.type : [schema.type]).some((/** @type {string} */ t) => isType(value, t))) return void out.push(`${at}: expected ${schema.type}, got ${kind(value)}`);
  if (schema.enum && !schema.enum.some((/** @type {any} */ e) => JSON.stringify(e) === JSON.stringify(value))) out.push(`${at}: not one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${at}: ${value} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${at}: ${value} is above ${schema.maximum}`);
  }
  if (typeof value === 'string' && schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${at}: does not match ${schema.pattern}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.uniqueItems && new Set(value.map(v => JSON.stringify(v))).size !== value.length) out.push(`${at}: items are not unique`);
    if (schema.items) value.forEach((v, i) => check(v, schema.items, `${at}[${i}]`, out));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required ?? []) if (!(k in value)) out.push(`${at}: missing ${k}`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) check(v, schema.properties[k], `${at}.${k}`, out);
      else if (schema.additionalProperties === false) out.push(`${at}: unexpected ${k}`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') check(v, schema.additionalProperties, `${at}.${k}`, out);
    }
  }
  if (schema.anyOf && !schema.anyOf.some((/** @type {any} */ s) => { const o = []; check(value, s, at, o); return !o.length; })) out.push(`${at}: matches none of anyOf`);
  if (schema.oneOf && schema.oneOf.filter((/** @type {any} */ s) => { const o = []; check(value, s, at, o); return !o.length; }).length !== 1) out.push(`${at}: does not match exactly one of oneOf`);
}

/** @param {unknown} value */
export function validateSarif(value) {
  /** @type {string[]} */
  const out = [];
  check(value, root, '$', out);
  return out;
}
