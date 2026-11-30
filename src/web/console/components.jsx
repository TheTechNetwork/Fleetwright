// The console, as components.
//
// JSX rather than hand-rolled DOM, and the reason is not ergonomics. The first
// version of this page was 1,650 lines of an `el()` factory and I shipped it
// without ever rendering it, because I could not render it — the only checks
// available were "does it parse" and "does it mention innerHTML", both of which
// it passed while being broken.
//
// A component that returns a value can be rendered to a string in node and
// asserted on. So test/console.test.js renders every state this file can
// produce and checks what comes out. That is the whole argument: not that JSX
// is nicer, but that it makes the thing verifiable by the person who wrote it.
//
// Preact rather than React: same API, 3KB instead of 45, and
// preact-render-to-string is what the tests use.

import { SESSION_STATES, HOST_STATES, sessionState, byUrgency, standingClaims, headline, scrub } from './state.js';

/** A state, shown as a word and a glyph with colour agreeing rather than carrying. */
function Badge({ vocab, state }) {
  const v = vocab[state] || { word: state, glyph: '?', tone: 'unsure' };
  return (
    <span class={`badge tone-${v.tone}`}>
      <span class="glyph" aria-hidden="true">
        {v.glyph}
      </span>
      <span class="word">{v.word}</span>
    </span>
  );
}

/**
 * The most important thing on the page.
 *
 * docs/psychology.md: "nothing needs you" is where a person is ninety-five
 * percent of the time, so it is a positive claim with its working shown, not an
 * empty state. And when the quiet is NOT trustworthy — a host we cannot vouch
 * for, a coordinator we cannot reach — it says which, because silence that
 * could mean either means nothing.
 */
