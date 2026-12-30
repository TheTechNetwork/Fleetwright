// The two pages a person reads with no credential: privacy, and what this is.
//
// SHARED BY TWO WORKERS, which is why they live here rather than beside a
// handler. The coordinator serves /privacy because two store listings point at
// it; the demo Worker serves both, because the demo Worker is the one that is
// SUPPOSED to be a public face. See docs/coordinator-deploy.md.
//
// WHAT THESE ARE NOT: a copy of docs/. Those are engineering essays, they
// belong in the repository next to the code they describe, and bundling them
// here would put a second copy on a different release cycle — which is exactly
// the failure a beta tester found when four documents gave four answers about
// the apps. Everything specific links to GitHub.
//
// The bar for a sentence being here: could it be wrong in six months without
// anybody noticing? If yes, it links out instead.

/**
 * NEVER IN SOMEBODY ELSE'S FRAME, for every page a browser is handed. The
 * MCP sign-in page learned it first (seventh audit): framed on a page that
 * hid what it said, a click there signed a person in for the framer. The
 * rest had no such button yet and went without, and a page is given one
 * long after anybody remembers which headers it lacks (eighth audit). So
 * the pair is one value, here where both Workers already import from.
 */
export const NOT_FRAMED = Object.freeze({
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
});

export const PRIVACY = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fleetwright — Privacy</title>
<style>
  :root { color-scheme: light dark; }
  body { max-width: 40rem; margin: 3rem auto; padding: 0 1.25rem;
         font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  h1 { font-size: 1.6rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  code { font-size: 0.9em; }
</style></head><body>
<h1>Fleetwright — Privacy</h1>
<p>Fleetwright is an app and a coordinator for running Claude Code sessions on
machines you choose. The coordinator is either one you run yourself, or one we
run for you at an address on <code>fltwrt.com</code>. There is no analytics,
advertising or tracking of any kind, in the app or in either coordinator.</p>

<p>Signing in uses <strong>your own Apple or Google account</strong>. Fleetwright
does not create one, does not store a password, and never sees one.</p>

<h2>Your email address</h2>
<p>When you sign in, Apple or Google confirms your email address to your
coordinator, which decides whether that address is allowed in and issues this
device a credential of its own. The address is shown in the app so you can see
who it is signed in as, and it is attached to the commands you send so your
fleet's records say who did what.</p>
<p>It goes to your coordinator and nowhere else. Choose <em>Share My Email</em>
on iOS: a hidden relay address cannot be matched against the list of people your
fleet allows, and signing in will be refused.</p>

<h2>What stays on your device</h2>
<p>The coordinator's address, the credential issued to this device, and the email
address you signed in with. The credential is held in the iOS Keychain or behind
an Android Keystore key that cannot be exported, and it is sent only to that
coordinator, as an <code>Authorization</code> header over HTTPS.</p>

<h2>What is sent to your coordinator</h2>
<ul>
  <li>The commands you issue — list, start, stop, resume a session.</li>
  <li>The email address you signed in with, so the commands are attributable.</li>
  <li>Your push notification token, if you enable notifications, so the
      coordinator can tell you when a session needs an answer.</li>
</ul>

<h2>If you run the coordinator</h2>
<p>That coordinator is infrastructure you operate. Its logs and its data are
yours, and the app has no other destination.</p>

<h2>If we run it for you, on fltwrt.com</h2>
<p>Your fleet is kept in a store of its own on Cloudflare, under the account we
run the coordinator on. We are its operator: we make your fleet, and we can
suspend it or schedule it for deletion.</p>
<ul>
  <li><strong>The coordinator lets us into your fleet only while one of its
      admins allows it.</strong> An admin turns operator access on from the app,
      to look or to look and fix, for an hour, a day or a week. Even then the
      coordinator does not show us what a session says or holds, what a task
      asks or what a session reported back, an agent's instructions, anybody's
      sign-ins, or the secrets in a vault. Everything we do under it is written
      to a record your admins read in the app.</li>
  <li><strong>Deleting your fleet</strong> is seven days' notice: every admin is
      told each day and any of them can cancel. On the day, the fleet's list
      of machines, its people, settings, events, tasks and records are
      deleted; machines that are connected then and up to date are told the
      fleet is gone. The machines themselves, and what is on them, are
      yours and are not touched. What
      stays: one row in our list of fleets with its name, its first admin's
      address and the last state it reported, so the name is never given to
      another fleet; one row in the fleet's own store saying it was deleted;
      and each person's own vault, which is theirs and not the fleet's. An
      admin can take a copy of the fleet first, from the app.</li>
  <li><strong>This is enforced by the coordinator, not by cryptography.</strong>
      The operator deploys the coordinator and the minter and holds the
      Cloudflare account, so the operator can deploy code that ignores the
      grant, edits the audit, or lists keys of its choosing from the minter (the
      trust root of signed intents). What the tenant gets is: off by default, a
      visible and expiring grant, and a record written by the same code that
      enforces it. If that is not enough, run the coordinator yourself; it is the
      same code.</li>
</ul>

<h2>Third parties</h2>
<p>Apple or Google confirm who you are when you sign in, and Apple or Google
deliver a push notification to your device. On fltwrt.com, Cloudflare runs the
coordinator, as it does for anybody who deploys one there.</p>
<p><strong>Sentry, for crash diagnostics.</strong> If the app crashes or hangs,
on iPhone or Android, a report goes to the developer's error tracker at
Sentry: what failed and where in the app's code, the device model and system
version, and a short recording of the screens before it with every word and
image masked. Before a report or a recording is sent, the app removes the
user the error tracker would attach to it, which is an id it makes for each
installation of the app, and on Android the device's id and name too. It sends
no usage sessions, which would carry that installation id. Sentry sees the
internet address a report comes from, as any server does, and our Sentry
project is set not to store it: that is a setting at Sentry, not something the
app can enforce. It is not linked to you, and it is used for nothing but
fixing the app.</p>
<p><strong>GitHub</strong>, when you sign in to GitHub in the app, or when a
fleet's admin adds a GitHub organization. GitHub confirms who you are and, for
an organization, whether you own it. That sign-in goes to the minting Worker
sealed, the coordinator cannot read it, and nothing of it is kept after the
check.</p>
<p>No advertising, no tracking and no analytics, in the app or in either
coordinator.</p>

<h2>Deleting your data</h2>
<p>Deleting the app removes the credential, the coordinator address and the email
address from the device. Revoking the device from your fleet, from another
signed-in device, stops it reaching the fleet at all and takes its push
registration with it. On fltwrt.com, a fleet's admin can ask us to delete the
whole fleet from the app.</p>

<h2>Source</h2>
<p>The app and the coordinator are open source:
<a href="https://github.com/TheTechNetwork/Fleetwright">github.com/TheTechNetwork/Fleetwright</a>.
Every claim on this page can be checked against the code.</p>
</body></html>`;

export const DOCS = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fleetwright</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.6 system-ui, -apple-system, sans-serif; margin: 0 auto; max-width: 44rem;
         padding: 3rem 1.25rem 6rem; background: Canvas; color: CanvasText; }
  h1 { font-size: 1.6rem; margin: 0 0 .25rem; }
  h2 { font-size: 1.1rem; margin: 2.5rem 0 .5rem; }
  .lede { font-size: 1.1rem; color: color-mix(in srgb, CanvasText 75%, Canvas); margin: 0 0 2rem; }
  p, li { color: color-mix(in srgb, CanvasText 82%, Canvas); }
  code { font-size: .9em; }
  a { color: inherit; }
  .cards { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); margin: 1rem 0; }
  .card { border: 1px solid color-mix(in srgb, CanvasText 15%, Canvas); border-radius: .6rem; padding: .9rem 1rem; }
  .card b { display: block; margin-bottom: .2rem; }
  .note { border-left: 3px solid color-mix(in srgb, CanvasText 25%, Canvas); padding-left: 1rem; margin: 1.5rem 0; }
  footer { margin-top: 3rem; font-size: .85rem; color: color-mix(in srgb, CanvasText 55%, Canvas); }
</style></head><body>

<h1>Fleetwright</h1>
<p class="lede">Your Claude Code sessions, on your own machines, from your phone.</p>

<p>You run the machines. Fleetwright gives you a list of what is running on them,
tells you when something is waiting on you, and lets you answer it without
finding a laptop.</p>

<h2>What you need</h2>
<div class="cards">
  <div class="card"><b>A machine you own</b>A Linux box, a spare laptop, a VM. It dials out — nothing is aimed at it, and it needs no open port.</div>
  <div class="card"><b>Your own Claude account</b>Sessions run as whoever starts them. Nobody borrows anybody else's.</div>
  <div class="card"><b>The app</b>iPhone or Android. Sign in with Apple or Google.</div>
</div>

<h2>What it does</h2>
<ul>
  <li>Start a session on any machine in your fleet — with a task, or idle — and see every session across all of them in one list.</li>
  <li>Get a notification when a session stops or is waiting for an answer — and answer it from the notification.</li>
  <li>Read what a session is doing, browse and edit the files it is working on, and stop it when it is done.</li>
  <li>Drive the fleet from Claude itself, over MCP.</li>
</ul>

<div class="note">
  <p><b>Fleetwright does not write a session's instructions.</b> You start one
  on a <em>task</em> — a file on the machine that runs it, chosen by name — and
  it comes up already working. Pick no task and it waits for you instead, and
  says so. Either way, what a session is told to do is decided on the machine,
  not by anything in between.</p>
</div>

<h2>What it does not do</h2>
<ul>
  <li><b>You do not have to use our server.</b> Deploy your own coordinator and nothing of ours sits between you and your machines. On the coordinator we run, which is by invitation, each fleet is kept in a store of its own that no other fleet can reach. We deploy the code that keeps it that way, so using it means trusting us, not something your own keys prove.</li>
  <li><b>It never holds your Claude password.</b> Signing in happens with Apple, Google or Anthropic directly.</li>
  <li><b>A credential belongs to one device.</b> Lose a phone and you revoke that phone, not everything.</li>
</ul>

<h2>Getting started</h2>
<p>The install is one command on the machine, and the setup is ten steps end to
end. Both are in the repository, which is where they stay current:</p>
<ul>
  <li><a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/first-session.md">Fresh box to first session</a> — the ten steps</li>
  <li><a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/README.md">README</a> — what this is and how it fits together</li>
  <li><a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/mcp.md">Driving it from Claude</a> — the MCP server</li>
  <li><a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/security.md">Security</a> — what each part can do, and what it cannot</li>
</ul>

<h2>How finished is it</h2>
<p>Honestly: in beta, and the repository says which parts are proven and how
that was established — including the ones that are not. That table is
<a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/app-parity.md">kept in one place on purpose</a>,
because four documents quietly disagreeing about it is a mistake this project
has already made once.</p>

<h2>Run your own coordinator</h2>
<p>The coordinator is a Cloudflare Worker. It is the only piece that is not on
your own hardware, and you deploy it to your own account — there is no tenancy
of ours to be in.</p>
<p><a href="https://deploy.workers.cloudflare.com/?url=https://github.com/TheTechNetwork/Fleetwright">
<img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare Workers" height="32"></a></p>
<p>One thing to check in the dialog that opens: the deploy command should be
<code>npm run deploy</code>. The Worker lives in <code>worker/</code> of a
repository that also holds everything that runs on your machines, so an offer
to configure the project automatically has looked at the wrong directory and
will configure the wrong thing — that command is the repository saying which
thing is the Worker. The repository the button makes is yours — updates reach
it when you merge ours in and push, and the
<a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/coordinator-deploy.md">deploy page</a>
says how. Prefer a terminal? The same page is five commands from clone to a
coordinator answering on a URL, with no copy to maintain.</p>
<p>The dialog asks up front for two values — a break-glass admin token, and
who may sign in. A coordinator that comes up with no way for anybody to
authenticate refuses every request and says so, naming both remedies; the
dialog's questions are how a button deploy starts life past that state. <a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/coordinator-deploy.md">The rest of the deploy</a>
is DNS and four secrets.</p>
<p><strong>Sign-in still works with the apps from the stores</strong> — you need no
Apple or Google setup of your own for it. What you cannot self-host is
<em>push</em>: a notification is addressed to one specific app, so waking these
apps needs our credentials. Your fleet works without it, and says so. A relay
that delivers notifications for coordinators that are not ours is planned, and
<a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/docs/relay-terms.md">its terms are written down already</a> —
nothing about a notification is kept, and the only stored state is a rate-limit
counter.</p>

<footer>
  <a href="https://github.com/TheTechNetwork/Fleetwright">Source</a> ·
  <a href="/privacy">Privacy</a> ·
  <a href="https://github.com/TheTechNetwork/Fleetwright/blob/main/openapi.json">API</a>
</footer>
</body></html>`;
