// The one way a rate-limit key is spelled, and the limits the Worker keeps in
// front of the object.
//
// EVERY BUCKET BELONGS TO A FLEET. A coordinator that holds more than one
// fleet shares each rate-limit binding between them, and a binding counts by
// key and nothing else: `signin:<address>` is one bucket for every fleet on
// the deployment, so ten failed sign-ins to one fleet from a café's address
// lock everybody at that address out of every other fleet for a minute, and
// the decision model's thirty a minute is spent by whichever fleet asks
// first. With the fleet first in the key a fleet can exhaust only its own
// allowance. The address, the host or the person stays where it was, after
// it.
//
// THROWS WITHOUT A FLEET, rather than falling back to anything. A key built
// with the fleet dropped is the shared bucket again under a new spelling, and
// it would pass every test that only uses one fleet. A throw here is a 500 on
// the request that lost its fleet, which is loud and is reported; the shared
// bucket is silent until somebody is locked out by a stranger.
//
// WHICH FLEET. A deployment that is not split into fleets — production
// until it is, and every fork — passes SINGLE_FLEET, so `signin:<address>`
// became `single:signin:<address>` and every bucket counts exactly as before.
// One that is passes the fleet's id from its directory row (worker.js,
// resolveTenant), and the object passes the id it stored as its own. A real
// fleet id is twenty characters of [a-z0-9], so neither constant here can
// ever be one.
//
// THE WORKER'S LIMITS LIVE HERE TOO, and not beside its routes in worker.js,
// because worker.js may export nothing but its handler and its Durable Object
// (workerd reads every other export as a binding; test/openapi.test.js holds
// it), and the test that hands these limits two fleets has to reach them.
//
// test/limit-keys.test.js holds every rate limit under worker/src to this.

/** The fleet of a deployment that has only one. Never a real fleet id: those are twenty characters. */
export const SINGLE_FLEET = 'single';

/**
 * The key for one bucket: the fleet, what is being limited, and whose.
 *
 * @param {string} fleet the fleet the request is for; required
 * @param {string} kind what is limited (`signin`, `register`, `decide`)
 * @param {string} part who or what within the fleet (an address, or `all`)
 */
export function limitKey(fleet, kind, part) {
  if (typeof fleet !== 'string' || !fleet) {
    throw new Error(`a rate-limit key for ${kind} was built with no fleet, which would be one bucket for every fleet`);
  }
  return `${fleet}:${kind}:${part}`;
}

const TOO_MANY_SIGN_INS = { ok: false, error: { code: 'rate_limited' }, text: 'Too many sign-in attempts. Try again in a minute.' };

/**
 * The anonymous POSTs that cost real work, each with the bucket it spends
 * and what a caller over it is told. Ten a minute per address per fleet,
 * from SIGNIN_RATE_LIMIT in the wrangler configs.
 *
 * @type {Map<string, { kind: string, refusal: unknown }>}
 */
const ANONYMOUS = new Map(Object.entries({
  // Signing in cannot require being signed in, so this is the one
  // unauthenticated route that does real work for an anonymous caller: a
  // key-set fetch, a signature verification, and on success a stored
  // client record.
  '/api/session': { kind: 'signin', refusal: TOO_MANY_SIGN_INS },
  // The MCP sign-in does the same expensive work /api/session does, so it
  // spends the SAME bucket: an address gets ten of either, not ten of each.
  '/oauth/authorize': { kind: 'signin', refusal: TOO_MANY_SIGN_INS },
  // REGISTRATION TOO, under its own key in the same terms. It needs no
  // credential and every one is a row in one shared registry and a storage
  // write, and a flood of them is what used to push the clients people were
  // signing in with out of it (src/mcp/oauth.js). A client registers once
  // when it is set up, so ten a minute per address is far past what
  // anything real does. Its refusal is OAuth's shape, because what reads it
  // is an OAuth client.
  '/oauth/register': {
    kind: 'register',
    refusal: { error: 'temporarily_unavailable', error_description: 'Too many registrations from this address. Try again in a minute.' },
  },
}));

/**
 * Spend one of this address's allowance in this fleet, for the routes above.
 *
 * BOUNDED IN THE WORKER rather than in the object, so a flood never reaches
 * the object that holds the fleet. No binding means a config that declares
 * none, where there is nothing to spend.
 *
 * @param {Request} request
 * @param {{ SIGNIN_RATE_LIMIT?: { limit: (o: { key: string }) => Promise<{ success: boolean }> } }} env
 * @param {string} fleet
 * @returns {Promise<Response|null>} the 429 to answer, or null to carry on
 */
