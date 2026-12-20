# The design system

**Status: implemented on three surfaces and checked by a test.** The numbers
live in [`test/fixtures/parity/design-tokens.json`](../test/fixtures/parity/design-tokens.json);
`src/web/console/console.css`, `apps/ios/Fleetwright/Design.swift` and
`apps/android/app/src/main/java/network/thetech/fleetwright/Design.kt` each
declare them, and `test/design-parity.test.js` fails a change that moves one and
not the others.

**Scope:** what everything is set in, spaced by, rounded to and coloured with.
Not what the screens *say* — that is `docs/console-design.md` for the console
and `docs/app-parity.md` for the apps — and not the argument for saying it,
which is `docs/psychology.md`.

---

## 1. Why this exists

Three surfaces were built one at a time and each took its look from wherever it
stood:

- **The console** had a palette and no system. Sizes were picked per rule
  (`0.76rem` here, `0.94rem` there, a `clamp()` in the headline), space came off
  four unnamed steps, one radius did every job, and every card was a 1px border.
- **iOS** was stock SwiftUI: a grouped `List`, `.font(.headline)`,
  `.foregroundStyle(.secondary)`. Defensible, fast, and it produced an app that
  looks like the settings screen of a product nobody has named.
- **Android** was Material 3 with `dynamicColorScheme` — *the phone's wallpaper*.
  The same screen came out teal on one device and mauve on another, none of it
  agreed with the console, and "amber means something is waiting for you" cannot
  be true when amber is whatever the wallpaper had.

None of that is a bug and all of it is the same problem: a person who reads a
notification on a phone, opens the app, and then opens the console is looking at
three products. The fleet is one thing. It should look like one thing.

## 2. The system

Every value below is in the shared table, in these units: **px** on the web,
**pt** on iOS, **dp/sp** on Android.

### Type — seven sizes

| Token | Size | Tracking | What it is for |
|---|---|---|---|
| `greeting` | 26 | -0.9 | The assurance line. Once per screen |
| `title` | 22 | -0.8 | The question a session is asking; a sheet's title |
| `section` | 19 | -0.7 | A group of rows, named |
| `body` | 16 | — | Session titles, anything read in order to decide |
| `bodySmall` | 14 | — | The basis under a headline, second-rank prose |
| `label` | 13 | — | Chips, host ids, ordinals |
| `micro` | 12 | — | The line under a name. Never load-bearing |

Headings are tightened and nothing else is: large text at normal tracking reads
loose and accidental, and the same tracking on 13pt costs legibility and buys
nothing. There is no token for it below `section`, and the console's test fails
a rule that tries.

**The face is Inter Tight, and it is nowhere bundled.** On the web it is used
when the machine already has it, with the system UI stack behind it — the
console ships as one inlined file that must open on a phone with no network and
inside viewers that run no scripts, and an `@import` from a font CDN turns
"openable" into "openable if you are online". In the apps it would mean a binary
in the bundle and a licence to carry. What is load-bearing is the *scale*, and
the scale is what is written down.

**The reader's own font size still works.** iOS scales every size through
`@ScaledMetric` against the nearest system text style; Android uses `sp`; the
web uses `rem`. A design system that pins text takes the setting away, on an app
whose whole job is to be readable in a hurry.

### Space — three questions

| Token | Value | The question it answers |
|---|---|---|
| `page` | 26 | How far from the edge of the screen |
| `group` | 22 | How far between groups of cards |
| `groupTight` | 16 | Between cards in a list, and a card's own padding |
| `inside` | 12 | Inside a component |
| `insideTight` | 8 | Inside a row: a glyph and its word |
| `hair` | 4 | A line and the line under it |

Anything tappable is at least 44pt / 48dp tall regardless of what the label
needed, because this gets used on a phone whether or not it was designed to.

### Radius — a hierarchy

| Token | Value | Used by |
|---|---|---|
| `frame` | 54 | The device frame. Nothing draws it yet; it is the store screenshots' number, kept here so there is one of it |
| `card` | 22 | The assurance card, an Ask |
| `cardSmall` | 18 | A session card, a host card |
| `row` | 14 | A row, an option button |
| `chip` | 8 | An ordinal, a status chip |

