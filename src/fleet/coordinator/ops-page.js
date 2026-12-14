// The operator's page, on `ops.<domain>/` (Round D, D5; Eli's decisions 1 to
// 4; CONTRACT-T §4 and §6).
//
// WHAT IT IS FOR. One person runs the coordinator that holds several fleets,
// and until now did it with curl and a fresh ID token per request. This page
// is the same routes (worker/src/ops.js) with one sign-in: the list of
// fleets with their standing, making one, suspending and lifting, scheduling
// and cancelling a deletion, naming a recovery admin, and, for a fleet whose
// admins have turned operator access on, its machines, sessions and events,
// read-only, with Stop offered only at Look and fix (C-2).
//
// WHAT IT IS NOT. A second console. It reads nothing of a fleet the fleet
// has not let the operator read, because every request goes through the
// fleet's own object, which checks its grant on every call (fleet-do.js
// #operatorApi). A button here that the fleet refuses says the fleet's
// sentence and nothing else.
//
// THE DESIGN READ, which CLAUDE.md requires before any screen. An operator's
// list of the fleets on one coordinator, read at night when something is
// wrong, in the fleet console's visual language (docs/design-system.md), at
// this product's dials: ENERGY 1, RHYTHM 1, MOTION 2. Calm recedes and trouble
// comes forward, so a fleet with nothing to say is a row on the page's own
// ground, and the ones asking for a look (a deletion scheduled or asked for,
// a suspension) are cards with the attention ring. A change of state moves its
// word, once, and nothing loops.
//
// NO BUNDLER, NO FRAMEWORK, NO BUILD STEP, as member-page.js has none: a
// string a Worker serves, whose only third-party script is the sign-in
// provider's own. Every value it shows is put in with textContent, never as
// markup, because a fleet's name and an event's text come from the fleets.
//
// NO EM DASH IN ITS STRINGS, as member-page.js explains: the exception
// CLAUDE.md records is a count of existing strings, not a licence for a new
// surface.

/** JSON for inside a `<script>` element: `</script>` in a value would close it. @param {unknown} value */
const scriptJson = (value) =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/**
 * The palette and the scale, from docs/design-system.md, as member-page.js
 * copies them and for its reasons: one palette and no stray colours
 * (test/ops-page.test.js holds every colour here to the shared table), the
 * filled button on `--accent-deep` so white words on it pass AA, and the edge
 * of a control in `--ink-dim` so it passes 3:1 where a card's hairline would
 * not.
 */