export async function overLimit(request, env, fleet) {
  const route = request.method === 'POST' ? ANONYMOUS.get(new URL(request.url).pathname) : undefined;
  if (!route || !env.SIGNIN_RATE_LIMIT) return null;
  const address = request.headers.get('cf-connecting-ip') || 'unknown';
  const { success } = await env.SIGNIN_RATE_LIMIT.limit({ key: limitKey(fleet, route.kind, address) });
  if (success) return null;
  return new Response(JSON.stringify(route.refusal), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * THE BUCKET FOR NO FLEET (CONTRACT-T §3.4, L10). A request to an address
 * that names no fleet (a reserved label, a made-up one, a host under some
 * other domain) belongs to nobody, so it spends a bucket of its own on the
 * sign-in binding: a flood of made-up names from one address runs that out,
 * and never the address's allowance in a fleet it really uses. Not a real
 * fleet id either, which is twenty characters.
 */
export const NO_FLEET = 'none';

const PLAIN = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

/**
 * The one answer for an address that names no fleet: a plain 404, the same
 * bytes whatever the reason, so it says nothing about which fleets exist; a
 * 429 once this address has spent the no-fleet bucket this minute.
 *
 * SPENT ONCE THE ADDRESS IS KNOWN TO NAME NOTHING, and not before the
 * directory is asked. Spending it first would refuse a flooding address its
 * sign-in to a fleet this isolate had not looked up yet, which is the one
 * thing this bucket exists not to do. What bounds the asking is the lookup
 * allowance below (mayLookUp), spent before the directory is asked about a
 * name this isolate knows nothing of; a name that cannot be a fleet is never
 * asked about at all.
 *
 * @param {Request} request
 * @param {{ SIGNIN_RATE_LIMIT?: { limit: (o: { key: string }) => Promise<{ success: boolean }> } }} env
 */
export async function noFleet(request, env) {
  return (await overNoFleet(request, env)) ?? new Response('Not found.\n', { status: 404, headers: PLAIN });
}

/**
 * The no-fleet bucket spent once, and the 429 when that was the last of it,
 * or null. Also spent by the auth host's own refusals (auth-host.js), which
 * are no fleet's either.
 *
 * @param {Request} request
 * @param {{ SIGNIN_RATE_LIMIT?: { limit: (o: { key: string }) => Promise<{ success: boolean }> } }} env
 * @returns {Promise<Response|null>}
 */
export async function overNoFleet(request, env) {
  const address = request.headers.get('cf-connecting-ip') || 'unknown';
  if (env.SIGNIN_RATE_LIMIT && !(await env.SIGNIN_RATE_LIMIT.limit({ key: limitKey(NO_FLEET, 'host', address) })).success) {
    return new Response('Too many requests for addresses that are not a fleet. Try again in a minute.\n', { status: 429, headers: PLAIN });
  }
  return null;
}

/**
 * ASKING THE DIRECTORY COSTS AN ALLOWANCE OF ITS OWN, spent before it is
 * asked about a name this isolate holds nothing on (tenants-do.js, rowFor).
 *
 * There is one directory object for the whole deployment, so every request to
 * a name nobody has looked up lately is a request to it. The no-fleet bucket
 * above is spent only once the directory has said a name is nobody's, which
 * is too late to protect it: an address that had already run that bucket out
 * still had the directory asked about every new made-up name it sent, a
 * thousand of them in a thousand requests. This is spent first, so a flood
 * runs out of lookups and stops reaching the directory at all.
 *
 * ITS OWN BINDING, DIRECTORY_RATE_LIMIT, and a larger number than sign-in's
 * ten. It is spent by people too, the first time an isolate serves each
 * fleet they use, and one address can be a whole office behind one router:
 * ten a minute would refuse real people their own fleet on a busy morning.
 * A fleet whose row this isolate holds costs nothing, so a person who keeps
 * using one fleet spends this once a minute at most. Keyed to no fleet,
 * because until the directory answers there is no fleet to key it to.
 *
 * @param {Request} request
 * @param {{ DIRECTORY_RATE_LIMIT?: { limit: (o: { key: string }) => Promise<{ success: boolean }> } }} env
 * @returns {Promise<boolean>} whether this request may ask the directory
 */
export async function mayLookUp(request, env) {
  if (!env.DIRECTORY_RATE_LIMIT) return true;
  const address = request.headers.get('cf-connecting-ip') || 'unknown';
  return (await env.DIRECTORY_RATE_LIMIT.limit({ key: limitKey(NO_FLEET, 'lookup', address) })).success;
}

/**
 * The answer when the directory was not asked: 429, because whether this
 * name is a fleet was never found out, so a 404 would be a claim nobody can
 * back. Retry-After, because the allowance is a minute's.
 */
export function tooManyLookups() {
  return new Response('Too many requests from this address for fleets this coordinator has not looked up lately. Try again in a minute.\n', {
    status: 429,
    headers: { ...PLAIN, 'retry-after': '60' },
  });
}
