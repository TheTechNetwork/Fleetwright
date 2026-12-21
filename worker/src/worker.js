// The coordinator as a Cloudflare Worker.
//
// This file is only routing and credentials. Everything that carries a decision
// is in ../../src/fleet/, unchanged and shared with the Node coordinator — the
// host registry, placement, the intent protocol and the push senders all import
// nothing from `node:`, which is what lets them run in both places instead of
// becoming two implementations that drift.
//
//     host  ──wss──▶  /host/connect     persistent, the host dials out
//     phone ──https─▶ /api/intent       one round trip, flat JSON
//
// Both on one origin, because a host pins exactly one.
//
// ONE FLEET, OR ONE PER ADDRESS. A deployment with FLEETWRIGHT_TENANT_DOMAIN
// unset holds one fleet in one object, as every fork and every coordinator
// before CONTRACT-T did, and nothing below changes that (single mode). With
// it set, the Host picks a row in the directory (tenants-do.js) before any
// route runs, every route included, and that row names the fleet's own
// object; an address that names no fleet is a plain 404 and reaches nothing
// (tenant mode, resolveTenant below).

import { Fleet as FleetObject } from './fleet-do.js';
import { Tenants as TenantsObject, objectOf, rowFor, NOT_ASKED } from './tenants-do.js';
import { credentialFrom, isClientCredential } from '../../src/fleet/coordinator/credential.js';
import { PROTOCOL_VERSION } from '../../src/fleet/protocol/intents.js';
import { isMcpPath } from '../../src/mcp/routes.js';
import { memberRoutes, isMemberPath, signInClients } from '../../src/fleet/coordinator/member-page.js';
import { pageAuthHost } from '../../src/fleet/coordinator/auth-host.js';
import * as Sentry from '@sentry/cloudflare';
import { sentryOptions, tagFleet } from './sentry.js';
import { PRIVACY, NOT_FRAMED } from './pages.js';
import { SPEC_ORIGIN } from '../../src/fleet/coordinator/spec.js';
import { normaliseOrigin } from '../../src/fleet/coordinator/oauth.js';
import { FLEET_HEADER, tenantMode, fleetAt, fleetHeader, canonicalOf, legacyMove } from '../../src/fleet/coordinator/tenants.js';
import { MOVED_HEADER, movedAway, isLegacyPage } from '../../src/fleet/coordinator/moving.js';
import { overLimit, noFleet, mayLookUp, tooManyLookups, SINGLE_FLEET } from './limit-key.js';
import { OPERATOR_HEADER } from '../../src/fleet/coordinator/operator.js';
import { DELETED_TEXT } from '../../src/fleet/coordinator/lifecycle.js';
import { answerOps, isOpsHost } from './ops.js';
import { answerAppleNotification } from './apple.js';
import { APPLE_WITHDRAWAL_HEADER, isAppleAuthHost } from '../../src/fleet/coordinator/apple-notify.js';
import { answerAuth, isAuthHost } from './auth-host.js';
import { RELAY_PAGE_RE } from '../../src/fleet/relay/registrar.js';

// THE DURABLE OBJECT REPORTS TOO, and it is where the interesting failures
// live: the socket handling, the intent routing, the storage. An unhandled
// throw in here used to be a 500 with a console line nobody was reading.
export const Fleet = Sentry.instrumentDurableObjectWithSentry(sentryOptions, FleetObject);

// THE DIRECTORY OF FLEETS, the second and last class this entrypoint exports
// (workerd reads every named export as a binding, and only Durable Object
// classes may be one; test/openapi.test.js holds the list). Untouched in
// single mode: nothing asks it anything unless FLEETWRIGHT_TENANT_DOMAIN is set.
export const Tenants = Sentry.instrumentDurableObjectWithSentry(sentryOptions, TenantsObject);

/**
 * @typedef {{
 *   fleet: string,
 *   slug: string|null,
 *   origin: string|null,
 *   header: string|null,
 *   object: () => DurableObjectStub,
 *   moved?: { to: string, retired: boolean }|null,
 * }} FleetRoute
 *   Which fleet a request is for: `fleet` is the first part of every
 *   rate-limit key (limit-key.js), `origin` the address every URL handed out
 *   is built from, `header` what the object is told (null in single mode), and
 *   `object` a fresh stub for it each time it is called.
 */

/**
 * THE ONE OBJECT OF A DEPLOYMENT THAT HOLDS ONE FLEET, and the only place its
 * name is written as a literal: in tenant mode the same object is reached by
 * its directory row's `doName`, which is data (FLEETWRIGHT_LEGACY_OBJECT), and
 * no other object name appears in code (test/tenants.test.js).
 *
 * @param {{ FLEET: DurableObjectNamespace }} env
 * @returns {FleetRoute}
 */
function singleFleet(env) {
  return { fleet: SINGLE_FLEET, slug: null, origin: null, header: null, object: () => env.FLEET.get(env.FLEET.idFromName('fleet')), moved: null };
}

/**
 * Which fleet this request is for, or the answer to give it instead.
 *
 * Run before every route, the unauthenticated ones included: /install hands
 * out an address, /openapi.json and the MCP metadata name one, and a fleet
 * that answered them for an address it does not hold would hand out the
 * wrong fleet's. CONTRACT-T §3.1 is the table, and test/tenants.test.js and
 * worker/test/tenants.test.js walk it.
 *
 * @param {Request} request @param {any} env
 * @returns {Promise<FleetRoute|Response>}
 */
async function resolveTenant(request, env) {
  const mode = tenantMode(env);
  if (!mode) return singleFleet(env);
  if (mode.refusal) {
    return json({ ok: false, error: { code: 'not_configured' }, text: `This coordinator's fleets are half configured. ${mode.refusal}` }, 503);
  }
  const at = fleetAt(new URL(request.url).host, mode);
  if (!at) return noFleet(request, env);
  const row = await rowFor(env, at.slug, Date.now(), () => mayLookUp(request, env));
  if (row === NOT_ASKED) return tooManyLookups();
  // A SUSPENDED fleet is passed on, and its
  // object answers everything 503 with a sentence of its own, which tells its
  // people and its machines what happened rather than that it vanished
  // (fleet-do.js, lifecycle.js; CONTRACT-T §6).
  // A DELETED one says so, for as long as the directory keeps its row, which
  // is for good: 410 and the sentence its object said in its last minute,
  // so a machine or a phone still pointed at it is told what happened rather
  // than that nothing was ever there. Its name stays nobody else's.
  if (row?.status === 'deleted') return json({ ok: false, error: { code: 'deleted' }, text: DELETED_TEXT }, 410);
  if (!row || (row.status !== 'active' && row.status !== 'suspended')) return noFleet(request, env);
  // THE LEGACY FLEET AFTER ITS MOVE (CONTRACT-T §5, docs/tenancy.md "Moving
  // to fltwrt.com"): its own address is the one it hands out from then, on
  // either host, and a request that came by the old one says so to the
  // object (`via`), which writes down who still uses it. Before
  // FLEETWRIGHT_LEGACY_MOVED, and for every other fleet, this is the row's,
  // and the header is what it always was.
  const now = Date.now();
  const origin = canonicalOf(row, mode, now);
  const move = at.legacy ? legacyMove(mode, now) : null;
  return {
    fleet: row.id,
    slug: row.slug,
    origin,
    header: fleetHeader({ ...row, canonicalOrigin: origin }, move ? 'legacy' : undefined),
    object: () => objectOf(env, row),
    moved: move ? { to: move.to, retired: now >= move.retiresAt } : null,
  };
}

/**
 * A request that came by the legacy host after the move. Retired: 410 with
 * the one line that says where, for everything, a socket's upgrade included.
 * Before that, a browser asking for a page goes to the same page at the new
 * address (308), and everything else, which cannot follow a redirect across
 * origins and keep its credential, is answered here as it always was. Every
 * answer says where the fleet is now (`fleetwright-moved`).
 *
 * @param {Request} request @param {any} env @param {FleetRoute & { moved: { to: string, retired: boolean } }} fleet
 */
async function answerMoved(request, env, fleet) {
  const url = new URL(request.url);
  const { to, retired } = fleet.moved;
  if (retired) return movedAway(to, request.headers.get('accept'));
  if (isLegacyPage(request.method, url.pathname, request.headers.get('accept'))) {
    return new Response(null, { status: 308, headers: { location: `${to}${url.pathname}${url.search}`, [MOVED_HEADER]: to, 'cache-control': 'no-store' } });
  }
  const res = neverCached(url.pathname, await handler.fetch(request, env, fleet));
  return withMovedHeader(res, to);
}

/**
 * The same answer with `fleetwright-moved` on it. A socket's upgrade too,
 * where the runtime lets its headers be written; a box learns of the move
 * from `relocate` either way.
 *
 * @param {Response} res @param {string} to
 */
function withMovedHeader(res, to) {
  try {
    res.headers.set(MOVED_HEADER, to);
    return res;
  } catch {
    // Headers that came back immutable, as a fetched answer's do.
  }
  if (res.status === 101 || /** @type {any} */ (res).webSocket) {
    try {
      const headers = new Headers(res.headers);
      headers.set(MOVED_HEADER, to);
      return new Response(null, { status: 101, webSocket: /** @type {any} */ (res).webSocket, headers });
    } catch {
      return res;
    }
  }
  const copy = new Response(res.body, res);
  copy.headers.set(MOVED_HEADER, to);
  return copy;
}

/**
 * THE PUSH RELAY'S PAGES BELONG TO A ONE-FLEET DEPLOYMENT, AND IN TENANT MODE
 * TO NOBODY.
 *
 * push-apn-relay proves a sender's host by reading
 * `/.well-known/push-apn-relay/<challenge>` there (CONTRACT-T §16.5). On a
 * deployment holding many fleets that page would be answered by whichever
 * fleet's object the address picked, so a tenant could prove an address it
 * shares with everybody, or the legacy one, as its own. So in tenant mode the
 * path and anything under it is a plain 404, the same words as an address
 * that names no fleet, answered here before the directory is asked or any
 * object reached. Central sends through its service binding and needs no
 * page (§16.10). Single mode, every fork, serves the page as before.
 *
 * @param {Request} request @param {any} env
 */
function relayPageInTenantMode(request, env) {
  return tenantMode(env) !== null && /^\/\.well-known\/push-apn-relay(?:\/|$)/.test(new URL(request.url).pathname);
}

const NOT_A_RELAY_SENDER = () =>
  new Response('Not found.\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

/**
 * Never cached, whoever asks: Workers' cache key does not include the host,
 * so a cacheable answer from one fleet's address could be served at
 * another's (CONTRACT-T §2.1, isolation test 11). Most of these already said
 * so; this makes it true of every one, an object's 404 and a provider's
 * callback page included.
 */
const NEVER_CACHED = /^\/(?:api\/|oauth\/|host\/|mcp$|install(?:\.sh)?$|prereq(?:\.sh)?$)/;

/** @param {string} path @param {Response} res */
function neverCached(path, res) {
  if (!NEVER_CACHED.test(path) || res.status === 101 || /** @type {any} */ (res).webSocket || res.headers.get('cache-control') === 'no-store') return res;
  const kept = new Response(res.body, res);
  kept.headers.set('cache-control', 'no-store');
  return kept;
}

/**
 * The request as its fleet's object is to see it: with the Worker's word on
 * which fleet it is, and never with a copy of that header from outside, which
 * is somebody's guess at another fleet's id.
 *
 * In single mode nothing is added and a request that brought none goes
 * through untouched, so turning tenant mode off is a rollback.
 *
 * @param {Request} request @param {FleetRoute} fleet
 */
function toObject(request, fleet) {
  if (fleet.header === null && !request.headers.has(FLEET_HEADER) && !request.headers.has(OPERATOR_HEADER) && !request.headers.has(APPLE_WITHDRAWAL_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(FLEET_HEADER);
  // And never the operator's: only the operator's own routes set it
  // (ops.js), on requests they make, so an object that sees it knows the
  // operator is asking and who. From outside it is somebody claiming to be.
  headers.delete(OPERATOR_HEADER);
  // Nor a verified Apple withdrawal: only the auth host's notification sets
  // it, after Apple's signature held (apple.js). From outside it would be
  // anybody asking a fleet to sign a person out.
  headers.delete(APPLE_WITHDRAWAL_HEADER);
  if (fleet.header !== null) headers.set(FLEET_HEADER, fleet.header);
  return new Request(request, { headers });
}

/**
 * Reach the Durable Object, surviving a deploy that lands mid-request.
 *
 * EVERY WORKER DEPLOY EVICTS LIVE DURABLE OBJECTS. Cloudflare throws
 * "Durable Object reset because its code was updated." into whatever request
 * was in flight, and there is nothing to fix in the object: it is the platform
 * working as designed. It surfaced as this fleet's first production error
 * report, on `/api/host/challenge`, from a host that reconnected seconds later
 * on its own backoff.
 *
 * So this is not an outage. What was wrong is the ANSWER: an unhandled throw
 * became a 500, which tells a host nothing and says "server broken" to anything
 * reading status codes. A deploy is the most predictable interruption this
 * service has, and it should read as "come back in a moment".
 *
 * WHY NOT RETRY EVERYTHING, which is the obvious move and the wrong one. The
 * reset arrives with no way to know whether the object had already acted. Replay
 * `/api/enroll` and a single-use pin is spent twice — the second attempt fails
 * and the machine is told its pin is invalid. Replay `/api/intent` with `start`
 * from a caller that sent no idempotency id and the fleet runs two sessions.
 *
 * A request is replayed only when replaying it is indistinguishable from
 * sending it once:
 *
 *   - GET and HEAD, which change nothing by definition — EXCEPT the
 *     shorthand verbs that do. `GET /api/start/<name>` (and stop, resume) is
 *     fleet-do.js's Shortcut-friendly form of the intent, carries no
 *     idempotency id, and runs on a GET because "Get Contents of URL" is what
 *     a spoken phrase can send. Replaying it is replaying `start` with no id:
 *     the same two sessions as the POST, arriving by the other door. Those
 *     get the POST's answer, 503 and come back.
 *   - POST /api/host/challenge, which mints a nonce. Getting a second one costs
 *     nothing; the first is simply never spent, and hosts.js already expires
 *     unspent nonces. This is the route the error actually arrived on.
 *
 * Everything else gets 503 with Retry-After. That is the honest answer — the
 * request may or may not have happened, and a caller that knows to come back
 * is better served than one handed a 500 and a guess.
 *
 * AND SO DOES A REPLAY THAT RESETS AGAIN, which is the second report this route
 * produced and the reason the retry is inside a `try` now. One extra attempt,
 * then the same 503: a deploy takes longer than a request should wait.
 *
 * @param {any} env
 * @param {Request} incoming
 * @param {FleetRoute} fleet which fleet's object, and what it is told about itself
 */
async function callFleet(env, incoming, fleet) {
  const request = toObject(incoming, fleet);
  const url = new URL(request.url);
  const replayable =
    ((request.method === 'GET' || request.method === 'HEAD') && !MUTATING_SHORTHAND.test(url.pathname)) ||
    (request.method === 'POST' && url.pathname === '/api/host/challenge');

  // Cloned BEFORE the first attempt, because a body is read once. Only when it
  // could be replayed — cloning every request would buffer bodies this Worker
  // otherwise streams straight through.
  const spare = replayable ? request.clone() : null;

  try {
    return await fleet.object().fetch(request);
  } catch (e) {
    if (!isObjectReset(e)) throw e;
    if (spare) {
      try {
        // A FRESH STUB, not the old one: the point is to reach the object as
        // rebuilt by the deploy. Storage is durable and unaffected.
        return await fleet.object().fetch(spare);
      } catch (again) {
        // AND THE REPLAY CAN RESET TOO, which is not hypothetical: this is the
        // second error report on this route, and it named this function. The
        // rollout is not instantaneous, so a request retried into the middle of
        // it can be evicted a second time — and because that throw was outside
        // the `try` above, it escaped as the 500 this whole function exists to
        // avoid, on the one route that was safe to retry.
        //
        // No third attempt. A loop against a deploy still in progress is a
        // request held open for as long as the deploy takes, which is worse for
        // the caller than an answer; the host that raised both of these
        // reconnects on its own backoff and needs only to be told to.
        if (!isObjectReset(again)) throw again;
      }
    }
    return json(
      {
        ok: false,
        error: { code: 'restarting' },
        text: 'This coordinator was redeployed while handling your request. Nothing was lost; try again.',
      },
      503,
      { 'retry-after': '2' },
    );
  }
}

/**
 * The GET shorthand verbs that act. Matched on the verb alone, wider than the
 * object's own route (any suffix, not only a valid name): a path this refuses
 * to replay that the object would 404 costs one 503, and a narrower match here
 * than there is a `start` replayed the day the object's pattern loosens.
 */
const MUTATING_SHORTHAND = /^\/api\/(start|stop|resume)(\/|$)/;

/**
 * Is this the platform interrupting us, rather than a fault?
 *
 * Matched on the message because Cloudflare gives these no code. Kept to the
 * two that mean "the object went away underneath you" — anything broader would
 * swallow a real failure and retry it, which is how a bug becomes a bug that
 * happens twice.
 *
 * @param {unknown} e
 */
function isObjectReset(e) {
  const message = String(/** @type {any} */ (e)?.message || e);
  return /Durable Object reset because its code was updated/i.test(message) || /cannot access storage because the object has been reset/i.test(message);
}

const handler = {
  /**
   * @param {Request} request
   * @param {{ FLEET: DurableObjectNamespace, TENANTS?: DurableObjectNamespace, FLEETWRIGHT_DOCS_URL?: string, FLEETWRIGHT_INSTALL_URL?: string, FLEETWRIGHT_PUBLIC_ORIGIN?: string, SIGNIN_RATE_LIMIT?: { limit: (o: {key: string}) => Promise<{success: boolean}> }, DIRECTORY_RATE_LIMIT?: { limit: (o: {key: string}) => Promise<{success: boolean}> } }} env
   * @param {FleetRoute} fleet which fleet the request is for (resolveTenant): its id is the first part of every rate-limit key (limit-key.js), and its origin, when it has one, is the address every URL below is built from
   */
  async fetch(request, env, fleet) {
    const url = new URL(request.url);

    // Liveness only, and the one deliberately unauthenticated surface (§5). It
    // says nothing about hosts, sessions or counts.
    if (url.pathname === '/healthz') {
      // From the constant, NEVER a literal. This is the first thing anybody
      // curls when the fleet stops answering, and a hardcoded 1 makes it lie
      // in exactly that moment: a Worker running v2 code would report v1, and
      // send whoever is debugging a protocol mismatch off to look at the one
      // thing that is not wrong.
      return json({ ok: true, protocol: PROTOCOL_VERSION });
    }

    // THE OPERATOR'S PATHS ARE NOT A FLEET'S. In tenant mode they answer on
    // `ops.<domain>` (ops.js) and nowhere else, so on a fleet's own address
    // they are not found, whoever asks and whatever they hold: an operator
    // signed in is nobody here.
    if (fleet.header !== null && /^\/ops(?:\/|$)/.test(url.pathname)) {
      return json({ ok: false, error: { code: 'not_found' } }, 404);
    }

    // The second deliberately unauthenticated surface, and it exists for a
    // dull reason: App Store Connect will not accept an app for external
    // testing without a privacy policy at a public URL. Serving it from the
    // coordinator means the URL is stable, versioned with the code it
    // describes, and cannot rot separately from it.
    if (url.pathname === '/privacy') {
      return new Response(PRIVACY, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600', ...NOT_FRAMED },
      });
    }

    // The member page: a sign-in and the form for adding your own Claude,
    // GitHub and Cloudflare accounts. See src/fleet/coordinator/member-page.js
    // for why it exists at all.
    //
    // SERVED HERE RATHER THAN IN THE DURABLE OBJECT, unlike every other page
    // this Worker answers. It is entirely static: no state, no credential, no
    // fleet lookup, so passing it through the object would spend a round trip
    // to the one script holding the fleet in order to return a string this one
    // already has. The routes it POSTs to (/api/session, /api/intent) go to the
    // object exactly as they do from a phone.
    if (isMemberPath(url.pathname)) {
      const answer = memberRoutes({ method: request.method, path: url.pathname }, {
        // In tenant mode, the fleet's own address: its name is the fleet's
        // to keep (fleet-settings.js), in its object, and this page is
        // answered without one. FLEETWRIGHT_NAME is one value for every
        // fleet on the deployment, so it is read only in single mode.
        fleet: fleet.origin ? new URL(fleet.origin).host : env.FLEETWRIGHT_NAME || 'this Fleetwright fleet',
        signIn: {
          ...signInClients({
            audiences: String(env.FLEETWRIGHT_AUTH_AUDIENCES || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean),
            appleService: env.FLEETWRIGHT_AUTH_APPLE_SERVICE || null,
          }),
          // On a fleet's address under the tenant domain, which no provider
          // lists as an origin, the page signs in through the auth host
          // (auth-host.js). Null on the legacy host and with one fleet.
          auth: pageAuthHost(env, url.host),
        },
        // Where this browser signs what it sends, when the minter serves a
        // signing page (src/fleet/minter/sign-page.js). Absent, it signs nothing.
        signer: env.FLEETWRIGHT_SIGNING_ORIGIN || null,
      });
      if (answer) {
        // The page is where a member pastes a token and finishes a
        // provider's sign-in, so it is never framed (pages.js NOT_FRAMED).
        return new Response(answer.body, {
          status: answer.status,
          headers: {
            'content-type': answer.contentType,
            'cache-control': 'no-store',
            ...(answer.contentType.startsWith('text/html') ? NOT_FRAMED : {}),
            ...(answer.headers || {}),
          },
        });
      }
    }

    // THE PRODUCT PAGE IS NOT SERVED HERE, and the redirect is the point.
    //
    // A coordinator is the thing holding the fleet. It should not also be the
    // thing a stranger loads a marketing page from — that is a second,
    // unauthenticated, cacheable surface attached to the script with the
    // Durable Object binding and the App's client secret in it. The page lives
    // on its own Worker (`wrangler.demo.toml`), which has neither.
    //
    // So this route hands out an address and no bytes. It is OFF unless
    // FLEETWRIGHT_DOCS_URL is set, because a self-hosted fleet is somebody's
    // private coordinator on their own domain and has no product page to point
    // at; ours sets it in wrangler.toml and every fork gets a 404.
    //
    // 302 rather than 301: a permanent redirect is cached by browsers in a way
    // that outlives the deploy that set it, and this value is one line of
    // configuration away from changing.
    if (url.pathname === '/docs' && env.FLEETWRIGHT_DOCS_URL) {
      return Response.redirect(String(env.FLEETWRIGHT_DOCS_URL), 302);
    }

    // THE INSTALL ONE-LINER AND ITS PREREQUISITE STEP.
    //
    // Above the credential gate on purpose. A box being installed has no credential
    // — acquiring one is what the install is for.
    //
    // THE PREREQUISITE STEP, A SHIM LIKE /install AND FOR THE SAME REASON.
    //
    // It was a redirect, on the argument that a prerequisite is the same on
    // every box and so has nothing to inject. That was true of the Node and
    // false of the WORDS: prereq.sh tells the person what to type next, and
    // with no address to hand it printed the legacy fleet's, which it had
    // written into its source. A box handed /prereq by a second tenant fleet
    // was told to run `curl https://fleet.thetech.network/install`, which
    // enrols it into a different fleet from the one it was fetched from. So it
    // carries the address somebody typed, exactly as /install does, and every
    // line prereq.sh prints names the fleet that served it.
    //
    // DERIVED FROM THE INSTALL URL rather than configured separately. Both come
    // from one repository at one ref, which is a property worth having: you
    // cannot end up running one fork's prerequisites and another's installer.
    //
    // WHOSE INSTALLER, and it is not a constant any more.
    //
    // This hardcoded upstream's raw URL, and `bootstrap.sh` then installs
    // the code that URL's repository publishes — a verified release of it on
    // a fresh box, a clone of it for `--from-source`. So a fork's own
    // coordinator, on a fork's own domain, handed a root shell a script that
    // installs SOMEBODY ELSE'S CODE — silently, and with no way for the
    // person pasting it to notice.
    // Of everything a fork inherits from this repository's committed config,
    // that is the one that ends up executing.
    //
    // Unset is a refusal that names the variable, the same shape /docs uses.
    // Redirecting to upstream by default would keep the bug as the default,
    // and a fork that has not thought about this should get an error rather
    // than a working command that does the wrong thing.
    const shim = url.pathname === '/prereq' || url.pathname === '/prereq.sh' ? 'prereq'
      : url.pathname === '/install' || url.pathname === '/install.sh' ? 'install' : '';
    if (shim) {
      const installer = String(env.FLEETWRIGHT_INSTALL_URL || '').trim();
      if (!installer) {
        return new Response(
          shim === 'prereq'
            ? 'This coordinator does not publish an installer, so it has no prerequisites either.\n' +
                'Set FLEETWRIGHT_INSTALL_URL in wrangler.toml.\n'
            : 'This coordinator does not publish an installer.\n\n' +
                'Set FLEETWRIGHT_INSTALL_URL in wrangler.toml to the raw URL of YOUR install/bootstrap.sh —\n' +
                'the script installs the releases of the repository it is served from, so pointing it at\n' +
                "somebody else's would install their code on your machines.\n",
          { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } },
        );
      }
      const target = shim === 'prereq' ? installer.replace(/\/[^/]*$/, '/prereq.sh') : installer;
      // NOT A REDIRECT ANY MORE, and the six lines it became are the whole of
      // the one-liner working.
      //
      // It used to 302 to the installer in the repository, on the reasoning
      // that "the thing people paste into a root shell should be served by the
      // place that has the source, so it cannot go stale here and cannot be
      // edited here either". That reasoning still holds and is unchanged: the
      // INSTALLER still comes from the repository, and nothing below is
      // installer logic.
      //
      // What the redirect could not do is say WHICH FLEET. Somebody types
      //
      //     curl -fsSL https://fleet.example/install | sudo sh
      //
      // and the coordinator's address is right there in what they typed — and
      // then thrown away, because curl follows the redirect and pipes a script
      // that has never heard of it. So the installer asked for a coordinator
      // URL that the person had already given, one question into a flow that
      // should have been none.
      //
      // THE TRUST BOUNDARY IS UNCHANGED. A redirect already meant "this
      // coordinator chooses what you run as root" — it could send you
      // anywhere. Serving six lines that fetch the same script is the same
      // authority, spent more usefully.
      //
      // A FLEET'S OWN ADDRESS FIRST, in tenant mode: its directory row's, so
      // a box installed from `bbb.fltwrt.com/install` and one installed from
      // the legacy host both pin the address that fleet answers on for good.
      const origin = normaliseOrigin(fleet.origin || env.FLEETWRIGHT_PUBLIC_ORIGIN || url.origin);
      // A HOST HEADER IS THE CLIENT'S TEXT. Without a configured public origin
      // this is whatever was sent, and it is about to be interpolated into a
      // shell script running as root. normaliseOrigin returns scheme://host:port
      // and nothing else — no path, no userinfo, no query — and the charset
      // check is the second lock on the same door.
      if (!origin || !/^https?:\/\/[A-Za-z0-9.:\-]+$/.test(origin)) {
        return new Response('This coordinator cannot work out its own address. Set FLEETWRIGHT_PUBLIC_ORIGIN.\n', {
          status: 500,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      return new Response(
        `#!/bin/sh
# Fleetwright — ${shim === 'prereq' ? 'prerequisites for' : 'joining'} ${origin}
#
# Six lines, so that the address you typed survives into the ${shim === 'prereq' ? 'prerequisite step' : 'installer'}. The
# script itself is fetched from the repository, below, and is not held here.
set -eu
FLEETWRIGHT_COORDINATOR_URL='${origin}'
export FLEETWRIGHT_COORDINATOR_URL
curl -fsSL '${target}' | sh
`,
        {
          headers: {
            'content-type': 'text/x-shellscript; charset=utf-8',
            // Never cached. A stale installer shim is a box pointed at an
            // address this fleet has moved off.
            'cache-control': 'no-store',
          },
        },
      );
    }

    // The contract, served by the thing that implements it.
    //
    // Deliberately the raw document and NOT a bundled Swagger UI. That would be
    // a large third-party script on the origin holding every credential, and it
    // would need the CSP loosened to run — a real cost, for an API of fifteen
    // routes that most people will read in the repository. Point your own
    // Swagger, Redoc or Bruno at this URL instead.
    // THE DOCUMENT NAMES WHOEVER IS SERVING IT.
    //
    // `servers[0].url` is committed as our hostname, which is right for the
    // file in the repository and wrong for every deploy of it: a fork's
    // coordinator handed out a contract advertising OUR origin, so anything
    // generated from it — a client, a Postman import, an agent reading the
    // spec — was pointed at somebody else's fleet.
    //
    // Substituted rather than parsed and re-serialised: this is a 40 KB
    // document on a hot path, and the string it replaces is asserted to appear
    // exactly once by test/openapi.test.js. In tenant mode it names the
    // fleet's own address, as /install does.
    if (url.pathname === '/openapi.json') {
      return new Response(OPENAPI.replace(SPEC_ORIGIN, String(fleet.origin || env.FLEETWRIGHT_PUBLIC_ORIGIN || url.origin)), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' },
      });
    }

    // Apple's notifications carry no credential of ours and cannot — the
    // signature on the JWT is the authentication, checked in the object.
    if (url.pathname === '/apple/notifications' && request.method === 'POST') {
      return callFleet(env, request, fleet);
    }

    // THE PUSH RELAY'S PAGES, above the credential gate: this coordinator's public
    // relay key, which its operator sends the relay's owner for an invite,
    // and the answer to the relay's challenge while it registers, which the
    // relay fetches with no credential of ours (src/fleet/relay/registrar.js,
    // CONTRACT-T §16.5). The object answers both from one row and holds
    // nothing secret on either. GET only, refused here so a write never
    // reaches the object.
    //
    // SINGLE MODE ONLY, and only single mode gets here: in tenant mode the
    // front door has already answered these paths with a 404, before it asked
    // which fleet an address is (relayPageInTenantMode).
    if (RELAY_PAGE_RE.test(url.pathname)) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: { code: 'method_not_allowed' }, text: 'This page answers GET.' }, 405, { allow: 'GET' });
      }
      return callFleet(env, request, fleet);
    }

    // THE OAUTH CALLBACKS, above the credential gate on purpose: the provider
    // redirects a BROWSER here, and a browser carries no fleet credential.
    // So they FINISH NOTHING. The `state` used to stand in for a credential,
    // and it proves only who started a flow, not whose browser came back: a
    // forwarded authorize link put one person's token under another's name.
    // Each callback now answers a page that hands the code to the app or to
    // `/me`, and the flow is finished by POST /api/oauth/finish, below this
    // gate, for the person who started it.
    if (url.pathname === '/oauth/github/callback' || url.pathname === '/oauth/cloudflare/callback' || url.pathname === '/oauth/github/relayed') {
      return callFleet(env, request, fleet);
    }

    // THE REMOTE MCP ENDPOINT, above the credential gate and necessarily so.
    //
    // Discovery is what a client reads before it holds any credential, the
    // sign-in page is a browser with none, and `/mcp` itself must reach the
    // object unauthenticated: the 401 it answers carries the WWW-Authenticate
    // header that names where to sign in, and this Worker's generic 401 does
    // not. A client that gets the generic one reports the endpoint as broken
    // rather than as protected, and the flow never starts.
    //
    // The same list as isMcpPath() in src/mcp/routes.js, and it has to be —
    // a path served there and not forwarded here is a 401 with no explanation.
    // test/worker-routes.test.js walks both.
    if (isMcpPath(url.pathname)) {
      // The sign-in POST does the same expensive anonymous work /api/session
      // does, and registration writes a row for anybody who asks, so both are
      // limited per address before the object, in this fleet's buckets
      // (limit-key.js says which and why). The rest are cheap and carry no
      // secret.
      const refused = await overLimit(request, env, fleet.fleet);
      if (refused) return refused;
      return callFleet(env, request, fleet);
    }

    // Refusing to run open is not the same as being misconfigured. A
    // coordinator with no credentials is remote control of every box in the
    // fleet for anyone who finds the URL, and a Worker URL is not a secret.
    //
    // SIGN-IN IS THE ONLY WAY IN, so it is the only thing that must exist at
    // boot. Hosts carry their own keys and runners a token GitHub minted for
    // one job; a person signs in and is issued a credential for one device.
    //
    // There was a second way in: FLEETWRIGHT_API_TOKEN, a shared break-glass
    // admin compared here, and with sign-in unconfigured it was the only one.
    // It is gone (decided 2026-12-10). A string that could stop every session
    // and revoke every host, held in a secret store and a shell history and
    // named by nobody, was the one credential in this fleet that did not say
    // whose it was. A deployment that still holds the secret is unaffected by
    // it: nothing in this Worker reads it, so leaving it set changes nothing,
    // and `wrangler secret delete` tidies it away.
    //
    // WHAT FAILS CLOSED is a coordinator with no issuer or no audience to
    // verify a sign-in against. Nobody can ever get in, which is worth saying
    // at boot rather than discovering one 401 at a time. Half a configuration
    // is none: an issuer with no audience verifies nothing.
    const hasSignIn = Boolean(String(env.FLEETWRIGHT_AUTH_ISSUERS || '').trim())
      && Boolean(String(env.FLEETWRIGHT_AUTH_AUDIENCES || '').trim());
    if (!hasSignIn) {
      return json(
        {
          ok: false,
          error: { code: 'not_configured' },
          text:
            'This coordinator has no way for anybody to sign in, and signing in is the only way in.\n\n' +
            'Set FLEETWRIGHT_AUTH_ISSUERS and FLEETWRIGHT_AUTH_AUDIENCES, then name who may sign in with ' +
            'FLEETWRIGHT_AUTH_ALLOW and who will be the first admin with FLEETWRIGHT_FIRST_ADMIN.\n\n' +
            'Hosts need none of these. They enrol with a pin and authenticate by signature.',
        },
        503,
      );
    }

    // A host authenticates by SIGNATURE, inside the Durable Object, which is
    // the only thing holding the enrolled keys. There is no shared host token
    // any more: FLEETWRIGHT_HOST_TOKEN was one string that every machine
    // presented, so it could not distinguish two hosts, could not revoke one,
    // and was replayable by anything that saw a single connection.
    if (
      url.pathname === '/host/connect' ||
      url.pathname === '/api/host/challenge' ||
      url.pathname === '/api/host/verify' ||
      url.pathname === '/api/enroll/host' ||
      // A GitHub Actions job has no fleet credential; its OIDC token IS the
      // credential, and the Durable Object verifies it against GitHub's keys
      // before minting anything. The Node coordinator has served this route
      // open since it existed; this front door refused it with 401 before
      // the object ever saw the request, and openapi.json did not list the
      // route, so the parity test could not tell.
      (request.method === 'POST' && url.pathname === '/api/enroll/actions') ||
      // A machine from somebody's hypervisor has no fleet credential either;
      // its single-use ticket is the credential (CoordinatorCore#enrolVm).
      (request.method === 'POST' && url.pathname === '/api/enroll/vm') ||
      // A new machine with a join token, which is its credential: single use,
      // bound to one name, checked in the object (CoordinatorCore#enrolJoin).
      (request.method === 'POST' && url.pathname === '/api/enroll/join') ||
      // A machine image's build VM reporting on its install: its token is
      // the credential (CoordinatorCore#imageReport).
      (request.method === 'POST' && url.pathname === '/api/xosetup/report') ||
      // A pool's own machine asking to join: it has no credential yet, and
      // the request admits nothing until its owner approves it from their
      // phone (CoordinatorCore#holderJoin).
      (request.method === 'POST' && url.pathname === '/api/holder/join')
    ) {
      return callFleet(env, request, fleet);
    }

    const presented = credentialFrom(request.headers.get('authorization'), url);

    // Signing in cannot require being signed in. The Durable Object verifies
    // the identity token itself, so this route is reachable without a fleet
    // credential and refuses on its own terms.
    //
    // Bounded here rather than there, so a flood never reaches the object that
    // holds the fleet. It is the one unauthenticated route that does real work
    // for an anonymous caller — a key-set fetch, a signature verification, and
    // on success a stored client record.
    if (url.pathname === '/api/session' && request.method === 'POST') {
      const refused = await overLimit(request, env, fleet.fleet);
      if (refused) return refused;
      return callFleet(env, request, fleet);
    }

    // A CREDENTIAL ISSUED TO SOMEBODY, or nothing. A device's credential and
    // an MCP client's are the same kind (fwk_), checked in the Durable Object,
    // which is the only thing holding the client registry. Anything else in
    // Authorization, the retired admin token's value included, is refused
    // here, before the request reaches anything holding state.
    //
    // An empty or absent header is refused by the same test: there is no
    // string left to compare one against, so the empty-against-empty
    // comparison that once admitted a bare request as admin cannot be written.
    if (!isClientCredential(presented)) {
      return json({ ok: false, error: { code: 'unauthorised' } }, 401);
    }

    // One object, one fleet. A fleet is tens of hosts; sharding one would buy
    // headroom nobody needs at the cost of a consistency problem. Several
    // fleets are several objects, never one object sharded by fleet.
    return callFleet(env, request, fleet);
  },
};