### Colour

Dark is the default and the one tuned for a dark room: the ground is `#0b0d10`
rather than `#000`, so a lit card does not punch a hole in the retina, and ink
is `#e6e9ef` rather than `#fff`, so a wall of text is not glare.

| Token | Dark | Light | Meaning |
|---|---|---|---|
| `bg` | `#0b0d10` | `#f7f8fa` | The page |
| `card` | `#12151a` | `#ffffff` | A card |
| `inner` | `#171b22` | `#f1f3f7` | An inner surface: a button's ground, a quoted reply |
| `track` | `#232833` | `#e6eaf1` | Tracks and chips |
| `ink` | `#e6e9ef` | `#12151a` | Body text |
| `inkDim` | `#8b93a3` | `#5b6474` | Meta, stopped, unknown |
| `accent` | `#5b8bef` | `#3866d6` | **Interactive only.** Links, focus, hover |
| `accentDeep` | `#3866d6` | `#3866d6` | The brand blue, unchanged by theme |
| `ok` | `#4ade80` | `#0f7a52` | Healthy, finished |
| `attention` | `#fbbf24` | `#a15c00` | **Waiting for you, degraded, and nothing else** |
| `bad` | `#f87171` | `#c02b2b` | Broken, offline, refused |
| `active` | `#38bdf8` | `#0369a1` | Working |
| `unsure` | `#a78bfa` | `#6d43c8` | We cannot say |
| `idle` | `#6b7280` | `#9aa2b1` | Stopped |

Two rules the numbers alone do not carry, and the parity test asserts both:

- **The primary accent is `#3866D6`.** It stays exactly that as a fill and as
  the ramp's fourth step in both themes. Dark raises only the *interactive tint*
  to `#5b8bef`, because `#3866D6` as a hairline on a `#0b0d10` ground does not
  clear it.
- **`active` is a sky blue rather than a second indigo.** The accent means "you
  can tap this"; a status is not an action. A badge that borrows the accent
  teaches the accent two meanings, and a person then has to remember which.

**Never colour alone.** Every tone above reinforces a word that is already on
the screen. Delete the colour and the screen still reads — that is the rule from
`docs/psychology.md` §5, and it is why the vocabulary carries fourteen states on
a palette of four meanings.

### The ramp

Charts and contribution grids: five steps from the muted track colour to the
strongest blue the ground will carry, with the brand accent at step 4.

| Token | Dark | Light |
|---|---|---|
| `chart1` | `#232833` | `#e6eaf1` |
| `chart2` | `#2b3f66` | `#b9caea` |
| `chart3` | `#2f56a3` | `#7b9de2` |
| `chart4` | `#3866d6` | `#3866d6` |
| `chart5` | `#7aa7f7` | `#1e3f8f` |

Nothing draws one yet. It is defined here rather than invented later by whoever
builds the first chart, because a second set of blues is how two surfaces stop
matching.

### Motion — a change of state, and nothing else

| Token | Value | What moves |
|---|---|---|
| `quick` | 150 ms | A press or a toggle answering a finger |
| `standard` | 250 ms | A word, a symbol or a ring changing to say something new about the same thing |
| `arrive` | 350 ms | A card coming into a list, leaving it, or moving to where it now belongs |
| `bounce` | 0.15 | How far that card overshoots as it settles. The apps only: the console has no spring |

Both apps had none of this until the dial in `CLAUDE.md` went from 1 to 2. A
session going from working to waiting swapped one card for another, and the
question it was asking arrived the same way, with nothing to say that anything
had happened. The rule is now the one the dial always stated: **a change of
state moves, and nothing else does.**

- **What moves.** A status word and its symbol when the state changes. The
  assurance line when it starts saying something else. A card arriving in the
  list, leaving it, or moving to the top because it is now asking. A ring
  taking on the tone of a card that has started asking.
- **What does not.** Nothing animates on arrival for its own sake, nothing
  loops, and nothing pulses to say "live": a working session says so in words.