export const OPS_STYLE = `
:root {
  color-scheme: dark light;
  --font: 'Inter Tight', ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  --t-greeting: 1.625rem; --t-section: 1.1875rem; --t-body: 1rem;
  --t-body-small: 0.875rem; --t-label: 0.8125rem; --t-micro: 0.75rem;
  --s-page: 26px; --s-group: 22px; --s-group-tight: 16px; --s-inside: 12px;
  --s-inside-tight: 8px; --s-hair: 4px;
  --r-card-small: 18px; --r-row: 14px; --r-chip: 8px;
  --m-standard: 250ms;
  --bg: #0b0d10; --card: #12151a; --inner: #171b22;
  --ink: #e6e9ef; --ink-dim: #8b93a3;
  --accent: #5b8bef; --accent-deep: #3866d6;
  --ok: #4ade80; --attention: #fbbf24; --bad: #f87171;
  --ring: rgba(255, 255, 255, 0.07);
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f7f8fa; --card: #ffffff; --inner: #f1f3f7;
    --ink: #12151a; --ink-dim: #5b6474;
    --accent: #3866d6;
    --ok: #0f7a52; --attention: #a15c00; --bad: #c02b2b;
    --ring: rgba(16, 20, 28, 0.09);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font: var(--t-body)/1.5 var(--font);
  padding: var(--s-page) var(--s-group-tight) 96px;
}
header, main { max-width: 46rem; margin: 0 auto; }
header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--s-inside-tight); margin-bottom: var(--s-group); }
h1 { font-size: var(--t-greeting); letter-spacing: -0.9px; margin: 0; }
h2 { font-size: var(--t-section); letter-spacing: -0.7px; margin: var(--s-group) 0 var(--s-inside); }
h3 { font-size: var(--t-body); margin: var(--s-group-tight) 0 var(--s-inside-tight); }
p { margin: 0 0 var(--s-inside); }
.lede, .meta { color: var(--ink-dim); font-size: var(--t-body-small); }
.card {
  background: var(--card); border: 1px solid var(--ring);
  border-radius: var(--r-card-small); padding: var(--s-group-tight);
  margin-bottom: var(--s-group-tight);
}
/* The one shape that breaks the uniform list, spent on a fleet that is asking
 * for a look: amber means waiting for you, and nothing else. */
.card.asking { border-color: color-mix(in srgb, var(--attention) 55%, transparent); }
.fleet { border-bottom: 1px solid var(--ring); }
.fleet:last-child { border-bottom: none; }
.fleet.card { border-bottom: 1px solid color-mix(in srgb, var(--attention) 55%, transparent); }
summary {
  list-style: none; cursor: pointer; min-height: 44px; padding: var(--s-inside) 0;
  display: flex; gap: var(--s-inside); align-items: baseline; justify-content: space-between; flex-wrap: wrap;
}
summary::-webkit-details-marker { display: none; }
summary .name { font-weight: 600; overflow-wrap: anywhere; }
summary .chev { color: var(--ink-dim); }
details[open] > summary .chev { transform: rotate(90deg); }
.state { font-size: var(--t-body-small); color: var(--ink-dim); transition: color var(--m-standard) ease; }
.state.attention { color: var(--attention); }
.state.bad { color: var(--bad); }
.state.ok { color: var(--ok); }
.body { padding: 0 0 var(--s-group-tight); display: grid; gap: var(--s-inside); }
dl { display: grid; grid-template-columns: max-content 1fr; gap: var(--s-hair) var(--s-inside); margin: 0; font-size: var(--t-body-small); }
dt { color: var(--ink-dim); }
dd { margin: 0; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: var(--s-inside-tight); }
button {
  font: 600 var(--t-body)/1 var(--font); min-height: 44px; padding: 0 var(--s-group-tight);
  border-radius: var(--r-row); border: 1px solid var(--ink-dim);
  background: var(--inner); color: var(--ink); cursor: pointer;
}
button.primary { background: var(--accent-deep); border-color: var(--accent-deep); color: #ffffff; }
button.danger { color: var(--bad); }
button:hover { border-color: var(--accent); }
button:active { background: var(--card); }
button:disabled { opacity: 0.6; cursor: not-allowed; }
button.link { background: none; border: none; color: var(--accent); padding: 0 var(--s-inside-tight); font-weight: 400; font-size: var(--t-body-small); }
label { display: grid; gap: var(--s-hair); font-size: var(--t-body-small); }
input {
  font: var(--t-body)/1 var(--font); min-height: 44px; width: 100%;
  padding: 0 var(--s-inside); border-radius: var(--r-row);
  border: 1px solid var(--ink-dim); background: var(--inner); color: var(--ink);
  scroll-margin-bottom: 160px;
}
form { display: grid; gap: var(--s-inside); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.say { font-size: var(--t-body-small); margin: 0; white-space: pre-wrap; }
.say.bad { color: var(--bad); }
.table { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: var(--t-body-small); }
th, td { text-align: left; padding: var(--s-hair) var(--s-inside-tight) var(--s-hair) 0; border-bottom: 1px solid var(--ring); vertical-align: top; }
th { color: var(--ink-dim); font-weight: 400; }
td { overflow-wrap: anywhere; }
[hidden] { display: none !important; }
@media (prefers-reduced-motion: reduce) {
  .state { transition: none; }
}
@media (forced-colors: active) {
  .card, button, input { border: 1px solid; }
}
`;

/**
 * The page's own script: signing in, the list, and every action, each with
 * its loading, empty and error words.
 */