// WRAPPED LAST, so everything above is inside the reporting boundary.
//
// `withSentry` takes a function of env rather than a literal because a Worker
// has no environment at module scope — the DSN arrives with the request. No DSN
// configured means no reporting and no code path of its own: a fresh clone, a
// contributor's `wrangler dev` and a self-hosted fleet all run this unchanged
// and post nothing anywhere.
//
// What it may send is decided in ./sentry.js, and the short version is: not the
// URL's query, not a header, not a body. This coordinator carries a credential
// on nearly every request.
/**
 * The handler, wrapped so a throw is never an HTML error page.
 *
 * A beta tester got `Unexpected token 'e', "error code: 1101" is not valid
 * JSON` from an MCP tool call. 1101 is Cloudflare's "the Worker threw a
 * JavaScript exception", and what reaches the caller in that case is
 * Cloudflare's error PAGE — so every client parsing JSON gets a parse error
 * naming a token, and has to work backwards from a five-character code to
 * "something crashed upstream".
 *
 * THIS DOES NOT FIX THE THROW. The throw is still unexplained: the Node
 * coordinator answers the same call cleanly and it has not been reproduced
 * (#313). What it fixes is the shape of the failure — a caller gets JSON with
 * a reason, and Sentry gets the exception with a stack, which is the pair that
 * makes the next occurrence diagnosable instead of archaeological.
 *
 * REPORTED EXPLICITLY, because catching it means `withSentry` no longer will.
 * Handling an error and reporting one are different jobs, and a catch that
 * quietly does the first at the cost of the second turns a crash into a
 * mystery — which is the failure this whole issue is about.
 */
const guarded = {
  /**
   * @param {Request} request
   * @param {any} env
   * @param {any} ctx
   */
  async fetch(request, env, ctx) {
    // NO NAME FROM BEFORE THE RENAME IS READ HERE, and none must be. This
    // line used to copy AGENT_FLEET_X onto a missing or empty FLEETWRIGHT_X,
    // for a deployment whose secrets had not been re-put. But Cloudflare never
    // deletes a secret on its own, so every coordinator that had been
    // migrated still held the old copies, and the old one answered whenever
    // the new one was absent: deleting or blanking the admin token, while
    // there was one, brought back the token it had replaced, and
    // blanking FLEETWRIGHT_AUTH_ALLOW brought back the old allowlist. A
    // credential has to depend on one name, or removing it is not removing
    // it. The [vars] are rewritten from the committed config on every deploy,
    // so the only settings an old name could still supply are secrets, which
    // is exactly the class that must not be aliased. Hosts still read old
    // names (src/fleet/legacy-names.js); a Worker does not.
    try {
      // THE OPERATOR'S HOST FIRST, in tenant mode: it is no fleet, and its
      // routes read the directory and nothing else (ops.js).
      const mode = tenantMode(env);
      if (mode && !mode.refusal && isOpsHost(request, mode)) return await answerOps(request, env);
      // APPLE'S ONE NOTIFICATION ADDRESS, on the auth host, for every fleet
      // (apple-notify.js): no fleet's own, so before any is looked up, and
      // FIRST on the auth host, before its forwarding and its 404s
      // (auth-host.js). The coordinator serves the auth host itself, through
      // its wildcard. If the relay is ever turned on, its auth.<domain>/*
      // route takes the host, and /apple/* then needs a more specific
      // coordinator route.
      if (mode && !mode.refusal && isAppleAuthHost(request, env, mode)) return await answerAppleNotification(request, env);
      // AND THE AUTH HOST, which is no fleet either: every provider's one
      // callback address and Google's one origin, forwarded to the fleet the
      // state names (auth-host.js). Answered by the relay's Worker instead
      // when that is deployed, on its more specific route.
      if (mode && !mode.refusal && isAuthHost(request, mode)) return await answerAuth(request, env);
      // WHICH FLEET, decided here and nowhere below, before any route runs,
      // so no route can answer for a fleet it was not asked about or build a
      // rate-limit key without one (limit-key.js). One fleet in single mode;
      // the directory's row for the Host in tenant mode, or the answer for an
      // address that names none.
      if (relayPageInTenantMode(request, env)) return NOT_A_RELAY_SENDER();
      const fleet = await resolveTenant(request, env);
      if (fleet instanceof Response) return fleet;
      tagFleet(Sentry.setTag, fleet.slug);
      if (fleet.moved) return await answerMoved(request, env, /** @type {any} */ (fleet));
      return neverCached(new URL(request.url).pathname, await handler.fetch(request, env, fleet));
    } catch (e) {
      const message = String(/** @type {any} */ (e)?.message || e);
      console.error(`worker: unhandled on ${new URL(request.url).pathname}: ${message}`);
      // The stack, to the one place that keeps stacks. Without this the catch
      // below would make every future 1101 invisible rather than merely
      // confusing.
      try {
        Sentry.captureException(e);
      } catch {
        // Reporting must never be the thing that fails the request.
      }
      return json(
        {
          ok: false,
          error: { code: 'internal' },
          text:
            'This coordinator threw while handling your request. That is a fault here rather than anything ' +
            'about what you sent, and it has been reported — retrying the same call will most likely do it again.',
        },
        500,
      );
    }
  },
};

export default Sentry.withSentry(sentryOptions, guarded);


/** @param {unknown} body @param {number} [status] */
function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    // `extra` is for the headers a status code is meaningless without —
    // Retry-After on a 503 is the difference between "come back in two seconds"
    // and "something is broken, stop trying".
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