- **Felt, not just seen.** Stop, Resume and an answer sent each give a haptic,
  and a refusal gives a different one. A phone in a pocket-reaching hand at
  night is where this app gets used.
- **Reduce Motion is honoured.** Under it, nothing travels. A change that
  would have moved is a crossfade, and a card that would have moved is simply
  in its new place. The console turns transitions off entirely.

The spring is the same spring on both phones: SwiftUI's
`.spring(duration:bounce:)` is Compose's `spring(dampingRatio = 1 − bounce,
stiffness = (2π / duration)²)`, and `Design.kt` derives it that way rather than
holding a second set of numbers.

**What Android does not take from Material 3 Expressive, and why.** Its
theme and its motion scheme are internal in the stable Material 3 the app
builds against (1.4.0), so Material's own components (sheets, switches, the
pull to refresh) keep their standard motion; everything the app draws itself
moves on the tokens above. Its wallpaper colour and shape morphing are not
wanted in any release, for the reason this document exists: the palette and
the radii are the same on all three surfaces. What it does take is the short
navigation bar, with the same list, rack and person marks iOS shows in the
same three places.

### Cards have no borders

Zero visible edges anywhere. Separation is an inset highlight, a soft drop
shadow and a subtle 1px ring — and the ring is the one part of the system that
is *not* shared as a number, because the mechanism differs by platform:

| | How a card is separated |
|---|---|
| Web | One composed `--card-shadow`: `inset 0 1px 0` highlight, two-layer drop shadow, `0 0 0 1px` ring |
| iOS | `.background(fill, in: RoundedRectangle)`, a `.strokeBorder` overlay for the ring, `.shadow` under it |
| Android | `Modifier.shadow(…, clip = false).background(…).border(1.dp, …)` — Compose has no inset highlight, so the ring does that work too |

A shared hex for the ring would be a number that agrees while the surfaces do
not, so it is per-platform and the table says why.

**One card at a time wears a tone.** The card that is asking something — the
assurance card when the quiet cannot be vouched for, a session with an open
prompt — swaps its hairline ring for the tone the headline is already carrying.
Everything else keeps the hairline. Calm recedes, trouble comes forward, and
neither depends on the colour being seen.

### A card means something is asking

A session with a question up, a machine that needs a look or that nobody can
hear from, the assurance line: those are cards. Everything calm is a **row** on the page's own ground, with no
fill, no shadow and no ring:

```
[mark]  The name a person recognises                    ›
        State in words · where · how long
