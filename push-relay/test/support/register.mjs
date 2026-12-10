// `cloudflare:workers` under Node, for the tests.
//
// The Worker's classes extend `WorkerEntrypoint` and `DurableObject` from
// `cloudflare:workers`, which exists only inside workerd. Both base classes do
// one thing a test can see, keep `ctx` and `env` on the instance, so this
// stands in for that module with exactly that, and the tests construct the
// real classes around a storage and an env of their own. test/workerd.test.js
// runs the same classes in workerd itself.
//
//   node --import ./test/support/register.mjs --test test/*.test.js

import { register } from 'node:module';

register('./cloudflare-workers-loader.mjs', import.meta.url);
