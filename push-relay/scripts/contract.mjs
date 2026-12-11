// contract/v1.json and contract/v2.json as validators: the request schema of
// each operation, the reply schema of each answer, and the binding's (which
// is v1's: the binding is not versioned by path). Shared by the contract
// checks (scripts/check-contract.mjs, scripts/check-fixtures.mjs) and the
// tests, so all three read the contracts the same way.
//
// JSON Schema 2020-12, which is what OpenAPI 3.1 schemas are.

import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';

export const CONTRACT_PATH = new URL('../contract/v1.json', import.meta.url);
export const CONTRACT_V2_PATH = new URL('../contract/v2.json', import.meta.url);

/** @param {URL} [path] @returns {any} */
export function loadContract(path = CONTRACT_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** The validators of the contract a request path belongs to: `/v2/…` is v2's, anything else v1's. */
export function contractsByPath() {
  const v1 = contractValidators();
  const v2 = contractValidators(loadContract(CONTRACT_V2_PATH));
  return /** @param {string} path */ (path) => (String(path).startsWith('/v2/') ? v2 : v1);
}

/**
 * @param {any} [contract]
 */
export function contractValidators(contract = loadContract()) {
  // Not strict: the document is OpenAPI, so its schemas sit among keys
  // (`paths`, `responses`) that are not JSON Schema keywords.
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema(contract, 'contract');

  /** @param {string} pointer `#/…` into the contract */
  function schema(pointer) {
    const validate = ajv.getSchema(`contract${pointer}`);
    if (!validate) throw new Error(`the contract has no schema at ${pointer}`);
    return validate;
  }

  /** @param {string} ref */
  function follow(ref) {
    return ref.slice(2).split('/').reduce((/** @type {any} */ o, k) => o?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], contract);
  }

  /** @param {string} path @param {string} method */
  function operation(path, method) {
    const op = contract.paths?.[path]?.[method.toLowerCase()];
    if (!op) throw new Error(`the contract has no ${method} ${path}`);
    return op;
  }

  return {
    /** The request body's validator for an operation. @param {string} path @param {string} method */
    request(path, method) {
      const ref = operation(path, method).requestBody?.content?.['application/json']?.schema?.$ref;
      if (!ref) throw new Error(`${method} ${path} takes no body in the contract`);
      return schema(ref);
    },
    /** The reply body's validator for an operation's status. @param {string} path @param {string} method @param {number} status */
    reply(path, method, status) {
      let response = operation(path, method).responses?.[String(status)];
      if (!response) throw new Error(`the contract has no ${status} for ${method} ${path}`);
      if (response.$ref) response = follow(response.$ref);
      const ref = response.content?.['application/json']?.schema?.$ref;
      if (!ref) throw new Error(`the contract's ${status} for ${method} ${path} names no schema`);
      return schema(ref);
    },
    /** The binding's push: its request and its reply. Only v1 describes it. */
    get binding() {
      return {
        request: schema('#/x-bindings/Sender/push/request'),
        reply: schema('#/x-bindings/Sender/push/reply'),
      };
    },
    /** @param {import('ajv').ValidateFunction} validate */
    errors(validate) {
      return (validate.errors ?? []).map((e) => `${e.instancePath || '(body)'} ${e.message}`).join('; ');
    },
  };
}