```

The mark is a shape, the state is a word and leads the second line, and the
tone only agrees with them (never colour alone, `psychology.md` §5). A row
opens its page and carries no buttons.

It was cards all the way down. Every session on both phones was the same tall
card with its own Stop and Remote Control, and every machine was a card too, so
a calm fleet of eight was eight control panels and the one asking differed from
the rest by a ring. *Calm recedes, trouble comes forward* was the rule and the
list did half of it. Now the only objects with weight on a list are the ones
that want something, and eight calm sessions fit where three did.

**A machine that has gone quiet is not calm.** It stays a card with the ring,
whether it was revoked or simply stopped reporting, because "I cannot hear
this machine" filed under calm is the silence `psychology.md` §7 warns about.
A row is a reporting machine with nothing to say for itself.

**Rows have one hairline between them**, in the `ring` colour, never above the
first or below the last. That is a list's separator, not a card's border, and
"cards have no borders" above stays true: a row is not a card.

**The words on a row are `stateSentence`** on both phones ("Working", "Quiet
for 20m", "Waiting for you · 12m"), the same words the console uses. The
registry's own status string (`running`, `awaiting-input`) was on every card's
chip and is no longer shown to a person anywhere.

**The marks.** iOS uses SF Symbols. Android has no icon set and the console
ships no font, so both use the console's glyphs in the monospace face
(`src/web/console/state.js`): `!` waiting, `>` working, `.` at its prompt, `=`
stopped, `o` ended, `x` broken, `+` a healthy machine, `?` not sure.

**A session's page is its screen, with the reply under the thumb.** The pane
is the body of the page. The bottom edge holds, always and only, the way to
reply: the question and its answers when it is asking; a message field when
it is running, not asking, and yours to send to (`send`, protocol 34), with
Remote Control under it as a plain link; Remote Control alone when it is
running and you may not send it a message; Resume when it is stopped. Where
there is nothing to reply with there is no dock.

**The message field is a labelled field and one filled button.** "Message"
above it, a field on the `inner` surface that grows from one line to five,
and Send, the dock's filled button, off while there is nothing to send.
While the session works, one line under the field says what Send will do,
and "Interrupt it first" is a switch drawn only when the session's machine
says an interrupt would stop it. Nothing here moves: the field grows with
its words and that is the only change of size. Targets are 44 points and 48
dp. While a question is up there is no field at all, because nothing can be
typed until it is answered. What became of a message is the machine's own
sentence, in the place every reply on the page is shown. Stop, Files, Output and Forget are a line of
plain actions under the pane, and they are on this page only: the list's cards
used to carry Stop and Resume, which is one tap fewer and a list where every
row is a control panel.

**The dock's button is the one filled button.** Send, Remote Control or Resume, full
width, `accentDeep` with white words (`onAccent` on the phones, 5.20:1 in both
themes). It was the body ink on the `inner` surface, which is 1.13:1 from the
page, and the first picture of it on a phone read as a control switched off.
It is now every page's filled button (§4): one to a page, for its next step,
so the one thing to do next is the one thing that looks like it. `onAccent` is not in the table above: the
console fills nothing with the accent, so there is no third surface for it to
agree with.

**A row is a button, and its list pushes the page.** On iOS a `NavigationLink`
inside a `List` row is given a disclosure chevron by the list, beside the one
the row draws, so a row never wraps itself in a link: it says which page to
open and the list's one destination opens it.

**Where shadows are not painted, the borders come back.** Forced-colours mode on
the web drops every `box-shadow`, and a borderless card there is three panes of
text running together. `@media (forced-colors: active)` puts a border back, and
only there.

### Words — the answer, then the reason, then the mechanism

A review in November 2026 (`docs/reviews/copy-2026-11-06.md`) found both apps
showing their working: a row said what was checked, from where, what each part
answered and why that was not enough, in place of what was true. It had grown
out of three good rules in `psychology.md` — the banner's *"and why it is
confident"*, §6 *say what to do about it*, §7 *never pass "cannot tell" off as
"none"* — applied at every level instead of the one line they were argued for.

The rules stand. What is fixed is **where each kind of sentence goes**:

| Level | Says | Length | Example |
|---|---|---|---|
| **Row** | the verdict | 1 to 3 words, plus a count or a time | `healthy` · `Waiting for you · 12m` · `2 of 3 linked` · `Can't reach` |
| **Page** | the result, and at most one action, as a control | one sentence | `Not started: the machine needs an update` · `1 session is running on deb132. It will not survive.` |
| **Why** | the mechanism: what was checked and from where, custody, polling | as long as it needs, **once per screen**, behind a disclosure or a tap | the scope list behind `works · @octocat · 6 scopes` |

Three things survive from the doctrine, in a new shape:

- **§7 survives as a word.** *Cannot tell* is still never shown as *none*. It
  is `Unknown` or `Not checked`, never a sentence naming the component that
  did not answer.
- **§6 survives as a button.** The remedy is still offered. It is a control
  beside the result, not a clause inside the status.
- **The banner keeps its basis.** `Reassurance.basis` is the one line the
  second sentence was argued for.

And the codebase's nouns stay in the codebase. A person reading the phone has
a machine, not a box; something saved, not sealed to a minter; access, not a
line handed over; internet access, not a way out. The list is in
`test/design-words.test.js`, which fails a sentence on either phone that uses
one, the way `design-tokens.test.js` fails a stray colour. `token` and
`vault` are not on that list: a GitHub token is what GitHub calls it, and
*Your vault* is a screen's name. They are still kept out of sentences by
hand, and under a disclosure where the mechanism has to be said.

