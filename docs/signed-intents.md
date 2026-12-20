# Signed intents: a box obeys a person, not the coordinator

**Status: phases 1 and 2 built; phase 3's switch, delegations, signed
sign-ins and the browser signing page built; pinned admins built, with the
first admin set on each box by whoever runs it ([Pinned admins](#pinned-admins)).**
This is
SEC-COORD-2 in `docs/security.md` §4.1 and the third row of `docs/trust.md`'s
table. Until phase 3 ships, no document may say the coordinator cannot forge an
instruction, and none does.

## What it changes

A box today does whatever an intent the coordinator sends it says, and the
actor on that intent is a string the coordinator wrote. So a compromised
coordinator, which is the party this system is designed to distrust, owns every
box: it can start a session anywhere as anybody, read any file through
`readfile`, write a credential with `link`, reboot a box.

With signed intents, the phone that asks signs what it asks, and the box checks
the signature against a key it did not learn from the coordinator. The
coordinator is still the transport, so it can drop, delay or reorder what it
carries. It can no longer invent an intent in a person's name. Its worst case
goes from *owns the fleet* to *can deny service*, less the verbs listed under
[What the coordinator still says alone](#what-the-coordinator-still-says-alone),
which are stated rather than hidden.

## The trust root is the minter, not the enrolment pin

`docs/trust.md` puts the question exactly: the hard part is not signing, it is
**who tells a box which keys are real**. A key the coordinator hands out
verifies perfectly and proves nothing. `docs/plan.md` turned the obvious answer
down for a good reason: the enrolment pin is minted by the coordinator, so a pin
"committing to the phone's key" commits to whatever key a compromised
coordinator chose, and six digits cannot commit to a P-256 key against somebody
who can grind keypairs anyway.

**The fleet already has an authority on who a person is that the coordinator
cannot forge: the minting Worker** (`docs/vault.md`, "Who may ask"). It decides
whose vault a request is for from a GitHub token the phone signed in for
through the minter itself, refuses any other token (`not_a_device`), and since
G11 refuses a sign-in a box finished (`box_sign_in`). A box's key gets into a
person's vault only when that person approved it on their phone, after
comparing a fingerprint the box prints. None of that is the coordinator's word.

So the minter becomes the directory of phone keys, the way it is already the
directory of approved box keys:

- **A phone registers its signing key in its own vault**: a new operation,
  `devicekey`, in the request every vault change already is: sealed on the
  phone to the minter's deposit key, carrying the phone's GitHub device token,
  the fleet address it is signed in to, the time, and the public key. It lands
  under `v:<github id>`, at most eight keys a person, each labelled with the
  device's name, and is removed with the same operation and `remove: true`, or
  when the person forgets the device in the app.
- **A box learns keys from the minter, not from the coordinator.** It asks the
  way it already asks for vault items, signed by its own key and relayed by the
  coordinator, and the minter answers with the keys of the people the box may
  act for (below), **signed by the minter's signing key**.
- **A box pins the minter's signing key** from
  `https://<the fleet>/.well-known/fleetwright-minter`, fetched by the box
  itself. That route runs before the coordinator's Custom Domain, so the
  coordinator never sees the request and cannot answer it (`docs/vault.md`,
  "The minter's key"). This is the one new thing a box trusts, and today it
  trusts nothing there: vault answers are sealed to a key the box made for that
  request, which a coordinator could seal to just as well.

What this rests on is the minter's code and storage and the Cloudflare account
both Workers run in, which is already the vault's bound (`docs/vault.md`, "What
it cannot do"). That is narrower than the coordinator by construction: the
minter has no WebSocket to any box and runs no dispatch.

**Why not trust on first use alone.** A box that pins the first key it sees for
a person is safe against a coordinator compromised later, and gets the key
from the coordinator at first use, so it is exactly as safe as the coordinator
was on that day. It stays as a second line: a box keeps every key it has seen
for a person, and a key the minter stops listing is dropped, but a person whose
listed keys all change at once is recorded loudly, as `host.keys-replaced`.

**Why not an offline fleet key.** It is the textbook answer and it is a PKI:
ceremonies, rotation, a thing to lose. The minter already does the identity
half for the vault, with no ceremony anybody has to perform.

## The signature

The phone signs `signingInput('intent', { actor, host, id, issuedAt, params,
verb })`, the form every other signature in the fleet already takes
(`src/fleet/crypto.js`):

```
agent-fleet/v1/intent
<canonical JSON of { actor, host, id, issuedAt, params, verb }>
```

- **Canonical JSON** is keys sorted at every depth, no whitespace, strings as
  JSON escapes them, integers as integers. `params` is what `checkParams`
  returns for the verb, so the phone and the box sign and check the same thing,
  and a parameter an older box drops is not part of what it checks.
- **`host` is the box's id.** A signature for one box does not run on another,
  so the coordinator cannot take a `stop` meant for a test box to a production
  one. A start the person left to placement is signed for the box the
  coordinator chose, after the coordinator says which (one round trip more, on
  `start` only).
- **`actor` is the person's fleet address** as the intent carries it, the one
  the box already reads as `fleet:<address>`, so a signature cannot be moved
  from one person to another.
- **ECDSA P-256 with SHA-256**, the signature as `r || s`, 64 bytes, base64url.
  It is what WebCrypto produces and what CryptoKit's `rawRepresentation` is;
  Android's Keystore produces DER and the app converts it. The key id is the
  whole SHA-256 of the key's canonical JWK, as box keys are named
  (`boxKeyHash`).
- **Replay** is bounded twice: `issuedAt` must be within five minutes of the
  box's clock (`maxSkewMs`), and the box already answers a repeated `id` of a
  mutating intent with the outcome it gave the first time instead of doing it
  again, remembered ten minutes (`REPLAY_TTL_MS`; the sidecar refuses to start
  with a skew window as long as that). A read replayed inside the five minutes
  reads again, and the coordinator carried the first answer anyway.

The envelope gains two fields, `sig` and `kid`, appended as every field has
been (`test/protocol-appendonly.test.js`). A box that does not know them
ignores them, which is the observe phase on an older box for free.

### The fleet in the signature, from protocol 27

**`host` names a box only within its fleet.** A coordinator that holds several
fleets ([`tenancy.md`](./tenancy.md)) may hold two boxes called `pi`, and a
person in both fleets would have made a signature for one that held at the
other. So from protocol 27 a device that knows its fleet signs the fleet's id
beside the box's name. That is **v2**, the same object with one more key, and
canonical JSON puts it between `actor` and `host`:

```
agent-fleet/v1/intent
{"actor":"nina@example.test","fleet":"k3v9q2m7x4t8w1p6r5zc","host":"pi","id":"…","issuedAt":…,"params":{…},"verb":"start"}
```

Without a fleet the bytes are **v1**'s, exactly as above, so every signature
made before 27 still holds. A delegation's grant gains `fleet` the same way,
signed with the rest. `test/fixtures/parity/intent-signing-fleet.json` pins
both forms for the same intents and grants; the box, both phones and the
browser's signing page are held to it.

**A box checks against the fleet it pinned.** The coordinator tells a box at
protocol 27 its fleet's id in a config frame, and the box keeps the first one
it is told, in `fleet-id` in the sidecar's state directory beside its key,
never in `/etc`, which stays read-only to the sidecar. A later frame naming
another fleet is refused, the box goes on checking against the one it
pinned, and its health says `fleet_changed`; only its operator changes it,
by setting `FLEETWRIGHT_FLEET_ID` in `/etc/fleetwright-sidecar.env` by hand,
which wins over `fleet-id`, and restarting the sidecar
([`sidecar.md`](./sidecar.md#which-fleet-it-is-in)). The box
tries v2 with its own fleet, then v1, and counts which held in health
(`signatures.v1`, `signatures.v2`), so an operator can see v1 still in use.
For a grant the fleet tried is always the box's own, never the grant's, so a
grant relabelled on the way holds as neither. A box with no pinned fleet,
which is every box behind a coordinator that holds one fleet, checks v1
alone.

**A device signs v2 only where every box it can reach will check it.** Both
phones read the fleet's id from `GET /api/me` (`fleet.id`, present only on a
coordinator that holds several fleets) and sign an intent v2 when the id is
known and the box it names says it speaks 27 or above; otherwise v1. A list
of boxes read more than ten minutes ago is no answer, and no intent is
signed for the fleet on it. **A grant to every box is made both ways while
any box is older than 27, or while the phone does not know what the boxes
speak**: no list yet, a list that did not answer, or one read more than ten
minutes ago. v2 is for the boxes that check the fleet, which refuse a v1
grant to every box ([below](#what-a-pinned-box-takes-without-its-fleet)), and
v1 for the older ones. Made v1 alone while the boxes were unknown, a grant
was refused by every box pinned to the fleet until it was allowed again.
With the fleet's id known and every box listed at 27 or above it is made
once, for the fleet; with no id, once, v1.

Which of the two is kept first depends on what the grant is for. **A grant
that stands on its own**, Allow for a day or Allow for a week under An MCP
client and the grants Keep machines ready sends, keeps the one asked for, the
fleet's, first. The one without the fleet is kept after it, only once the
first is kept; a refusal of the second leaves the first standing. **A grant
carried with a request** keeps its other form first, at `POST
/api/delegations`, because a request carries at most two grants and the box
needs that form there when the request arrives. Both last an hour at most,
and a full allowance makes room for a grant that short by letting another
short one go rather than refusing it. Either way the two forms are one
delegation of the eight ([below](#delegations), "One grant made both ways").

The browser's signing page reads the same through `/me` and signs v2 only
for a box that has said 27. A device that signs v2 sends `fleet` beside `sig`
on `POST /api/intent`, because the coordinator has no key list and compares
bytes: it carries a signature made for this fleet to a box at 27 or above
that has been told its fleet, sends one made for another fleet unsigned, and
sends one made for this fleet unsigned to a box below 27, which would rebuild
the bytes without the fleet and call a genuine signature forged. To a box at
27 that has just connected and not yet been told its fleet, the coordinator
sends one made for this fleet without its signature, under a grant made
without the fleet that names that box, when one covers it. Never under one
made without the fleet for every box: the box may be pinned to this fleet on
its own disk, and such a box takes a grant made without its fleet only when
the grant names it (`host/intent-keys.js`), so it refused the request as made
without its fleet, though the person had signed for the fleet. Where nothing
that names the box covers it, the coordinator sends it bare to a box that
takes unsigned work, and otherwise refuses it with `host_not_ready` (below).
A box below 27 is sent either kind as before, and so is every box of a fleet
with no id, which nothing could have pinned to it. A grant made for another
fleet is not kept (`wrong_fleet`), and one made for this fleet is not carried
to a box below 27.

A tree's grant is made one way: a tree is bound to the one grant it was
started with, and it is made for the fleet only when every box is listed at
27 or above. In a coordinator that holds several fleets, a child under a
tree's grant made without the fleet is never placed on a box whose report
says it is pinned to a fleet, which would refuse it; when that alone leaves
the child nowhere, the start is refused as `no_machine`
([session-trees.md](./session-trees.md#the-words), C5b). Apart from the
refusals this page names, no sentence a person reads changed for any of
this.

**The coordinator says why it will not carry a grant made for the fleet** to
a box that cannot check it yet, and sends nothing. A request a person signed
for the fleet is refused the same way at a box that has just connected, when
nothing it can read carries it there:

| code | when | what it says |
|---|---|---|
| `host_outdated` | the box speaks below 27 | that it is too old to read what the person allowed, and to update it |
| `host_not_ready` | the box speaks 27 but has just connected and not yet been told its fleet; for a grant made for the fleet, and for a request signed for this fleet that no grant made without the fleet covers, when the box takes only signed requests (`signatures.enforcing` is `true` or `signers`) or the request is one every box takes only signed: a start as a member or in a tree, or an engine sign-in. The signature is set aside and the person's grants are looked at first, so a grant made without the fleet that names the box still carries it; one made without the fleet for every box does not, since a box pinned to this fleet refuses it, and the same holds for a request nobody signed. Such a request used to go unsigned and be refused as "changed on its way there", which nobody had done | "… has just connected and has not yet been told which fleet it is in, so it cannot check what … allowed for this … here. Ask again in a moment. Nothing was sent." |
| `fleet_mismatch` | the box says it is pinned to another fleet | "… says it belongs to another fleet, and only whoever runs it can change that, by changing the fleet it is pinned to on the box. Until then it cannot check what … allowed for this … here. Nothing was sent." |

The same "says it belongs to another fleet" sentence is added after any other
refusal from a box pinned elsewhere, since signing or allowing again will not
change which fleet it is in. A session's start in a tree, under a grant made
for the fleet, that finds no box to take it says "No machine that runs
sessions in a container, speaks protocol 27 and has been told it is in this
fleet takes sessions for … now, so nothing was started." (`no_machine`).

### What a pinned box takes without its fleet

**`FLEETWRIGHT_FLEET_SIGNATURES`**, in the box's own env file and nowhere the
coordinator reaches, decides what a box pinned to a fleet takes that was
signed without it (v1). The coordinator is what the fleet in the signature is
there to keep honest, so it does not get a say.

- `transition`, the default, takes a v1 signature, counted in health as
  `signatures.v1`, and a v1 grant that names this box by name. It refuses a
  v1 grant for every box (`*`): that names no box and no fleet, so it would
  hold at a box of this name in any fleet its maker is in.
- `required` takes only what names this box's fleet.

Any other value stops the sidecar starting. A box pinned to no fleet, which
is every box behind a coordinator that holds one, takes v1 as it always did
whatever this says. Health shows the setting as `fleet.signatures`.

**The refusal is `fleet_signature_required`**, in a sentence that names the
setting and says to send or allow it again from an up-to-date app, and it is
given only where a signature is what lets the request in: on a box that takes
only signed requests from this person, and on any box for a start as a
member, a start in a tree and an engine sign-in. Where the box would take the
request unsigned anyway it gains nothing by refusing, so there it does what
it does with any signature that does not hold: counts it, under
`signatures.checked['fleet-required']`, logs it, and takes the request as
unsigned.

**Moving a box to `required`**: update both apps to the release that signs
for the fleet, watch each box's `signatures.v1` in health until it stays at
0, set `FLEETWRIGHT_FLEET_SIGNATURES=required` in
`/etc/fleetwright-sidecar.env`, and restart the sidecar.

What this does not change is the trust root: the minter still says whose keys
are real, and the operator of a coordinator that holds several fleets runs the
minter ([`tenancy.md`](./tenancy.md#where-it-stops)).

## What is signed

**Every intent a phone or the console sends**, read-only ones included. The
plan once drew the line at "signed = mutating", and `readfile`, `peek` and
`logs` are why it moves: a forged read is how a compromised coordinator would
take a session's work, and nothing about it is read-only from the person's
side. The box enforces signatures on everything except a short unsigned list
whose answers are already in what a box reports by itself: `list`, `status`,
`health`, `updates` and `profiles`.

**Parameters the coordinator writes are not signed.** The protocol marks them
`setBy: 'fleet'`: a start's `archive` and `boxSecrets`, a resume's
`boxSecrets`, a provision's `ticket` and `repo`. The coordinator fills them in
after the person asked, from what it knows about that person, and replaces
anything a caller sent, so a phone cannot know them when it signs. They stay
the coordinator's word, like membership and admin below. Phase 1 found this the
measured way: the first correctly signed start in the end-to-end test failed at
the box, because `boxSecrets` had been added on the way.

Both phones leave them out of the bytes as well (`fleetSetParams` in each
`IntentSigning`, held to the protocol's list by the in-apps tests). They put
every parameter in until the fleet fixture's case for `archive` and
`memberName` failed on both, for v1 and v2 alike: no phone sends one today,
but one that did would have had a genuine signature refused as changed.

**The console and the browser page.** This said once that the console would
sign with a non-extractable WebCrypto key. Measured against the code, that is
both unneeded and unsafe:

- **The console needs nothing.** It sends one intent, `list`, which needs no
  signature. Its answer buttons open the session's Remote Control link; they
  do not send `answer`.
- **The browser page cannot hold the key.** `/me` (`member-page.js`) is the
  page that does send intents from a browser: `connect` and `link`, for a
  member with no phone. The coordinator serves that page. A key the page held
  would sign whatever the coordinator's script asked it to, and the coordinator
  is the party this is built to distrust. Non-extractable does not help: the
  script never needs to read the key, only to ask it to sign.
- **What works.** A page the coordinator neither serves nor can script, on an
  origin of its own: the minter's, on a hostname the coordinator does not
  share. That page holds the key and signs. It is built; see "The browser",
  below.

**MCP callers** (`docs/mcp.md`) are the coordinator acting on a person's
behalf, so nothing they send can carry the person's signature. Under
enforcement they act only through a **delegation the person signs on their
phone**: "the coordinator may send these verbs, to any box, as me, until this
time", for a day or a week, listed and revocable in the app, and checked by the
box exactly as an intent is ([Delegations](#delegations)). Without one, an MCP
call to an enforcing box is refused with a sentence saying where to allow it.

## What the coordinator still says alone

Some intents have no person asking at the moment they are sent. Each is listed,
with what a coordinator forging it could do:

| Verb, and when the coordinator sends it | Forged, it could | Under enforcement |
|---|---|---|
| `forgetperson`, on removal | delete a person's sessions and sign-ins on a box, and drop their pin as an admin there unless it is the last | stays unsigned: it can only take away, which is denial of service |
| `vmlogin`, a machine asking for its owner's login | have a box hand a login to a machine that box made | stays unsigned; the box already checks the machine is one it made, running, and asked once (`XoPools#handLogin`) |
| `mint`, a runner's token | ask a box to mint for a job | stays unsigned; the minter checks GitHub's own job token |
| `exchange`, `link`, `renew`, finishing a sign-in | write a credential into a person's row | delegated: the phone signs a delegation when it finishes the sign-in, for one provider, that box and ten minutes, and the coordinator carries it to the box (built) |
| `vmctl stop` and `provision`, keeping machines ready | stop or make machines from a person's pool | delegated: the phone signs two when the person sets "keep N ready", making machines from that image and ending machines, for a month, signed again daily (built) |
| a runner's held `start` | start a session on a runner | delegated: the phone signs, with the `provision`, a delegation for that start's title, brief, mode and task on any box, for an hour (built) |
| a member's name, role and instructions on a `start` (`memberName`, `memberRole`, `memberBrief`, [members.md](./members.md)) | change what a member's session is told when it opens | unsigned by design: they are the coordinator's record. The start itself, with which member and which task, is signed or delegated by somebody the minter lists for that member, and a box refuses it otherwise whatever its mode |
| a page through a machine (`browse` frames, [browse.md](./browse.md)), naming whose it is | open a running, contained session's ports as the person who started it, and on a box whose owner turned them on, its listed names and the web, for somebody it says administers the box | unsigned, not yet delegated: the frames are not intents, so the box checks the session is that person's and running, and pins for its own rules, but takes the person from the coordinator. A phone-signed delegation for the socket would close it (not built) |

## A move, signed by the minter

`relocate` (protocol 28) tells a box to dial its fleet's new address, and an
address is the one thing a box takes from nobody else: a coordinator that
could change it by its own word could hand the box to anybody. So the phone's
signature on `relocate` says only that a person asked for that box to move.
**The move itself is the minter's.** The coordinator asks the minter
(`/relocate`) for the fleet it names, and the minter signs only a move to that
fleet's own address, `https://<slug>.<FLEETWRIGHT_TENANT_DOMAIN>`, from an
https address, for at most thirty days:

```
agent-fleet/v1/relocate
{"fleet":"<id>","from":"<old address>","notAfter":<ms>,"notBefore":<ms>,"to":"<new address>","v":1}
```

canonical JSON as everywhere here, ES256 with the minter's signing key, the
signature as raw r||s in base64url. The coordinator writes it into the
intent's `move`, replacing anything a caller sent; `move` is `setBy: 'fleet'`,
so it is outside the phone's signature as `archive` and `boxSecrets` are. The
box checks it against the minter key it pinned and the fleet it pinned
([`sidecar.md`](./sidecar.md#which-address-it-uses)), and on a box that pins
its admins `relocate` is box-wide: one of them must have signed it.

**A phone checks the same bytes when it follows its fleet.** `/api/me` on the
old address carries the move, and the phone pinned no minter key of its own, so
it asks both addresses for `/.well-known/fleetwright-minter` and takes the move
only when they serve the same signing key and the signature holds under it
(`Moving.swift`, `Moving.kt`). `test/fixtures/parity/relocate-move.json` holds
one move and the changes that must break it, for the box and both phones.

`relocate` is offered to phones and not to MCP clients: an MCP client acts
under a delegation, and moving a machine is not something to grant for a week.

## Signed only: allowing a site

`egressallow` (protocol 31, [egress.md](./egress.md#allowing-a-site-from-the-phone))
puts a site on, or takes it off, the lists a box's proxies read. It widens
what a sandboxed session may reach, which is what a coordinator that lied,
or a prompt injection that reached an MCP client, would ask for first. So
it is taken one way only: **signed by the person asking, on their phone,
for that one request.**

- **Never a delegation.** No grant may name it, nor `pinadmin`
  (`NEVER_DELEGATED_VERBS`, `intent-signature.js`): a grant that does fails
  `grantShape` whole, so no phone makes one, the coordinator refuses to keep
  one (`keepDelegation`), and a box that is handed one refuses everything
  under it. The coordinator never looks for a grant to carry with it, and
  no MCP tool offers it (`APP_ONLY`).
- **Never unsigned, whatever the box's mode.** `takenOnlySigned` names it,
  so the coordinator refuses an unsigned one before it is sent, and one
  whose signature does not hold for the box it is going to (made for
  another box or fleet, or changed on the way) rather than send it bare.
  The box checks it again itself (`sidecar.js #egressAllow`): it runs only
  on the verdict `signed`, so a box with `FLEETWRIGHT_REQUIRE_SIGNED` off
  still refuses it unsigned or delegated, and a box that cannot check a
  signature right now refuses it as cannot tell.
- **Who may is still partly the coordinator's word**, as everywhere else
  here. `scope: me` is the signer's own sessions: the box takes whose from
  the signed actor, never a parameter, so it reaches nobody else's list.
  `scope: machine` reaches everybody's, so the coordinator sends it only
  from whoever administers the box (`hosts.js administers`), and a box that
  pins its admins takes it only from one of them (`isBoxWide`). On a box
  that pins nobody, a coordinator that lists a throwaway account as the
  admin of a box acting for nobody could have that account allow a site for
  everybody's sessions there, signed truthfully as that account: the same
  bound as an image or a channel on such a box, and the reason to pin.

| What arrives | Box that takes unsigned work | Box that enforces | Box that pins admins (`machine`) |
|---|---|---|---|
| signed by the person asking | taken | taken | taken from a pinned admin only |
| under a delegation | refused | refused | refused |
| unsigned | refused | refused | refused |
| the box cannot check signatures now | refused | refused | refused |

## Signed only: a lasting machine

`lasting` (protocol 32, [hypervisors.md](./hypervisors.md#a-lasting-machine))
makes a permanent VM on the person's own hypervisor that joins the fleet, or
deletes one with its disk. Something that never ends by itself and spends
the person's hardware is the other thing a coordinator that lied, or a
prompt that reached an MCP client, would ask for, so it is taken the way
`egressallow` is: **signed by the person asking, on their phone, for that one
request**, for the one machine the fleet named.

- **Never a delegation** (`NEVER_DELEGATED_VERBS`) and never offered to an
  MCP client (`APP_ONLY`).
- **Never unsigned** (`takenOnlySigned`): the coordinator refuses one before
  it is sent, and the box runs it only on the verdict `signed`
  (`sidecar.js #lasting`), whatever `FLEETWRIGHT_REQUIRE_SIGNED` says.
- **The join token is not signed.** It is a parameter the fleet adds
  (`setBy: fleet`, left out of the signing input), minted after the
  signature was checked, for the name the person signed, for an hour and
  once. A coordinator that swapped it could only admit the machine under a
  token it minted itself, which it can do for any name today.
- **Whose hypervisor is the box's own record**: the box acts only with the
  token of a pool or cluster the signer owns, so a signed request from
  somebody else's phone finds nothing to act on.

## Who may do what

A signature proves who asked. Whether that person may do it on this box is
still decided by the coordinator today: who is in the fleet, who is an admin,
whom a box acts for. Signing narrows what a compromised coordinator can do with
that, and does not remove it:

- **It cannot act as a real person** without that person's phone. Everything it
  does under enforcement carries the name of whoever's key signed it.
- **A fleet address belongs to the first GitHub account that files a key under
  it.** The vault takes the fleet address from inside the phone's seal and from
  the coordinator, and has always accepted that a dishonest coordinator could
  file a person's own credentials under the wrong name. A key under the wrong
  name is a forged actor, so `devicekey` binds the address to the GitHub
  account on first use and refuses another account's key for it afterwards
  (`address_taken`), for good: removing every key does not free the address,
  and only an org admin releases one ([members.md](./members.md), "Whose an
  address is"). A person who never
  files a key can have their address claimed first, so their app shows every
  key filed under their address, and says so when one is not their own.
- **It could still say an outsider is a member.** Anybody can sign in to the
  minter with a GitHub account and register a key, so a compromised
  coordinator that also lists that outsider as a member could have an operator
  box run their sessions, attributed truthfully to them. The minter narrows it:
  it lists keys only for people the coordinator says are in the fleet, which
  can only take away, as the members list already does for the vault.
- **It could still say somebody is an admin.** So the verbs that reach every
  person on a box (`reboot`, `upgrade`, `update`, a new `channel` or `sandbox`
  image, `restore` of somebody else's work) are checked against **admins the box pins itself**: the first set on
  the box by whoever runs it, and anybody a pinned admin adds by a signed
  intent. A box nobody has pinned anyone on keeps taking the coordinator's
  word, exactly as before ([Pinned admins](#pinned-admins)).

  This said once that the first pin would be *the person whose signed
  approval enrolled it*. Built, that would not have been a pin the
  coordinator could not choose. Approving a box is a person adding its key to
  their own vault, which anybody signed in to the minter can do for any box
  key the coordinator shows them, and the answer that says who approved a box
  is not signed by the minter. And the bullet above is the larger hole: a
  coordinator that lists a throwaway account as a member gets that account's
  key listed, so it signs as `signed`. A first pin anything on the wire can
  make is a first pin the coordinator can make. So it is made on the box.

## Phases

1. **Observe.** The minter gains `devicekey`, the signed key directory and a
   signing key at the well-known address. The coordinator carries `sig` and
   `kid` unchanged. A box pins the minter's key, fetches the directory, checks
   every intent, and **enforces nothing**: it counts signed, unsigned and
   failing intents in its health report and writes a failing one to its own
   log, so the fleet can see what enforcement would refuse before anything is.
2. **Phones sign.** *Built. The console needs nothing, and the browser page
   needs an origin the coordinator does not serve (above).* A key per device in
   the Secure Enclave on iOS and the Android Keystore with StrongBox where there
   is one, registered with the minter at sign-in; every intent signed. Not
   behind Face ID per request: the key never leaves the hardware, and a
   prompt on every tap is how a safety feature gets switched off.
3. **Enforce, box by box.** `FLEETWRIGHT_REQUIRE_SIGNED=1` on a box refuses
   what phase 1 counted, then becomes the default once a release's health
   reports show no unsigned intents from current apps. Delegations and the
   sign-in signatures above ship here. *The switch, its `signers` mode, the
   delegations and the signed sign-ins are built (below), and `signers` is the
   default, and the browser signs through a page of the minter's (below).*
4. **Pinned admins** on each box. *Built: the first is set on the box, and a
   pinned admin adds and removes the rest from their phone (below).*

## Phase 2, as built

**The phones sign** (`DeviceSigning.swift`, `DeviceSigning.kt`):

- **The key.** On iOS it lives in the Secure Enclave. Where there is none (the
  simulator), it is a software key in the keychain, kept on this device only.
  On Android it is a Keystore key, in StrongBox where the phone has it. The
  label the minter lists says which.
- **Listing it.** The phone lists the key with the minter once, through its own
  GitHub sign-in (`devicekey`). It signs only after that, and only for the
  account it is signed in as.
- **Which intents.** A phone signs every intent that names its box. It signs
  over the parameters exactly as sent.
- **The session verbs too.** `stop`, `peek`, `answer`, `resume`, `forget`,
  `restore` and `purge` name only a session, and the coordinator routes them to
  wherever that session is. So the phone names the box its list showed the
  session on, or the box a notification came from, and signs for that. Naming
  it changes nothing about where they go. When the session has moved, the
  intent reaches the box that holds it unsigned.
- **Matching the box byte for byte.** The canonical JSON is written out by hand
  on both phones, because neither platform's encoder writes what JavaScript's
  does. `test/fixtures/parity/intent-signing.json` holds the cases where
  encoders differ, and all three implementations are tested against it.

**The coordinator carries a signature only with what it was made over.**

- **What it keeps.** `dispatch` keeps the id, the person, the box they named and
  their parameters before anything shapes them.
- **What it checks.** `send` compares the signing input of what goes out with
  that, using the function the box uses.
- **When it drops the signature.** Each of the paths found while building
  phase 1 breaks the signature, so each sends the intent unsigned. That is what
  the box counts it as, rather than as a signature that does not hold:
  - the coordinator placing the intent;
  - fanning it out under new ids;
  - setting the actor to a pool's owner;
  - cleaning a value in `checkParams`;
  - dropping a parameter for an older box.

  `test/signed-carry.test.js` holds each of those.

**What a phone asks of no box** goes unsigned, because a signature is for one
box. Most of those only read (`list`, `profiles`, `status` without a name). The
ones that change something are a `start` or `provision` with no box chosen,
and `link` and `unlink` across the fleet.

## Phase 3, as built so far

**The switch.** `FLEETWRIGHT_REQUIRE_SIGNED`, in a box's own env file and
nowhere the coordinator can reach, in one of three ways:

- `off` takes everything and counts it.
- `signers`, the default, refuses what is not signed or delegated by anybody
  this box has been shown a key for, and anything with nobody named. A box runs an intent with
  nobody named as itself (`src/core/accounts.js`, the box's own row), so leaving
  that open would let a coordinator drop the name and act as the box.
- `all` refuses what is not signed or delegated, from anybody.

A value that is none of these stops the sidecar starting.

**Who signs, remembered.** A box keeps the people it has been shown a key for
in `signers.json` beside the minter's key, and goes on enforcing for them across
a restart and across a list that leaves them out. Leaving somebody off the
members list it sends is all a coordinator can do to that list. A person stops
being a signer only when the minter lists them, signed, with no keys: which it
does for a person who removed every key they filed.

**What the box refuses.** Every intent that `needsSignature` names, from a
person the mode covers, unless it is signed or delegated by a key the minter
lists for them. The refusal is `signature_required`, with the reason in words:

- not signed;
- signed by a key the minter does not list for that person;
- a signature or delegation that does not hold for what arrived;
- a delegation that does not cover this intent, here, now;
- a delegation its maker revoked;
- the box has no key list from the minter yet, or no key of its own to ask for
  one.

The last one refuses on purpose. Enforcement that lapsed while the list was
late would be enforcement a coordinator could lapse by holding the list back.

**A phone lists its key before the first tap that needs it.** Each phone
lists its key with the minter on its own, once it has a GitHub sign-in to do
that with, and signs nothing until it has. It used to start the listing in the
background and send the tap unsigned, so the first Apply update after a sign-in
reached a box that enforces a quarter of a second before the minter listed the
key, and was refused as not signed. Now a verb a box would want signed waits
for the listing, at most once in ten minutes, and goes signed if it landed; a
verb that goes unsigned anyway (`list`, `status`) still only starts it, so the
key is usually listed before the first tap that needs it.

**And when it signs in to GitHub, before it signs an operator grant, and when
asked.** Listing on the way to a machine was the only listing there was, and
its refusal was dropped where it fell, so an admin signed in to GitHub whose
key had never been listed was refused operator access with "Sign in to GitHub
under Runners on this phone", which listed nothing, under a heading that was
gone ([tenancy.md](./tenancy.md#operator-access)). Each phone now lists its
key (`DeviceSigning.listNow`) the moment it signs in to GitHub, again before
it signs a grant, and when a person taps *List this phone's key*, whatever
the ten minutes say; a key listed already is listed again, which changes
nothing at the minter and proves the phone's own mark of it still true. Under
You › GitHub, below *Signed in to GitHub as …*, both phones say which it is,
in the same words (`test/helpers/key-listing-words.js`):

| The phone knows | You › GitHub says |
|---|---|
| its key was listed for the address it is signed in as | *This phone's key is listed, so your machines can check what it signs.* |
| the last listing was refused | *This phone's key is not listed, so it signs nothing.* and the vault's own sentence after it, in the error colour, and *List this phone's key* |
| nothing yet | *This phone's key is not listed yet, so it signs nothing.* and *List this phone's key* |

The vault's sentence is the one to act on. A GitHub sign-in from before the
minter recorded which sign-ins are a device's (`SIGNIN_VERSION`,
[vault.md](./vault.md)) is refused `not_a_device`, whose sentence says to
sign out of GitHub on this phone and sign in again, and an address another
GitHub account listed a key under first is refused `address_taken`, which
says who releases it. The refusal is kept in memory and not in the phone's
preferences, because one can name the address, which they hold once already.

Turning operator access on lists first. When that is refused and the phone
has never had its key listed, nothing is signed and the sheet says *This
phone's key could not be listed, so operator access is still off.* and the
vault's sentence. When the fleet answers `not_listed` anyway, the phone's
mark that its key is listed is dropped, so the next tap lists it again.

**A key the list does not have is asked about again, once.** A box takes the
list every ten minutes, and a phone signs as soon as the minter lists its key,
so a phone added in between was refused on its first request: signed by a key
the minter does not list, about a key the minter had just listed. Now a box
that finds a key it does not have asks for the list again before it answers,
and checks again with what comes back. The list is taken or not on the same
terms as every list, so this changes when a box asks and nothing about what it
believes. It asks this way at most every two minutes (`MISS_REFRESH_MS` in
`intent-keys.js`): the coordinator allows a box twelve asks in ten minutes, and
a stream of strange keys must not spend the ones the regular refresh needs.
The refusal says which happened: the key is missing even from the list just
asked for; the box could not ask again (and why); or it asked moments ago, and
a phone added since then can try again in two minutes.

**What it still takes unsigned.** The verbs whose answers a box reports by
itself (`list`, `status`, `health`, `updates`, `profiles`), and the three the
coordinator says alone in the table above (`forgetperson`, `vmlogin`, `mint`).
`intent-signature.js` holds both lists, and the box and the coordinator read
the same ones.

**The coordinator refuses first.** A box that enforces says so in its health:
`signatures.enforcing` is `true` for `all` and `signers` for `signers`. For an
`all` box, and for an intent with nobody named to a `signers` box, the
coordinator refuses what would arrive unsigned and undelegated, sends nothing,
and says which of two things happened: nobody signed or delegated it, or a
person signed it and the fleet changed it on the way.

A named person's request to a `signers` box is sent, because only the box knows
whether it has seen that person's key. When the box refuses it for having
neither a signature nor a delegation, the coordinator adds to the box's words
what to do about it, by where the request came from and what it asked
(`remedyFor` in core.js): a phone's request says how a phone comes to sign,
in the phone's own words for it (once its key is listed, which signing in to
GitHub under You › GitHub does, and *List this phone's key* there asks again
for a phone signed in already; the sentence says the sign-in and the button
and not the custody, by `docs/design-system.md`, "Words");
an MCP client's request for `update`, which the phones leave out of the MCP
delegation on purpose (`MCP_UNDELEGATED_VERBS`), says to apply it from the app
or on the box; any other says, as steps, open the app, go to You → Delegations,
and under An MCP client tap Allow for a day or Allow for a week. The
coordinator's own refusal ends the same way. The Worker tells the coordinator a
request came from a phone by the `app:` actor the apps send and it otherwise
discards; claiming it changes a sentence and nothing else. A holder's journal
had an Apply update from a phone, refused a quarter of a second before the
phone's key was listed, send its person to delegate to an MCP client, which
could not have carried it.

## Pinned admins

**What it guards.** `reboot`, `upgrade` with `apply`, `update`, `channel` and
`sandbox` with a `to`, and a `restore` of somebody else's binned session: the
verbs that reach every person's work on a box
(`src/fleet/host/pinned-admins.js`, `isBoxWide`). The channel decides what
code the next `update` installs, and the sandbox the image every next session
there runs in, so changing either is as box-wide as the update. `upgrade`
without `apply`, and `channel` or `sandbox` without `to`, report and change
nothing, so they are not among them. The coordinator gates the same verbs,
`restore` aside, by who may administer the box (`hosts.js administers`), and
the phones gate the channel and image pickers exactly as they gate Apply
update.

**While a box pins nobody** it behaves exactly as it did before pins existed:
the coordinator's word for who is an admin is the only word there is. Every
box already deployed keeps working, and nobody has to set anything up. Nothing
changes until whoever runs a box pins somebody on it.

**Once it pins somebody**, those verbs need a signature or a delegation from
one of them, checked against the minter's key list as every signature is. The
check holds on a box that does not otherwise require signatures (`off`): an
unsigned actor is the coordinator naming an admin. A person restores their
own binned session on their own signature, pinned or not; whose a session is
comes from the hub's bin, and a session the box cannot attribute is refused,
because a guess would restore somebody else's work. The coordinator still
decides first who may administer a box (`hosts.js administers`), so pins can
only narrow that, never widen it: a fleet admin a box never pinned is let
through by the coordinator and refused by the box.

**The first pin never comes over the wire.** Whoever runs the box sets it, in
its own env file or at its own prompt, which is the same trust as everything
else in that env file:

- `FLEETWRIGHT_ADMINS=you@example.com,them@example.com` in
  `/etc/fleetwright-sidecar.env`, read when the sidecar starts and nobody is
  pinned yet. Once somebody is, the record is the box's word and the env line
  does not overrule it, or a restart would undo every change since.
- `fleetwright-sidecar pin-admin you@example.com`, run as the sidecar's user
  (`sudo -u fleetwright-sidecar …` on Linux, or `runuser -u` where there is
  no sudo). Run as root it is refused, with that command in the refusal,
  wherever another account could change the way to the record: the
  directory, or the nearest one that exists, and every directory above it up
  to `/`, as written and as links resolve, must be root's and writable by root
  alone (a root-owned sticky directory such as `/tmp` above it passes, since
  nobody else can rename what root put there). What root makes anywhere else,
  that account can swap for a link between root's calls
  ([`security.md`](security.md) G10), so root does not write there at all.

Pin people who have already signed in on a phone, so their address is bound
to their GitHub account at the minter (`address_taken`, above). An address
nobody has filed a key under can be claimed first by whoever files one.

**Over the wire**, `pinadmin` (`email`, `op`: `add` or `remove`) lets an admin
the box already pins add another or remove one, signed for that request. A
delegation is refused for it: a delegation is the coordinator holding a
standing permission, and changing who may reboot the box is not one to hand
it. It never makes the first pin, which a coordinator that lists a throwaway
account could otherwise make, and a removal always keeps somebody who can sign:
never the last name, and never one that would leave only addresses no key is
listed for (a typo, somebody who never signed in on a phone), by the same rule
as `forgetperson` below. Either would strand the box from a phone, and that is
done on the box or not at all. The phones offer it only to a pinned
admin, on a box that pins somebody; there is no "pin me".

**When an admin leaves the fleet**, `forgetperson` drops their pin, unless they
are the last pinned admin who can still sign. That one stays pinned, noted as
having left, and the box fails closed: their key is no longer listed, so
nobody signs as them, and those verbs are refused from everybody. *Can still
sign* is the minter's list where the box has it, and otherwise not noted as
having left: an admin who left earlier, or an address no key is filed under (a
typo in `FLEETWRIGHT_ADMINS`, somebody who never signed in on a phone), is not
counted as the one who stays. Counted, the last real admin would be dropped
beside them and the box would refuse everybody with nothing said.

**A stranded box says so.** Whenever it pins somebody and nobody it pins can
sign, its health carries `stranded`: `left` when every admin it pins left the
fleet, `unlisted` when none of them is on the minter's list for another
reason, and `unchecked` when the box holds no key list it may check with: it
has no key of its own to fetch one, has not fetched one yet, or holds one older
than the twenty minutes its signature check takes (`IntentKeys.current`), so
it can check nobody's signature. `unchecked` wins over `left`: a box whose
admins all left but which cannot check anybody is said to be the second, and
it refuses by saying it cannot check rather than that a request was not
signed. The phones then draw none of those verbs for
anybody, the box's own pinned admin included, and show one sentence; on
`unchecked`, which the coordinator passes on beside the sentence, not even a
person's Restore of their own work, which needs their signature checked too. The
sentence is the coordinator's (`PIN_SENTENCES` in
`src/fleet/protocol/intents.js`), keyed by that code, never text the box
wrote: it goes to everybody who sees the box, and a box's own words there
could put the addresses in front of people who are not shown them. None of
them names anybody. It stops when somebody pinned is listed again, as a
person let back into the fleet is. `forgetperson` is the coordinator's alone,
so a forged one can drop a pin and never add one, which is denial of service,
as the table above says.

**The way back is on the box**, for every way the record can be wrong, so
nobody edits the file by hand:

```sh
sudo -u fleetwright-sidecar fleetwright-sidecar admins          # who is pinned, and what is wrong
sudo -u fleetwright-sidecar fleetwright-sidecar pin-admin ADDR  # pin somebody, the first included
sudo -u fleetwright-sidecar fleetwright-sidecar unpin-admin ADDR  # unpin one, the last included
sudo -u fleetwright-sidecar fleetwright-sidecar reset-admins    # nobody pinned: the coordinator's word again
```

`pin-admin` also drops the admins noted as having left, and says whom: the
person pinning a new admin is replacing them, and kept, they would sit beside
the new one unable to sign. Naming one of them again pins them afresh.
Unpinning the last admin, or `reset-admins`, says when `FLEETWRIGHT_ADMINS`
will pin its people again at the next start. All four change the record only
as the account that owns it; as root they are refused with the `sudo -u` (or
`runuser -u`) form to run instead, and `admins`, which only reads, is not.

The running sidecar reads the record on every request, so none of these needs
a restart. A record that cannot be read refuses every guarded verb, from the
wire and from everybody, until `pin-admin` or `reset-admins` replaces it.
Somebody leaving the fleet on a box that pins nobody, or does not pin them, is
answered as it was before pins, without the lock, so a lock that cannot be
taken there never fails the reply.

**The record.** `pinned-admins.json` beside the host key, addresses
lowercased, readable by anyone on the box like `signers.json` beside it.
Written whole by rename, from a temp file created exclusively and synced
first, one change at a time under a lock file, so a `pin-admin` typed on the
box and a `pinadmin` from a phone never lose each other's change. The lock
holds its owner's token: a release removes only its own. A lock older than
thirty seconds was left by a process that died, and is broken by one waiter
at a time, under `pinned-admins.lock.break` created exclusively, which reads
the lock again first and removes it only if it is still stale and still the
token it saw: a lock another waiter has just taken in its place is fresh, and
is left alone. A break file a dead breaker left is removed after the same
thirty seconds, so changes on the box stop for that half minute at most.

**What a phone is shown.** A box's health carries whom it pins. Those are
people's addresses, so the coordinator shapes the field for every reader
(`core.js adminsSeenBy`): the fleet's admin and the people on the list see the
list; anybody else sees how many and that they are not one. That is what a
phone needs to draw Apply update, Apply upgrade, Reboot, the channel and
image pickers and another person's Restore only where the box will take them
from the person holding it (C-2). Somebody not pinned is told they are not
one, and no more: nothing promises that somebody can pin them, which is not
true on a stranded box, nor on an operator's box whose pinned admin the
coordinator will not let administer it. A box that says nothing about pins,
which is every box from before them, is drawn as before.

**What it does not stop.**

- Whoever runs the box can change its pins, as they can change everything
  else on it.
- **Pins hold only where the sidecar's account is not the session user's.**
  On a packaged Linux box the record sits in the sidecar account's own `0700`
  directory, which sessions and the hub cannot write. On a Mac, where the
  sidecar runs as the box's account (`SIDECAR_USER=$RUN_USER`) and
  sessions run as that account too, outside any container; on a Linux box
  where the installer could not create the sidecar's account and fell back to
  the session user; and on a git checkout, a session runs as the account that
  owns `pinned-admins.json`. It can run `fleetwright-sidecar reset-admins`, or
  rewrite the file, and the pins are whatever it says. The record is the
  operator's word there only as far as the sessions on that box are.
- The coordinator can still drop or delay a pinned admin's intents, and can
  drop a pin with a forged `forgetperson`.
- A box that is itself a virtual machine can still be rebooted or deleted
  from outside it: `vmctl` and `xoact` act through the hypervisor's token,
  on the machine that holds it, and never reach this box's sidecar or its
  pins.
- A box whose operator pins nobody is where it was.

## Delegations

A delegation is what a person signs on their phone to let the coordinator send
something in their name later, when they are not there to sign it
(`delegationSigningInput` in `intent-signature.js`):

```
agent-fleet/v1/delegation
<canonical JSON of { actor, expires, hosts, id, issuedAt, match, members?, spawn?, v: 1, verbs }>
```

- **What it names, all of it signed:** the person, the verbs, the boxes (or
  `["*"]` for whichever box the fleet places it on), parameters the intent must
  carry exactly (`match`), and a window of at most a month.
- **And the members it may start a session as** (`members`, a list of member
  ids, at most 64). A start that names `member` is covered only by a
  delegation whose list has that id, and a delegation with no list covers no
  member start at all ([members.md](./members.md), "Starting as a member").
  The same list is who it may sign an engine in for: `enginesignin` names a
  member, and a grant that carries the verb covers it for the members it
  names and no others ([engines.md](./engines.md), "Signing in on the
  machine").
  And it is whose sessions it may act on: a delegated verb that names a
  session (`resume`, `stop`, `answer`, `peek`, `logs`, `forget`, `restore`,
  `purge` and the five workspace verbs) is covered, at a session the box's
  own session manager records as a member's, only when the list has that
  member. An enforcing box checks that itself and refuses
  `member_not_delegated` ([members.md](./members.md), "A delegation covers a
  member only by naming it").
  The key is signed only when the grant carries it: with none it is left out
  of the JSON altogether, so a delegation made before the field existed is
  the same bytes it always was and still verifies. With some it is the array
  as the grant carries it, in that order, sorted between `match` and `v` like
  any other key. A phone that names nobody leaves the key out and does not
  send an empty list, which a box from before the field would not check.
- **And, for a session that may start sessions, which ones** (`spawn`,
  protocol 26, [session-trees.md](./session-trees.md)):
  `{ depth, engines, mode, perDay, tree }`, the tree the person's session
  heads, how deep its sessions may go (1 to 3), the engines they may run on
  (the line the phone read from `GET /api/spawning` as it signed, or `""`
  for none set, which is Claude Code alone), how many it may start in a UTC
  day (1 to 50) and in which mode. All five are required. Signed the way
  `members` is: left out when absent, so every grant before it is the same
  bytes, and when present the object with its keys sorted, between
  `members` and `v`. A grant that
  carries it is held to one shape or refused whole: its verbs among
  `start`, `peek` and `stop`, its boxes exactly `["*"]`, no `match`, at
  most one member. It covers a `start` only in its tree and mode, no
  deeper than it says and on nothing its engines line does not name (*it
  starts sessions only on the engines it was signed with*), for seven days
  at most, and the gap the box quotes says which of those it is not. And a grant **without** `spawn` never
  covers a start the fleet made for a session's ask (one carrying
  `treeDepth` or `treeParent`), whatever else it allows, so an MCP client's
  grant is never spent on a tree. Which of a tree's sessions a `peek` or
  `stop` may reach is the box's check, by its own record of the session:
  the tree's children, never its root. A
  box from before 26 rebuilds the bytes without `spawn` and finds the grant
  badly signed, which is why the coordinator never sends it one.
- **How a box checks it:** against the same key list it checks a signature with,
  and then whether it covers this intent, to this box, now. A box takes a
  delegation only on an intent with no signature, because what the person
  signed for this request is the stronger word.
- **What a coordinator can do with one:** exactly what it names, as often as it
  likes, inside its window. It is a standing permission and not a single
  request, which is why each is as short and as narrow as its purpose allows.
- **Taking one back** goes to the minter, not the coordinator, because the
  coordinator is what carries it. The phone files the id in its own keys' row
  (`revokedelegation`, beside `devicekey`), the minter lists revoked ids beside
  each person's keys, and a box refuses a revoked one from the next list it
  takes, within ten minutes. Withdrawing it from the coordinator as well stops
  an honest one carrying it.

**The coordinator keeps them** (`delegations.js`): per person, at most eight
live at once, a grant made both ways counting as one of them (below), under
one Durable Object value. A renewal covering exactly what an older one covers
replaces it, and needs no room to do so, unless it leaves one form of a pair
on its own (below). A short one (an hour or less) gives
way when a person's allowance is full. A standing one is never dropped to make
room. `send` carries, with an intent that would go unsigned, the delegation
that covers it and runs out soonest, and nothing when none does.

**Those are the rules for taking one in, and a restart does not apply them
again.** What the coordinator kept comes back from storage as it was kept:
nothing is refused for the allowance, and only what has run out is swept. It
used to put every grant back through the same rules, and a store that held
nine (the renewal below, before it was fixed) lost the ninth, which was the
renewal itself, with nobody told. The one bound a restart still holds is the
store's size, which keeping a grant never lets it pass; should a store come
back wider all the same, the grants nearest their end go until it fits, and
each is logged as an error, by person and id.

**A spawn grant has an allowance of its own**: eight live ones a person,
beside the eight others, and it never gives way to make room, because a
session in its tree would be stranded mid-work. One over seven days is
refused before it is kept. It is carried only with a request the fleet
makes for its own tree, and then it is the only grant carried: never with
anything else a person asks, and a request for the tree never under an MCP
client's grant ([session-trees.md](./session-trees.md), "The grant").

**Whether a grant was made for the fleet is kept the same way.** One made
each way for the same thing are two grants, side by side, and a box that can
check the fleet is carried the one made for it ahead of the one made
without; a box that cannot is never carried the first.

**One grant made both ways is one delegation.** A phone that cannot tell
that every box speaks 27 signs a grant twice, once for the fleet and once
without it ([above](#the-fleet-in-the-signature-from-protocol-27)). The
coordinator treats the two as the other form of each other when they cover
the same verbs, boxes and parameters, name the same members or none, run
for as long, and were signed within a minute of each other, one with the
fleet and one without. Such a pair:

- takes one place of the eight, not two, however it is listed;
- is one row at `GET /api/delegations?pairs=1`: the form made for the
  fleet, with the other's `id` and `expires` beside it, unsigned, as `twin`;
- is withdrawn whole by `DELETE /api/delegations/{id}?pairs=1` with either
  id, and both phones ask in pairs and revoke both ids at the minter when the
  person revokes the row;
- gives way whole when it is short and the allowance is full, and a grant
  whose other form is kept already needs no room, so a request the fleet
  places never pushes out the other form of its own grant;
- is renewed whole by a renewal made for the fleet: that renewal takes the
  place of the fleet form and drops the form without it in the same step,
  and the phone's renewal of the form without, which follows it, is its
  other form and needs no room. Renewed one form at a time, an hour after
  the pair was made, the other form was no longer the other form of
  anything, and counted one more: a person at eight had nine, and every
  pair could be parted that way;
- keeps its fleet form through a renewal made without the fleet. A second
  device on an app from before 27 renews only the form without, and that
  renewal takes the place of the form without and of nothing else. It used
  to drop the fleet form too, which left only the grant for every box, the
  one a box pinned to its fleet refuses, and whether that box took what the
  person allowed turned on which device renewed last. Where the renewal is
  the other form of the fleet form kept, the two are still one pair. Where
  it is not, they count as two, so the renewal needs room as a new grant
  does: a short one gives way to it, and at a full allowance with none to
  give way it is refused `too_many` and the pair stays as it was.

**An app that does not ask in pairs** reads no `twin`. Listed one row for
two, it revoked one id at the minter while the coordinator stopped carrying
both, and the other form stayed good at every box for as long as it was
signed for, with no row left to revoke it from. So without `pairs=1` each
form is a row of its own, and `DELETE /api/delegations/{id}` withdraws only
the form it names: such an app revokes both rows, each at the minter and
here, as it did before pairs.

Two grants alike but for the fleet and signed a week apart are two
delegations, each revoked by itself. Counted as two, the forms of an MCP
client's grant and of machines kept ready for two templates took six of the
eight, and a request placed at seven dropped the other form of its own grant
to make room for itself.

**Whether a grant names members is part of what it covers; which ones is
not.** A grant that names members and one that names nobody are two grants,
kept side by side, because the second is the only one a box from before the
field can read. Among grants that name members, a newer one for the same
verbs, boxes and parameters takes the older one's place, whoever each names.
So a person who allows an MCP client again with fewer members picked has
narrowed what the coordinator carries: the older, wider grant is gone from
You → Delegations and from every request. For a while the lists themselves
were compared, and both were kept: a start as a member the person had just
turned off was still carried under the first grant, and the ninth different
selection was refused `too_many`. Replacing a grant here stops the
coordinator carrying it and no more. A box still takes the older one, from
anybody who holds its bytes, until it runs out or the minter lists it as
revoked. Where a grant with a list and one without both cover a request
about a session that runs as a member, the one that names the member is
carried.

**A grant that names members goes only to a box that can read one**, which is
a box that speaks protocol 22. The list is in the bytes the phone signed, so
an older box rebuilds them without it and finds the grant badly signed, for
every verb. To such a box the coordinator carries a grant with no list, or
none. If the only grant that covers the request names members, and the box
would refuse the request unsigned (it takes only signed requests, or the
request is a start as a member), the coordinator refuses it there,
`host_outdated`, naming the box as the thing to update and saying that what
the person allowed is not what is wrong.

**What each phone signs, and when.** Both phones sign these with the same key
they sign intents with, and only once it is listed:

| For | Verbs | Boxes | Match | Lasts |
|---|---|---|---|---|
| A request the fleet places (no box named) | that verb | any | every parameter as sent | ten minutes |
| A start held until a runner or a pool machine joins | `start` | any | the title, brief, mode and task kept | an hour |
| Finishing a GitHub or Cloudflare sign-in | `exchange`, `link`, `renew` | the box it was for, or any | the provider | ten minutes |
| Keeping machines ready: making them | `provision` | any | `platform: vm` and the image | a month, signed again daily while kept |
| Keeping machines ready: ending them | `vmctl` | any | `action: stop` | a month, the same |
| An MCP client, chosen under You → Delegations | what the MCP tools offer, less `exchange` and `update` | any | nothing, and the members picked when it is made | a day or a week |
| A session that may start sessions | `start`, `peek`, `stop` | any | nothing; `spawn` names the tree, depth, a day's count and mode | a day or a week |

The phones list every delegation under You → Delegations, with Revoke.

**What an enforcing box still refuses**, because nothing a person signs covers it
yet:

- a browser's Claude sign-in on a machine (`setuptoken`) from a browser that
  has not listed a key with the signing page below; the page lists one before
  it offers to make the sign-in;
- linked repositories and the runner repository when the minter cannot answer
  and the coordinator asks a box instead (`linkrepo`, `runnerrepo`), unless an
  MCP delegation covers them;
- a removal's hand-back to a box leaving the fleet (`stop`, `unlink`), which
  that box's owner could ignore anyway.

### The grant for sending a message

`send` (protocol 34) is a session verb and is signed as one: carried under a
plain start's rule, so a box that takes only signed work takes a send only
signed or delegated, and one that takes unsigned work takes it from the
session's own person.

It is in no standing grant. The grant a phone keeps for an MCP client names
the verbs an MCP client offers and not this one (`MCP_OWN_GRANT_VERBS`). A
grant for sending names `send` and nothing else, with `hosts: ["*"]` and the
members whose sessions it reaches, and is signed only with its switch on,
beside the usual one. The coordinator keeps it as a grant of its own, so the
two do not replace each other, and carries it with a send and with no other
verb. A box checks the cover itself, as for any delegation.

A signature says who sent a message. It does not say whose session it is:
that is the box's own record, checked after the signature holds.

## The browser

`/me` (`member-page.js`) is served by the coordinator, so it cannot keep a key
(above). The key is kept by a **signing page** the minting Worker serves on a
hostname of its own (`src/fleet/minter/sign-page.js`), and `/me` asks it.

**Where it is.** A repository variable, `FLEETWRIGHT_SIGNING_HOST`, names a
hostname in a zone the Cloudflare account holds, `sign.fleet.example.com` say.
The deploy (`.github/workflows/worker.yml`) gives the minter that hostname as a
Custom Domain, tells it the fleet's origin (`FLEETWRIGHT_FLEET_ORIGIN`), and
tells the coordinator the page's (`FLEETWRIGHT_SIGNING_ORIGIN`). A Custom
Domain sends every path to the minter, and its POST routes trust that only the
coordinator's binding reaches them, so on the signing host the minter answers
four GETs, the page, GitHub's and Cloudflare's ways back to it and the public
key, and every other path is a 404. Unset, there is no signing page, and a
browser cannot reach the vault: `/me` says so and sends its members to the app.
On a coordinator that holds several fleets, one signing page serves them all:
the deploy adds `https://*.<domain>` to `FLEETWRIGHT_FLEET_ORIGIN` once the
domain's zone is active, the page answers a `/me` on any fleet's address whose
name passes the fleet-name rules, and a signing host under that domain is
given a route beside its Custom Domain so the domain's wildcard route cannot
take it.

**Listing the browser's key** is a phone's listing, done by the page:

1. The page makes a P-256 key, not extractable, and keeps it in its own
   origin's IndexedDB. No script can read the private half out, the page's
   included.
2. It signs in to GitHub with a PKCE verifier it keeps, in a window of its own.
   The App's callback is the coordinator's, and a state starting `s.` is sent
   on to the configured signing origin and nowhere else (`oauth.js`,
   `signerReturnUrl`). On a coordinator that holds several fleets and has an
   auth host, the callback is the auth host's and the state is
   `s.<slug>.<nonce>`, which the auth host hands to that fleet's own address
   first ([`tenancy.md`](./tenancy.md#sign-in-through-one-address)). The code is worth nothing without the verifier, so the
   coordinator seeing it changes nothing; no change to the GitHub App is
   needed.
3. It seals the code and verifier to the minter's deposit key, read from its
   own origin rather than from anything relayed, and the minter finishes the
   sign-in. Then the vault's `devicekey` request, sealed the same way, lists
   the key for the address `/me` is signed in as, which the page shows before
   anything is sent. Both go through `/me`, which adds the browser's fleet
   credential, to `/api/github/device` and `/api/vault` and nowhere else; `/me`
   carries bytes it cannot open.

**The vault, and what it signs.** With the same GitHub sign-in, held in the
window's memory and nowhere else, the page opens the person's vault and does
what the phone's Credentials screen does ([vault.md](./vault.md), "From a
browser"). Every vault request is sealed to the minter and every answer sealed
back to a key made for it. It signs one verb, `setuptoken`, in intents it
builds itself when the person makes a Claude sign-in on a machine: both halves
signed for that machine, the second carrying a key the page made, so the
sign-in comes back sealed to the page. Nothing `/me` sends is signed any more.
It used to send the page each change to an account, to link on machines, and
every machine now refuses a person's link (the vault holds it), so that went,
and a `/me` from before is told so rather than left waiting. `/me` carries six
requests for the page and no others: `/api/github/device`, `/api/vault`,
`GET /api/hosts/enrolled`, `/api/intent` for `setuptoken` alone,
`GET /api/members`, which everybody in the fleet reads, for the name beside
each member whose vault the person manages ([members.md](./members.md)), and
`GET /api/me`, for the fleet's id the page signs beside a machine's name at
protocol 27, which it does only for a machine `GET /api/hosts/enrolled` says
speaks 27 (its `protocol`, null before the machine has reported). The page
reads those lists and cannot write them.

**What it does not stop.** The coordinator serves `/me`, which carries
everything the page sends, so it can drop or delay it, and it answers the list
of machines, so it could offer a key of its own to approve: which is why each
machine shows the fingerprint the page works out from its key, to compare with
what `fleetwright-sidecar identity` prints. It can also serve a page of its own
that looks like this one and phish a GitHub authorization, which is the same
bound a phone's key has: a key is listed, and a vault opened, by whoever
finishes a GitHub sign-in as the person (`docs/security.md`, SEC-COORD-2). A browser that clears its site data loses
its key, and lists a new one the same way; the old one stays on the minter's
list, unusable, until it is removed from the app under You, Devices.

`test/sign-page.test.js` runs all of it in Chromium against the real minter,
the coordinator's callbacks and `/me`: listing, approving a machine, a named
secret, a Claude sign-in made on a machine, GitHub and Cloudflare, and that
nothing `/me` carried held a secret in the clear. It also runs two people on
two signing pages: a person turning their managers' custody on and reading
what a manager changed, and a manager opening an agent member's vault, where
a secret, a machine's approval and a Claude sign-in each land in the member's
vault and not their own.

`docs/security.md` changes in step: SEC-COORD-2 moves from aspirational to
observed after phase 1, and to enforced only after phase 3 is the default.
