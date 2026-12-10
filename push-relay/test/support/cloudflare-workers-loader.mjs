// The resolve hook register.mjs installs: `cloudflare:workers` becomes the
// stand-in beside this file, and every other specifier resolves as Node would,
// but one: when PUSH_RELAY_TEST_APPS names a file, src/apps.js reads it in
// apps.json's place. Only test/support/replay.mjs sets it, in a child of its
// own, for a fixture the committed apps.json cannot reach.

import { pathToFileURL } from 'node:url';

const STAND_IN = new URL('./cloudflare-workers.mjs', import.meta.url).href;

/** @param {string} specifier @param {any} context @param {Function} next */
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { url: STAND_IN, shortCircuit: true };
  const registry = process.env.PUSH_RELAY_TEST_APPS;
  if (registry && specifier === '../apps.json' && String(context.parentURL).endsWith('/src/apps.js')) {
    return { url: pathToFileURL(registry).href, importAttributes: context.importAttributes, shortCircuit: true };
  }
  return next(specifier, context);
}