// Accurate rather than boilerplate. Every claim here is one the code makes
// true, which is the only kind worth publishing: the app talks to a
// coordinator the operator runs, and this project runs no service that
// collects anything.
// The API contract, inlined at build time so the Worker ships no files.
// openapi.json in the repository root is the source; test/openapi.test.js
// executes it against BOTH coordinators, which is the reason it exists.
const OPENAPI = JSON.stringify({
  "openapi": "3.1.0",
  "info": {
    "title": "Fleetwright coordinator",
    "version": "1.0.0",
    "summary": "Long-running Claude Code sessions on machines you own, driven from a phone.",
    "description": "There are TWO implementations of this API \u2014 a Cloudflare Worker with a Durable Object, and a Node process \u2014 and they are required to behave identically. This document is the contract between them, and `test/openapi.test.js` walks it and asserts both.\n\nThat is the reason it exists. It is not primarily documentation: five separate parity bugs reached this branch before it was written, the last of which (`GET /api/events` existing on one coordinator and not the other) was found in about ten seconds by listing both route tables side by side.\n\nCONVENTIONS THAT ARE NOT OBVIOUS:\n\n- Every response carries `ok`. A 200 with `ok: false` is normal and means the fleet answered and the answer was no.\n- Errors carry `error.code` for a machine and `text` for a person. The text is written to be shown as-is; several of them are the only guidance an operator gets.\n- A credential may arrive as `Authorization: Bearer <token>` OR as `?token=<token>`. The query form is deliberate: a Shortcut calls this through \"Get Contents of URL\" and cannot set headers. Both are read by one function so the two forms can never diverge \u2014 they did once, and `?token=fwk_` was full access.",
    "license": {
      "name": "See repository"
    }
  },
  "servers": [
    {
      "url": "https://fleet.thetech.network",
      "description": "the Cloudflare Worker"
    },
    {
      "url": "http://127.0.0.1:8791",
      "description": "a Node coordinator on a box"
    }
  ],
  "tags": [
    {
      "name": "public",
      "description": "Reachable with no credential, deliberately. Each one is here for a stated reason."
    },
    {
      "name": "identity",
      "description": "Becoming allowed in: signing in, enrolling a machine."
    },
    {
      "name": "fleet",
      "description": "What exists and what it is doing."
    },
    {
      "name": "intents",
      "description": "Doing something to a session."
    },
    {
      "name": "devices",
      "description": "Push registration."
    }
  ],
  "components": {
    "securitySchemes": {
      "bearer": {
        "type": "http",
        "scheme": "bearer",
        "description": "A per-device credential (`fwk_<id>_<secret>`), issued by POST /api/session to a person who signed in, or by the MCP sign-in to an MCP client. It is the only credential the coordinator accepts: there is no shared admin token, and anything else in Authorization is refused."
      },
      "queryToken": {
        "type": "apiKey",
        "in": "query",
        "name": "token",
        "description": "The same credential, for callers that cannot set a header. Shortcuts, mostly."
      }
    },
    "schemas": {
      "Reply": {
        "type": "object",
        "required": [
          "ok"
        ],
        "properties": {
          "ok": {
            "type": "boolean"
          },
          "text": {
            "type": [
              "string",
              "null"
            ],
            "description": "For a person. Shown as-is."
          },
          "error": {
            "type": "object",
            "properties": {
              "code": {
                "type": "string"
              }
            },
            "required": [
              "code"
            ]
          }
        }
      },
      "Session": {
        "type": "object",
        "required": [
          "name",
          "status"
        ],
        "properties": {
          "name": {
            "type": "string",
            "description": "Generated and stable, e.g. cc-brave-otter. The identity everything keys on."
          },
          "title": {
            "type": [
              "string",
              "null"
            ],
            "description": "What the work is. For people."
          },
          "status": {
            "type": "string",
            "enum": [
              "running",
              "stopped",
              "error"
            ]
          },
          "tree": {
            "type": [
              "string",
              "null"
            ],
            "description": "Protocol 26: the tree this session is in, when its person let a session start sessions of its own (docs/session-trees.md): the id the phone made for it. `null` for a session in none, and from a machine older than 26, which has no trees. Only from a machine that speaks 26."
          },
          "treeDepth": {
            "type": [
              "integer",
              "null"
            ],
            "minimum": 1,
            "maximum": 3,
            "description": "Protocol 26: how far below its person's own session this one is, for a session started by a session; `null` for the person's own, and for a session in no tree."
          },
          "treeParent": {
            "type": [
              "string",
              "null"
            ],
            "description": "Protocol 26: the session that started this one, as `<machine>/<name>`; `null` for a session no session started."
          },
          "egress": {
            "type": [
              "string",
              "null"
            ],
            "enum": [
              "allowlist",
              "observe",
              "open",
              "none",
              null
            ],
            "description": "What this session started with on the internet, in the words of its machine's `egress`, and kept until it restarts: a session started before its machine was limited, or opened, says so here while the machine says what new ones get. `null` is Unknown: a machine too old to say, or a word this coordinator does not know."
          },
          "hostId": {
            "type": [
              "string",
              "null"
            ],
            "description": "Which box. Attached by the coordinator on fan-out, because two hosts can hold the same name."
          },
          "rcUrl": {
            "type": [
              "string",
              "null"
            ],
            "description": "Remote Control, if this session has published one."
          },
          "uuid": {
            "type": [
              "string",
              "null"
            ],
            "description": "The conversation. Present means resumable."
          },
          "startedAt": {
            "type": [
              "number",
              "null"
            ],
            "description": "When this run of it started, epoch ms on the host's clock. A timestamp rather than a duration, because a duration is stale the moment it is serialised and the client doing the arithmetic is the only place it stays right."
          },
          "prompt": {
            "oneOf": [
              {
                "$ref": "#/components/schemas/Prompt"
              },
              {
                "type": "null"
              }
            ],
            "description": "What it is asking, when the host recognised the question on its pane. Null when it is asking nothing, and also when it is waiting on something the host cannot read: `awaitingSince` says whether a person is needed, this says what for."
          },
          "awaitingSince": {
            "type": [
              "number",
              "null"
            ],
            "description": "Since when it has been blocked on a person, epoch ms on the host's clock, or null when it is not. The earlier of the session's own hook saying a dialog went up and the host's watcher first seeing one on the pane, so it is a lower bound on how long it has waited: the watcher looks every twenty seconds, and one that restarted begins counting again."
          },
          "phases": {
            "type": [
              "object",
              "null"
            ],
            "description": "How this run of the session has spent its time, from its own lifecycle hooks. Null is CANNOT TELL (not running, a session image older than the hooks, nothing reported yet in this run) and never zero. The totals are CLOSED time, up to `currentSince`; the client adds the open stretch from its own clock.",
            "required": [
              "since",
              "current",
              "currentSince",
              "workingMs",
              "awaitingMs",
              "readyMs"
            ],
            "properties": {
              "since": {
                "type": "number",
                "description": "When the host started counting: the first hook of this run. Nothing before it is in any total."
              },
              "current": {
                "type": "string",
                "enum": [
                  "working",
                  "awaiting",
                  "ready",
                  "ended"
                ]
              },
              "currentSince": {
                "type": "number",
                "description": "When it entered `current`."
              },
              "workingMs": {
                "type": "integer",
                "minimum": 0
              },
              "awaitingMs": {
                "type": "integer",
                "minimum": 0,
                "description": "Blocked on a person: a dialog that needs an answer."
              },
              "readyMs": {
                "type": "integer",
                "minimum": 0,
                "description": "At its own prompt, waiting for the next instruction."
              }
            }
          },
          "spent": {
            "type": [
              "object",
              "null"
            ],
            "description": "What the conversation has cost, as Claude Code counted it in the `cost-state` line it writes into its own transcript. Never estimated by the fleet: there is no price table here. Null is CANNOT TELL (no such line yet, a CLI that does not write one, a transcript the host cannot read).",
            "required": [
              "usd",
              "complete",
              "asOf"
            ],
            "properties": {
              "usd": {
                "type": [
                  "number",
                  "null"
                ],
                "description": "Claude Code's own figure, at API prices. On a Pro or Max sign-in that is not what anybody is billed."
              },
              "complete": {
                "type": "boolean",
                "description": "False unless Claude Code said every model it used had a known price; when false, `usd` is a floor."
              },
              "inputTokens": {
                "type": [
                  "integer",
                  "null"
                ]
              },
              "outputTokens": {
                "type": [
                  "integer",
                  "null"
                ]
              },
              "cacheReadTokens": {
                "type": [
                  "integer",
                  "null"
                ]
              },
              "cacheWriteTokens": {
                "type": [
                  "integer",
                  "null"
                ]
              },
              "asOf": {
                "type": [
                  "number",
                  "null"
                ],
                "description": "When Claude Code wrote the figure, epoch ms. It writes one when a turn ends with nothing queued behind it, so a session in the middle of a turn is reported as of its last pause."
              }
            }
          },
          "queuedMessages": {
            "type": [
              "integer",
              "null"
            ],
            "minimum": 0,
            "maximum": 8,
            "description": "Protocol 34: how many messages sent to this session (`send`) are waiting to be typed, because it is working or asking a person something. Absent from a machine older than 34, which cannot be sent one, and null when the machine could not say; neither is zero."
          },
          "maySend": {
            "type": "boolean",
            "description": "On `GET /api/hosts` (protocol 34): whether the person asking may send this session a message (`send`). The coordinator's own word, never the machine's: true when the session's machine speaks 34 and the session is theirs, or runs as a member they started it as or may act for. False for an admin looking at somebody else's session, and for a machine older than 34. Absent from a coordinator older than 34. An app draws its message field from this and nothing else; the machine still checks whose the session is against its own record."
          },
          "interruptible": {
            "type": "boolean",
            "description": "Protocol 34, as the session's machine says it: whether a message sent with `interrupt` would stop what the session is doing. True for a Claude Code session; for a session on another engine, true only once its engine runner listens for it, which one in a session image from before messages does not. Absent when the machine did not say, which is cannot tell: an app offers no interrupt then."
          },
          "checkpointBranch": {
            "type": "string",
            "description": "Protocol 35 (docs/checkpoints.md): the branch this session's git checkout is committed and pushed to on an interval, when its start named one (`start.checkpointBranch`). Fixed at start. Absent from a session started without one, and from a machine older than 35; with it absent none of the `checkpoint` fields below is present, and an app draws nothing."
          },
          "checkpointEvery": {
            "type": "integer",
            "minimum": 5,
            "maximum": 240,
            "description": "Protocol 35: minutes between this session's checkpoints."
          },
          "checkpointPublic": {
            "type": "boolean",
            "description": "Protocol 35: whether the start was signed to let checkpoints go to a public repository (`start.checkpointPublic`). False, a public repository is refused when the push would be made (`checkpointWhy: public`)."
          },
          "checkpointRepo": {
            "type": [
              "string",
              "null"
            ],
            "description": "Protocol 35: the one repository this session's checkpoints go to, as `owner/repo` on github.com. Pinned by the first pass that found a checkout, from its `origin`, and never changed after. `null` until then: nothing is known yet, which is not the same as nowhere."
          },
          "checkpointAt": {
            "type": [
              "integer",
              "null"
            ],
            "description": "Protocol 35: when the machine last tried a checkpoint, epoch ms. `null` when it has not yet."
          },
          "checkpointOk": {
            "type": [
              "boolean",
              "null"
            ],
            "description": "Protocol 35: what the last try came to. `true`: pushed, or nothing had changed. `false`: not pushed, and `checkpointWhy` and `checkpointText` say why. `null`: nothing to say yet, because no try has been made or the session has not cloned a repository (`checkpointWhy: no-checkout`). Null is never false: an app draws it as waiting, not as a failure."
          },
          "checkpointPushedAt": {
            "type": [
              "integer",
              "null"
            ],
            "description": "Protocol 35: when a checkpoint last landed on GitHub, epoch ms. Kept across later tries that failed, so an app can say when work was last saved. `null` when none has."
          },
          "checkpointCommit": {
            "type": [
              "string",
              "null"
            ],
            "description": "Protocol 35: the branch's tip after that push, a full commit id. `null` when none has landed."
          },
          "checkpointWhy": {
            "type": [
              "string",
              "null"
            ],
            "enum": [
              "no-checkout",
              "several-checkouts",
              "no-origin",
              "not-github",
              "no-credential",
              "read-only",
              "public",
              "default-branch",
              "default-unknown",
              "empty-repository",
              "same-branch",
              "other-history",
              "origin-changed",
              "too-big",
              "too-slow",
              "rejected",
              "unreachable",
              "could-not-read",
              null
            ],
            "description": "Protocol 35: why the last try pushed nothing, one of a fixed list, or `null` when it pushed or nothing had changed. `no-checkout` is waiting and not a failure. Anything a machine says that is not on the list is held as `null`."
          },
          "checkpointText": {
            "type": [
              "string",
              "null"
            ],
            "maxLength": 600,
            "description": "Protocol 35: the machine's own sentence about the last try, one line: what was pushed and what was left out of it, or why nothing was. Shown on the session's own page, to whoever may see the session; never put in a notification, whose words are the coordinator's."
          }
        }
      },
      "Host": {
        "type": "object",
        "required": [
          "hostId",
          "connected",
          "state"
        ],
        "properties": {
          "hostId": {
            "type": "string"
          },
          "connected": {
            "type": "boolean"
          },
          "connectedAt": {
            "type": [
              "number",
              "null"
            ]
          },
          "state": {
            "type": "string",
            "enum": [
              "healthy",
              "degraded",
              "unknown",
              "offline"
            ],
            "description": "Four values, not three. `offline` is what a host becomes when its socket drops \u2014 a fact we know, distinct from `unknown`, which is what we say when we have not heard recently enough to be sure. A client that collapses them reports a box we KNOW is gone as a box we cannot see, which is the more alarming of the two and the less accurate."
          },
          "reason": {
            "type": [
              "string",
              "null"
            ],
            "description": "Why it is not healthy, as a sentence. The registry works hard to make \"we don't know\" unrepresentable."
          },
          "reasonCode": {
            "type": "string",
            "enum": [
              "ok",
              "no_login",
              "runner_no_login",
              "pool_no_login",
              "login_expired",
              "hub_unreachable",
              "protocol_behind",
              "protocol_ahead",
              "fetching_login",
              "never_reported",
              "silent",
              "dropped",
              "connecting"
            ],
            "description": "The same reason as one word, set beside every `reason`, for a row with room for one to three words; the sentence is for the page and the terminal. Additive: a coordinator from before it leaves it out, and a client sent a word it does not know shows the sentence."
          },
          "health": {
            "type": [
              "object",
              "null"
            ],
            "additionalProperties": true,
            "properties": {
              "engines": {
                "type": [
                  "array",
                  "null"
                ],
                "items": {
                  "type": "string"
                },
                "description": "The engines this machine runs now, `claude-code` first: what its image can run, less what it turned off, and only with sessions in a container. Absent from a machine older than protocol 21, which runs Claude Code alone. From protocol 25 `null` is cannot tell, never none. A name this coordinator does not know is left out."
              },
              "enginesImage": {
                "type": [
                  "array",
                  "null"
                ],
                "items": {
                  "type": "string"
                },
                "description": "Protocol 25: the engines the machine's session image can run, besides Claude Code, which every image runs: none for `minimal` and `browser`, `codex` and `opencode` for `engines` and `browser-engines`. `null` for a custom image, whose engines are its operator's word. Absent from an older machine: cannot tell."
              },
              "enginesOff": {
                "type": "array",
                "items": {
                  "type": "string",
                  "enum": [
                    "codex",
                    "opencode"
                  ]
                },
                "description": "Protocol 25: the engines this machine's own settings turn off, which no session there runs whatever its image carries. Empty when none is. Set by its admins with `boxengines`. Absent from an older machine."
              },
              "apiProviders": {
                "type": [
                  "array",
                  "null"
                ],
                "items": {
                  "type": "string",
                  "enum": [
                    "openrouter",
                    "ai-gateway"
                  ]
                },
                "description": "The API providers an engine on this machine may bill a key to (docs/api-engines.md). From protocol 25 every provider when OpenCode runs here, less what its settings turn off."
              },
              "apiProvidersOff": {
                "type": "array",
                "items": {
                  "type": "string",
                  "enum": [
                    "openrouter",
                    "ai-gateway"
                  ]
                },
                "description": "Protocol 25: the API providers this machine's own settings turn off. Empty when none is. Set by its admins with `boxengines`. Absent from an older machine."
              },
              "startsSessions": {
                "type": [
                  "boolean",
                  "null"
                ],
                "description": "Protocol 26: whether a session on this machine may start sessions of its own, which it may only when the machine runs sessions in a container with their hook sockets (docs/session-trees.md). `null` from a machine older than 26 or one that has not said: cannot tell, and no session is offered leave to start others there."
              },
              "checkpoints": {
                "type": "boolean",
                "description": "Protocol 35 (docs/checkpoints.md): whether this machine can commit and push a session's checkout on an interval (`start.checkpointBranch`). Absent from a machine older than 35 and from one that has not said, which is cannot tell: a start with a checkpoint is refused there by name (`no_checkpoints`, or `host_outdated`), never sent with the setting dropped, and an app offers the option only where this is true."
              },
              "checkpointsWhy": {
                "type": "string",
                "enum": [
                  "no-git",
                  "windows"
                ],
                "description": "Protocol 35: why `checkpoints` is false. `windows`: a Windows runner is given no repository tokens. `no-git`: git is not installed on a machine that runs sessions without a container. Absent otherwise."
              },
              "spawnEngines": {
                "type": [
                  "string",
                  "null"
                ],
                "description": "Protocol 26: what this machine's admins set for sessions started by sessions that land on it, as an engines line like a member's (`claude-code,codex=<model>`), which wins there over the fleet's setting (`GET /api/spawning`). An empty string is not set here, so the fleet's applies. `null` is cannot tell: a machine older than 26, or one that cannot read its own setting, and a session started by a session is never placed on one. Set by its admins with `boxengines`."
              },
              "egress": {
                "type": [
                  "string",
                  "null"
                ],
                "enum": [
                  "allowlist",
                  "observe",
                  "open",
                  "none",
                  null
                ],
                "description": "What this machine's sessions start with on the internet: `allowlist`, each reaches only the sites allowed for it, through its person's proxy; `observe`, through that proxy with nothing refused yet; `open`, any site; `none`, no container, so nothing on the machine limits a session (the sandbox off, or macOS). `null` is Unknown, never open: a machine too old to say, which the phones ask to be updated. A word this coordinator does not know is null (docs/egress.md)."
              },
              "egressSource": {
                "type": [
                  "string",
                  "null"
                ],
                "enum": [
                  "env",
                  "admins",
                  "default",
                  null
                ],
                "description": "Where `egress` came from: the machine's own configuration (`FLEETWRIGHT_SANDBOX_EGRESS`), its admins' setting, or the release's default. `null` where the machine has not said."
              },
              "egressWhy": {
                "type": [
                  "string",
                  "null"
                ],
                "enum": [
                  "docker",
                  "args",
                  "machines",
                  null
                ],
                "description": "Beside an `open` nobody chose, why: `docker`, the machine runs its containers with docker and the limit needs podman; `args`, its `FLEETWRIGHT_SANDBOX_ARGS` give sessions network access of their own and its operator allowed that; `machines`, reserved. `null` beside anything else, and where the machine has not said."
              },
              "egressSeen": {
                "type": [
                  "object",
                  "null"
                ],
                "description": "Protocol 30: the sites this machine's sessions asked its proxy for, under `allowlist` or `observe`. A person is shown their own entry, and only from a machine that may act for them; whoever administers the machine is shown every entry with `who`; anybody else is shown no entry. Never in the operator's view, never stored, never in an event. `null` is cannot tell, never nothing reached: a machine older than 30, or one that could not say.",
                "properties": {
                  "recording": {
                    "type": [
                      "boolean",
                      "null"
                    ],
                    "description": "Whether this machine's proxies record what they are asked for. `false` from a machine that could not build the proxy that records."
                  },
                  "readAt": {
                    "type": [
                      "number",
                      "null"
                    ],
                    "description": "When the machine last read its proxies, epoch ms."
                  },
                  "people": {
                    "type": "array",
                    "maxItems": 64,
                    "items": {
                      "type": "object",
                      "required": [
                        "owner",
                        "sites"
                      ],
                      "properties": {
                        "owner": {
                          "type": "string",
                          "pattern": "^(person\\.[0-9a-f]{16}|box)$",
                          "description": "Whose sessions: `person.` and the first sixteen hex digits of the SHA-256 of their address, as the machine names what it keeps for them, or `box` for sessions started on the machine itself. Never the address."
                        },
                        "who": {
                          "type": [
                            "string",
                            "null"
                          ],
                          "description": "Added by the coordinator, for whoever administers the machine: the address this fleet has for `owner`, or null."
                        },
                        "you": {
                          "type": "boolean",
                          "description": "Added by the coordinator: whether this entry is the asker's own."
                        },
                        "since": {
                          "type": [
                            "number",
                            "null"
                          ],
                          "description": "Since when the machine has kept this person's record, epoch ms."
                        },
                        "overflow": {
                          "type": [
                            "integer",
                            "null"
                          ],
                          "description": "Sites reached and not kept, because the record keeps 512 a person."
                        },
                        "more": {
                          "type": [
                            "integer",
                            "null"
                          ],
                          "description": "Sites kept on the machine and not in this report."
                        },
                        "sites": {
                          "type": "array",
                          "items": {
                            "type": "object",
                            "required": [
                              "host",
                              "port",
                              "kind"
                            ],
                            "properties": {
                              "host": {
                                "type": "string",
                                "description": "The site: a lower-case hostname, or an address when a session asked for one by address. Never a URL: the proxy keeps the name and port and nothing of the path."
                              },
                              "port": {
                                "type": "integer",
                                "minimum": 1,
                                "maximum": 65535
                              },
                              "kind": {
                                "type": "string",
                                "enum": [
                                  "connect",
                                  "http"
                                ],
                                "description": "A tunnel (`CONNECT`), or one plain HTTP request."
                              },
                              "first": {
                                "type": [
                                  "number",
                                  "null"
                                ],
                                "description": "When it was first asked for in this record, epoch ms."
                              },
                              "last": {
                                "type": [
                                  "number",
                                  "null"
                                ],
                                "description": "When it was last asked for, epoch ms."
                              },
                              "n": {
                                "type": [
                                  "integer",
                                  "null"
                                ],
                                "description": "How many times it was let through."
                              },
                              "refused": {
                                "type": [
                                  "integer",
                                  "null"
                                ],
                                "description": "How many times it was refused."
                              },
                              "lastRefused": {
                                "type": [
                                  "number",
                                  "null"
                                ],
                                "description": "When it was last refused, epoch ms; null if never."
                              },
                              "why": {
                                "type": [
                                  "string",
                                  "null"
                                ],
                                "enum": [
                                  "unlisted",
                                  "port",
                                  "ip-literal",
                                  "loopback",
                                  "link-local",
                                  "unspecified",
                                  "multicast",
                                  "podman",
                                  "egress-subnet",
                                  "removed",
                                  "lan",
                                  null
                                ],
                                "description": "Why it was last refused, in the proxy's words; `removed` for a tunnel closed because its site came off the list; `lan` (protocol 33) for a name that led to the machine's own network, which its sessions may not reach unless its admin turns that on, and a tunnel to one closed when it is turned off. Null for none, or a word this fleet does not word."
                              },
                              "would": {
                                "type": [
                                  "string",
                                  "null"
                                ],
                                "enum": [
                                  "unlisted",
                                  "port",
                                  "ip-literal",
                                  null
                                ],
                                "description": "Under `observe`, why a list as it is now would refuse it; null where it would let it through."
                              },
                              "allowedBy": {
                                "type": [
                                  "string",
                                  "null"
                                ],
                                "enum": [
                                  "required",
                                  "default",
                                  "env",
                                  "engine",
                                  "machine",
                                  "me",
                                  null
                                ],
                                "description": "Why the lists as they are now let it through: Claude's own sites, the working set, the machine's configuration, or the person's engines (`machine` and `me` are reserved). Null where they do not."
                              },
                              "sessions": {
                                "type": "array",
                                "maxItems": 4,
                                "items": {
                                  "type": "string"
                                },
                                "description": "Some of the sessions that asked for it, at most four."
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              },
              "egressLan": {
                "type": [
                  "boolean",
                  "null"
                ],
                "description": "Protocol 33: whether this machine's sessions may reach the machine's own network through their proxy (\"Sessions may reach this network\", `egresslan`): its private ranges, carrier-grade NAT and Tailscale addresses, and IPv6 unique local addresses. `false` is how a machine starts: a name that leads there is refused, as `lan`. Only whoever administers the machine may change it, signed on their phone. `null` is cannot tell, never refused: a machine that could not read its record, or one still running a proxy from before this rule. Absent from a machine older than 33, which never refused that network and cannot be asked to."
              },
              "egressAllowed": {
                "type": [
                  "object",
                  "null"
                ],
                "description": "Protocol 31: the sites allowed from a phone on this machine (`egressallow`), for everybody's sessions (`machine`) and for each person's own (`people`), over HTTPS and plain HTTP. Whoever administers the machine is shown every entry with `who`; a person the machine may act for is shown the machine's list and their own entry; anybody else `machine: null` and no entry. Never in the operator's view, never stored, never in an event. `null` is cannot tell, never nothing allowed: a machine older than 31, or one that could not read its record, which is also a machine that cannot be asked to allow a site.",
                "properties": {
                  "machine": {
                    "type": [
                      "object",
                      "null"
                    ],
                    "description": "Allowed for every person's sessions on the machine. `null`: not shown to this person, or cannot tell.",
                    "properties": {
                      "https": {
                        "type": "array",
                        "maxItems": 64,
                        "items": {
                          "type": "string",
                          "description": "A lower-case hostname, matched whole: never an address."
                        },
                        "description": "Over HTTPS: a tunnel to port 443."
                      },
                      "http": {
                        "type": "array",
                        "maxItems": 64,
                        "items": {
                          "type": "string",
                          "description": "A lower-case hostname, matched whole: never an address."
                        },
                        "description": "Over plain HTTP, to port 80."
                      }
                    }
                  },
                  "people": {
                    "type": "array",
                    "maxItems": 64,
                    "items": {
                      "type": "object",
                      "required": [
                        "owner",
                        "https",
                        "http"
                      ],
                      "properties": {
                        "owner": {
                          "type": "string",
                          "pattern": "^(person\\.[0-9a-f]{16}|box)$",
                          "description": "Whose sessions, as in `egressSeen`. Never the address."
                        },
                        "who": {
                          "type": [
                            "string",
                            "null"
                          ],
                          "description": "Added by the coordinator, for whoever administers the machine: the address this fleet has for `owner`, or null."
                        },
                        "you": {
                          "type": "boolean",
                          "description": "Added by the coordinator: whether this entry is the asker's own."
                        },
                        "https": {
                          "type": "array",
                          "maxItems": 32,
                          "items": {
                            "type": "string"
                          },
                          "description": "Allowed for their sessions over HTTPS."
                        },
                        "http": {
                          "type": "array",
                          "maxItems": 32,
                          "items": {
                            "type": "string"
                          },
                          "description": "Allowed for their sessions over plain HTTP."
                        },
                        "more": {
                          "type": "integer",
                          "minimum": 0,
                          "description": "Allowed for them and not in this report, which is kept under 64 KiB."
                        }
                      }
                    }
                  }
                }
              },
              "engineSignins": {
                "type": "array",
                "description": "Which members are signed in to which engine on this machine, as it was told by `enginesignin` (protocol 22). Shown only for members the asker may act for (ones they manage or may start a session as, their own included; every one for an admin), and only from a machine that may act for the asker. From protocol 25 also the asker's own sign-ins, made with no member named: an entry with `owner` instead of `member`, shown to that one person alone, the admin included, and only from a machine that may act for them, so every such entry a person is shown is their own. ABSENT IS CANNOT TELL, never nobody: a machine older than protocol 22, or one that could not read its own record. An empty list is an answer. A sign-in pasted into the vault is not here: no machine was told it works.",
                "items": {
                  "type": "object",
                  "required": [
                    "engine",
                    "since"
                  ],
                  "properties": {
                    "member": {
                      "type": "string",
                      "description": "The member's id. Absent from a person's own entry."
                    },
                    "owner": {
                      "type": "string",
                      "pattern": "^person\\.[0-9a-f]{16}$",
                      "description": "Protocol 25, a person's own entry: `person.` and the first sixteen hex digits of the SHA-256 of their address, lower case, as the machine names what it keeps for them. Never the address. Absent from a member's entry."
                    },
                    "engine": {
                      "type": "string",
                      "enum": [
                        "codex",
                        "opencode"
                      ]
                    },
                    "since": {
                      "type": "number",
                      "description": "Since when it is signed in there, epoch ms."
                    }
                  },
                  "additionalProperties": false
                }
              },
              "platform": {
                "type": "object",
                "description": "What the machine under the box is and what it can do from the fleet, as the box said it. ABSENT IS CANNOT TELL, never available: a box older than this report sends none, and the coordinator fills nothing in. A field the box sent that is not one of these words is left out, and a block with none left is left out whole. On macOS a box says sandbox, systemUpgrades and reboot are unavailable, and a reboot or upgrade asked of a box that says so is refused with `platform_unavailable`.",
                "properties": {
                  "os": {
                    "type": "string",
                    "enum": [
                      "linux",
                      "darwin"
                    ]
                  },
                  "service": {
                    "type": "string",
                    "enum": [
                      "systemd",
                      "launchd",
                      "none"
                    ],
                    "description": "What keeps the box's services running."
                  },
                  "selfRestart": {
                    "type": "boolean",
                    "description": "The hub restarts itself to apply an update."
                  },
                  "autoRevert": {
                    "type": "boolean",
                    "description": "The update watchdog is installed and puts back a release that does not start. True only when it is."
                  },
                  "sandbox": {
                    "type": "string",
                    "enum": [
                      "available",
                      "unavailable"
                    ]
                  },
                  "systemUpgrades": {
                    "type": "string",
                    "enum": [
                      "available",
                      "unavailable"
                    ]
                  },
                  "reboot": {
                    "type": "string",
                    "enum": [
                      "available",
                      "unavailable"
                    ]
                  },
                  "kvm": {
                    "type": "string",
                    "enum": [
                      "available",
                      "unavailable"
                    ],
                    "description": "Protocol 32: whether the machine can run microVMs, as the box measured from inside: its hub opened /dev/kvm as its own user and KVM made a virtual machine. Absent is cannot tell."
                  },
                  "kvmWhy": {
                    "type": "string",
                    "enum": [
                      "platform",
                      "no_cpu",
                      "no_module",
                      "no_access",
                      "no_vm"
                    ],
                    "description": "Beside `kvm: unavailable`, why: `platform` (a Mac), `no_cpu` (the processor shows no virtualization, which is what a hypervisor that does not pass it through looks like), `no_module` (no /dev/kvm), `no_access` (the service user cannot open it), `no_vm` (KVM refused to make a virtual machine)."
                  }
                },
                "additionalProperties": false
              }
            }
          },
          "healthAt": {
            "type": [
              "number",
              "null"
            ]
          }
        }
      },
      "EnrolledHost": {
        "type": "object",
        "required": [
          "hostId",
          "fingerprint"
        ],
        "properties": {
          "hostId": {
            "type": "string"
          },
          "fingerprint": {
            "type": "string",
            "description": "16 hex characters of SHA-256 over the public key. Compare against what the box prints."
          },
          "enrolledBy": {
            "type": [
              "string",
              "null"
            ]
          },
          "enrolledAt": {
            "type": [
              "number",
              "null"
            ]
          },
          "lastSeenAt": {
            "type": [
              "number",
              "null"
            ]
          },
          "revokedAt": {
            "type": [
              "number",
              "null"
            ]
          },
          "protocol": {
            "type": [
              "integer",
              "null"
            ],
            "description": "The protocol the machine last said it speaks, or null when it has not reported since the coordinator started: cannot tell, not none. The browser's signing page signs for the fleet (protocol 27) only for a machine at 27 or above."
          }
        }
      },
      "Event": {
        "type": "object",
        "required": [
          "event",
          "at"
        ],
        "properties": {
          "hostId": {
            "type": [
              "string",
              "null"
            ]
          },
          "event": {
            "type": "string",
            "description": "session.awaiting-input, session.ended, session.error, session.rc-online, host.enrolled, host.refused, host.revoked, enrol.minted, intent, session.message-queued, session.message-delivered, session.message-dropped (protocol 34: a message sent to a session waits, was typed, or was never typed; the sentence is the fleet's own and names who sent it and how many bytes, never the words), session.checkpoint-failed (protocol 35: a session's checkpoints stopped being pushed; sent once when it begins, not on every try, and the sentence is the fleet's own for one of a fixed list of reasons, never the machine's)"
          },
          "name": {
            "type": [
              "string",
              "null"
            ]
          },
          "text": {
            "type": [
              "string",
              "null"
            ]
          },
          "actor": {
            "type": [
              "string",
              "null"
            ],
            "description": "The verified email of whoever asked. Null for events the fleet originated."
          },
          "verb": {
            "type": [
              "string",
              "null"
            ]
          },
          "url": {
            "type": [
              "string",
              "null"
            ]
          },
          "at": {
            "type": "number"
          }
        }
      },
      "Prompt": {
        "type": "object",
        "description": "What a session is asking, when the host recognised the shape of it. Never raw pane text \u2014 see src/fleet/host/prompt.js.",
        "required": [
          "id",
          "kind",
          "question",
          "options"
        ],
        "properties": {
          "id": {
            "type": "string",
            "description": "Names this question as rendered. An answer that no longer matches is refused rather than typed into whatever is on screen instead."
          },
          "kind": {
            "type": "string",
            "enum": [
              "resume",
              "trust",
              "permission"
            ]
          },
          "question": {
            "type": "string",
            "description": "Written by the fleet, drawn from a fixed vocabulary. Never lifted from the terminal."
          },
          "options": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "index",
                "label"
              ],
              "properties": {
                "index": {
                  "type": "integer"
                },
                "label": {
                  "type": "string",
                  "maxLength": 80
                }
              }
            }
          }
        }
      }
    }
  },
  "security": [
    {
      "bearer": []
    },
    {
      "queryToken": []
    }
  ],
  "paths": {
    "/api/browse": {
      "get": {
        "summary": "Open a page through one of your machines",
        "description": "A WebSocket for a phone's web view, whose connections leave from one machine. The phone runs an HTTP proxy on its own loopback and opens a stream here for each connection the web view makes; the machine makes that TCP connection and pumps bytes, so an https page's TLS is opened by the phone through it and the machine and the coordinator carry ciphertext. With `session`, `localhost` on any port is that session's container, for the person who started it, on a machine that contains its sessions. For somebody who administers the machine, the names its owner listed (`FLEETWRIGHT_BROWSE_HOSTS`) and, when turned on, public addresses on ports 80 and 443 (`FLEETWRIGHT_BROWSE_WEB`). The machine decides every connection itself and connects to the address it resolved, never to a private one it was not told to. The first message is `{op: \"ready\", browse, hostId, session, opens, maxBytes, maxStreams, ttlMs}`, then `{op: \"open\"}` once the machine agrees. The phone sends `{op: \"connect\", stream, host, port}`, then `data` (base64) and `end` for that stream; the coordinator answers `connected` or `failed` with a sentence, then `data` and `end`, and `closed` with a sentence when the whole socket ends. A signed-in person's device credential; 32 connections at once, thirty minutes and 512 MiB at most, two sockets a person. The machine must speak protocol 18. See docs/browse.md.",
        "operationId": "openBrowse",
        "parameters": [
          {
            "name": "host",
            "in": "query",
            "required": true,
            "description": "The machine the page's connections leave from.",
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "session",
            "in": "query",
            "required": false,
            "description": "One of your running sessions on that machine, whose own ports `localhost` reaches.",
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "101": {
            "description": "The socket is open; the first message says which machine carries it and what it opens for you, or why it was closed."
          },
          "403": {
            "description": "Not a signed-in person\u2019s device."
          },
          "426": {
            "description": "Not a WebSocket upgrade."
          }
        }
      }
    },
    "/healthz": {
      "get": {
        "tags": [
          "public"
        ],
        "security": [],
        "summary": "Liveness, and nothing else",
        "description": "No host names, no counts. A liveness endpoint that leaks the fleet is not a liveness endpoint.",
        "responses": {
          "200": {
            "description": "alive",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "protocol"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "protocol": {
                      "type": "integer"
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    "/api/session": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "Sign in, and receive a credential for this device",
        "description": "The one route that takes an identity token rather than a fleet credential, because it is where a fleet credential comes from. The ID token is verified against the provider's published keys and the address checked against the fleet's allowlist. Rate limited.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "idToken"
                ],
                "properties": {
                  "idToken": {
                    "type": "string",
                    "description": "From Sign in with Apple or Google."
                  },
                  "deviceName": {
                    "type": "string",
                    "description": "Names the credential in the fleet's device list."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "The only time the credential exists in full. The coordinator keeps a hash.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "token"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "token": {
                      "type": "string",
                      "pattern": "^fwk_"
                    },
                    "client": {
                      "type": "object",
                      "additionalProperties": true
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "The token did not verify, and the reason says which check failed. `token_reused` means it already bought a credential: a token is exchanged once."
          },
          "403": {
            "description": "Verified, and not allowed in. `private_relay` means Hide My Email, which can never match a domain."
          },
          "429": {
            "description": "Too many attempts from this address."
          },
          "503": {
            "description": "This coordinator has no sign-in configured."
          },
          "507": {
            "description": "this fleet cannot store another credential"
          }
        }
      }
    },
    "/api/enroll": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Mint a six-digit pin",
        "description": "An invitation, not a way in \u2014 it requires a credential. A pin is short-lived, single-use and purpose-bound. Bind it to a host id to allow replacing that machine's key; an unbound pin may only ADD a machine.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "enum": [
                      "host",
                      "device"
                    ],
                    "default": "host"
                  },
                  "label": {
                    "type": "string"
                  },
                  "hostId": {
                    "type": "string",
                    "description": "Bind the pin to one machine."
                  },
                  "readmit": {
                    "type": "boolean",
                    "description": "Allow this pin to bring back a REVOKED host."
                  },
                  "ephemeral": {
                    "type": "boolean",
                    "description": "Admit a host that is expected to vanish: a disconnect retires the entry and revokes its key, and the scheduler will not place ordinary work on it. Decided here rather than claimed by the host \u2014 see docs/ephemeral-hosts.md."
                  },
                  "runAs": {
                    "type": "string",
                    "pattern": "^[A-Za-z_][A-Za-z0-9_.-]{0,31}$",
                    "maxLength": 32,
                    "description": "The local account the box will run as, for a host pin. It rides in the install command as FLEETWRIGHT_USER, unquoted, so the pattern allows nothing a shell reads. Not root, toor or fleetwright-sidecar, in any case. Absent, null or empty is no account: the box runs as whoever runs the line. Not trimmed. Refused on a device pin, and refused with 409 by a coordinator that offers no install command to carry it. The installer checks the account again on the box."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the pin, shown once",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "code"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "code": {
                      "type": "string",
                      "pattern": "^[0-9]{6}$"
                    },
                    "expiresAt": {
                      "type": "number"
                    },
                    "purpose": {
                      "type": "string"
                    },
                    "install": {
                      "type": [
                        "string",
                        "null"
                      ],
                      "description": "The one line that installs a fresh box and joins it with this pin \u2014 `curl -fsSL <origin>/install | sudo FLEETWRIGHT_ENROL_PIN=123456 /bin/sh`, with the shell named by its path so sudo never finds another `sh` on the caller's PATH. With an account it is named first: `curl -fsSL <origin>/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_ENROL_PIN=123456 /bin/sh`. Null when this coordinator publishes no installer, or for a device pin; an older coordinator omits it. The pin rides as an environment variable, never in the URL."
                    },
                    "runAs": {
                      "type": [
                        "string",
                        "null"
                      ],
                      "description": "The account the pin was minted with, exactly as sent, or null for none. Always present: a coordinator that omits it is older and dropped the account unread, so a client that sent one and does not get it back must not show the install command."
                    }
                  }
                }
              }
            }
          },
          "400": {
            "description": "runAs is not an account name, names root, toor or fleetwright-sidecar, or came with a device pin. No pin is minted; `text` says which."
          },
          "401": {
            "description": "no credential"
          },
          "409": {
            "description": "runAs was named and this coordinator offers no install command to carry it (`no_installer`). No pin is minted; leave the account blank and name it after sudo when installing."
          }
        }
      },
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "What pins are outstanding",
        "description": "Codes are masked. This answers \"what did I leave lying around\", not \"what is the pin\".",
        "responses": {
          "200": {
            "description": "outstanding pins, masked, each with the `id` DELETE /api/enroll/{id} cancels it by"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/enroll/{id}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Cancel a pin before it is spent",
        "description": "By the `id` GET /api/enroll lists, since the code there is masked. A member may cancel their own pins, an admin anybody's. A pin also goes when the person who minted it is removed.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "cancelled"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no such pin waiting: spent, expired, or not the caller's to cancel"
          }
        }
      }
    },
    "/api/join-tokens": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "List the join tokens waiting to be spent",
        "description": "All of them to an admin, a member's own to a member, as GET /api/enroll lists pins. Each is `{ id, hostId, actor, runAs, mintedAt, expiresAt }`; nothing of the token itself, which only the mint's reply carries.",
        "responses": {
          "200": {
            "description": "`tokens`"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Make a join token for one new machine",
        "description": "For a machine that joins later with nobody there: an install line, a deb preseed (`fleetwright/join-token`) or cloud-init at first boot. Single use, bound to `hostId`, which must be new to the fleet (revoked rows included) and not already waiting on another token. Anyone who may mint a host pin may make one, and it is recorded under them; at most 20 waiting per person and 200 per fleet, refused rather than evicted. The reply carries the token once: only its hash is kept.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "hostId"
                ],
                "properties": {
                  "hostId": {
                    "type": "string",
                    "description": "the new machine's name: letters, digits, dot, dash and underscore, starting with a letter or digit, up to 64"
                  },
                  "hours": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 168,
                    "description": "how long it lasts; 24 when absent. The apps offer 1, 24 and 168"
                  },
                  "runAs": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "description": "the account the box runs as, checked as POST /api/enroll checks it, and carried in the install line"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`{ id, token, hostId, runAs, expiresAt, install, cloudInit }`. `install` is `curl -fsSL <fleet>/install | sudo [FLEETWRIGHT_USER=<account> ]FLEETWRIGHT_HOST_ID=<hostId> FLEETWRIGHT_JOIN_TOKEN=<token> /bin/sh`, the token in the environment and never the URL; `cloudInit` the same line as a `#cloud-config` runcmd. Both null when this coordinator publishes no installer"
          },
          "400": {
            "description": "`bad_params`: no name, a name that is not one, hours out of range, or an account that is refused"
          },
          "401": {
            "description": "no credential"
          },
          "409": {
            "description": "`name_taken` (a host by that name is or was in the fleet), `name_waiting` (another token waits for it) or `no_installer` (an account was named and there is no install line to carry it)"
          },
          "507": {
            "description": "`person_full` or `join_tokens_full`"
          }
        }
      }
    },
    "/api/join-tokens/{id}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Cancel a join token before it is spent",
        "description": "By the `id` GET /api/join-tokens lists. A member may cancel their own, an admin anybody's. A person's tokens also go when they are removed.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "cancelled"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no such token waiting: spent, expired, or not the caller's to cancel"
          }
        }
      }
    },
    "/api/enroll/host": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "Spend a pin to register a machine's public key",
        "description": "Reachable without a credential BECAUSE it is how a machine that has none gets one. The pin is the authorisation.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "code",
                  "hostId",
                  "publicJwk"
                ],
                "properties": {
                  "code": {
                    "type": "string"
                  },
                  "hostId": {
                    "type": "string"
                  },
                  "publicJwk": {
                    "type": "object",
                    "description": "P-256 public key. A private key here is refused."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "enrolled, re-enrolled or readmitted \u2014 `text` says which"
          },
          "400": {
            "description": "the key or the host id was not acceptable"
          },
          "403": {
            "description": "the pin was wrong, spent, expired, or minted for another host"
          },
          "507": {
            "description": "this fleet is holding as many machines as it can store"
          }
        }
      }
    },
    "/api/host/challenge": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "A nonce to sign",
        "description": "Unauthenticated by necessity \u2014 asking for a nonce is what an unauthenticated party does in order to become authenticated. Nothing is stored: the nonce carries its own proof that this coordinator issued it, so a flood costs the coordinator nothing and cannot evict anybody else's.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "hostId": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "a nonce",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "nonce"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "nonce": {
                      "type": "string"
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    "/api/host/verify": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "The same check /host/connect makes, without the socket",
        "description": "So `fleetwright-sidecar doctor` can tell an operator that the key on disk was never enrolled, or has been revoked, instead of leaving them to read a reconnect loop out of the journal.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "hostId",
                  "nonce",
                  "proof"
                ],
                "properties": {
                  "hostId": {
                    "type": "string"
                  },
                  "nonce": {
                    "type": "string"
                  },
                  "proof": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "this host would be admitted"
          },
          "401": {
            "description": "and the reason distinguishes not-enrolled, revoked, expired, already-used and wrong-key"
          }
        }
      }
    },
    "/api/hosts": {
      "get": {
        "tags": [
          "fleet"
        ],
        "summary": "Everything a client can see about the fleet",
        "responses": {
          "200": {
            "description": "hosts, device count, recent events",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "protocol",
                    "hosts"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "protocol": {
                      "type": "integer"
                    },
                    "hosts": {
                      "type": "array",
                      "items": {
                        "$ref": "#/components/schemas/Host"
                      }
                    },
                    "devices": {
                      "type": "integer"
                    },
                    "events": {
                      "type": "array",
                      "items": {
                        "$ref": "#/components/schemas/Event"
                      }
                    },
                    "runners": {
                      "description": "Whether YOU can start a temporary machine here, and from where. Your own runner repository when you set one (`own: true`), the fleet\u2019s otherwise, and null when neither exists \u2014 so a client offers `provision` only where it does something. Absent from an older coordinator, which means the same.",
                      "oneOf": [
                        {
                          "type": "null"
                        },
                        {
                          "type": "object",
                          "required": [
                            "repo"
                          ],
                          "properties": {
                            "repo": {
                              "type": "string",
                              "description": "owner/repo holding the runner workflows"
                            },
                            "own": {
                              "type": "boolean",
                              "description": "true when this is your own runner repository rather than the fleet\u2019s. Absent from an older coordinator, which had only the fleet\u2019s."
                            }
                          }
                        }
                      ]
                    },
                    "vmImages": {
                      "description": "The machine images YOU can start a VM from, on your own hypervisor: one per image, from the boxes holding a pool token you kept in your vault. Empty when no box holds one of yours. Start one with `provision` (platform `vm`, `template`). Absent from an older coordinator, which means the same.",
                      "type": "array",
                      "items": {
                        "type": "object",
                        "required": [
                          "template",
                          "name",
                          "address",
                          "hosts"
                        ],
                        "properties": {
                          "template": {
                            "type": "string",
                            "description": "the image\u2019s id in Xen Orchestra, which `provision` takes as `template`"
                          },
                          "name": {
                            "type": "string"
                          },
                          "pool": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "poolName": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "address": {
                            "type": "string",
                            "description": "the Xen Orchestra it is on"
                          },
                          "kind": {
                            "type": "string",
                            "enum": [
                              "xo",
                              "proxmox",
                              "sandbox"
                            ],
                            "description": "where it is: `xo` for Xen Orchestra, `proxmox` for Proxmox VE, `sandbox` for a box of your own (`own`), which is a place and not a hypervisor. Absent from an older coordinator, which means `xo`."
                          },
                          "hosts": {
                            "type": "array",
                            "items": {
                              "type": "string"
                            },
                            "description": "the permanent boxes that can make it"
                          },
                          "networks": {
                            "type": "array",
                            "description": "the pool\u2019s networks the fleet may use, which `provision` takes as `network` instead of the uplink behind the edge router",
                            "items": {
                              "type": "object",
                              "properties": {
                                "id": {
                                  "type": "string"
                                },
                                "name": {
                                  "type": "string"
                                }
                              }
                            }
                          },
                          "groups": {
                            "type": "array",
                            "description": "the pool's group networks, made by the hypervisor's policy: a machine joins one as well as its own network to reach the others in its group (`provision.group`)",
                            "items": {
                              "type": "object",
                              "properties": {
                                "id": {
                                  "type": "string"
                                },
                                "name": {
                                  "type": "string"
                                }
                              }
                            }
                          },
                          "labs": {
                            "type": "array",
                            "description": "the pool's labs: networks of their own on its edge router, made by the hypervisor's policy. A machine in one (`provision` with platform `lab` and the lab's id as `network`) is on it alone and reaches the internet when the lab is open, or only the fleet and Claude when it is closed. Absent or empty: the pool has none, or the box holding it predates labs.",
                            "items": {
                              "type": "object",
                              "properties": {
                                "id": {
                                  "type": "string"
                                },
                                "name": {
                                  "type": "string"
                                },
                                "open": {
                                  "type": "boolean",
                                  "description": "true: it reaches the internet; false: only the fleet and Claude"
                                },
                                "free": {
                                  "type": "boolean",
                                  "description": "no machine is on it, by the box\u2019s last look, and none was just asked for there"
                                }
                              }
                            }
                          },
                          "provider": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "for `sandbox`, the name of the box the machine is on, as that box says it. Null on a hypervisor."
                          },
                          "own": {
                            "type": "boolean",
                            "description": "true for a `sandbox` place that is a box of your own: a container that box runs, with no key and nobody else\u2019s cloud. It has no network, lab, restart, resize or console of its own; those need a hypervisor. False on a hypervisor. A `sandbox` place that is not this is never listed. Absent from an older coordinator, which means false."
                          },
                          "nested": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "enum": [
                              "yes",
                              "no",
                              null
                            ],
                            "description": "Protocol 32: whether machines made from it can have nested virtualization, as the box measured it. Only `yes` makes a lasting machine."
                          },
                          "nestedWhy": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "enum": [
                              "node_off",
                              "not_checked",
                              "no_hvm",
                              null
                            ]
                          },
                          "nestedNode": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "disk": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "Protocol 32: its disk, in GiB, the smallest a lasting machine made from it may have."
                          }
                        }
                      }
                    },
                    "vmEdges": {
                      "description": "How each of your pools' edge routers is, as the box watching them last read them (`xo[].edges` in that box's health): which router holds the gateway address, whether each answers names and has its way out, and what they said lately. One entry a pool, the freshest when two boxes watch it. A pool no box watches is absent, which means nothing is watching it, not that it is fine. Absent altogether from an older coordinator.",
                      "type": "array",
                      "items": {
                        "type": "object",
                        "required": [
                          "address",
                          "hostId",
                          "at",
                          "routers",
                          "events"
                        ],
                        "properties": {
                          "address": {
                            "type": "string",
                            "description": "the pool, by the address its token is kept under"
                          },
                          "hostId": {
                            "type": "string",
                            "description": "the box that read it"
                          },
                          "at": {
                            "type": "number",
                            "description": "when it was read, ms since the epoch"
                          },
                          "listening": {
                            "type": [
                              "boolean",
                              "null"
                            ],
                            "description": "whether the box holds the port the routers' syslog comes to: false is somebody else has it, so no log lines could arrive; null is a box from before it said"
                          },
                          "routers": {
                            "type": "array",
                            "items": {
                              "type": "object",
                              "required": [
                                "name"
                              ],
                              "properties": {
                                "name": {
                                  "type": "string",
                                  "description": "fleetwright-edge, or fleetwright-edge-b for the second of a pair"
                                },
                                "address": {
                                  "type": [
                                    "string",
                                    "null"
                                  ],
                                  "description": "its WAN address, null when not known"
                                },
                                "reached": {
                                  "type": [
                                    "boolean",
                                    "null"
                                  ],
                                  "description": "whether its API answered the last read"
                                },
                                "role": {
                                  "type": [
                                    "string",
                                    "null"
                                  ],
                                  "enum": [
                                    "master",
                                    "backup",
                                    "init",
                                    null
                                  ],
                                  "description": "its CARP role on the uplink: master holds the gateway address. Null for one router alone, or cannot tell"
                                },
                                "dns": {
                                  "type": [
                                    "boolean",
                                    "null"
                                  ],
                                  "description": "whether its resolver is running; null is cannot tell"
                                },
                                "gateway": {
                                  "type": [
                                    "boolean",
                                    "null"
                                  ],
                                  "description": "whether its way out is up; null is cannot tell"
                                },
                                "leases": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ],
                                  "description": "how many DHCP leases it holds"
                                },
                                "delay": {
                                  "type": [
                                    "number",
                                    "null"
                                  ],
                                  "description": "latency to its way out's router, ms, as its gateway monitor measures it; null is not measured (a router built before it monitored, or no answer yet)"
                                },
                                "loss": {
                                  "type": [
                                    "number",
                                    "null"
                                  ],
                                  "description": "packet loss to its way out's router, percent, 0 to 100; null is not measured"
                                },
                                "answered": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ],
                                  "description": "names its resolver answered since it started counting (`since`); null is not counting: a router built before it did, or its count not there yet. Never zero for not counting"
                                },
                                "blocked": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ],
                                  "description": "names its threat lists refused since it started counting; null is not counting"
                                },
                                "since": {
                                  "type": [
                                    "number",
                                    "null"
                                  ],
                                  "description": "when it started counting, ms since the epoch: the first question it kept, which a restart resets"
                                },
                                "topBlocked": {
                                  "type": [
                                    "array",
                                    "null"
                                  ],
                                  "description": "the names its lists refused most, most first, at most five; null is not counting, and empty is nothing refused",
                                  "items": {
                                    "type": "object",
                                    "required": [
                                      "name",
                                      "count"
                                    ],
                                    "properties": {
                                      "name": {
                                        "type": "string"
                                      },
                                      "count": {
                                        "type": "integer"
                                      }
                                    }
                                  }
                                },
                                "heardAt": {
                                  "type": [
                                    "number",
                                    "null"
                                  ],
                                  "description": "when it last sent a log line, ms since the epoch"
                                },
                                "problem": {
                                  "type": [
                                    "string",
                                    "null"
                                  ],
                                  "description": "why it could not be read, in a sentence"
                                },
                                "memory": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ],
                                  "description": "the memory its hypervisor gives it, in bytes; null is not read, or a box from before it said"
                                },
                                "needs": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ],
                                  "description": "the memory the box would build it with, in bytes: one with less crashes in use; null is a box from before it said"
                                }
                              }
                            }
                          },
                          "events": {
                            "type": "array",
                            "description": "what the routers logged lately, oldest first, at most 40",
                            "items": {
                              "type": "object",
                              "required": [
                                "at",
                                "router",
                                "kind",
                                "text"
                              ],
                              "properties": {
                                "at": {
                                  "type": "number"
                                },
                                "router": {
                                  "type": "string"
                                },
                                "kind": {
                                  "type": "string",
                                  "enum": [
                                    "carp",
                                    "dns",
                                    "dhcp",
                                    "gateway",
                                    "firmware",
                                    "ids",
                                    "system"
                                  ]
                                },
                                "text": {
                                  "type": "string"
                                }
                              }
                            }
                          }
                        }
                      }
                    },
                    "vmMachines": {
                      "description": "The machines already made from your images, as the boxes holding your pools last saw them: one per name. Work one with `vmctl`. Absent from an older coordinator, which means none can be shown.",
                      "type": "array",
                      "items": {
                        "type": "object",
                        "required": [
                          "name",
                          "address",
                          "hosts"
                        ],
                        "properties": {
                          "name": {
                            "type": "string",
                            "description": "its host id, vm-\u2026"
                          },
                          "vm": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "its id in Xen Orchestra"
                          },
                          "state": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "Xen Orchestra\u2019s power state"
                          },
                          "ip": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "until": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "when it ends, epoch ms"
                          },
                          "madeAt": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "when it was made, epoch ms"
                          },
                          "cpus": {
                            "type": [
                              "integer",
                              "null"
                            ]
                          },
                          "memory": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "bytes"
                          },
                          "image": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "network": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "net": {
                            "type": [
                              "object",
                              "null"
                            ],
                            "description": "what it sent and received as the hypervisor counted it; null is cannot tell (a box older than this, a pool that did not say, or a stopped machine)",
                            "properties": {
                              "interval": {
                                "type": "number",
                                "description": "seconds between points"
                              },
                              "end": {
                                "type": "number",
                                "description": "the last point's time, epoch ms"
                              },
                              "rx": {
                                "type": "array",
                                "maxItems": 60,
                                "items": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ]
                                },
                                "description": "bytes a second, one point an interval, oldest first; null is a gap"
                              },
                              "tx": {
                                "type": "array",
                                "maxItems": 60,
                                "items": {
                                  "type": [
                                    "integer",
                                    "null"
                                  ]
                                },
                                "description": "bytes a second, one point an interval, oldest first; null is a gap"
                              }
                            },
                            "required": [
                              "interval",
                              "end",
                              "rx",
                              "tx"
                            ]
                          },
                          "group": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "the group network it is also on, by name"
                          },
                          "groupIp": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "its address on that group network"
                          },
                          "lab": {
                            "type": [
                              "object",
                              "null"
                            ],
                            "description": "the lab it is in, by its network\u2019s name, and whether that lab is open; null is in no lab",
                            "properties": {
                              "name": {
                                "type": "string"
                              },
                              "open": {
                                "type": "boolean"
                              }
                            }
                          },
                          "address": {
                            "type": "string",
                            "description": "the Xen Orchestra it is on"
                          },
                          "hosts": {
                            "type": "array",
                            "items": {
                              "type": "string"
                            }
                          },
                          "standby": {
                            "type": "boolean",
                            "description": "kept ready and not yet taken by a session"
                          },
                          "kind": {
                            "type": "string",
                            "enum": [
                              "xo",
                              "proxmox",
                              "sandbox"
                            ],
                            "description": "where it is: `xo` for Xen Orchestra, `proxmox` for Proxmox VE, `sandbox` for a box of your own (`own`), which is a place and not a hypervisor. Absent from an older coordinator, which means `xo`."
                          },
                          "provider": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "for `sandbox`, the name of the box the machine is on, as that box says it. Null on a hypervisor."
                          },
                          "own": {
                            "type": "boolean",
                            "description": "true for a `sandbox` place that is a box of your own: a container that box runs, with no key and nobody else\u2019s cloud. It has no network, lab, restart, resize or console of its own; those need a hypervisor. False on a hypervisor. A `sandbox` place that is not this is never listed. Absent from an older coordinator, which means false."
                          }
                        }
                      }
                    },
                    "hypervisors": {
                      "description": "EVERY hypervisor of yours, of either kind, as the boxes holding its token last saw it: one row per Xen Orchestra or Proxmox VE address, and under it every box that holds it and whether that box could reach it. A Proxmox VE cluster's token lives in your vault and on boxes alone, so this is how a phone knows one exists. Empty when no box holds one of yours; absent from an older coordinator, which means the same.",
                      "type": "array",
                      "items": {
                        "type": "object",
                        "required": [
                          "address",
                          "kind",
                          "boxes"
                        ],
                        "properties": {
                          "address": {
                            "type": "string"
                          },
                          "kind": {
                            "type": "string",
                            "enum": [
                              "xo",
                              "proxmox",
                              "sandbox"
                            ],
                            "description": "where it is: `xo` for Xen Orchestra, `proxmox` for Proxmox VE, `sandbox` for a box of your own (`own`), which is a place and not a hypervisor. Absent from an older coordinator, which means `xo`."
                          },
                          "boxes": {
                            "type": "array",
                            "items": {
                              "type": "object",
                              "required": [
                                "hostId",
                                "reachable"
                              ],
                              "properties": {
                                "hostId": {
                                  "type": "string"
                                },
                                "reachable": {
                                  "type": [
                                    "boolean",
                                    "null"
                                  ],
                                  "description": "what that box last saw; null is it has not looked yet, never no"
                                },
                                "problem": {
                                  "type": [
                                    "string",
                                    "null"
                                  ],
                                  "description": "why it could not reach it, for a Proxmox VE cluster, in the box's words; or, for a box of your own (`own`), why that box offers no image yet while it is reached: it is building its machine image, or the build failed"
                                }
                              }
                            }
                          },
                          "pools": {
                            "type": "array",
                            "items": {
                              "type": "string"
                            }
                          },
                          "version": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "supported": {
                            "type": [
                              "boolean",
                              "null"
                            ],
                            "description": "a Proxmox VE version the fleet works with; null is no box could tell"
                          },
                          "fenced": {
                            "type": [
                              "boolean",
                              "null"
                            ],
                            "description": "the datacenter firewall is on and the fleet's group is there; null is no box could tell"
                          },
                          "images": {
                            "type": "integer"
                          },
                          "machines": {
                            "type": "integer"
                          },
                          "holder": {
                            "description": "Its own machine, `{ name, running }` (docs/proxmox.md, \u201cA machine of its own\u201d): false when a box looked and saw none, null when no box said, as a Xen Orchestra entry\u2019s boxes do not.",
                            "type": [
                              "object",
                              "boolean",
                              "null"
                            ]
                          },
                          "edge": {
                            "description": "Its edge router, `{ running, blocks, pair }` (docs/proxmox.md, \u201cThe edge router\u201d and \u201cTwo of them\u201d): false when a box looked and saw none, null when no box said; `pair` when a box saw two of them.",
                            "type": [
                              "object",
                              "boolean",
                              "null"
                            ]
                          },
                          "provider": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "for `sandbox`, the name of the box the machine is on, as that box says it. Null on a hypervisor."
                          },
                          "own": {
                            "type": "boolean",
                            "description": "true for a `sandbox` place that is a box of your own: a container that box runs, with no key and nobody else\u2019s cloud. It has no network, lab, restart, resize or console of its own; those need a hypervisor. False on a hypervisor. A `sandbox` place that is not this is never listed. Absent from an older coordinator, which means false."
                          },
                          "lasting": {
                            "type": [
                              "array",
                              "null"
                            ],
                            "description": "Protocol 32: the lasting machines on it, as a box that speaks 32 saw them, each with its name, state, size (memory and disk in bytes), network and whether it has joined (`joined`: yes, no, or revoked when it was taken out of the fleet another way). Null when no box that speaks 32 said, which draws no section; an empty list is none.",
                            "items": {
                              "type": "object",
                              "additionalProperties": true
                            }
                          },
                          "lastingBy": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "Protocol 32: the box a phone signs a `lasting` request for: one that speaks 32 and reached the hypervisor on its last look, its own machine first. Null when none can be asked."
                          },
                          "lastingWhy": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "enum": [
                              "outdated",
                              "unreachable",
                              "nested_off",
                              "nested_unknown",
                              "no_hvm",
                              "no_image",
                              null
                            ],
                            "description": "Protocol 32: why no lasting machine can be made here, or null when one can. A phone offers Make a lasting machine only when this is null and `lastingBy` is set."
                          },
                          "nested": {
                            "type": [
                              "object",
                              "null"
                            ],
                            "description": "Protocol 32: whether the image a machine would be made from can have nested virtualization (`state` yes, no or null), why not, and on which node, as the box measured it.",
                            "additionalProperties": true
                          },
                          "diskResize": {
                            "type": [
                              "boolean",
                              "null"
                            ],
                            "description": "Protocol 32: whether its token may make a disk larger than the image\u2019s. Null is not said."
                          }
                        }
                      }
                    },
                    "vmStandby": {
                      "description": "What you keep ready on your hypervisor and how many are, or null when you keep none. Set with PUT /api/vm-standby.",
                      "type": [
                        "object",
                        "null"
                      ],
                      "properties": {
                        "template": {
                          "type": "string"
                        },
                        "count": {
                          "type": "integer"
                        },
                        "network": {
                          "type": [
                            "string",
                            "null"
                          ]
                        },
                        "ready": {
                          "type": "integer"
                        },
                        "starting": {
                          "type": "integer"
                        },
                        "since": {
                          "type": "integer",
                          "description": "when the oldest machine still being made was asked for, in epoch milliseconds; absent when none is"
                        },
                        "failed": {
                          "type": "object",
                          "description": "why the last machine asked for did not come, kept until one does; absent when nothing has failed",
                          "properties": {
                            "at": {
                              "type": "integer"
                            },
                            "text": {
                              "type": "string"
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/hosts/enrolled": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Which machines are in this fleet, with their key fingerprints",
        "description": "Carries no key material. The fingerprint is for a person to compare against what the box prints.",
        "responses": {
          "200": {
            "description": "enrolled machines",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "hosts"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "hosts": {
                      "type": "array",
                      "items": {
                        "$ref": "#/components/schemas/EnrolledHost"
                      }
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/hosts/{hostId}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Remove a machine from the fleet",
        "description": "Revoked AND disconnected: a revoked host holding a live socket is still in the fleet until something closes it. Marked rather than deleted, so a host that reconnects is told it was revoked rather than that it was never known.",
        "parameters": [
          {
            "name": "hostId",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "revoked and disconnected"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no such host, or already revoked"
          }
        }
      }
    },
    "/api/me": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Who this credential belongs to, whether they are an admin, and which view this request is answered in",
        "description": "So an app draws admin-only controls for admins and nothing for members, instead of drawing them for everyone and refusing after the tap. `admin` is the same check the destructive routes make, and it grants nothing. Any request carrying `x-fleetwright-view: member` from an admin is answered as a member's would be (filtered lists, admin routes refused), so an admin can see what the people they invite see; `viewing` says which view this reply is in, and `admin` keeps the real role so the app can offer the way back. The header can only take privilege away. `fleet`, where this fleet has an id (a coordinator that holds several fleets): `{ id, slug, origin }`, the id being twenty characters of `[a-z0-9]` that never changes. A device signs `id` beside a machine's name, in intents and in delegations, so what it signs for a machine here holds at no machine of the same name in another fleet (docs/signed-intents.md). Absent where the fleet has none, and a device then signs without it, as before protocol 27. `moved`, only on a request that came by the legacy fleet's old address after the fleet moved to its own (docs/tenancy.md, \"Moving to fltwrt.com\"): `{ move, signature, retiresAt }`, the move the minter signed (`{ v, fleet, from, to, notBefore, notAfter }`, ES256 over `agent-fleet/v1/relocate` and the move's canonical JSON, src/fleet/protocol/relocate.js) and when the old address stops answering. A phone checks the signature against the minter key the new address serves, which must be the one the old address serves, and then uses the new address with the credential it has. Never on the new address, and absent when the minter did not sign one.",
        "responses": {
          "200": {
            "description": "email, admin, viewing, and fleet where the fleet has an id",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "properties": {
                    "ok": {
                      "type": "boolean"
                    },
                    "email": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "admin": {
                      "type": "boolean"
                    },
                    "viewing": {
                      "type": "string",
                      "enum": [
                        "admin",
                        "member"
                      ]
                    },
                    "fleet": {
                      "type": "object",
                      "description": "Present only where this fleet has an id; never made up.",
                      "required": [
                        "id",
                        "slug",
                        "origin"
                      ],
                      "properties": {
                        "id": {
                          "type": "string",
                          "pattern": "^[a-z0-9]{20}$",
                          "description": "What a device signs beside a machine's name (protocol 27)."
                        },
                        "slug": {
                          "type": "string",
                          "description": "The fleet's name in its address. It can change; the id cannot."
                        },
                        "origin": {
                          "type": "string",
                          "description": "The fleet's own address, https://\u2026"
                        }
                      }
                    },
                    "moved": {
                      "type": "object",
                      "description": "Present only on the old address after the move, and only when the minter signed one; never made up.",
                      "required": [
                        "move",
                        "signature",
                        "retiresAt"
                      ],
                      "properties": {
                        "move": {
                          "type": "object",
                          "required": [
                            "v",
                            "fleet",
                            "from",
                            "to",
                            "notBefore",
                            "notAfter"
                          ],
                          "properties": {
                            "v": {
                              "type": "integer",
                              "enum": [
                                1
                              ]
                            },
                            "fleet": {
                              "type": "string",
                              "pattern": "^[a-z0-9]{20}$"
                            },
                            "from": {
                              "type": "string",
                              "description": "The old address, https://\u2026"
                            },
                            "to": {
                              "type": "string",
                              "description": "The fleet's own address, https://<slug>.fltwrt.com"
                            },
                            "notBefore": {
                              "type": "integer",
                              "description": "Milliseconds since the epoch."
                            },
                            "notAfter": {
                              "type": "integer",
                              "description": "Milliseconds since the epoch; at most thirty days after notBefore."
                            }
                          }
                        },
                        "signature": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{86}$",
                          "description": "The minter's P-256 signature, r || s, base64url."
                        },
                        "retiresAt": {
                          "type": "integer",
                          "description": "When the old address stops answering, milliseconds since the epoch."
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/moving": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "What still uses this fleet's old address, after it moved to its own",
        "description": "A fleet admin only. Before the legacy fleet's move (FLEETWRIGHT_LEGACY_MOVED), on any other fleet and on a coordinator with one fleet: `{ ok: true, moved: false }`. After it: where from and to, since when, when the old address stops answering (`retiresAt`), and every machine, device and MCP client not seen at the new address since the move, one never seen at all included. A machine that speaks protocol 28 can be moved from here with the `relocate` intent (`canMove`); one older is moved by hand with the line in `handEdit` (docs/tenancy.md, \"Moving to fltwrt.com\").",
        "responses": {
          "200": {
            "description": "not moved, or what still uses the old address",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "moved"
                  ],
                  "properties": {
                    "ok": {
                      "type": "boolean"
                    },
                    "moved": {
                      "type": "boolean"
                    },
                    "from": {
                      "type": "string"
                    },
                    "to": {
                      "type": "string"
                    },
                    "since": {
                      "type": "integer"
                    },
                    "retiresAt": {
                      "type": "integer"
                    },
                    "hosts": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "properties": {
                          "hostId": {
                            "type": "string"
                          },
                          "protocol": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "What the machine last said it speaks; null when it has not said."
                          },
                          "canMove": {
                            "type": "boolean",
                            "description": "It speaks 28 or above and is connected, so `relocate` can move it."
                          },
                          "handEdit": {
                            "type": [
                              "string",
                              "null"
                            ],
                            "description": "For a machine below 28: the line that changes its address on the machine. Null otherwise."
                          },
                          "lastLegacyAt": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "The last time it came by the old address since the move; null when it has not."
                          },
                          "seenSinceMove": {
                            "type": "boolean",
                            "description": "Whether it has come by the new address since the move. False for one never seen at all, which is not the same as fine."
                          }
                        },
                        "required": [
                          "hostId",
                          "protocol",
                          "canMove",
                          "handEdit",
                          "lastLegacyAt",
                          "seenSinceMove"
                        ]
                      }
                    },
                    "devices": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "properties": {
                          "id": {
                            "type": "string"
                          },
                          "name": {
                            "type": "string"
                          },
                          "email": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "lastLegacyAt": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "The last time it came by the old address since the move; null when it has not."
                          },
                          "seenSinceMove": {
                            "type": "boolean",
                            "description": "Whether it has come by the new address since the move. False for one never seen at all, which is not the same as fine."
                          }
                        },
                        "required": [
                          "id",
                          "name",
                          "email",
                          "lastLegacyAt",
                          "seenSinceMove"
                        ]
                      }
                    },
                    "mcp": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "properties": {
                          "id": {
                            "type": "string"
                          },
                          "name": {
                            "type": "string"
                          },
                          "email": {
                            "type": [
                              "string",
                              "null"
                            ]
                          },
                          "lastLegacyAt": {
                            "type": [
                              "integer",
                              "null"
                            ],
                            "description": "The last time it came by the old address since the move; null when it has not."
                          },
                          "seenSinceMove": {
                            "type": "boolean",
                            "description": "Whether it has come by the new address since the move. False for one never seen at all, which is not the same as fine."
                          }
                        },
                        "required": [
                          "id",
                          "name",
                          "email",
                          "lastLegacyAt",
                          "seenSinceMove"
                        ]
                      }
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          }
        }
      }
    },
    "/api/tenant/deletion": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Whether this fleet is to be deleted, and when",
        "description": "Any member. On a coordinator that holds several fleets, for a fleet of its own: `applies: true`, whether an admin asked the operator to delete it (`requested: { at, by }`) and a deletion the operator scheduled (`deleting: { at, purgeAt, by, confirmedBy }`), seven days after it was scheduled unless an admin cancels. The fleet works as before until `purgeAt`. On a coordinator with one fleet, and for the legacy fleet: `{ ok: true, applies: false }` (docs/tenancy.md, \"A fleet's life\").",
        "responses": {
          "200": {
            "description": "`{ ok, applies, requested, deleting }`, or `{ ok, applies: false }`"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Confirm a scheduled deletion",
        "description": "A fleet admin, `{ confirm: true }`. Records the admin's consent, which the operator's list shows; the date does not move, and any admin may still cancel. 409 `not_scheduled` when nothing is scheduled, `no_operator` on a coordinator with one fleet, `legacy_fleet` for the legacy fleet.",
        "responses": {
          "200": {
            "description": "the deletion, with this admin among `confirmedBy`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "nothing scheduled, or no operator"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Cancel a scheduled deletion",
        "description": "Any fleet admin, at any time until it happens. The other admins are told, and the operator's list shows it. `cancelled: false` when nothing was scheduled.",
        "responses": {
          "200": {
            "description": "`{ ok, cancelled }`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "no operator"
          }
        }
      }
    },
    "/api/tenant/delete-request": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Ask the operator to delete this fleet",
        "description": "A fleet admin. Records a request the operator's list shows. The operator may then schedule the deletion, seven days ahead, and every admin is told each day until then. 409 `no_operator` on a coordinator with one fleet, `legacy_fleet` for the legacy fleet.",
        "responses": {
          "200": {
            "description": "`{ ok, applies, requested, deleting }`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "no operator, or the legacy fleet"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Withdraw a request to delete this fleet",
        "description": "A fleet admin.",
        "responses": {
          "200": {
            "description": "`{ ok, applies, requested: null, deleting }`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "no operator, or the legacy fleet"
          }
        }
      }
    },
    "/api/github/orgs": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "The GitHub organizations this fleet's runners may be minted tokens for",
        "description": "A fleet admin. For a fleet of its own on a coordinator that holds several: `{ ok, applies: true, orgs: [{ org, addedBy, addedAt }] }`. On a coordinator with one fleet, and for the legacy fleet, the list is `FLEETWRIGHT_GITHUB_MINT_OWNERS`, set where the coordinator is deployed: `{ ok, applies: false }`.",
        "responses": {
          "200": {
            "description": "the list, or `applies: false`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Add an organization, proven to the minter by a GitHub sign-in made now",
        "description": "A fleet admin, `{ sealed }`: the phone's proof, sealed to the minting Worker's deposit key under `fleetwright-org-proof/v1` (`GET /.well-known/fleetwright-minter`), holding `{ v: 1, org, code, verifier, redirectUri, fleet, at }`: the code GitHub's sign-in page handed back moments ago, the PKCE verifier the phone made for it, the callback it went to (the client id and callback from `GET /api/github/device`), this fleet's id and when it was sealed. The coordinator cannot open it and relays it to the minter, which exchanges the code, asks GitHub with that admin's own token whether they are an owner of `org` (`role: admin`, `state: active`) and whether the shared GitHub App is installed on it, revokes the token, and adds the organization to this fleet's list itself. The coordinator hears back only the organization and the GitHub login. Refusals: 400 `stale_signin` (\"Sign in with GitHub again to add an organization.\"), 400 `unsealed`, 403 `wrong_fleet` (sealed for another fleet), 403 `not_owner`, 403 `members_permission` (GitHub would not say: the App has no Members permission there yet), 409 `app_not_installed`, 409 `legacy_fleet`, 400 `bad_org`, 502 `github_unreachable`. Each add and refusal is in the fleet's events.",
        "responses": {
          "200": {
            "description": "`{ ok, applies, orgs, text }`"
          },
          "400": {
            "description": "no fresh sign-in, a proof that does not open, or not an organization's name"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin, not an owner of the organization, GitHub not saying, or a proof made for another fleet"
          },
          "409": {
            "description": "the App is not installed there, or the list is the setting"
          }
        }
      }
    },
    "/api/github/orgs/{org}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Stop minting tokens for an organization",
        "description": "Any fleet admin, with no sign-in: removing takes away. 409 `legacy_fleet` where the list is the setting.",
        "responses": {
          "200": {
            "description": "`{ ok, applies, orgs, changed, text }`"
          },
          "400": {
            "description": "not an organization's name"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "the list is the setting"
          }
        }
      }
    },
    "/api/operator": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Whether the operator may look at, or fix, this fleet now",
        "description": "Any member. On a coordinator that holds several fleets: `{ ok, applies: true, on: false }`, or `{ ok, applies: true, on: true, level, from, until, grantedBy }` while an admin's grant runs (`level` is `look` or `fix`). On a coordinator with one fleet there is no operator: `{ ok, applies: false }`. A phone that cannot reach this, or gets an error, says it cannot tell and never \"off\" (docs/tenancy.md, \"Operator access\"). `admin` says whether the caller may turn it on or off.",
        "responses": {
          "200": {
            "description": "the state"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Turn operator access on, with a grant the admin's phone signed",
        "description": "A fleet admin, `{ grant, sig, kid, key }`: `grant` is `{ v: 1, fleet, level, from, until, by, nonce }`, signed under `agent-fleet/v1/operator-grant` with the phone's device signing key (`key`, a public P-256 JWK, whose id is `kid`). `fleet` is this fleet's id, `by` the admin, `from` within five minutes of now, and `until - from` one hour, one day or one week. `key` must be one of the signing keys the admin listed from their own devices, which the minting Worker keeps, and each grant's `nonce` is taken once. The grant and its signature are kept as evidence; what lets the operator in is `from` and `until`, compared on every operator request. A new grant replaces the old one, and the answer's `on` is false, with `from`, while `from` is still ahead. 400 `bad_grant` (\"That grant is not one this fleet can keep.\", or a nonce already used), 400 `not_listed` for a key the admin has not listed from their own devices, whose sentence says where a phone lists it, 502 `minter_unreachable` and 503 `no_minter` when the keys cannot be checked, 503 `minter_old` from a minting Worker too old to check them, 403 `not_admin`, 409 `no_operator` on a coordinator with one fleet.",
        "responses": {
          "200": {
            "description": "the state, on"
          },
          "400": {
            "description": "not a grant this fleet can keep"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "no operator"
          },
          "502": {
            "description": "the admin's signing keys could not be checked"
          },
          "503": {
            "description": "nowhere to check the admin's signing keys"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Turn operator access off now",
        "description": "Any fleet admin, at any time; it is off on the operator's next request. The admins are told.",
        "responses": {
          "200": {
            "description": "the state, off"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "no operator"
          }
        }
      }
    },
    "/api/operator/audit": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "What the operator did to this fleet",
        "description": "A fleet admin, or the operator while access is on at Look or above. Newest first: `?before=<seq>&limit=<1-100>`. Each row is `{ seq, at, operator, level, route, target, result }`, and `verb` on an intent, whose `target` is the machine that acted: every operator request, allowed or refused, with the level of the grant it was made under, and the grants, revokes and expiries (`operator` null). The same read or refusal again within a minute is the same row, with `count` and `lastAt`. Grants, revokes and expiries are kept 400 days or the last 1,000; the operator's changes 400 days or the last 2,000, and none goes before it is 30 days old: with 2,000 younger, a change is refused 429 `record_full`, except lifting a suspension or cancelling a deletion, which are never refused for it. Reads and refusals are kept 400 days or the last 5,000 rows. The operator is answered at most 120 requests a minute per fleet, and 429 `too_many` after.",
        "responses": {
          "200": {
            "description": "`{ ok, rows, more }`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          }
        }
      }
    },
    "/api/clients": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Which devices can reach this fleet",
        "description": "Without secrets \u2014 the coordinator stores a hash, not a token.",
        "responses": {
          "200": {
            "description": "devices"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/clients/{id}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Revoke one device, leaving every other alone",
        "description": "Which is the whole point of there being more than one credential.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "revoked"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no such client, or already revoked"
          }
        }
      }
    },
    "/api/invites": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Who has been invited",
        "description": "The allow list an admin grew by hand, as opposed to the one in the deployment\u2019s configuration. An invitation grants nothing by itself: it names WHICH ADDRESS may sign in.",
        "responses": {
          "200": {
            "description": "`invites` \u2014 one row per address"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin \u2014 inviting is the admin seat\u2019s"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Invite an address",
        "description": "Adds the address to the allow list and, when the deployment can send mail, emails them the two store links. The reply says whether the email went, because \u201cinvited\u201d and \u201ctold\u201d are different facts.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "email"
                ],
                "properties": {
                  "email": {
                    "type": "string"
                  },
                  "note": {
                    "type": "string",
                    "description": "a line for the email, in the inviter\u2019s words"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "invited \u2014 `text` says whether an email was sent"
          },
          "400": {
            "description": "not an address"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin \u2014 inviting is the admin seat\u2019s"
          },
          "507": {
            "description": "this fleet has as many invitations outstanding as it can store"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Withdraw an invitation",
        "description": "Removes the address from the allow list. The address goes in the body, as `POST` sends it, so it is not in a URL anything logs. A credential they already hold is a separate row and is revoked from /api/clients/{id}.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "email"
                ],
                "properties": {
                  "email": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "withdrawn \u2014 `invites` is the list after"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin \u2014 inviting is the admin seat\u2019s"
          },
          "404": {
            "description": "was not invited"
          }
        }
      }
    },
    "/api/invites/{email}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Withdraw an invitation",
        "description": "The same, with the address in the path: what phones sent before the body form, still answered. New callers use `DELETE /api/invites` with the address in the body.",
        "parameters": [
          {
            "name": "email",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "withdrawn \u2014 `invites` is the list after"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin \u2014 inviting is the admin seat\u2019s"
          },
          "404": {
            "description": "was not invited"
          }
        },
        "deprecated": true
      }
    },
    "/api/events": {
      "get": {
        "tags": [
          "fleet"
        ],
        "summary": "What happened while you were asleep",
        "description": "Push wakes a phone; this tells it what it missed. Capped at the same page size on both coordinators.",
        "responses": {
          "200": {
            "description": "recent events, oldest first",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "ok",
                    "events"
                  ],
                  "properties": {
                    "ok": {
                      "const": true
                    },
                    "events": {
                      "type": "array",
                      "items": {
                        "$ref": "#/components/schemas/Event"
                      }
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/intent": {
      "post": {
        "tags": [
          "intents"
        ],
        "summary": "Do something to a session",
        "description": "The fixed verb set is the security model: this API cannot express a shell string even to itself, so a compromised coordinator can start and stop sessions and can never run anything. A caller-supplied `actor` is a label; a signed-in device's verified email overrides it. `enginesignin` signs Codex or OpenCode in for one member, or from protocol 25 with no member for the person asking, on one machine with the engine's own device code (docs/engines.md, \"Signing in on the machine\"): `start` answers with `url` and `code`, `status` says where it stands, `cancel` stops it, `signout` has the engine sign out. It is asked by whoever may start a session as that member, and a machine takes it only signed by them or delegated in a grant that names the member. The signature travels beside the intent as `sig`, `kid` and `issuedAt`. No token is in any answer.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "verb"
                ],
                "properties": {
                  "verb": {
                    "type": "string",
                    "enum": [
                      "answer",
                      "channel",
                      "connect",
                      "copyfile",
                      "deletefile",
                      "exchange",
                      "files",
                      "forget",
                      "forgetperson",
                      "forgetfleet",
                      "egressallow",
                      "lasting",
                      "egresslan",
                      "health",
                      "labels",
                      "link",
                      "list",
                      "logs",
                      "mint",
                      "peek",
                      "pinadmin",
                      "profiles",
                      "provision",
                      "purge",
                      "readfile",
                      "reboot",
                      "relocate",
                      "renew",
                      "restore",
                      "resume",
                      "runnerrepo",
                      "linkrepo",
                      "sandbox",
                      "secrets",
                      "setuptoken",
                      "start",
                      "status",
                      "stop",
                      "unlink",
                      "update",
                      "updates",
                      "upgrade",
                      "verify",
                      "writefile",
                      "xoprobe",
                      "xosetup",
                      "vmctl",
                      "xolook",
                      "xoact",
                      "vmlogin",
                      "enginesignin",
                      "endrunner",
                      "boxengines",
                      "send"
                    ]
                  },
                  "params": {
                    "type": "object",
                    "additionalProperties": true,
                    "description": "The verb's parameters. For `endrunner` (protocol 23): `runner`, the runner's name as status shows it (gha-\u2026); `repo` and `run` are set by the coordinator from that runner's enrolment, replacing anything sent, and only the runner's owner may ask. For `start` (protocol 25): `engines`, a person's own engines for a session that names no `member`, in order, as `memberEngines` is written (`claude-code,codex=<model>,opencode=<provider>/<model>`); signed with the rest and never cut by the coordinator, which places the start where the first runs. With `member` as well it is refused (`bad_params`), and a machine older than 25 is refused by name (`host_outdated`), as is one that says it runs none of them (`no_engine`). For `sandbox`: `to`, one of `minimal`, `browser`, `engines` and `browser-engines`; the last two from protocol 25, refused by name for an older machine. For `boxengines` (protocol 25, the machine's admins only): `engines` and `providers`, each a comma list of what to turn off on that machine (`codex`, `opencode`; `openrouter`, `ai-gateway`) or an empty string for nothing; with neither it is a read, and the answer is `enginesOff` and `apiProvidersOff`. For `enginesignin`: `member` (a member's id), `engine` (`codex` or `opencode`) and `action` (`start`, `status`, `cancel` or `signout`), all three required before protocol 25 and `member` optional from it, when the engine is the signer's own, and signed by the device with the rest of the intent. And `reply`, optional: an uncompressed P-256 public key, 87 characters of base64url, made by the asking device for this one request, as a vault request's `reply` is. With it the machine seals what it says of the page, the code and the account to that key (`sealed`) and says nothing of them in the clear. It is signed with the rest, so nobody between can change it. For `start` (protocol 26): `tree`, signed, the id of the tree a session heads when its person lets it start sessions of its own; only with a grant for that tree\u2019s sessions in `delegation`, signed by the same person (`spawn`), and otherwise refused (`bad_params`), as it is on a start held for a new machine. `treeDepth` and `treeParent` are set by the coordinator on a start it makes for a session\u2019s ask, and removed from anything sent. A start with `tree` goes only to a machine that speaks 26 and says its sessions may start others: one named that is older is refused `host_outdated`, and one that runs sessions without a container `needs_container`. For `boxengines` (protocol 26): `spawnEngines`, an engines line or an empty string, what sessions started by sessions run on when they land on that machine; refused `host_outdated` for an older machine. For `send` (protocol 34): `name`, a running session; `text`, the message, typed into that session's prompt as its own person's next words: words and line breaks, at most 8000 bytes, with no tab, carriage return, escape or other control character (`bad_params`); and `interrupt`, optional, `yes` to press Esc first, which stops what the session is doing. Only the session's own person may send, or whoever may start as the member it runs as: anybody else is told what a name that does not exist is told (`unknown_session`), an admin naming somebody else's session is told whose it is (`not_yours`), and a credential that names nobody is refused (`not_signed_in`). A machine older than 34 is refused by name (`host_outdated`). Signed as a plain `start` is; unsigned, a machine that takes only signed requests takes it under a delegation whose grant carries `send`, which the phones sign as a grant of its own and not as part of the one they make for an MCP client. The machine checks again, against its own record, that the session is the sender's (`not_yours`, or `owner_unchecked` when it cannot tell). A message is never typed into a question or a permission dialog, and for a Claude Code session one that starts with `/` or `!`, or ends with a backslash, is refused (`not_a_message`): Claude Code reads those as its own commands and not as words. For `start` (protocol 35, docs/checkpoints.md): `checkpointBranch`, a branch of its own that the machine commits the session's git checkout to and pushes, with the session owner's GitHub credential, every `checkpointEvery` minutes (5 to 240, 15 when left out) and once more when the session stops; and `checkpointPublic`, `yes` or `no`, the person's leave for a public repository. All three are signed with the rest of the start, so nothing between can add one, aim it elsewhere or allow a public repository. The branch is held to a plain name that is not `main`, `master`, `HEAD` or `gh-pages` (`bad_params`), as is an interval or `checkpointPublic` with no branch, and a branch that is the start's own `taskBranch`. A machine older than 35 is refused by name (`host_outdated`), and one that says it cannot push checkpoints, or has not said, likewise (`no_checkpoints`): the start is never sent with the setting dropped. With no machine named it goes to one that can. A start held for a new machine (`start` beside a `provision`) keeps all three, and a Windows machine is refused then (`bad_params`). The machine refuses, when a push would be made and in a sentence on the session's `checkpointText`: the repository's default branch as GitHub reports it, a default it could not read, an empty repository, a public repository without `checkpointPublic: yes`, the branch the session is working on, a branch holding commits that are not the session's (it never forces), and a checkout whose `origin` is no longer the repository first pinned."
                  },
                  "actor": {
                    "type": "string"
                  },
                  "id": {
                    "type": "string",
                    "description": "Idempotency key, honoured: a retried `start` returns the original outcome rather than a second session. For `enginesignin` the machine keeps nothing of an answer, so a request repeated under its id is answered with where the sign-in stands now, for the member and engine the repeat names, and `replayed: true`; it never starts a second attempt. A repeat sent while the first is still being answered is refused with `in_flight` and told to wait. An id is one request's: another verb under a sign-in's id, or a sign-in under another verb's, is refused by the machine with `id_reused`."
                  },
                  "host": {
                    "type": "string",
                    "description": "Placement preference for `start`: run the session on this host. Beside the intent rather than in params, because `start` declares no host parameter \u2014 a host receiving one would refuse the intent. Ignored for pinned and fan-out verbs. Refused by name if the host is unknown, degraded, or full. For `enginesignin` it is the machine the engine is signed in on, and is needed whenever more than one permanent machine could be meant: a sign-in is made and kept on one machine, so all four actions name the same one."
                  },
                  "start": {
                    "type": "object",
                    "description": "For `provision` only: a session to start on the runner once it joins the fleet, as `start` would take it \u2014 `task`, `title`, `brief` and `mode`. Held by the coordinator with the dispatch ticket and started on the runner\u2019s first health frame, as the person who asked. `task` is the words it starts working on; without one it comes up idle. No profile or secret: a runner holds neither.",
                    "properties": {
                      "title": {
                        "type": "string"
                      },
                      "brief": {
                        "type": "string"
                      },
                      "mode": {
                        "type": "string"
                      },
                      "task": {
                        "type": "string",
                        "maxLength": 8000
                      }
                    },
                    "additionalProperties": false
                  },
                  "oauthFinish": {
                    "type": "boolean",
                    "description": "For `connect` only: this client can finish a provider sign-in with `POST /api/oauth/finish`, so the coordinator may rewrite the GitHub and Cloudflare entries to its own authorize URLs (`flow: \"app\"`) and mint a state for each. Without it the catalogue comes back as the host sent it, with the paste route, and nothing is minted."
                  },
                  "sig": {
                    "type": "string",
                    "pattern": "^[A-Za-z0-9_-]{86}$",
                    "description": "The asking device's signature over this intent: ECDSA P-256 with SHA-256, the 64 raw bytes r||s in base64url without padding, over the UTF-8 of `agent-fleet/v1/intent\\n` followed by the JSON of `{actor, host, id, issuedAt, params, verb}` with keys sorted and no spaces, `actor` being the signed-in address and `host` the machine named beside the intent (docs/signed-intents.md). A device that knows its fleet's id (`fleet` on `GET /api/me`) signs `{actor, fleet, host, id, issuedAt, params, verb}` instead, and says so in `fleet` (protocol 27). Sent with `kid` and `issuedAt`, all three or none. This API does not check it: the machine does, against keys the minter lists. A machine that takes only signed requests refuses one without it (`signature_required`), and every machine refuses an unsigned `enginesignin` or a `start` as a member, whatever its mode."
                  },
                  "kid": {
                    "type": "string",
                    "pattern": "^[0-9a-f]{64}$",
                    "description": "The id of the key that made `sig`: the whole SHA-256, in hex, of the key's JWK as `{\"crv\":\u2026,\"kty\":\u2026,\"x\":\u2026,\"y\":\u2026}`."
                  },
                  "issuedAt": {
                    "type": "integer",
                    "description": "When the device signed, epoch ms. It is in what `sig` covers, and a machine refuses one too far from its own clock."
                  },
                  "fleet": {
                    "type": "string",
                    "pattern": "^[a-z0-9]{20}$",
                    "description": "The id of the fleet `sig` was made for, when the device signed it in (protocol 27): `fleet` on `GET /api/me`. Sent only with `sig`. A signature made for another fleet, or for this one to a machine below protocol 27, goes to the machine unsigned rather than as one it would call forged."
                  },
                  "delegation": {
                    "description": "What the asking person's device signed earlier to let the fleet send this in their name, for a request the device cannot sign itself because the fleet chooses the machine: `{ grant, sig, kid }`, or a list of at most two (docs/signed-intents.md, \"Delegations\"). Taken only from a signed-in person, and only their own. A machine takes an `enginesignin` or a `start` as a member under one only when its grant names that member.",
                    "oneOf": [
                      {
                        "type": "object"
                      },
                      {
                        "type": "array",
                        "maxItems": 2,
                        "items": {
                          "type": "object"
                        }
                      }
                    ]
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "The fleet answered. `ok: false` here means the answer was no.",
            "content": {
              "application/json": {
                "schema": {
                  "allOf": [
                    {
                      "$ref": "#/components/schemas/Reply"
                    },
                    {
                      "type": "object",
                      "properties": {
                        "sessions": {
                          "type": "array",
                          "items": {
                            "$ref": "#/components/schemas/Session"
                          }
                        },
                        "fanout": {
                          "type": "boolean"
                        },
                        "hosts": {
                          "type": "array",
                          "items": {
                            "type": "object",
                            "additionalProperties": true
                          }
                        },
                        "state": {
                          "type": "string",
                          "enum": [
                            "none",
                            "waiting",
                            "signed_in",
                            "expired",
                            "failed",
                            "cancelled",
                            "lost",
                            "signed_out",
                            "ended"
                          ],
                          "description": "For `enginesignin`: where the sign-in of one member's engine on one machine stands, and never more than that machine knows. `none`: it knows of no attempt and no sign-in. `waiting`: a code is out. `signed_in`: the engine said the sign-in succeeded. `expired`: 15 minutes passed with nobody approving it. `failed`: the engine refused or failed, with its own sentence in `detail`, or the machine ended the attempt itself and `detail` says why. `cancelled`: somebody cancelled it. `lost`: the machine's hub restarted while a code was out, and the home, asked, holds no sign-in that attempt made, so it is gone. `signed_out`: the engine was asked to sign out there, and did. `ended`: a session of that member found the sign-in no longer works. A refusal that ends an attempt at its start (`error.code` `device_code_off`, `signin_failed`, `no_code`, `unreadable_code`, `wrong_page`) carries `failed` here too. A machine that did not hear how the last attempt ended and could not ask its engine home refuses with `error.code` `cannot_tell` and gives no state at all. Beside a `sealed` answer this copy is unsigned: the one inside the seal is the machine\u2019s word."
                        },
                        "member": {
                          "type": "string",
                          "description": "For `enginesignin`: the member's id, as asked."
                        },
                        "engine": {
                          "type": "string",
                          "enum": [
                            "codex",
                            "opencode"
                          ],
                          "description": "For `enginesignin`: the engine, as asked."
                        },
                        "url": {
                          "type": "string",
                          "description": "For `enginesignin` in state `waiting`: the provider's own page to open. Not a secret, and for whoever asked: it is in this answer and in nothing the fleet keeps, logs, reports or pushes. Absent when the request carried `reply`: it is then inside `sealed`."
                        },
                        "code": {
                          "type": "string",
                          "description": "For `enginesignin` in state `waiting`: the code to enter on that page, as the engine made it (letters, digits and hyphens). The same rule as `url`. Absent when the request carried `reply`: it is then inside `sealed`."
                        },
                        "startedAt": {
                          "type": "number",
                          "description": "For `enginesignin` in state `waiting`: when the attempt began, epoch ms."
                        },
                        "expiresAt": {
                          "type": "number",
                          "description": "For `enginesignin` in state `waiting`: when the code runs out, epoch ms: 15 minutes after `startedAt`."
                        },
                        "expiresInMinutes": {
                          "type": "integer",
                          "description": "For `enginesignin` in state `waiting`: the minutes left, rounded up, by the machine\u2019s clock. 15 at the start."
                        },
                        "signedAt": {
                          "type": "integer",
                          "description": "For `enginesignin` in state `waiting`: when the machine signed this answer, epoch ms. It is `at` in what `signature` covers. Absent when the request carried `reply`: it is `at` inside `sealed`."
                        },
                        "hostKey": {
                          "type": "object",
                          "description": "For `enginesignin` in state `waiting`: the public key of the machine that answered, the P-256 key it signs its vault requests with. The SHA-256 of `{\"crv\":\u2026,\"kty\":\u2026,\"x\":\u2026,\"y\":\u2026}` in that order, in hex, is the `key` of that machine\u2019s grant in the member\u2019s vault. The coordinator passes it on and does not check it. Absent when the request carried `reply`: it is then inside `sealed`.",
                          "required": [
                            "kty",
                            "crv",
                            "x",
                            "y"
                          ],
                          "properties": {
                            "kty": {
                              "type": "string",
                              "enum": [
                                "EC"
                              ]
                            },
                            "crv": {
                              "type": "string",
                              "enum": [
                                "P-256"
                              ]
                            },
                            "x": {
                              "type": "string"
                            },
                            "y": {
                              "type": "string"
                            }
                          }
                        },
                        "signature": {
                          "type": "string",
                          "description": "For `enginesignin` in state `waiting`: `hostKey`\u2019s ECDSA P-256 SHA-256 signature, the 64 raw bytes r||s in base64url without padding, over the UTF-8 of `agent-fleet/v1/engine-signin-answer\\n` followed by the JSON of `{at, code, engine, host, id, member, url, v}` with keys in that order and no spaces: `at` is `signedAt`, `host` the hash of `hostKey`, `id` the id of the request, `v` 1. A caller that shows the code checks this first, and that `host` is a machine approved for the member\u2019s vault. The coordinator passes it on and does not check it. When the request carried `reply`, absent here and inside `sealed`, where the signed JSON also has `signedIn` (`{since, who}` or null), `state`, `detail` (a string or null) and, while a code is out, `expiresAt` (a whole number), and has `code` and `url` only while a code is out. A checker rebuilds it from everything it opened but `hostKey` and `signature`."
                        },
                        "sealed": {
                          "type": "object",
                          "description": "For `enginesignin` asked with `reply`, in every answer with `ok: true`: what the machine says of the page, the code, the account and where the sign-in stands, sealed to `reply` as a vault's answer is sealed (ECDH on P-256 with an ephemeral key, HKDF-SHA-256, AES-256-GCM), under the additional data `fleetwright-engine-signin/v1`. Opened, it is `{ v: 1, id, host, member, engine, url, code, at, signedIn, state, detail, expiresAt, hostKey, signature }`: `url`, `code` and `expiresAt` only while a code is out, `state` as the clear `state`, and `detail` the engine's sentence for an attempt that failed, else null. `signature` is `hostKey`\u2019s over everything else in it, as described there. A refusal is never sealed, the ones that carry a `state` included (`device_code_off`, `signin_failed`, `no_code`, `answer_unsigned`). The coordinator carries it and cannot open it. Whoever opens it still checks `signature`, and that `host` is a machine approved for the member\u2019s vault: `reply` is a public key, so anybody could have sealed to it. And whoever opens it reads `state`, `detail` and `expiresAt` from inside: the clear copies beside the seal are unsigned.",
                          "required": [
                            "epk",
                            "iv",
                            "ct"
                          ],
                          "properties": {
                            "epk": {
                              "type": "string",
                              "description": "The ephemeral public key, 87 characters of base64url."
                            },
                            "iv": {
                              "type": "string",
                              "description": "12 bytes, base64url."
                            },
                            "ct": {
                              "type": "string",
                              "description": "The ciphertext and its 16-byte tag, base64url."
                            }
                          }
                        },
                        "already": {
                          "type": "boolean",
                          "description": "For `enginesignin` `start`: true when an attempt was already waiting for this member and engine there, and this answer is that one. Nothing new was started."
                        },
                        "at": {
                          "type": "number",
                          "description": "For `enginesignin`: when the state named was reached, epoch ms. Absent for `none` and `waiting`."
                        },
                        "detail": {
                          "type": [
                            "string",
                            "null"
                          ],
                          "description": "For `enginesignin` in state `failed`: the engine's own sentence, one line, with anything from a sign-in file taken out. Beside a `sealed` answer this copy is unsigned, and the signed one is inside the seal."
                        },
                        "signedIn": {
                          "type": [
                            "object",
                            "null"
                          ],
                          "description": "For `enginesignin`, beside `state` in every answer that has one: the sign-in this machine was told of for that member and engine, or null. Two facts: a new attempt that expires or fails leaves the sign-in before it in place, and the answer then says `expired` and still says who is signed in. When the request carried `reply`, this says only `since`: `who` is inside `sealed`, signed by the machine with the rest.",
                          "required": [
                            "since"
                          ],
                          "properties": {
                            "since": {
                              "type": "number",
                              "description": "Since when, epoch ms."
                            },
                            "who": {
                              "type": [
                                "object",
                                "null"
                              ],
                              "description": "The account, as the engine itself says: an address and a plan for Codex. Null for OpenCode, which keeps a token and no name, and for a Codex that did not say.",
                              "properties": {
                                "email": {
                                  "type": [
                                    "string",
                                    "null"
                                  ]
                                },
                                "plan": {
                                  "type": [
                                    "string",
                                    "null"
                                  ]
                                }
                              }
                            }
                          }
                        },
                        "replayed": {
                          "type": "boolean",
                          "description": "True when the machine had already answered this `id`. For most verbs the answer is then the first one again. For `enginesignin` it is where the sign-in stands now, asked afresh: the machine keeps nothing of a sign-in's answer."
                        },
                        "hostId": {
                          "type": "string",
                          "description": "The machine that answered, added by this API to an answer that came from one."
                        },
                        "sent": {
                          "type": "string",
                          "enum": [
                            "delivered",
                            "typed",
                            "queued"
                          ],
                          "description": "For `send` (protocol 34), what became of the message. `delivered`: typed at the session's resting prompt, and the session confirmed it took it (its own hook, or its screen). `typed`: the keys went in at its resting prompt and Enter was pressed, and nothing confirmed it within ten seconds; it is not retried, and is not a failure. `queued`: the session was not at a resting prompt, so the message waits in the machine's memory and is typed when it next is; `position` says where in line, and `why` says what it waits for."
                        },
                        "position": {
                          "type": "integer",
                          "minimum": 0,
                          "maximum": 8,
                          "description": "For `send`: how many messages are typed before this one, plus one, as the reply was made. `0` for one typed now; `1` is next."
                        },
                        "interrupted": {
                          "type": "boolean",
                          "description": "For `send` with `interrupt`: whether Esc was pressed. False when the session was at its prompt, where Esc would open something else, or asking a question, where Esc would answer it; `text` says which."
                        },
                        "why": {
                          "type": "string",
                          "enum": [
                            "working",
                            "asking",
                            "typing",
                            "starting",
                            "unseen"
                          ],
                          "description": "For a `send` that was `queued`, the one thing it waits for: the session is `working`; it is `asking` a person something, and the message waits behind the answer; somebody is `typing` at its prompt; it is `starting`, or being handed to its next engine; or its screen could not be read as a resting prompt (`unseen`)."
                        },
                        "queuedMessages": {
                          "type": "integer",
                          "minimum": 0,
                          "maximum": 8,
                          "description": "For `send`: how many messages are waiting to be typed into the session once this reply was made, this one included when it is `queued`."
                        }
                      }
                    }
                  ]
                }
              }
            }
          },
          "400": {
            "description": "not a well-formed intent"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/devices": {
      "post": {
        "tags": [
          "devices"
        ],
        "summary": "Register for push",
        "description": "Keyed by the push token rather than an id we mint, because the token is what identifies a delivery target \u2014 and a reinstall gives the same phone a new one, which should not accumulate as a second registration that fails forever.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "platform",
                  "token"
                ],
                "properties": {
                  "platform": {
                    "type": "string",
                    "enum": [
                      "ios",
                      "android",
                      "web"
                    ]
                  },
                  "token": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "registered"
          },
          "400": {
            "description": "unknown platform, or no token"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "that push token is registered to another device"
          },
          "507": {
            "description": "this fleet is holding as many push registrations as it can store"
          }
        }
      },
      "delete": {
        "tags": [
          "devices"
        ],
        "summary": "Stop notifying this device",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "token"
                ],
                "properties": {
                  "token": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "forgotten"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "not registered"
          }
        }
      }
    },
    "/api/devices/test": {
      "post": {
        "tags": [
          "devices"
        ],
        "summary": "Send this device a notification now",
        "description": "Push fails silently by nature: a registration that never arrived and a provider that was never configured look identical from a phone, which is to say they look like nothing at all. This is the only way to find out before the notification that matters.",
        "responses": {
          "200": {
            "description": "sent, or a reason it was not"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/apple/notifications": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "Apple's server-to-server notification",
        "description": "Apple POSTs a signed JWT here when a user changes mail forwarding, REVOKES this app from their Apple ID settings, or deletes their Apple Account. The last two mean a person has withdrawn consent, and every credential that person signed in with is revoked, found by the Apple user id their sign-in with Apple kept, since a withdrawal carries that and no address \u2014 along with the push registrations that went with them. A person who has not signed in with Apple since ids were kept is not found.\n\nPublic by necessity: Apple holds no credential of ours, so the signature on the JWT is the entire authentication. Anyone may POST here; only a message signed by Apple, for this app's audience, does anything.\n\nAnswers 200 to anything it can verify, including notifications it deliberately ignores, because Apple retries on failure and there is nothing to gain from making it retry a message we understood.\n\nOn a coordinator that holds several fleets, Apple's one endpoint for the App ID is `https://auth.<domain>/apple/notifications`: it verifies once and tells every fleet that is not deleted to revoke the address, and asks a fleet up to three times; one that still did not take it is named in the log, and the answer is 502. Apple documents no retry for these notifications, so none is counted on. Each fleet's own address still answers for that fleet alone.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "payload"
                ],
                "properties": {
                  "payload": {
                    "type": "string",
                    "description": "A JWT signed by Apple."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "verified \u2014 acted on, or deliberately ignored"
          },
          "401": {
            "description": "the notification did not verify"
          },
          "502": {
            "description": "on the auth host: a fleet did not take the withdrawal after three tries, and the person is still signed in there"
          },
          "503": {
            "description": "this coordinator has no audience configured, so it cannot check one"
          }
        }
      }
    },
    "/oauth/github/callback": {
      "get": {
        "summary": "Where GitHub sends a browser back after an authorization",
        "description": "Unauthenticated by necessity \u2014 a browser carries no fleet credential \u2014 and therefore finishes nothing. For a box's flow it answers a page that hands `code` and `state` to whatever opened the provider's page and holds a credential: this origin's `/me` page, by its own script, or the app at `fleetwright://github`. That client finishes with `POST /api/oauth/finish`. A device's own sign-in (a `d.` state) goes straight back to the app as before, and an installation from GitHub's page (`setup_action`, no state) is told where to connect. Returns HTML, because the thing reading it is a browser. Absent a configured App, every request here is refused.",
        "parameters": [
          {
            "name": "code",
            "in": "query",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "state",
            "in": "query",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "A page handing the code back to the app or to `/me`, which finish it. Nothing is connected yet.",
            "content": {
              "text/html": {
                "schema": {
                  "type": "string"
                }
              }
            }
          },
          "400": {
            "description": "Refused: no code, no state, or values that are not a code and a state.",
            "content": {
              "text/html": {
                "schema": {
                  "type": "string"
                }
              }
            }
          }
        },
        "security": []
      }
    },
    "/oauth/github/relayed": {
      "get": {
        "summary": "Finish a GitHub sign-in made through the OAuth relay",
        "description": "Where the OAuth relay (docs/relay-terms.md) sends a browser back, for a coordinator that has the App's client id and not its secret. The relay exchanged the code and sealed the token to this coordinator's registered key. Unauthenticated by necessity, so it opens nothing: like the callback it answers a page that hands `state` and `sealed` to the app or to `/me`, which finish with `POST /api/oauth/finish`. Returns HTML. A coordinator with no relay configured refuses every request here.",
        "parameters": [
          {
            "name": "state",
            "in": "query",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "sealed",
            "in": "query",
            "required": false,
            "schema": {
              "type": "string"
            },
            "description": "The token, sealed to this coordinator's key. Absent when `error` is present."
          },
          {
            "name": "error",
            "in": "query",
            "required": false,
            "schema": {
              "type": "string",
              "enum": [
                "denied",
                "limited",
                "exchange",
                "unavailable"
              ]
            },
            "description": "What went wrong at the relay, in one word."
          }
        ],
        "responses": {
          "200": {
            "description": "A page handing the sealed token back to the app or to `/me`. Nothing is connected yet.",
            "content": {
              "text/html": {
                "schema": {
                  "type": "string"
                }
              }
            }
          },
          "400": {
            "description": "Refused: what the relay said went wrong, or no sealed token.",
            "content": {
              "text/html": {
                "schema": {
                  "type": "string"
                }
              }
            }
          }
        },
        "security": []
      }
    },
    "/oauth/cloudflare/callback": {
      "get": {
        "summary": "Finish a Cloudflare OAuth authorization",
        "description": "Where Cloudflare redirects a browser after somebody authorizes this fleet's OAuth client. The same shape as the GitHub callback: unauthenticated by necessity, so it finishes nothing, and hands `code` and `state` to the app (`fleetwright://cloudflare`) or to `/me`, which finish with `POST /api/oauth/finish`. Returns HTML. Absent a configured client, every request here is refused.",
        "parameters": [
          {
            "name": "code",
            "in": "query",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "state",
            "in": "query",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "A page handing the code back to the app or to `/me`. Nothing is connected yet.",
            "content": {
              "text/html": {
                "schema": {
                  "type": "string"
                }
              }
            }
          },
          "400": {
            "description": "Refused: no code (the person pressed Deny), or values that are not a code and a state.",
            "content": {
              "text/html": {
                "schema": {
                  "type": "string"
                }
              }
            }
          }
        },
        "security": []
      }
    },
    "/api/oauth/finish": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Finish a GitHub or Cloudflare sign-in, as the person who started it",
        "description": "What the app, or the callback page on `/me`, sends with what the provider's redirect handed back. The state names a flow; the credential on this request must belong to the person who started it (the verified email must match), so a forwarded authorize link ends with nothing stored. Single-use: a second finish is refused. The token is then exchanged here, or by the host that offered a PKCE challenge, and stored on the host the flow named, as before.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "provider",
                  "state"
                ],
                "properties": {
                  "provider": {
                    "type": "string",
                    "enum": [
                      "github",
                      "cloudflare"
                    ]
                  },
                  "state": {
                    "type": "string"
                  },
                  "code": {
                    "type": "string",
                    "description": "The authorization code. Absent on the relayed GitHub path."
                  },
                  "sealed": {
                    "type": "string",
                    "description": "The relay's sealed token, on the relayed GitHub path, in place of `code`."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Connected: `ok`, and the sentence to show."
          },
          "400": {
            "description": "Refused: `error.code` is `not_yours` for a flow somebody else started, `expired` for unknown, expired or used, `bad_params` for no provider; otherwise the provider or the host declined, in words."
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/runner-tokens": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Runner tokens that are yours",
        "description": "Every token for an admin; only their own for a member. A runner token is how a repository\u2019s workflow enrols an ephemeral host as the person who minted it \u2014 see docs/ephemeral-hosts.md.",
        "responses": {
          "200": {
            "description": "`tokens`, never the secret half"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Mint a runner token",
        "description": "Belongs to the signed-in person, so runs it enrols are attributed to them: a runner has to be somebody\u2019s.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "name": {
                    "type": "string",
                    "description": "what it is for, usually the repository"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`id`, `token` (shown once) and `email`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "507": {
            "description": "this fleet cannot store another runner token"
          }
        }
      }
    },
    "/api/runner-tokens/{id}": {
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Revoke a runner token",
        "description": "Runs still using it are refused at enrolment from then on. A member can revoke their own; an admin any.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "revoked"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no such token, or not yours \u2014 the two are not distinguished on purpose"
          }
        }
      }
    },
    "/api/linked-repos": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Your linked repositories, one per role",
        "description": "One list with a role on each link, because the three roles want different visibility, credentials and warnings: `links` holds `{ role, repo, setAt }` for each role you have linked, and `fleet.runners` is the fleet\u2019s runner repository, which is what you get without one of your own. See docs/linked-repos.md.",
        "responses": {
          "200": {
            "description": "`links` and `fleet`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          }
        }
      }
    },
    "/api/linked-repos/{role}": {
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Link a repository for one role, once it passes that role\u2019s check",
        "description": "Checked as the Fleetwright GitHub App by the minting Worker, or on a permanent box with YOUR GitHub connection (`linkrepo`): an `archive` has to be private and writable, `runners` public with the runner workflows and Actions write, `templates` either and readable. Saved, as GitHub spells it, only if it passes; the check comes back either way, as `linkedRepo`. Linking an archive means the sessions you start from then on are pushed to it, each on a branch of its own, before they stop.",
        "parameters": [
          {
            "name": "role",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "enum": [
                "archive",
                "runners",
                "templates"
              ]
            },
            "description": "`archive` (private: where your sessions are pushed before they stop), `runners` (public: where your temporary machines start, the runner repository by another route) or `templates` (either: skills, presets, configs and workflows a session may read)"
          }
        ],
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "repo"
                ],
                "properties": {
                  "repo": {
                    "type": "string",
                    "description": "owner/repo"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "linked: `role`, `repo`, `linkedRepo` (the check) and `text`"
          },
          "400": {
            "description": "not a role, or not an owner/repo"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "the check did not pass, so nothing was linked: `linkedRepo` says which answer, `text` what to fix, and `needsConnection` when no box holds your GitHub connection"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Unlink the repository for one role",
        "description": "Sessions you start afterwards are not pushed to an archive; ones already running keep the archive they started with. Unlinking `runners` is clearing your runner repository.",
        "parameters": [
          {
            "name": "role",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "enum": [
                "archive",
                "runners",
                "templates"
              ]
            },
            "description": "`archive` (private: where your sessions are pushed before they stop), `runners` (public: where your temporary machines start, the runner repository by another route) or `templates` (either: skills, presets, configs and workflows a session may read)"
          }
        ],
        "responses": {
          "200": {
            "description": "unlinked, or there was nothing to unlink"
          },
          "400": {
            "description": "not a role"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          }
        }
      }
    },
    "/api/members": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "The organization: every member, and what you may do",
        "description": "A member is a person or an agent with a role, a place in a tree (`reportsTo`), standing instructions and a vault of its own. Everybody in the fleet reads the list. `you` says whether you are an admin, which member is yours, whom you manage (the tree, and `managers`), and whom you may start a session as. No credential is ever in a record. See docs/members.md.",
        "responses": {
          "200": {
            "description": "`members` and `you`"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/members/export": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Every member as a markdown file",
        "description": "One file a member, as `files: [{ name, text }]`: the record as YAML front matter and the instructions as the body. No credential is in one.",
        "responses": {
          "200": {
            "description": "`files`"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/members/import": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Make or change a member from its markdown file",
        "description": "One file, under the rules of any other write: an admin anywhere, a manager inside their own team. A field the file format does not have is refused by name.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "text"
                ],
                "properties": {
                  "text": {
                    "type": "string",
                    "description": "The file: front matter between two lines of three dashes, then the instructions."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the member, as saved"
          },
          "400": {
            "description": "the record does not read as a member, with the reason in `text`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin, and not this member\u2019s manager"
          }
        }
      }
    },
    "/api/members/{id}": {
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Make a member, or change one",
        "description": "An admin writes any member. A manager writes the members the tree puts under them, and moves one only to a place still under them; `managers`, `kind` and `email` are an admin\u2019s. This changes the record. Custody of the member\u2019s vault is held by the minting Worker and filed from a phone or the signing page (docs/members.md).",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$"
            },
            "description": "The member\u2019s id: lowercase letters, digits and hyphens, at most 40"
          }
        ],
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "name",
                  "kind",
                  "role"
                ],
                "properties": {
                  "name": {
                    "type": "string",
                    "maxLength": 80
                  },
                  "kind": {
                    "type": "string",
                    "enum": [
                      "person",
                      "agent"
                    ]
                  },
                  "email": {
                    "type": "string",
                    "description": "A person member\u2019s fleet address. An agent member has none."
                  },
                  "role": {
                    "type": "string",
                    "maxLength": 60
                  },
                  "title": {
                    "type": "string",
                    "maxLength": 80
                  },
                  "reportsTo": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "description": "Another member\u2019s id, or nobody. No cycles."
                  },
                  "managers": {
                    "type": "array",
                    "maxItems": 4,
                    "items": {
                      "type": "string"
                    },
                    "description": "Fleet addresses that manage this member beside the tree. An admin\u2019s to set."
                  },
                  "description": {
                    "type": "string",
                    "maxLength": 300
                  },
                  "workTypes": {
                    "type": "array",
                    "maxItems": 12,
                    "items": {
                      "type": "string"
                    }
                  },
                  "instructions": {
                    "type": "string",
                    "description": "Markdown the member\u2019s sessions open with, at most 4 KiB."
                  },
                  "engines": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 1,
                    "items": {
                      "type": "object",
                      "required": [
                        "engine"
                      ],
                      "properties": {
                        "engine": {
                          "type": "string",
                          "enum": [
                            "claude-code"
                          ]
                        },
                        "model": {
                          "type": "string"
                        }
                      }
                    }
                  },
                  "hosts": {
                    "type": "object",
                    "properties": {
                      "tag": {
                        "type": "string"
                      }
                    }
                  },
                  "budgetUsdMonth": {
                    "type": [
                      "number",
                      "null"
                    ],
                    "description": "The member\u2019s budget for a UTC month, in dollars at API prices, or `null` for none. What its sessions cost is counted against it whatever the fleet\u2019s settings (`GET /api/budgets`). What a start past it meets is the fleet\u2019s `budgets` setting (`PUT /api/budgets/settings`): `off`, the default, stops nothing; `ask` has the start wait for an approval; `refuse` refuses it until the month turns or the budget is raised. No session already running is stopped by it. A member made under an id one was removed from has what that id spent this month, and the budget the removed one had when this field is left out, which `text` then says; `null` sent here means none (docs/budgets.md)."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the member, as saved"
          },
          "400": {
            "description": "the record does not read as a member, with the reason in `text`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin, and not this member\u2019s manager"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Remove a member",
        "description": "Refused while anybody reports to it. Removes it from the fleet's list only. The vault keeps its own record of who may use a member's credentials, and this does not tell it: a phone's Org screen tells the vault first when it removes a member.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$"
            },
            "description": "The member\u2019s id: lowercase letters, digits and hyphens, at most 40"
          }
        ],
        "responses": {
          "200": {
            "description": "removed"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not an admin, and not this member\u2019s manager"
          },
          "404": {
            "description": "no member by that id"
          },
          "409": {
            "description": "somebody still reports to it"
          }
        }
      }
    },
    "/api/mcp/tasks": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Make an MCP task for a call that has not finished",
        "description": "Asked by the MCP server and nobody else, as the person its credential acts for, right after a start that went to work (`run`), a message that has to wait (`send`, from a box at protocol 36, with the box's `messageId`), a delegation (`delegate`, with the fleet task's id in `fleetTask`), or a `fleet_await` on a session still going (`run` again, answered with the MCP task already following it). Written before it is answered: an MCP client is given the id only once it exists. An MCP task is an MCP client following one call (docs/mcp.md, \"MCP tasks\"), never a task on the fleet's board.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "kind"
                ],
                "properties": {
                  "kind": {
                    "type": "string",
                    "enum": [
                      "send",
                      "run",
                      "delegate"
                    ]
                  },
                  "session": {
                    "type": "string",
                    "description": "The session it follows"
                  },
                  "hostId": {
                    "type": "string",
                    "description": "The box the session is on"
                  },
                  "messageId": {
                    "type": "string",
                    "description": "For `send`: the box's own id for the message (protocol 36)"
                  },
                  "fleetTask": {
                    "type": "string",
                    "description": "For `delegate`: the fleet task's id"
                  },
                  "lead": {
                    "type": "string",
                    "description": "What the call said first, put before the result when it ends"
                  },
                  "statusMessage": {
                    "type": "string",
                    "description": "What it says while it is working"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the MCP task, as `tasks/get` answers it: `taskId`, `status` (`working`, `completed` or `cancelled`), `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`, and `result`, a tool result, once completed"
          },
          "400": {
            "description": "not a kind of MCP task, not a session you can follow, a box under protocol 36 for a send, or as many open as one person may have"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "a credential that names nobody"
          }
        }
      }
    },
    "/api/mcp/tasks/{id}": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Read an MCP task",
        "description": "For the person it is theirs and nobody else, with whether they can still see the session asked again. Where no event has said anything for a poll interval, the coordinator asks the session's box first, as `fleet_await` would. Unknown, expired, somebody else's and no longer visible are one answer, 404.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^mcpt_[a-z2-7]{26}$"
            },
            "description": "The MCP task\u2019s id: `mcpt_` and 26 characters of base 32. Not a fleet task\u2019s id (`/api/tasks`)."
          }
        ],
        "responses": {
          "200": {
            "description": "the MCP task, as `tasks/get` answers it: `taskId`, `status` (`working`, `completed` or `cancelled`), `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`, and `result`, a tool result, once completed"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "a credential that names nobody"
          },
          "404": {
            "description": "no MCP task by that id that is yours to follow"
          }
        }
      }
    },
    "/api/mcp/tasks/{id}/cancel": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Stop following an MCP task",
        "description": "Stops following it, and nothing else: the session is untouched, and a message that is waiting still waits. Ending a session is `stop`.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^mcpt_[a-z2-7]{26}$"
            },
            "description": "The MCP task\u2019s id: `mcpt_` and 26 characters of base 32. Not a fleet task\u2019s id (`/api/tasks`)."
          }
        ],
        "responses": {
          "200": {
            "description": "the MCP task, as `tasks/get` answers it: `taskId`, `status` (`working`, `completed` or `cancelled`), `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`, and `result`, a tool result, once completed"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "a credential that names nobody"
          },
          "404": {
            "description": "no MCP task by that id that is yours to follow"
          }
        }
      }
    },
    "/api/tasks": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "The tasks you may see",
        "description": "A task is the record above sessions: a brief, one assignee, a branch, the session that holds its lock, its result and every change of hands (docs/tasks.md). You see the ones you made, the ones assigned to a member you act for, and all of them as an admin. Newest first.",
        "parameters": [
          {
            "name": "state",
            "in": "query",
            "required": false,
            "schema": {
              "type": "string",
              "enum": [
                "open",
                "working",
                "returned",
                "done",
                "cancelled"
              ]
            },
            "description": "Only the tasks in this state"
          }
        ],
        "responses": {
          "200": {
            "description": "`tasks`"
          },
          "400": {
            "description": "`state` is not one a task has, `bad_state`: a state nobody has is not a request for every task"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Make a task",
        "description": "Open, with a branch named from its id and title that never changes. Nothing runs until a session is started on it. A task made with no assignee is routed as it is made when its routing mode is not `off`: the answer\u2019s `task.route` says how it was decided, and `task.assignee` who it went to, if anybody.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "title",
                  "brief"
                ],
                "properties": {
                  "title": {
                    "type": "string",
                    "maxLength": 120,
                    "description": "One line that says what it is."
                  },
                  "brief": {
                    "type": "string",
                    "description": "What to do, where, and what to hand back, as markdown. At most 2400 bytes: it is all the session gets, and it is short on purpose."
                  },
                  "workType": {
                    "type": "string",
                    "description": "The kind of work, a slug as on a member."
                  },
                  "repo": {
                    "type": "string",
                    "description": "The repository the work is in, written owner/repo."
                  },
                  "assignee": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "description": "One member\u2019s id, or nobody. Assigning needs standing over that member: they are on your team, or you may start a session as them."
                  },
                  "parent": {
                    "type": "string",
                    "description": "The task this one is delegated from, which you must be able to see."
                  },
                  "routing": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "enum": [
                      "auto",
                      "manual",
                      "off",
                      "",
                      null
                    ],
                    "description": "This task\u2019s own routing mode, whatever the fleet\u2019s is (docs/routing.md): `manual` routes it by the rules and asks a person to pick among several members, `auto` lets the fleet\u2019s model pick where it has one, `off` leaves it unassigned. Empty or null follows the fleet\u2019s setting."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the task, and `start`: what to sign to start a session on it, or null"
          },
          "400": {
            "description": "the record does not read as a task, with the reason in `text`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "no signed-in identity, or no standing over the assignee"
          },
          "404": {
            "description": "no such member, or no such parent that you can see"
          },
          "409": {
            "description": "the fleet holds as many unfinished tasks as it keeps"
          }
        }
      }
    },
    "/api/tasks/{id}": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "One task, and what to sign to start it",
        "description": "`start` is the `start` verb\u2019s own parameters for a session on this task: `member`, `taskId`, `taskBranch`, `taskRepo` and the words as `task`. A device shows the words and signs exactly them, and a start on the task that carries any other words is refused, `task_words`. Null when nobody can start it now. A task you may not see answers as one that does not exist.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^t[1-9][0-9]{0,8}$"
            },
            "description": "The task\u2019s id: `t` and a number"
          }
        ],
        "responses": {
          "200": {
            "description": "`task` and `start`"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no task by that id that you can see"
          }
        }
      },
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Change a task, or hand it to another member",
        "description": "Only the fields sent change. A new `assignee` is a handoff, written down with who did it and `note`, and is refused while a session holds the task. So is a new `title`, `brief` or `repo`, 409 `task_locked`, from the start until what came back is accepted or reopened: they are what its session was told. At any other time a change to them is written down as `words`. A new `workType` is written down too. On a task whose kind of work the fleet asks about before a start, or was, changing it takes somebody who manages the assignee or a fleet admin, and anybody else is answered 403 `not_manager`.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^t[1-9][0-9]{0,8}$"
            },
            "description": "The task\u2019s id: `t` and a number"
          }
        ],
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "title": {
                    "type": "string",
                    "maxLength": 120,
                    "description": "One line that says what it is."
                  },
                  "brief": {
                    "type": "string",
                    "description": "What to do, where, and what to hand back, as markdown. At most 2400 bytes: it is all the session gets, and it is short on purpose."
                  },
                  "workType": {
                    "type": "string",
                    "description": "The kind of work, a slug as on a member."
                  },
                  "repo": {
                    "type": "string",
                    "description": "The repository the work is in, written owner/repo."
                  },
                  "assignee": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "description": "One member\u2019s id, or nobody. Assigning needs standing over that member: they are on your team, or you may start a session as them."
                  },
                  "note": {
                    "type": "string",
                    "description": "Why it changed hands. At most 300 bytes."
                  },
                  "routing": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "enum": [
                      "auto",
                      "manual",
                      "off",
                      "",
                      null
                    ],
                    "description": "This task\u2019s own routing mode, whatever the fleet\u2019s is (docs/routing.md): `manual` routes it by the rules and asks a person to pick among several members, `auto` lets the fleet\u2019s model pick where it has one, `off` leaves it unassigned. Empty or null follows the fleet\u2019s setting."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the task, as saved"
          },
          "400": {
            "description": "a field does not read, with the reason in `text`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "no standing over the new assignee, or over a kind of work the fleet asks about"
          },
          "404": {
            "description": "no task by that id that you can see"
          },
          "409": {
            "description": "a session holds it, or it is done or cancelled"
          }
        }
      }
    },
    "/api/tasks/{id}/act": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Release, accept, reopen or cancel a task",
        "description": "`release` ends the lock a session holds and leaves the task open. `accept` takes a result that came back, and the task is done. `reopen` sends a returned or done task back to open, with a note the next session is told. `cancel` closes it. None of them stops a session: that is `stop`, asked of its box.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^t[1-9][0-9]{0,8}$"
            },
            "description": "The task\u2019s id: `t` and a number"
          }
        ],
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "action"
                ],
                "properties": {
                  "action": {
                    "type": "string",
                    "enum": [
                      "release",
                      "accept",
                      "reopen",
                      "cancel"
                    ]
                  },
                  "note": {
                    "type": "string",
                    "description": "Required to reopen. At most 300 bytes."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the task, as it is now"
          },
          "400": {
            "description": "not one of the four, or a reopen with no note"
          },
          "401": {
            "description": "no credential"
          },
          "404": {
            "description": "no task by that id that you can see"
          },
          "409": {
            "description": "the task is not in a state that action applies to"
          }
        }
      }
    },
    "/api/tasks/{id}/route": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Route a task to a member, or answer who it goes to",
        "description": "With an empty body, the fleet decides which member an open, unassigned task goes to, in a fixed order: the rule for its kind of work, then the only member who takes it, then a pick among several by the fleet\u2019s model (in `auto`, where the fleet has one) or by a person. Only among members the person asking could have assigned it to by hand. With `member`, it is that person\u2019s answer: an assignment by hand, checked as one, and written on the task as the answer. Every decision is `task.route` and a line in `task.handoffs`. Routing starts no session (docs/routing.md).",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^t[1-9][0-9]{0,8}$"
            },
            "description": "The task\u2019s id: `t` and a number"
          }
        ],
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "member": {
                    "type": "string",
                    "description": "A member\u2019s id: the answer to which member it goes to. Leave out to have the fleet decide."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the task, as it is now, and what to sign to start it"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "the member named is not one you may hand work to"
          },
          "404": {
            "description": "no task by that id that you can see, or no member by the id given, whether or not it reads as one"
          },
          "409": {
            "description": "the task already has a member, is not open, is being worked on, or routing is off for it"
          }
        }
      }
    },
    "/api/settings": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Who may sign in to the fleet, and what it is called",
        "description": "A fleet admin only: the allowlist is a list of colleagues, like the invitations. `from` says where both are read from: `environment` on a coordinator with one fleet, where they are `FLEETWRIGHT_AUTH_ALLOW` and `FLEETWRIGHT_NAME` and are changed by whoever deploys it; `fleet` on a coordinator that holds several, where each fleet keeps its own and its admins change them here. The legacy fleet copied the environment's once, the first time it was one of several.",
        "responses": {
          "200": {
            "description": "`{ settings: { allow: [\"@example.com\", \"someone@elsewhere.example\"], name, from: \"environment\" | \"fleet\" } }`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          }
        }
      }
    },
    "/api/settings/allow": {
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Set who may sign in to the fleet",
        "description": "A fleet admin only, on a fleet that keeps its own (`from: fleet`). The whole list, replacing the one there: whole addresses, or `@domain` for everybody at one. The people invited, and the first or recovery admin named, may sign in whatever it says. Recorded in the fleet's activity.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "allow"
                ],
                "properties": {
                  "allow": {
                    "type": "array",
                    "maxItems": 200,
                    "items": {
                      "type": "string",
                      "maxLength": 254
                    },
                    "description": "Whole addresses, or `@domain`."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the settings, as they are now"
          },
          "400": {
            "description": "an entry that is neither a whole address nor `@domain`, or more than 200"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "this fleet reads `FLEETWRIGHT_AUTH_ALLOW`, which is changed where it is set"
          }
        }
      }
    },
    "/api/settings/name": {
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Name the fleet",
        "description": "A fleet admin only, on a fleet that keeps its own (`from: fleet`). The name an invitation gives the fleet. Recorded in the fleet's activity.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "name"
                ],
                "properties": {
                  "name": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 60,
                    "description": "Spaces and line breaks in it are one space each."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the settings, as they are now"
          },
          "400": {
            "description": "empty, or longer than 60 characters"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "409": {
            "description": "this fleet reads `FLEETWRIGHT_NAME`, which is changed where it is set"
          }
        }
      }
    },
    "/api/routing": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "How the fleet routes a task with no assignee",
        "description": "The fleet\u2019s routing mode and its rules by kind of work, read by anybody signed in. `model` says whether a pick among several members can be a model\u2019s on this fleet; where it is false, `auto` asks a person (docs/routing.md).",
        "responses": {
          "200": {
            "description": "`{ routing: { mode, rules, updatedBy, updatedAt }, model, you: { admin } }`"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Set the fleet\u2019s routing",
        "description": "A fleet admin only. Either field may be left out to keep what it is. This moves no task that already has a member.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "mode": {
                    "type": "string",
                    "enum": [
                      "off",
                      "manual",
                      "auto"
                    ],
                    "description": "`off` routes nothing. `manual` routes by the rules and asks a person to pick among several members. `auto` lets the fleet\u2019s model pick where it has one."
                  },
                  "rules": {
                    "type": "array",
                    "maxItems": 40,
                    "description": "Every rule, replacing the list: one member a kind of work.",
                    "items": {
                      "type": "object",
                      "required": [
                        "workType",
                        "member"
                      ],
                      "properties": {
                        "workType": {
                          "type": "string",
                          "description": "A kind of work, a slug as on a member."
                        },
                        "member": {
                          "type": "string",
                          "description": "The member\u2019s id."
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the routing, as it is now"
          },
          "400": {
            "description": "not a mode, or a rule that does not read as one"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          },
          "404": {
            "description": "a rule names a member the fleet does not have"
          }
        }
      }
    },
    "/api/spawning": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "What sessions started by sessions run on",
        "description": "The fleet's setting, read by anybody signed in (docs/session-trees.md). `engines` is an engines line in the form a member's is written (`claude-code,codex=<model>,opencode=<provider>/<model>`), or null when no admin has set one: a session started by a person's own session then runs on Claude Code with the model it picks, and one started by a member's on the member's own engines. A machine's admins may set their own (`boxengines.spawnEngines`, its health's `spawnEngines`), which wins for those that land on it. `text` is the sentence the phones show.",
        "responses": {
          "200": {
            "description": "`{ ok, engines: string|null, updatedBy: string|null, updatedAt, text }`"
          },
          "401": {
            "description": "no credential"
          }
        }
      },
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Set what sessions started by sessions run on",
        "description": "A fleet admin only (`not_admin`, 403). `engines` null goes back to the default. A line that is not engines in the member form is refused with the sentence a member's engines are refused with (`bad_engines`).",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "engines"
                ],
                "properties": {
                  "engines": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "maxLength": 300,
                    "description": "An engines line, in order, or null for the default."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the setting, as it is now, in the shape GET answers"
          },
          "400": {
            "description": "not an engines line"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          }
        }
      }
    },
    "/api/delegations": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "What you signed for the fleet to send in your name",
        "description": "Your live delegations (docs/signed-intents.md, \"Delegations\"), each the grant as you signed it. A grant for a session to start sessions carries `spawn` with it, and beside it, unsigned, `session`: where the session it was made with is, as its start's reply said, or null when the fleet does not know. A grant made both ways (protocol 27), once for the fleet and once without it, is one delegation, and counts once against the eight a person may keep. Listed with `pairs=1`, by an app that revokes both forms at the minter, it is one item: the form made for the fleet, with the other beside it, unsigned, as `twin`, and `DELETE /api/delegations/{id}?pairs=1` with either id withdraws both. Without it, each form is an item of its own, and `DELETE /api/delegations/{id}` withdraws only the one named: an app that reads no `twin` revokes each form at the minter by itself, and withdrawing both on the first would stop the fleet carrying a form the minter was never asked to revoke.",
        "parameters": [
          {
            "name": "pairs",
            "in": "query",
            "required": false,
            "description": "`1` to list a grant made both ways as one item, with its other form as `twin`. Sent by an app that revokes both forms at the minter, and with `DELETE` too, to withdraw both.",
            "schema": {
              "type": "string",
              "enum": [
                "1"
              ]
            }
          }
        ],
        "responses": {
          "200": {
            "description": "The grants.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "properties": {
                    "ok": {
                      "type": "boolean"
                    },
                    "delegations": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "required": [
                          "v",
                          "id",
                          "actor",
                          "verbs",
                          "hosts",
                          "match",
                          "issuedAt",
                          "expires"
                        ],
                        "properties": {
                          "v": {
                            "type": "integer",
                            "enum": [
                              1
                            ]
                          },
                          "id": {
                            "type": "string"
                          },
                          "actor": {
                            "type": "string"
                          },
                          "verbs": {
                            "type": "array",
                            "items": {
                              "type": "string"
                            }
                          },
                          "hosts": {
                            "type": "array",
                            "items": {
                              "type": "string"
                            }
                          },
                          "match": {
                            "type": "object",
                            "additionalProperties": true
                          },
                          "fleet": {
                            "type": "string",
                            "pattern": "^[a-z0-9]{20}$",
                            "description": "The id of the fleet it was made for, signed with the rest (protocol 27). Absent on a grant made without one."
                          },
                          "members": {
                            "type": "array",
                            "items": {
                              "type": "string"
                            },
                            "description": "The members a start under it may run as. Absent is none."
                          },
                          "spawn": {
                            "type": "object",
                            "required": [
                              "depth",
                              "engines",
                              "mode",
                              "perDay",
                              "tree"
                            ],
                            "additionalProperties": false,
                            "description": "Protocol 26: on a grant for a session to start sessions of its own, signed with the rest (docs/signed-intents.md): the tree, how deep its sessions may go below the person's own (at most 3), how many it may start in a UTC day (at most 50), the mode they run in, and the engines line the phone read from `GET /api/spawning` when it signed (`engines`, an empty string for none set, which is Claude Code alone): no session it starts runs on anything that line does not name. A grant without it is refused. Its verbs are `start`, `peek` and `stop`, its hosts `[\"*\"]`, its match `{}`, and it names one member at most. It lasts seven days at most.",
                            "properties": {
                              "depth": {
                                "type": "integer",
                                "minimum": 1,
                                "maximum": 3
                              },
                              "engines": {
                                "type": "string",
                                "maxLength": 300
                              },
                              "mode": {
                                "type": "string",
                                "enum": [
                                  "safe",
                                  "dangerous"
                                ]
                              },
                              "perDay": {
                                "type": "integer",
                                "minimum": 1,
                                "maximum": 50
                              },
                              "tree": {
                                "type": "string",
                                "pattern": "^[A-Za-z0-9_-]{16,64}$"
                              }
                            }
                          },
                          "session": {
                            "type": [
                              "object",
                              "null"
                            ],
                            "description": "Beside a grant with `spawn` only, and not signed: the session it was made with, `{ name, hostId }`, or null when not known.",
                            "properties": {
                              "name": {
                                "type": "string"
                              },
                              "hostId": {
                                "type": "string"
                              }
                            }
                          },
                          "twin": {
                            "type": "object",
                            "required": [
                              "id",
                              "expires"
                            ],
                            "description": "With `pairs=1`, beside a grant made for the fleet whose other form, made without it, the fleet keeps too, and not signed: that form's `id` and `expires`. The two are counted, listed and withdrawn as one delegation; a phone revoking it at the minter revokes both ids. Absent on a grant made one way.",
                            "properties": {
                              "id": {
                                "type": "string"
                              },
                              "expires": {
                                "type": "integer"
                              }
                            }
                          },
                          "issuedAt": {
                            "type": "integer"
                          },
                          "expires": {
                            "type": "integer"
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/budgets": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "What each member has spent this month, and what a budget does",
        "description": "For each member the caller may see (an admin: everybody; a manager: their team; a person: their own member), what the coordinator saw its sessions spend this UTC month, in dollars at API prices as each session counted its own cost, against its `budgetUsdMonth`. `unknownSessions` is how many of its sessions have a cost that is not all counted: one that reported none, one that reported more in one report than the fleet counts, and a start as the member that its machine never answered. The figure is then a floor, never read as nothing, and `words` is the sentence that says which. `settings` is what the fleet does at a budget and what else needs approval (docs/budgets.md).",
        "responses": {
          "200": {
            "description": "`{ settings: { budgets, dangerous, paidApi, workTypes }, members: [{ member, name, budgetUsdMonth, month, usd, unknownSessions, over, words }], you: { admin } }`"
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/budgets/settings": {
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Set what a budget does, and what needs approval",
        "description": "A fleet admin only. Any field may be left out to keep what it is. Off by default: budgets are counted and stop nothing.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "budgets": {
                    "type": "string",
                    "enum": [
                      "off",
                      "ask",
                      "refuse"
                    ],
                    "description": "What happens to a start as a member whose month is spent: nothing, an approval is asked for, or it is refused."
                  },
                  "dangerous": {
                    "type": "boolean",
                    "description": "Whether a member start that skips permission prompts needs approval."
                  },
                  "paidApi": {
                    "type": "boolean",
                    "description": "Whether a start as a member with an engine that bills an API key needs approval. On until an admin turns it off: no budget counts what a key spends."
                  },
                  "workTypes": {
                    "type": "array",
                    "maxItems": 20,
                    "items": {
                      "type": "string"
                    },
                    "description": "Kinds of work whose tasks need approval before a session starts on one."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the setting, as it is now"
          },
          "400": {
            "description": "not a mode, a flag or a list of kinds of work"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not a fleet admin"
          }
        }
      }
    },
    "/api/approvals": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "The approvals you asked for, and the ones you may answer",
        "description": "A start as a member that is past its budget, skips permission prompts, or is on a kind of work the owner named is refused with an approval. Each one here says who asked, as which member, on which task, why, where it stands, and `mayAnswer`: whether it is the caller\u2019s to answer.",
        "responses": {
          "200": {
            "description": "`{ approvals: [{ id, member, memberName, task, reasons, askedBy, askedAt, state, decidedBy?, decidedAt?, note?, mayAnswer, words }] }`, newest first. The last reason\u2019s `text` ends with what the session is to be told: the start of its words on one line."
          },
          "401": {
            "description": "no credential"
          }
        }
      }
    },
    "/api/approvals/{id}": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Approve or decline a start",
        "description": "Somebody who manages the member, or a fleet admin. An approval given is for one start by the person who asked, as that member, on that task, within the hour, whose session is told what it was to be told when the approval was asked for: the same start, sent again, goes through. Other words, or a task whose brief was changed since, need a new approval. So does another machine for a start that names a profile, which is approved on the one machine that holds it, and another named secret, or one where there was none, on any start: the reasons say the machine and the secret an approval is for. An approval given before those two were part of one does not cover a start that names either, and the refusal says so. Nothing is held or queued.",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "pattern": "^a[1-9][0-9]{0,8}$"
            },
            "description": "The approval\u2019s id: `a` and a number"
          }
        ],
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "answer"
                ],
                "properties": {
                  "answer": {
                    "type": "string",
                    "enum": [
                      "approve",
                      "decline"
                    ]
                  },
                  "note": {
                    "type": "string",
                    "description": "Told to the person who asked. At most 300 bytes."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "the approval, as it is now"
          },
          "400": {
            "description": "not approve or decline, or a note too long"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "yours to ask for and not yours to answer"
          },
          "404": {
            "description": "no approval by that id that you can see"
          },
          "409": {
            "description": "already answered, used or run out"
          }
        }
      }
    },
    "/api/runner-repo": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Your own runner repository",
        "description": "Where your temporary machines come from: `repo` is yours, null when you have not set one, and `fleet` is the fleet\u2019s, which is what you get without one. See docs/runner-central.md.",
        "responses": {
          "200": {
            "description": "`repo` and `fleet`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          }
        }
      },
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Set your runner repository, once it passes the check",
        "description": "A permanent box checks it with YOUR GitHub connection \u2014 public, the Fleetwright GitHub App installed with Actions write, and which runner workflows it carries \u2014 and it is saved, as GitHub spells it, only if every answer is one a dispatch can use. The check comes back either way, as `runnerRepo`.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "repo"
                ],
                "properties": {
                  "repo": {
                    "type": "string",
                    "description": "owner/repo"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "saved: `repo`, `runnerRepo` (the check) and `text`"
          },
          "400": {
            "description": "not an owner/repo"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "the check did not pass, so nothing was saved: `runnerRepo` says which answer, `text` what to fix, and `needsConnection` when no box holds your GitHub connection"
          }
        }
      },
      "delete": {
        "tags": [
          "identity"
        ],
        "summary": "Clear your runner repository",
        "description": "Your machines come from the fleet\u2019s repository again, when it has one.",
        "responses": {
          "200": {
            "description": "cleared, or there was nothing to clear"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          }
        }
      }
    },
    "/api/vm-standby": {
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Keep machines ready, or stop",
        "description": "Keep `count` machines (0 to 3) from `template` booted and joined, on `network` or behind the edge router, so a session on that image starts on one at once. 0 keeps none; machines kept beyond the new count are ended.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "count"
                ],
                "properties": {
                  "template": {
                    "type": "string",
                    "description": "a machine image, as `vmImages` lists it"
                  },
                  "count": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 3
                  },
                  "network": {
                    "type": [
                      "string",
                      "null"
                    ],
                    "description": "a network of the pool, as the image lists it; null is behind the edge router"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`vmStandby` as it now is"
          },
          "400": {
            "description": "a count, image or network that is not one"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "no box offers that image now, or the fleet keeps as many as it can store"
          }
        }
      }
    },
    "/api/holders": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "The pool\u2019s own machines waiting on you",
        "description": "Each name reserved for a pool\u2019s own machine you made, with the requests made under it: `holders` is `[{ hostId, address, madeAt, until, requests: [{ key, publicJwk, proof, at }] }]`. A name with no requests after its first boot is a machine that never asked. The phone checks each proof with the secret it made before it offers to approve. See docs/hypervisors.md.",
        "responses": {
          "200": {
            "description": "`holders`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "A pin for a pool\u2019s own machine you are about to make",
        "description": "`{ address }`, the cluster it holds. For a phone setting up a Proxmox VE node itself, which runs no job a box could ask with: the same single-use pin, name and day-long reservation a setup job is given (`holder-pin`). The setup script clones the machine as root, outside the fleet\u2019s pool, booted to join with this. A few waiting at once each. See docs/proxmox.md.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "address"
                ],
                "properties": {
                  "address": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`{ pin, hostId, expiresAt, until }`"
          },
          "400": {
            "description": "no address, or not one"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "429": {
            "description": "`too_many`: as many as one may have waiting already"
          },
          "507": {
            "description": "`pins_full`"
          }
        }
      }
    },
    "/api/holders/{hostId}/approve": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Let a pool\u2019s own machine join",
        "description": "`{ key }`, the whole SHA-256 of the key in the request being approved. Enrols that key under the reserved name as a permanent host. Holding the pool is a separate call, to the vault, for this key alone. Only the person who made it, and only a request still waiting.",
        "parameters": [
          {
            "name": "hostId",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "key"
                ],
                "properties": {
                  "key": {
                    "type": "string",
                    "description": "64 hex characters"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "joined: `{ hostId, address, fingerprint }`"
          },
          "400": {
            "description": "no key named"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "404": {
            "description": "not waiting on you, or no request with that key"
          },
          "409": {
            "description": "`already_joined`"
          },
          "507": {
            "description": "`hosts_full`, or `person_full` when the person already has as many machines as one may add"
          }
        }
      }
    },
    "/api/holders/{hostId}/decline": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Decline one request to join",
        "description": "`{ key }`. That request is dropped and the name stays reserved, since the declined request may have been a stranger\u2019s beside the real machine\u2019s.",
        "parameters": [
          {
            "name": "hostId",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "key"
                ],
                "properties": {
                  "key": {
                    "type": "string",
                    "description": "64 hex characters"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "declined"
          },
          "400": {
            "description": "no key named"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "404": {
            "description": "not waiting on you, or no request with that key"
          }
        }
      }
    },
    "/api/runners/dispatch": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Start a runner from your own device",
        "description": "Mints the dispatch ticket `provision` would, and holds the session to start when the runner joins, but hands the dispatch to the caller instead of to a permanent box: `repo`, `workflow` and `inputs` are what to send GitHub's `POST /repos/{repo}/actions/workflows/{workflow}/dispatches` with the caller's own GitHub sign-in, on the repository's default branch. No permanent box is involved. See docs/runner-central.md.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "platform"
                ],
                "properties": {
                  "platform": {
                    "type": "string",
                    "enum": [
                      "macos",
                      "windows",
                      "linux",
                      "android"
                    ]
                  },
                  "minutes": {
                    "type": "integer",
                    "minimum": 5,
                    "maximum": 350
                  },
                  "start": {
                    "type": "object",
                    "description": "a session to start when it joins: `task`, `title`, `brief`, `mode`, as `start` takes them"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`repo`, `workflow`, `inputs` (`minutes`, `ticket`, `coordinator`) and `text`"
          },
          "400": {
            "description": "not a platform, or minutes out of range"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "nowhere to start one: no runner repository is set for you or for the fleet"
          }
        }
      }
    },
    "/api/runners/cancel": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "End a runner of yours from your own device",
        "description": "Says which GitHub Actions run a temporary machine of yours is, so that a caller holding its own GitHub sign-in can end it early: `repo` and `run` are what to send GitHub's `POST /repos/{repo}/actions/runs/{run}/cancel` with that sign-in. GitHub answers 202 when it accepts, and 409 when the run has already ended. The runner goes when its job ends, and every session on it goes with it. Only the runner's owner is told, admins included: somebody else's runner, a name that is not a runner and one that has gone are all refused with `unknown_host` in the same words. Nothing in the answer is a credential. The `endrunner` verb does the same through a permanent box holding your GitHub connection. See docs/runner-central.md.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "runner"
                ],
                "properties": {
                  "runner": {
                    "type": "string",
                    "pattern": "^gha-[A-Za-z0-9-]{1,150}-\\d{1,20}-\\d{1,4}$",
                    "description": "the runner's name, as status shows it"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`runner`, `repo`, `run` and `text`"
          },
          "400": {
            "description": "not a runner's name"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "`unknown_host`: not a runner of yours that is still in the fleet; `no_run`: yours, but it joined before the fleet kept which run it is"
          }
        }
      }
    },
    "/api/github/device": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Start signing in to GitHub on this device",
        "description": "The App's client id and the callback GitHub sends the browser back through, for a device that runs GitHub's sign-in page itself with its own PKCE verifier and a state beginning `d.`. Not the client secret: that stays in the minting Worker, which finishes the exchange (POST). The callback hands the code back to the app at `fleetwright://github` and exchanges nothing.",
        "responses": {
          "200": {
            "description": "`clientId`, `redirectUri`, `statePrefix`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "503": {
            "description": "this fleet has no GitHub App configured"
          }
        }
      },
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Finish or renew this device's GitHub sign-in",
        "description": "`sealed` is `{ v: 1, grant: 'code'|'refresh', code, verifier, redirectUri, refreshToken, reply, at }` sealed on the device to the minting Worker's deposit key. The coordinator relays it unread; the minter makes the exchange with the client secret only it holds, and returns the token sealed to `reply`, a key only the device has. See docs/runner-central.md.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "sealed"
                ],
                "properties": {
                  "sealed": {
                    "type": "object",
                    "description": "`{ epk, iv, ct }` from src/fleet/seal.js"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`sealed`, the token for the device, and `text`"
          },
          "400": {
            "description": "not a sealed sign-in"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "refused: `error.code` and `text` say why (stale, sealed to another key, GitHub refused the code, no minter)"
          }
        }
      }
    },
    "/api/claude-login": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "The key your Claude login is sealed to",
        "description": "The minting Worker's deposit key, as it states it. The deposit tool compares it with the pin your operator gave you and refuses when they differ, because a coordinator is exactly what would swap it. See docs/runner-central.md, \u201cYour Claude login on a runner\u201d.",
        "responses": {
          "200": {
            "description": "`key`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "503": {
            "description": "this fleet's minting Worker keeps no Claude logins"
          }
        }
      },
      "put": {
        "tags": [
          "identity"
        ],
        "summary": "Deposit, replace or forget your Claude login",
        "description": "`sealed` is a `claude setup-token` and a GitHub token of yours, sealed on your computer to the minting Worker's key, so this coordinator carries it unread. The minter asks GitHub whose account the GitHub token is, keeps the Claude token for that account's runners, and discards the GitHub token. A null Claude token forgets the one kept.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "sealed"
                ],
                "properties": {
                  "sealed": {
                    "type": "object",
                    "description": "`{ epk, iv, ct }` from src/fleet/seal.js"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "kept or forgotten: `login` (the GitHub account), `forgotten`, `text`"
          },
          "400": {
            "description": "not a sealed login"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "refused by the minter: `error.code` and `text` say why \u2014 stale, sealed to another key, not a token, or GitHub would not say whose"
          }
        }
      }
    },
    "/api/enroll/actions": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "Admit a GitHub Actions job as an ephemeral host",
        "description": "Reachable without a credential BECAUSE the job\u2019s OIDC token is the credential: verified against GitHub\u2019s keys, bound to the repositories in FLEETWRIGHT_ACTIONS_REPOS, and single-use. Returns a pin the runner spends at /api/enroll/host \u2014 see docs/ephemeral-hosts.md.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "token"
                ],
                "properties": {
                  "token": {
                    "type": "string",
                    "description": "the job\u2019s ACTIONS_ID_TOKEN"
                  },
                  "ticket": {
                    "type": "string",
                    "description": "a single-use ticket from a `provision` dispatch, which attributes the run to the person who asked for it"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "a pin, host-bound and short-lived"
          },
          "403": {
            "description": "the token did not verify, or names a repository this fleet does not admit \u2014 `error.code` is `bad_token`"
          },
          "503": {
            "description": "FLEETWRIGHT_ACTIONS_REPOS is unset \u2014 this coordinator admits no runners"
          }
        }
      }
    },
    "/api/enroll/vm": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "Admit a machine from your hypervisor as an ephemeral host",
        "description": "Reachable without a credential BECAUSE the ticket is the credential: minted by a `provision` for platform `vm`, single-use, forty-five minutes old at most, and bound to the person who asked. The box that cloned the machine booted it with the ticket in its cloud-init drive, which Xen Orchestra destroys after boot. The host id is derived from the ticket (`vm-<id>`), never chosen. See docs/hypervisors.md.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "ticket",
                  "publicJwk"
                ],
                "properties": {
                  "ticket": {
                    "type": "string",
                    "description": "the `fwt_` ticket the machine was booted with"
                  },
                  "publicJwk": {
                    "type": "object",
                    "description": "the machine\u2019s own P-256 public key, made on it"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "enrolled: `hostId`, `fingerprint`, `ephemeral: true`"
          },
          "400": {
            "description": "the key is not a P-256 public key"
          },
          "403": {
            "description": "not a machine ticket, spent, or expired \u2014 `error.code` is `unclaimed`"
          },
          "507": {
            "description": "the fleet has no room for another host \u2014 `hosts_full` \u2014 or its owner has as many machines as one person may add \u2014 `person_full`"
          }
        }
      }
    },
    "/api/enroll/join": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "Admit a new permanent machine with a join token",
        "description": "Reachable without a credential BECAUSE the token is the credential: minted in the app by a person (POST /api/join-tokens), single use, bound to the one new host id it was made for, and alive for at most a week. Refused without spending it when `hostId` is given and is not the token's, or the key is not a P-256 public key. Presented again after it was spent, the same key is answered as the first time (a machine whose answer was lost); any other key is refused with `token_reused`, recorded, and the host the first spend admitted is revoked. See docs/auth-and-join.md, \"Join tokens\".",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "token",
                  "publicJwk"
                ],
                "properties": {
                  "token": {
                    "type": "string",
                    "description": "the `fwj_<12 hex>_<48 hex>` join token"
                  },
                  "publicJwk": {
                    "type": "object",
                    "description": "the machine\u2019s own P-256 public key, made on it"
                  },
                  "hostId": {
                    "type": "string",
                    "description": "optional: the name the machine expects; refused, unspent, if it is not the token's"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "enrolled: `hostId`, `fingerprint`"
          },
          "400": {
            "description": "the key is not a P-256 public key; the token is not spent"
          },
          "403": {
            "description": "`bad_token` (unknown, spent, cancelled or expired), `wrong_name` (not the token's name; not spent), or `token_reused` (spent already by another key: the first host is revoked)"
          },
          "409": {
            "description": "`name_taken`: a host by the token's name joined another way since it was made; the token is spent"
          },
          "507": {
            "description": "the fleet has no room for another host \u2014 `hosts_full` \u2014 or the person who made the token has as many machines as one person may add \u2014 `person_full`"
          }
        }
      }
    },
    "/api/holder/join": {
      "post": {
        "tags": [
          "identity"
        ],
        "security": [],
        "summary": "A pool\u2019s own machine asking to join",
        "description": "Reachable without a credential BECAUSE it admits nothing: a request is kept only for a name the fleet reserved for a pool\u2019s own machine when its policy job made it, for a day, and the machine joins only once the person who made it approves the request from their phone. `proof` is HMAC-SHA-256 over `fleetwright-holder-join/1\\n<hostId>\\n<address>\\n<key hash>` with the secret that person\u2019s phone gave the policy job; the coordinator never has the secret and does not check it, the phone does. See src/fleet/protocol/holder-join.js and docs/hypervisors.md.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "hostId",
                  "publicJwk",
                  "proof"
                ],
                "properties": {
                  "hostId": {
                    "type": "string",
                    "description": "the `holder-` name the machine was booted with"
                  },
                  "publicJwk": {
                    "type": "object",
                    "description": "the machine\u2019s own P-256 public key, made on it"
                  },
                  "proof": {
                    "type": "string",
                    "description": "64 hex characters"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "202": {
            "description": "kept for its owner, who is told on their phone; `until` is when the name stops being held"
          },
          "400": {
            "description": "not a holder name, a P-256 key and a proof"
          },
          "404": {
            "description": "`not_reserved`: no name like it is waited on"
          },
          "409": {
            "description": "`already_joined`"
          }
        }
      }
    },
    "/api/vault": {
      "post": {
        "tags": [
          "identity"
        ],
        "summary": "Read or change your vault",
        "description": "`sealed` is `{ v: 1, github, email, op, at, reply, ... }` sealed on the device to the minting Worker's deposit key, where `op` is `list`, `put` or `forget` (a named secret `secret:NAME`, a hypervisor\u2019s token record `hypervisor:ADDRESS`, or `claude`), `connect` (a GitHub or Cloudflare sign-in: `provider`, `code`, `verifier`, `redirectUri`), `grant` (`hostKey`, the box's public key, and `label`) or `revoke` (`key`). The coordinator relays it unread beside the signed-in account, which the minter checks against `email` inside the seal. The answer is sealed to `reply`. See docs/vault.md.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "sealed"
                ],
                "properties": {
                  "sealed": {
                    "type": "object",
                    "description": "`{ epk, iv, ct }` from src/fleet/seal.js"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "`sealed`, the answer for the device, and `text`"
          },
          "400": {
            "description": "not a sealed vault request"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "422": {
            "description": "the minting Worker refused it, with a code and a sentence"
          }
        }
      }
    },
    "/api/cloudflare/device": {
      "get": {
        "tags": [
          "identity"
        ],
        "summary": "Start signing in to Cloudflare for your vault",
        "description": "The Cloudflare client id, the scopes this fleet asks for, the authorize page and the callback, for a device that runs Cloudflare's sign-in itself with its own PKCE verifier and a state beginning `d.`. The callback hands the code back to the app at `fleetwright://cloudflare`; the minting Worker makes the exchange through POST /api/vault. Not the client secret.",
        "responses": {
          "200": {
            "description": "`clientId`, `redirectUri`, `authorizeUrl`, `scopes`, `statePrefix`"
          },
          "401": {
            "description": "no credential"
          },
          "403": {
            "description": "not signed in as a person"
          },
          "503": {
            "description": "this fleet has no Cloudflare sign-in configured"
          }
        }
      }
    },
    "/api/xosetup/activity": {
      "post": {
        "summary": "Register a Live Activity for a hypervisor setup",
        "description": "The phone that began an `xosetup` job posts the push token of the Live Activity it started, so progress reaches the Lock Screen and the Dynamic Island while the app is closed. Only the job's owner. Answers with where the job has got to.",
        "operationId": "registerSetupActivity",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "job",
                  "token"
                ],
                "properties": {
                  "job": {
                    "type": "string",
                    "pattern": "^[0-9a-f]{12}$"
                  },
                  "token": {
                    "type": "string",
                    "description": "The ActivityKit push token, hex."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Registered.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "properties": {
                    "ok": {
                      "type": "boolean"
                    },
                    "job": {
                      "type": "string"
                    },
                    "hostId": {
                      "type": "string"
                    },
                    "progress": {
                      "type": [
                        "object",
                        "null"
                      ]
                    }
                  }
                }
              }
            }
          },
          "400": {
            "description": "Not a job id and a token."
          },
          "403": {
            "description": "Not signed in."
          },
          "422": {
            "description": "No such job for this person."
          }
        }
      }
    },
    "/api/xosetup/report": {
      "post": {
        "security": [],
        "summary": "A machine image's build VM reports a step of its install",
        "description": "Reachable without a credential BECAUSE the token is the credential: the box running a policy job asks the coordinator for it over its own socket (`image-reporter`, answered by `minted`), one live token per job, held as a hash, gone when the job ends or after an hour, good for 140 reports, enough for the session image's pull to be reported every 15 seconds. The box writes it into the build VM's cloud-init drive, which the build deletes before the VM becomes the template. The step is passed to that box, whose sentence for it is what the phone shows. See docs/hypervisors.md.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "token",
                  "step"
                ],
                "properties": {
                  "token": {
                    "type": "string",
                    "description": "the `fwi_` token the build VM was booted with"
                  },
                  "step": {
                    "type": "string",
                    "enum": [
                      "started",
                      "packages",
                      "installer",
                      "image",
                      "cleaning",
                      "done",
                      "failed"
                    ]
                  },
                  "detail": {
                    "type": "string",
                    "description": "with `failed` only: the end of the install log, cut to 2000 characters"
                  },
                  "got": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "with `image` only: bytes received since the session image's pull began. Dropped when it is not a whole count up to 64 GiB"
                  },
                  "of": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "with `image` only: the session image's size as its registry gives it, when the build VM could ask"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "202": {
            "description": "passed to the machine running the build"
          },
          "400": {
            "description": "not a step this build reports \u2014 `bad_step`"
          },
          "403": {
            "description": "not a token this fleet gave a build, or the build is over \u2014 `unknown`"
          },
          "429": {
            "description": "this token has carried all the reports it may \u2014 `too_many`"
          },
          "503": {
            "description": "the machine running the build is not connected \u2014 `host_away`"
          }
        }
      }
    },
    "/api/xoconsole/tunnel": {
      "get": {
        "summary": "Open a VM's console from away, through a machine holding the pool",
        "description": "A WebSocket. For a phone that cannot reach a Xen Orchestra pool itself: the coordinator picks a connected machine that reported holding this person's token for `address`, and that machine makes one plain TCP connection to the pool's address and pumps bytes. The phone opens TLS through those bytes itself, held to the pool's pinned certificate, and speaks the console's WebSocket inside it, so the machine and the coordinator carry ciphertext. The first message is `{op: \"ready\", tunnel, hostId, maxBytes, ttlMs}`, then `{op: \"open\"}` once the machine has connected, `data` (base64) both ways, and `closed` with a sentence when it ends; the phone sends `data` and `end`. A signed-in person's device credential; only for a pool that person holds; one connection, thirty minutes and 512 MiB at most. See docs/manage.md, \"The console\".",
        "operationId": "openConsoleTunnel",
        "parameters": [
          {
            "name": "address",
            "in": "query",
            "required": true,
            "description": "Where the pool's Xen Orchestra answers, as this phone keeps the pool.",
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "machine",
            "in": "query",
            "required": false,
            "description": "SSH to this machine of yours on the pool (`vm-` and twelve hex digits) instead of the pool's console: the machine carrying it connects to the machine's address, port 22, only for a running machine made for you. See docs/hypervisors.md, \"SSH in the app\".",
            "schema": {
              "type": "string",
              "pattern": "^vm-[0-9a-f]{12}$"
            }
          }
        ],
        "responses": {
          "101": {
            "description": "The tunnel is open; the first message says which machine carries it, or why it was closed."
          },
          "403": {
            "description": "Not a signed-in person\u2019s device."
          },
          "426": {
            "description": "Not a WebSocket upgrade."
          }
        }
      }
    },
    "/api/xosetup/relay": {
      "get": {
        "summary": "Carry a relay through this phone, for a pool no machine reaches",
        "description": "A WebSocket. When no machine in the fleet reaches a Xen Orchestra address (the `xoprobe` answer names a machine in `relay`), the phone that is adding it opens this, and the coordinator joins it to frames to that one machine. The machine opens TLS over it itself and holds it to the pin, so the phone and the coordinator carry ciphertext; the phone connects to `address` on its own network and nowhere else. The first message is `{op: \"ready\", relay, hostId, address, expiresAt, maxBytes}`; then `open`, `data` (base64) and `end` for each connection the machine makes, and `closed` with a sentence when it ends. The phone answers `opened` or `refused`, then `data` and `end`. Name the relay in `xoprobe` and `xosetup begin` as `relay`. An admin's device credential only, and only that device may name the relay. One probe, then one job; fifteen minutes and 64 MiB at most; closed when the job ends. See docs/hypervisors.md, \"Through the phone\".",
        "operationId": "openRelay",
        "parameters": [
          {
            "name": "address",
            "in": "query",
            "required": true,
            "description": "Where Xen Orchestra answers, as the person typed it: a host name or address, with an optional port.",
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "host",
            "in": "query",
            "required": false,
            "description": "The machine to carry it for, as `xoprobe` named it in `relay.hostId`. Absent, the coordinator chooses.",
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "101": {
            "description": "The relay is open; the first message says which it is, or why it was closed."
          },
          "403": {
            "description": "Not a signed-in person\u2019s device."
          },
          "426": {
            "description": "Not a WebSocket upgrade."
          }
        }
      }
    }
  }
});


/** @param {Request} request */
async function readJsonSafely(request) {
  try {
    const parsed = await request.json();
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