export function Confidence({ snap }) {
  const head = headline(snap);
  const claims = standingClaims(snap);
  return (
    <section class={`confidence ${head.settled ? 'settled' : 'unsettled'}`} aria-live="polite">
      <h1 class="headline">
        <span class="glyph" aria-hidden="true">
          {head.glyph}
        </span>
        {head.text}
      </h1>
      <ul class="claims">
        {claims.map((c) => (
          <li key={c.id} class={`claim ${c.ok === true ? 'holds' : c.ok === false ? 'fails' : 'unsure'}`}>
            <span class="glyph" aria-hidden="true">
              {c.ok === true ? '+' : c.ok === false ? 'x' : '?'}
            </span>
            <span class="c-claim">{c.claim}</span>
            {c.because ? <span class="c-because">{c.because}</span> : null}
            {c.remedy ? <span class="c-remedy">{c.remedy}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The palette's tone for a state's WORDS. `idle` is a tint for a mark on a
 * card, and as text it does not clear the light ground (2.4:1), so a calm
 * state's words are set in the page's dim ink, which does. */
const wordTone = (/** @type {string} */ tone) => (tone === 'idle' ? 'dim' : tone);

/** The dot between the parts of a row's second line, kept from screen readers. */
const Dot = () => (
  <span class="sep" aria-hidden="true">
    {' · '}
  </span>
);

/**
 * THE ROW: a mark, the name a person recognises, and one quiet line that leads
 * with the state in words. Everything calm on this page is one.
 *
 * It was a card. Every session and every machine had the same lifted surface,
 * so a calm fleet of six was six panels, and the one asking you something
 * differed from them by a ring. A row sits on the page's own ground and the
 * card is left to mean one thing: something is asking (docs/design-system.md,
 * "one card at a time wears a tone").
 *
 * No chevron and no click, unlike the phones' rows: there is no session page
 * on the console yet, and an arrow that opens nothing is a control that lies
 * (C-2). Read aloud it is the name, then the state, then the rest, because
 * the mark is hidden and the line is in that order.
 */
function Row({ mark, tone, title, mono, after, children }) {
  return (
    <li class="row">
      <span class={`mark tone-${tone}`} aria-hidden="true">
        {mark}
      </span>
      <span class={`r-title${mono ? ' mono' : ''}`} title={title}>
        {title}
      </span>
      <span class="r-line">{children}</span>
      {after}
    </li>
  );
}

/**
 * A machine, with the registry's own sentence about it.
 *
 * A machine that is not healthy is a card with the tone of its state as its
 * ring; a healthy one is a row. All of them used to be cards with a coloured
 * stripe down the left edge, and on a healthy fleet that was green three times
 * saying nothing, above the session that was asking.
 *
 * `reason` is rendered verbatim and never truncated, on either shape. The
 * registry works to make "we don't know" unrepresentable as a benign value —
 * it produces "claude is not logged in on this host", not a blank — and until
 * this page nothing anywhere showed it.
 */
export function HostCard({ host }) {
  const state = HOST_STATES[host.state] ? host.state : 'unknown';
  const v = HOST_STATES[state];
  const labels = host.health?.labels?.length ? host.health.labels.join(' · ') : '';
  if (state === 'healthy') {
    return (
      <Row
        mark={v.glyph}
        tone={v.tone}
        title={host.hostId}
        mono
        // A healthy machine rarely has one, and when it does it is the one
        // line on the row that is never cut short.
        after={host.reason ? <p class="reason">{scrub(host.reason)}</p> : null}
      >
        <span class={`r-state tone-${wordTone(v.tone)}`}>{v.word}</span>
        {labels ? (
          <>
            <Dot />
            {labels}
          </>
        ) : null}
      </Row>
    );
  }
  return (
    <li class={`host state-${state}`}>
      <div class="host-head">
        <span class="host-id">{host.hostId}</span>
        <Badge vocab={HOST_STATES} state={state} />
      </div>
      {host.reason ? <p class="reason">{scrub(host.reason)}</p> : null}
      {labels ? <p class="labels">{labels}</p> : null}
    </li>
  );
}

/**
 * Every machine, the ones that need a look first. The rank sort is what puts
 * them there; the cards and the rows are two lists so a hairline is only ever
 * drawn between two rows.
 */
export function Machines({ hosts }) {
  const sorted = [...(hosts || [])].sort((a, b) => (HOST_STATES[a.state]?.rank ?? 9) - (HOST_STATES[b.state]?.rank ?? 9));
  const cards = sorted.filter((h) => h.state !== 'healthy');
  const rows = sorted.filter((h) => h.state === 'healthy');
  return (
    <div class="stack">
      {cards.length ? (
        <ul class="hosts">
          {cards.map((h) => (
            <HostCard key={h.hostId} host={h} />
          ))}
        </ul>
      ) : null}
      {rows.length ? (
        <ul class="rows">
          {rows.map((h) => (
            <HostCard key={h.hostId} host={h} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * What a session is asking, and the answers it offered.
 *
 * The head is a row's head: the title, then the state in words with where it
 * is. It was the title with the host id squeezed beside it, which at 390px
 * broke the host id over two lines and never said the session was waiting.
 */
export function Ask({ session, onAnswer }) {
  const p = session.prompt;
  const title = scrub(session.title || session.name);
  return (
    <li class="ask">
      <p class="ask-head">
        <span class="ask-what">{title}</span>
        <span class="r-line">
          <span class="r-state tone-attention">{SESSION_STATES.waiting.word}</span>
          <Dot />
          {session.hostId}
          {session.title && session.title !== session.name ? (
            <>
              <Dot />
              <span class="mono">{session.name}</span>
            </>
          ) : null}
        </span>
      </p>
      <p class="question">{scrub(p.question)}</p>
      {p.options?.length ? (
        <ol class="options">
          {p.options.map((o) => (
            <li key={o.index}>
              <button type="button" class="option" onClick={() => onAnswer?.(session, o)}>
                <span class="ordinal" aria-hidden="true">
                  {o.index}
                </span>
                {scrub(o.label)}
              </button>
            </li>
          ))}
        </ol>
      ) : (
        // A permission dialog names a command, so without the fleet switch its
        // labels do not leave the box. Saying so beats showing nothing.
        <p class="withheld">
          The choices are not shown because this fleet does not send prompt text off the box. Open the session to
          answer.
        </p>
      )}
    </li>
  );
}

/**
 * The sessions: the ones asking, as cards under "Needs you", then every other
 * one as a row under "Sessions".
 *
 * AN ASKING SESSION IS SAID ONCE. It was said twice: its card, and then a row
 * for the same session wearing a second amber ring, so the one thing that
 * needed a person read as two. A session with an Ask card is not listed again.
 *
 * "Nothing is running." is said only when the page can vouch for it: it is
 * talking to the coordinator and at least one machine is connected. Otherwise
 * an empty list is "cannot tell", and the section is left out rather than
 * dressed as "nothing" (C-5); the assurance panel already says why.
 */
export function Wall({ sessions, onAnswer, vouched }) {
  const ordered = [...(sessions || [])].sort(byUrgency);
  const asking = ordered.filter((s) => sessionState(s) === 'waiting');
  const rows = ordered.filter((s) => sessionState(s) !== 'waiting');
  return (
    <>
      {asking.length ? (
        <section class="needs" aria-labelledby="h-needs">
          <h2 id="h-needs">Needs you</h2>
          <ul class="asks">
            {asking.map((s) => (
              <Ask key={s.name} session={s} onAnswer={onAnswer} />
            ))}
          </ul>
        </section>
      ) : null}
      {rows.length || (!asking.length && vouched) ? (
        <section class="sessions" aria-labelledby="h-sessions">
          <h2 id="h-sessions">Sessions</h2>
          {rows.length ? (
            <ul class="rows">
              {rows.map((s) => {
                const v = SESSION_STATES[sessionState(s)];
                return (
                  <Row key={s.name} mark={v.glyph} tone={wordTone(v.tone)} title={scrub(s.title || s.name)}>
                    <span class={`r-state tone-${wordTone(v.tone)}`}>{v.word}</span>
                    <Dot />
                    {s.hostId}
                    {s.title && s.title !== s.name ? (
                      <>
                        <Dot />
                        <span class="mono">{s.name}</span>
                      </>
                    ) : null}
                  </Row>
                );
              })}
            </ul>
          ) : (
            <p class="empty">Nothing is running.</p>
          )}
        </section>
      ) : null}
    </>
  );
}

/** Who did what. The verified actor, which until this branch was thrown away. */
export function Ledger({ events }) {
  const shown = [...(events || [])].slice(-12).reverse();
  return (
    <ul class="ledger">
      {shown.map((e, i) => (
        <li key={`${e.at}-${i}`} class="entry">
          <span class="e-what">{scrub(e.text || e.event)}</span>
          {e.actor ? <span class="e-who">{e.actor}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * The page. `egg` is one quiet line app.jsx sets; konami.js and late.js say
 * when. It goes under the assurance panel and above the panes: that is where
 * the eye is when a code is typed or a page is opened at three in the morning.
 * It sat under the panes, which on a phone is under three stacked columns and
 * on a desktop is under the fold as soon as the fleet fills the window, so it
 * was said to nobody. Never inside the panel: konami.js says why.
 *
 * THE ORDER IS THE DOCUMENT'S, and it leads with what needs a person: the
 * assurance panel, the asks, the sessions, the machines, what happened. The
 * machines used to come first in the markup because they are the left rail on
 * a wide screen, which put three healthy machines above the question on a
 * phone, and first in the tab order and a screen reader's reading everywhere.
 * The rails are now placed by console.css's grid, not by the markup.
 */
export function Console({ snap, onAnswer, egg }) {
  const hosts = snap?.hosts || [];
  const vouched = snap?.reachable !== false && hosts.some((h) => h.connected);
  return (
    <div class={`console ${snap?.reachable === false ? 'stale' : ''}`}>
      <Confidence snap={snap} />
      {egg ? (
        <p class="egg" role="status">
          {egg}
        </p>
      ) : null}
      <div class="panes">
        <main class="work">
          <Wall sessions={snap?.sessions} onAnswer={onAnswer} vouched={vouched} />
        </main>
        {hosts.length ? (
          <aside class="machines" aria-labelledby="h-machines">
            <h2 id="h-machines">Machines</h2>
            <Machines hosts={hosts} />
          </aside>
        ) : null}
        <aside class="happened" aria-labelledby="h-happened">
          <h2 id="h-happened">What happened</h2>
          <Ledger events={snap?.events} />
        </aside>
      </div>
    </div>
  );
}