**The fleet's own sentences follow the same split.** A refusal, a machine's
`reason`, a ready machine's failure arrive as a sentence, because a terminal
prints them and an older phone shows them; beside each the coordinator sends
a word (`error.code` and `why`, `reasonCode`, `failed.code`;
`docs/coordinator.md`). The phones put the word in the row and the sentence
under Details, and `test/reasons-in-apps.test.js` holds both phones to one
word for every code the coordinator can send.

## 3. How it is kept honest

Four checks, each answering something the others cannot:

- **`test/design-parity.test.js`** reads the stylesheet, the Swift and the
  Kotlin and asserts every token in the shared table is declared with the same
  value on all three, in both themes — plus the reverse, that a scale has not
  gained a token in one place only. This is the check that would otherwise be
  somebody holding two phones next to a laptop.
- **`test/design-tokens.test.js`** reads `console.css` alone and fails a colour
  written outside the palette, an off-scale px value, heading tracking applied
  to body text, a card that draws a border, and the two light palettes drifting
  apart — which is silent until somebody flips the theme switch.
- **`test/design-words.test.js`** reads every Swift and Kotlin source and
  fails a sentence (a string literal with a space in it, comments skipped)
  that uses a word from the retired list above. It cannot judge whether a
  row says too much; it can see a `box` where a machine belongs.
- **The app builds.** A token renamed in `Design.swift` and not at its call
  sites is an unresolved symbol; CI compiles both apps on every pull request
  that touches them.

What none of them can see is a token that is declared and never used. The
`frame` radius and the chart ramp are exactly that today, deliberately and on
the record here.

## 4. How far it reaches

**Every screen in both apps is on one design.** Asked for in so many words,
after the session list, the machine list and a session's page were rebuilt and
the rest were only recoloured: *"all pages need to be on same design cant have
multiple design."* There had been three: cards of one shape for every item (a
pool and its hypervisors), the platform's grouped form with every row a cell
filled in the card colour, and on Android a dialog posing as a screen. A page
is now one of three kinds, built from the same few pieces (`Page.swift` and
`Rows.swift` on iOS, `Screens.kt` and `Rows.kt` on Android):

- **A list of things** — sessions, machines, pools, hosts, VMs, storage,
  devices, people, tasks, credentials, approvals, the bin, recent activity. A
  calm item is a row (above); an item asking the person something is a card
  with the attention ring, above the rows, with its own actions.
- **A page of one thing** — a session, a machine, a VM, a pool, a member, a
  task. Its name, its state in words in its tone, its facts as rows, its
  actions as quiet buttons; the one obvious next step, where there is one, is
  the filled button (on a session's page, in the dock).
- **A setup or settings page** — adding a machine or a hypervisor, installing
  Xen Orchestra, the reconnect watchdog, You, credentials, budgets, routing,
  the start sheet. The page's own ground with its rows on it and a hairline
  between them (`fleetPage()` on iOS), a heading per section, fields on the
  `inner` surface, the platform's own toggles and pickers, one filled button
  for the step that moves forward and quiet buttons for the rest.

**Two buttons, everywhere.** The filled one (`accentDeep`, white words,
`PrimaryButton` on both phones), one to a page, for its next step; and the
quiet one (words in the accent, or in `bad` for a destructive action, no fill
and no border, 44pt/48dp tall) for everything else. The platform's bordered,
prominent, glass and outlined buttons were three more kinds beside these.

**A dialog is for a sentence.** On Android a confirmation of one action
("Forget this session?") is still a dialog; anything with a list, a field or
more than a sentence is a full-screen page, as on iOS.

**Full-bleed pages** — a browser, a terminal, a VM's console — keep their
content edge to edge and take only the page's ground, its title and quiet
buttons.

**Not touched**: `src/web/index.html`, which carries its own palette and
bootstraps a box that is in no fleet yet.

Two tokens still have no consumer, on the record: `--r-frame` (the device frame
in the store screenshots) and the chart ramp. Both are defined so the first
thing that needs them does not invent a second set of numbers.