const SCRIPT = String.raw`
(() => {
  const cfg = JSON.parse(document.getElementById('cfg').textContent);
  const $ = (id) => document.getElementById(id);
  /** An element, its attributes, and children as text or elements. Text is always text. */
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined) n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return n;
  };
  const day = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const time = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const ago = (ms) => {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60);
    return h < 48 ? h + 'h ago' : Math.round(h / 24) + 'd ago';
  };

  /** One request to this host. A session that ended sends the page back to signing in. */
  async function ask(method, path, body) {
    let res;
    try {
      res = await fetch(path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
    } catch {
      return { ok: false, status: 0, body: { text: 'The coordinator did not answer. Check the connection and try again.' } };
    }
    const got = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/ops/session') signedOut('Your sign-in ended. Sign in again to go on.');
    return { ok: res.ok && got.ok !== false, status: res.status, body: got };
  }

  // SIGNING IN ---------------------------------------------------------------
  function signedOut(why) {
    $('who').hidden = true;
    $('out').hidden = true;
    $('fleets').hidden = true;
    $('make').hidden = true;
    $('signin').hidden = false;
    $('signin-say').textContent = why || '';
  }
  function signedIn(email) {
    $('signin').hidden = true;
    $('who-email').textContent = email;
    $('who').hidden = false;
    $('out').hidden = false;
    $('fleets').hidden = false;
    $('make').hidden = false;
    load();
  }
  async function idToken(credential) {
    $('signin-say').className = 'say';
    $('signin-say').textContent = 'Signing in.';
    const r = await ask('POST', '/ops/session', { idToken: credential });
    if (r.ok) return signedIn(r.body.email);
    $('signin-say').className = 'say bad';
    $('signin-say').textContent = r.body.text || 'That sign-in was not taken.';
  }
  $('out').addEventListener('click', async () => {
    await ask('POST', '/ops/logout');
    signedOut('Signed out.');
  });

  // THE LIST -----------------------------------------------------------------
  let fleets = [];
  const open = new Set();
  /** What a fleet's row says, in one line, and whether it is asking for a look. */
  function verdict(t) {
    // A DELETED FLEET is quiet, unless the minter still holds its GitHub
    // access: that is the one thing about it the operator has to chase.
    if (t.status === 'deleted') return t.minterOwed ? { words: 'Deleted, GitHub access not yet removed', tone: 'bad', asking: true } : { words: 'Deleted', tone: '', asking: false };
    if (t.deleting) return { words: 'Deleted on ' + day(t.deleting.purgeAt) + ' unless an admin cancels', tone: 'attention', asking: true };
    if (t.status === 'suspended') return { words: 'Suspended', tone: 'bad', asking: true };
    if (t.deletionRequested) return { words: 'Its admins asked for it to be deleted', tone: 'attention', asking: true };
    return { words: 'Active', tone: '', asking: false };
  }
  function counts(t) {
    if (t.hosts === null || t.devices === null) return 'Not reported yet';
    return t.hosts + (t.hosts === 1 ? ' machine' : ' machines') + ' · ' + t.devices + (t.devices === 1 ? ' phone' : ' phones');
  }
  // NULL IS NOT OFF: a fleet that has not said since this list was built is
  // not known to be closed, and its row says so.
  function lets(t) {
    return Boolean(t.access && t.access.on && t.access.until > Date.now());
  }
  function access(t) {
    if (!t.access) return 'Not reported yet';
    if (!t.access.on) return 'Off';
    if (!(t.access.until > Date.now())) return 'Ended ' + time(t.access.until);
    return (t.access.level === 'fix' ? 'Look and fix' : 'Look') + ', until ' + time(t.access.until);
  }
  async function load() {
    $('list-say').className = 'say';
    $('list-say').textContent = 'Loading the fleets.';
    $('list-retry').hidden = true;
    const r = await ask('GET', '/ops/tenants');
    if (!r.ok) {
      if (r.status === 401) return;
      $('list-say').className = 'say bad';
      $('list-say').textContent = 'The list did not load. ' + (r.body.text || '');
      $('list-retry').hidden = false;
      return;
    }
    fleets = r.body.tenants || [];
    render();
  }
  $('list-retry').addEventListener('click', load);
  function render() {
    const list = $('list');
    list.replaceChildren();
    $('list-say').textContent = fleets.length ? '' : 'No fleets yet. Make the first one below.';
    // Asking first, then the calm ones, each in name order.
    const sorted = [...fleets].sort((a, b) => (verdict(b).asking - verdict(a).asking) || a.slug.localeCompare(b.slug));
    for (const t of sorted) list.append(fleetRow(t));
  }
  // A DELETED FLEET'S ROW: what is left to know, and no action, since there
  // is nothing left to suspend, schedule or name an admin for.
  function deletedRow(t) {
    const v = verdict(t);
    const owed = t.minterOwed;
    return el('details', { class: v.asking ? 'fleet card asking' : 'fleet', 'data-slug': t.slug, open: open.has(t.slug) },
      el('summary', {},
        el('span', {}, el('span', { class: 'name' }, t.slug), ' '),
        el('span', { class: 'state ' + v.tone }, v.words),
        el('span', { class: 'chev', 'aria-hidden': 'true' }, '›')),
      el('div', { class: 'body' },
        el('dl', {},
          el('dt', {}, 'Made'), el('dd', {}, day(t.createdAt)),
          // REMOVED ONLY ON THE TOMBSTONE'S WORD (false). Null is a fleet
          // whose tombstone has not said yet, which is not known (C-5).
          el('dt', {}, 'GitHub access'),
          el('dd', {}, owed
            ? 'Still held by the minting Worker, which refused to forget it ' + owed.tries + (owed.tries === 1 ? ' time' : ' times') + ' since ' + day(owed.since) + (owed.next ? '. Asked again ' + time(owed.next) + '.' : '.')
            : owed === false ? 'Removed' : 'Not confirmed yet'))));
  }
  function fleetRow(t) {
    if (t.status === 'deleted') return deletedRow(t);
    const v = verdict(t);
    const say = el('p', { class: 'say', role: 'status' });
    const box = el('div', { class: 'body' });
    const details = el('details', { class: v.asking ? 'fleet card asking' : 'fleet', 'data-slug': t.slug, open: open.has(t.slug) },
      el('summary', {},
        el('span', {}, el('span', { class: 'name' }, t.slug), ' '),
        el('span', { class: 'state ' + v.tone }, v.words + ' · ' + counts(t)),
        el('span', { class: 'chev', 'aria-hidden': 'true' }, '›')),
      box);
    details.addEventListener('toggle', () => { if (details.open) open.add(t.slug); else open.delete(t.slug); });
    const owners = t.owners === null ? 'Not reported' : (t.owners.length ? t.owners.join(', ') : 'None');
    box.append(
      el('dl', {},
        el('dt', {}, 'Made'), el('dd', {}, day(t.createdAt)),
        el('dt', {}, 'Last heard'), el('dd', {}, t.lastActivity ? ago(t.lastActivity) : 'Not reported yet'),
        el('dt', {}, 'Operator access'), el('dd', {}, access(t)),
        el('dt', {}, 'GitHub organizations'), el('dd', {}, owners),
        ...(t.deleting ? [el('dt', {}, 'Confirmed by'), el('dd', {}, t.deleting.confirmedBy.length ? t.deleting.confirmedBy.join(', ') : 'No admin yet')] : []),
        ...(t.deletionRequested ? [el('dt', {}, 'Deletion asked for'), el('dd', {}, ago(t.deletionRequested.at))] : [])),
      el('div', { class: 'actions' },
        t.status === 'suspended'
          ? el('button', { type: 'button', onclick: () => act(t, 'POST', 'unsuspend', null, say) }, 'Lift the suspension')
          : el('button', { type: 'button', class: 'danger', onclick: () => confirm('Suspend ' + t.slug + '? Everything it answers says it is suspended until you lift it. Nothing in it is deleted.') && act(t, 'POST', 'suspend', null, say) }, 'Suspend'),
        // THE LEGACY FLEET IS NOT DELETED this way, so it is not offered.
        t.deleting
          ? el('button', { type: 'button', onclick: () => act(t, 'DELETE', 'delete', null, say) }, 'Cancel the deletion')
          : t.legacy
            ? null
            : el('button', { type: 'button', class: 'danger', onclick: () => confirm('Delete ' + t.slug + ' seven days from now? Every admin is told each day, and any of them can cancel.') && act(t, 'POST', 'delete', null, say) }, 'Schedule deletion')),
      recovery(t, say),
      say);
    // ITS INSIDE, only where its admins have let the operator in.
    if (lets(t)) box.append(inside(t));
    return details;
  }
  async function act(t, method, action, body, say) {
    say.className = 'say';
    say.textContent = 'Asking ' + t.slug + '.';
    const r = await ask(method, '/ops/tenants/' + encodeURIComponent(t.slug) + '/' + action, body === null ? undefined : body);
    if (!r.ok) {
      say.className = 'say bad';
      say.textContent = r.body.text || 'Refused.';
      return;
    }
    open.add(t.slug);
    await load();
    const again = document.querySelector('[data-slug="' + CSS.escape(t.slug) + '"] .say');
    if (again) again.textContent = r.body.text || 'Done.';
  }
  function recovery(t, say) {
    const input = el('input', { type: 'email', name: 'email', autocomplete: 'off', required: true });
    return el('form', { onsubmit: (e) => { e.preventDefault(); act(t, 'POST', 'recovery-admin', { email: input.value.trim() }, say); } },
      el('label', {}, 'Recovery admin, at this fleet’s request', input),
      el('div', { class: 'actions' }, el('button', { type: 'submit' }, 'Name them')));
  }

  // INSIDE A FLEET, read-only, with Stop at Look and fix --------------------
  function inside(t) {
    const out = el('div', {});
    const say = el('p', { class: 'say', role: 'status' });
    const show = el('button', { type: 'button', onclick: () => look(t, out, say, show) }, 'Show its machines and sessions');
    return el('div', {}, el('div', { class: 'actions' }, show), say, out);
  }
  async function look(t, out, say, show) {
    show.disabled = true;
    say.className = 'say';
    say.textContent = 'Loading what ' + t.slug + ' lets you see.';
    const base = '/ops/tenants/' + encodeURIComponent(t.slug) + '/api';
    const [hosts, events] = await Promise.all([ask('GET', base + '/hosts'), ask('GET', base + '/events')]);
    show.disabled = false;
    if (!hosts.ok) {
      say.className = 'say bad';
      say.textContent = hosts.body.text || 'It did not answer.';
      return;
    }
    say.textContent = '';
    const fix = lets(t) && t.access.level === 'fix';
    const machines = hosts.body.hosts || [];
    const sessions = machines.flatMap((h) => ((h.health && h.health.sessions) || []).map((s) => ({ ...s, hostId: h.hostId })));
    out.replaceChildren(
      el('h3', {}, 'Machines'),
      machines.length
        ? el('div', { class: 'table' }, el('table', {},
          el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Machine'), el('th', { scope: 'col' }, 'State'))),
          el('tbody', {}, machines.map((h) => el('tr', {}, el('td', {}, h.hostId), el('td', {}, h.state || 'Not reported'))))))
        : el('p', { class: 'meta' }, 'No machines.'),
      el('h3', {}, 'Sessions'),
      sessions.length
        ? el('div', { class: 'table' }, el('table', {},
          el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Session'), el('th', { scope: 'col' }, 'State'), el('th', { scope: 'col' }, 'Machine'), ...(fix ? [el('th', { scope: 'col' }, el('span', { class: 'meta' }, 'Action'))] : []))),
          el('tbody', {}, sessions.map((s) => {
            const cell = el('td', {});
            if (fix && s.status === 'running') {
              cell.append(el('button', { type: 'button', class: 'danger', onclick: async (e) => {
                const b = e.currentTarget;
                b.disabled = true;
                const r = await ask('POST', base + '/intent', { verb: 'stop', params: { name: s.name }, host: s.hostId });
                say.className = r.ok ? 'say' : 'say bad';
                say.textContent = r.body.text || (r.ok ? 'Stopped.' : 'Refused.');
                b.disabled = false;
              } }, 'Stop'));
            }
            return el('tr', {}, el('td', {}, s.name), el('td', {}, s.status || 'Not reported'), el('td', {}, s.hostId), ...(fix ? [cell] : []));
          }))))
        : el('p', { class: 'meta' }, 'No sessions.'),
      el('h3', {}, 'Recent events'),
      events.ok && (events.body.events || []).length
        ? el('div', { class: 'table' }, el('table', {},
          el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'When'), el('th', { scope: 'col' }, 'What happened'), el('th', { scope: 'col' }, 'Where'))),
          // WHAT HAPPENED AND WHERE, never what was said: an event's text
          // quotes a session, and the fleet does not send it to the operator.
          el('tbody', {}, events.body.events.slice(-20).reverse().map((ev) => el('tr', {}, el('td', {}, ev.at ? time(ev.at) : ''), el('td', {}, ev.event || ''), el('td', {}, [ev.hostId, ev.name].filter(Boolean).join(' · ')))))))
        : el('p', { class: 'meta' }, events.ok ? 'No events.' : 'The events did not load.'));
  }

  // MAKING A FLEET -----------------------------------------------------------
  $('make-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const say = $('make-say');
    const button = $('make-go');
    button.disabled = true;
    say.className = 'say';
    say.textContent = 'Making the fleet.';
    const r = await ask('POST', '/ops/tenants', { slug: $('make-slug').value.trim().toLowerCase(), firstAdmin: $('make-admin').value.trim() });
    button.disabled = false;
    if (!r.ok) {
      say.className = 'say bad';
      say.textContent = r.body.text || 'The fleet was not made.';
      return;
    }
    const tenant = r.body.tenant;
    say.textContent = tenant.slug + ' is at ' + tenant.origin + '. ' + (r.body.invite && r.body.invite.sent ? 'Its first admin has been sent an invitation.' : 'No invitation went: ' + ((r.body.invite && r.body.invite.why) || 'the fleet did not say why') + '. Send its first admin the address yourself.');
    $('make-form').reset();
    load();
  });

  // ON OPENING ---------------------------------------------------------------
  (async () => {
    if (cfg.google) {
      const ready = () => {
        if (!window.google || !window.google.accounts) return setTimeout(ready, 100);
        window.google.accounts.id.initialize({ client_id: cfg.google, callback: (r) => idToken(r.credential) });
        window.google.accounts.id.renderButton($('g'), { theme: 'outline', size: 'large', text: 'signin_with' });
      };
      ready();
    }
    const r = await ask('GET', '/ops/session');
    if (r.ok) signedIn(r.body.email);
    else signedOut(cfg.google ? '' : 'This coordinator has no Google sign-in configured. Whoever runs it adds a Google web client to FLEETWRIGHT_AUTH_AUDIENCES.');
  })();
})();
`;

