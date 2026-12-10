// The binding entrypoint: `Sender`, for a Worker on the same Cloudflare
// account, which binds to it with
//
//   [[services]]
//   binding = "PUSH"
//   service = "push-apn-relay"
//   entrypoint = "Sender"
//   [services.props]
//   sender = "fltwrt-central"
//
// and calls `env.PUSH.push(body)` with the same body as `POST /v1/push`,
// getting back the same object that call answers with.
//
// WHY THERE IS NO SECRET. Cloudflare documents a service binding as callable
// only by Workers on the same account, with no public URL, and `ctx.props` as
// settable only by whoever can deploy the calling Worker. So the binding
// itself is the authentication, and the sender is whatever its props name.
// The name still has to be listed under the app's `bindingSenders` in
// apps.json, which is also where its caps come from (relay.js).

import { WorkerEntrypoint } from 'cloudflare:workers';
import { MAX_BODY } from './limits.js';
import { push, tooBig } from './relay.js';

export class Sender extends WorkerEntrypoint {
  /**
   * @param {unknown} body the same JSON body as `POST /v1/push`
   * @returns {Promise<Record<string, unknown>>} the same object that call answers with
   */
  async push(body) {
    const sender = /** @type {any} */ (this.ctx).props?.sender;
    if (typeof sender !== 'string' || !sender) {
      return { ok: false, error: { code: 'unauthorised', text: 'This binding names no sender in its props.' } };
    }
    try {
      // The same size cap as the HTTPS entrypoint, measured as the JSON the
      // body would be: the binding is not a way round it.
      const text = JSON.stringify(body ?? null);
      if (new TextEncoder().encode(text).byteLength > MAX_BODY) return tooBig().body;
      const env = /** @type {any} */ (this.env);
      // AN OBJECT OF ITS OWN, per binding sender. It has no secret to prove,
      // so it needs nothing the shared object holds, and counted there it
      // would wait behind every stranger's call: a flood at the HTTPS
      // entrypoint, or one sender looping over its cap, would stop the
      // central coordinator too.
      const state = env.RELAY.get(env.RELAY.idFromName(`binding:${sender}`));
      const reply = await push({ kind: 'binding', sender }, body, { state, env });
      return reply.body;
    } catch {
      console.warn('relay: binding push failed');
      return { ok: false, error: { code: 'failed', text: 'The relay could not do that. Nothing was kept.' } };
    }
  }
}