/**
 * WHAT THE PAGE MAY RUN AND REACH, sent with it as its Content-Security-Policy:
 * its own script and style by this response's nonce, Google's sign-in where
 * one is configured, requests to this host, and nothing else. The page holds
 * an operator's session and buttons that suspend and delete fleets, so a
 * string that slipped into it unescaped must not be able to run.
 *
 * @param {string} nonce @param {boolean} google
 */
export function opsPolicy(nonce, google) {
  const gsi = google ? ' https://accounts.google.com/gsi/' : '';
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'${google ? ' https://accounts.google.com/gsi/client' : ''}`,
    `style-src 'nonce-${nonce}'${google ? ' https://accounts.google.com/gsi/style' : ''}`,
    `connect-src 'self'${gsi}`,
    `frame-src${gsi || " 'none'"}`,
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * The page.
 *
 * @param {{ google: string|null, nonce: string }} o  the Google web client the
 *   sign-in uses, picked out of FLEETWRIGHT_AUTH_AUDIENCES (member-page.js
 *   signInClients), and this response's nonce (opsPolicy)
 */
export function opsPage({ google, nonce }) {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fleets on this coordinator</title>
<meta name="referrer" content="no-referrer">
<style nonce="${nonce}">${OPS_STYLE}</style>
${google ? `<script nonce="${nonce}" src="https://accounts.google.com/gsi/client" async></script>` : ''}
</head><body>
<header>
  <h1>Fleets on this coordinator</h1>
  <p id="who" class="meta" hidden>Signed in as <span id="who-email"></span>. <button id="out" class="link" type="button" hidden>Sign out</button></p>
</header>
<main>
  <section id="signin" hidden>
    <p class="lede">For whoever runs this coordinator, signed in as an address on FLEETWRIGHT_OPERATORS. One sign-in lasts thirty minutes. A fleet's machines, sessions and people are shown only while its own admins have turned operator access on.</p>
    <div class="card">
      ${google ? '<div id="g"></div>' : ''}
      <p class="say" id="signin-say" role="status"></p>
    </div>
  </section>

  <section id="fleets" hidden aria-labelledby="fleets-h">
    <h2 id="fleets-h">Fleets</h2>
    <p class="say" id="list-say" role="status"></p>
    <div class="actions"><button id="list-retry" type="button" hidden>Load the list again</button></div>
    <div id="list"></div>
  </section>

  <section id="make" hidden aria-labelledby="make-h">
    <h2 id="make-h">Make a fleet</h2>
    <form id="make-form" class="card">
      <label for="make-slug">Its name, which is its address: lower-case letters, digits and single hyphens
        <input id="make-slug" name="slug" required minlength="3" maxlength="30" pattern="[a-z][a-z0-9\\-]*[a-z0-9]" autocomplete="off" autocapitalize="none" spellcheck="false">
      </label>
      <label for="make-admin">Its first admin, by the address they sign in with
        <input id="make-admin" name="firstAdmin" type="email" required autocomplete="off">
      </label>
      <div class="actions"><button id="make-go" class="primary" type="submit">Make the fleet</button></div>
      <p class="say" id="make-say" role="status"></p>
    </form>
  </section>
</main>
<script nonce="${nonce}" type="application/json" id="cfg">${scriptJson({ google: google ?? null })}</script>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}

