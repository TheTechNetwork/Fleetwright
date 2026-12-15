# Zero knowledge for hosted fleets

**Status: designed, not built.** Written on 15 December 2026 for the owner's
review. Nothing here is in the code, and no screen, page or store listing may
describe a fleet as sealed until the last round below has shipped.

> Even hosted I would want zero knowledge.

That is the owner's sentence, said when the coordinator on `fltwrt.com` was
about to hold other people's fleets ([`tenancy.md`](./tenancy.md)). Today it
cannot be said of that coordinator. Every fleet on it is a Durable Object the
operator's code reads in full: task words, what a session asks, its screen
and its files on the way through, approvals, notes, member instructions, and
through the minter every vault. [`tenancy.md`](./tenancy.md#where-it-stops)
says so, and says the protection is code the operator deploys, not
cryptography a tenant holds. This page is the design that changes that for
hosted fleets, what it costs, and what it still does not cover.

No second fleet exists yet, and the owner has agreed to hold hosted fleets
for other people until this ships. That is what makes the design possible
without a migration: a hosted fleet can be sealed from the moment it is
made, and the one fleet that exists, `bbb`, stays as it is.

## The claim

### What it will mean

For a **sealed fleet** (every hosted fleet, and only hosted fleets):

1. **What people and sessions write is encrypted on a phone or a machine of
   the fleet before it reaches the coordinator**, and opened only on a phone
   or a machine of the fleet. The coordinator stores and relays ciphertext.
2. **The keys that open it are held by the fleet's own devices.** The
   operator's code never holds one, and cannot add a key of its own to the
   fleet without a fleet admin signing it in on a phone.
3. **What the coordinator still knows is listed** (below), each item with a
   reason, and the list is the claim's edge. Anything not on it is sealed.

"The operator" is whoever controls the Cloudflare account and the code
deployed to it, as [`security.md`](./security.md) §1 defines: today that is
the owner. "Content" is what a person or a session wrote: words, output,
files, names chosen for things, notes, results, instructions, credentials.

It will **not** mean:

- **That the coordinator cannot deny service.** It can drop, delay or
  reorder anything it carries, as it can today against a signed intent.
- **That routing metadata is hidden.** Who is in the fleet, which machines it
  has, when things happen and how large they are stay visible, because the
  coordinator routes by them.
- **That the operator's published software is out of the picture.** The
  phones, the sidecar and the installer are the owner's too. The claim rests
  on them being the same published builds for everybody (below).
- **That GitHub and Cloudflare sign-ins are sealed.** They are not, in any
  round here ([The vault](#the-vault)).
- **That repositories Fleetwright's GitHub App is installed on are private
  from the operator.** The App's private key is the minter's
  (`FLEETWRIGHT_GITHUB_APP_KEY`, `worker/src/minter.js`), and whoever holds it
  can mint an installation token for any repository the App is installed on.

### What stays visible, and why

Each row is a decision, not an oversight. "Sealable later" means a round
could move it behind a seal at a cost this design does not pay yet.

| Metadata | Visible to the coordinator | Why | Sealable later |
|---|---|---|---|
| The fleet's id, slug and address | yes | the address is how every request finds its fleet | no |
| The fleet's display name | **sealed** (fleet key) | nothing routes by it; invitations use the address instead | — |
| People's email addresses | yes | sign-in is an OIDC token the coordinator verifies and checks against the allowlist; an address is also how the roster names a person | no, not without accounts of our own, which [`identity.md`](./identity.md#why-not-accounts-of-our-own) turned down |
| Who is an admin, who manages whom | yes, as the signed roster says it | the coordinator gates its own routes by it; it can read the roster but not change it | no |
| Member ids, kind (person or agent) | yes | tasks, budgets and approvals route by them | — |
| Member display names, roles, descriptions, instructions | **sealed** (fleet key) | the coordinator only needs the id | — |
| Machine ids | yes, as opaque ids | sockets, intents and signatures name a machine | — |
| Machine names people chose (`acme-prod-db`) | **sealed** (fleet key), as a label beside the id | a name chosen by a person is content | — |
| Session ids | yes, as opaque ids the box assigns | stop, resume, peek, ownership, push collapse | — |
| Session names (`fix-billing-leak`) | **sealed**, to the session's audience | they routinely carry what the work is | — |
| A session's state, owner, member, task id, tree | yes | visibility, budgets, locks, placement | — |
| Spend, budgets, approval thresholds | yes | approvals are decided on spend before any person is asked | partly: the figures could be sealed and only the over/under bit sent, which needs budgets evaluated on the box |
| Work type of a task | yes | routing rules and approval rules key on it | — |
| Task outcome (`done`, `blocked`, `failed`, `unstated`) | yes | the task's state moves on it | — |
| The prompt's kind (`fleet.prompt.<kind>`) | yes | iOS picks buttons from the clear category before anything is opened ([`push-encryption.md`](./push-encryption.md#the-category-is-sealed-too-and-the-sealed-one-decides)) | — |
| Which option was answered (an ordinal) | yes | the labels are sealed, so the digit alone says nothing | — |
| Runner repositories, GitHub organizations | yes | the coordinator dispatches runner workflows and the minter mints into organizations; GitHub sees both anyway | no |
| A task's repository, the archive repository | **sealed** | only the box uses them | — |
| Device tokens, platforms, push keys | yes | delivery | no |
| Host keys, device signing and agreement keys | yes (public halves) | they are what the roster is made of | no |
| Timing: when anything happens, how often a machine reports | yes | a relay cannot deliver at an unknown time | no |
| Sizes | yes, **rounded up** | records are padded to the next of 256 B, 1 KiB, 2 KiB, 4 KiB, 16 KiB, 64 KiB; file transfers to 4 KiB | — |
| Browse destinations | **sealed** | the tunnel is sealed end to end from Round 4 | — |
| Rate counters, neurons, push counters, the operator's record | yes | they are the coordinator's own bookkeeping | — |

[`security.md`](./security.md) §10 already lists traffic analysis as a
non-goal: "The coordinator sees which member touched which host and when."
That stays true.

### The threat model

| Party | Can, today | Can, once sealed | What stops it |
|---|---|---|---|
| **The operator reading storage** (Durable Object rows, R2, logs, Sentry) | read every fleet's content | read ciphertext and the metadata above | nothing it stores opens without a key a fleet device holds |
| **The operator deploying different coordinator code** | anything: read, forge, rewrite | see what passes from then on, as ciphertext; drop or delay it; lie about metadata; serve a roster it changed | phones and machines take keys only from a roster that chains to a root they pinned, and seal only to keys in it; a changed roster does not verify, and an older one is noticed (below) |
| **Cloudflare**, as the platform | what the operator can | the same as the operator | the same. Cloudflare stays a platform party ([`security.md`](./security.md) §10), but here the encryption covers it too, because it covers everything the account holds |
| **A compromised deployment** (a stolen CI token, a leaked Cloudflare token) | the operator's power | the operator's power once sealed | the same as the operator |
| **The operator serving different web pages** (`/me`, `/install`, the minter's signing page) | anything those pages handle | anything those pages handle, which is why sealed fleets give them nothing to handle (below) | a sealed fleet's content opens only in the native apps and on machines |
| **The operator publishing different apps or host software** | anything | anything, in principle | nothing cryptographic. What bounds it is that an app build or a release is the same for everybody, public, reviewed by Apple and Google, versioned, and left behind in a release history. A coordinator change can be aimed at one fleet for one minute and leave no trace; a release cannot. This is the line the claim draws, and the privacy page says it in one sentence |

**The hard case is code the operator serves.** The phones are native apps,
which a coordinator cannot rewrite. Three things a sealed fleet uses today are
pages or scripts the operator serves at the moment they run:

- **`/me`**, the browser page for a member with no phone, is served by the
  coordinator. [`signed-intents.md`](./signed-intents.md#the-browser) already
  refused to let it hold a key for this reason. In a sealed fleet it shows
  metadata only and says why: "This fleet is sealed, and a page served by
  the coordinator cannot open what is sealed. Use the app, or the
  Fleetwright client on your computer."
- **The minter's signing page** is on a hostname the coordinator does not
  serve, but the minter is the operator's too. It protects a key from the
  coordinator; it cannot protect one from the operator. In a sealed fleet it
  lists no key into the roster and opens nothing sealed.
- **`/install`** is a script the coordinator serves, piped into `sudo sh`.
  A targeted one could install a sidecar that pins the operator's root. So
  the install line the app shows a sealed fleet carries the installer's
  SHA-256, baked into the app's release, and fetches the installer from the
  release on GitHub rather than from the coordinator (Round 6). The line is
  made on the phone, so the coordinator never chooses it.

**Sealed is a fact the clients pin, never a setting the coordinator sends.**
If a coordinator could say "this fleet is not sealed", every protection here
would be one message away from off. So:

- A phone treats **every fleet under `fltwrt.com` as sealed**, except the
  addresses of the legacy fleet, which the app carries as a fixed list. A
  phone that pinned a fleet's root keeps it through a sign-out.
- A machine treats its fleet as sealed when its install line named a root,
  and from then on sends no plaintext the sealed protocol does not allow,
  whatever the coordinator asks: no decide frames, no unsealed health, no
  prose listings, no unsealed replies.
- The coordinator learns the fleet is sealed from the directory row, which is
  set when the fleet is made and never changed.

**Sealed is not the same as signed.** A ciphertext proves who can read it,
not who wrote it. Every sealed record is also signed by its author, a
machine's host key or a device's signing key from the roster, over a binding
that names the fleet, the kind of record, its id and its version. So the
coordinator cannot write a sealed record of its own, and cannot move a
genuine one from one record to another.

## What gets sealed

Each item from the coordinator's data map, with its verdict:

- **sealed**: encrypted at its source to the keys of the people who may read
  it today, and opened only by them;
- **clear**: routing metadata the coordinator keeps, on the list above;
- **moved**: the work that needed plaintext moves to a phone or a machine;
- **off**: not offered to a sealed fleet.

### Starting a session

| Item | Verdict | What happens instead |
|---|---|---|
| Task words (`start.task`, up to 8,000 characters) | sealed, to the machine | the phone puts the words in the intent's sealed part, to the machine's agreement key; the signature covers a salted digest of them, and the machine checks the words against it |
| The words kept for a runner's held start (`runnerTickets`, `runnerStarts`) | sealed, to the starter | the runner does not exist yet, so its key is not known. The starter's phone seals the words to the runner's key once the runner reports one, checked against GitHub's job token for it ([Joining](#joining)); until a device of the starter does, the start waits and says so |
| The first 160 characters shown to an approver (`told`) | sealed, to the approval's audience | [Approvals](#approvals) |
| Session name | sealed, to the session's audience | the machine assigns an opaque id; the name travels sealed and is shown by the apps |
| Title (60) and brief (500) on health frames | sealed, to the session's audience | the machine seals them in the session's block of its health frame |
| `memberBrief`, `memberName`, `memberRole` | moved and sealed | the starting phone reads the member's instructions with the fleet key and puts them in the start's sealed part, so the machine reads them from what a person signed. This also closes [`signed-intents.md`](./signed-intents.md#what-the-coordinator-still-says-alone)'s "unsigned by design" row for these three |
| Repositories (task, archive) | sealed, to the machine | the coordinator keeps runner repositories and organizations in clear (above) |
| Profile and secret names on a start | sealed, to the machine | the approval digest covers them, salted |
| The protocol gate, `checkParams` | clear | it reads parameter shapes and ciphertext sizes, never contents |

### A session asking

| Item | Verdict | What happens instead |
|---|---|---|
| The live prompt (question and option labels) on every health frame | sealed, to the session's audience | in the session's block |
| `session.awaiting-input` text | sealed, to the session's audience | the event's text is a sealed record; its kind, the prompt id and the prompt's kind stay clear for routing and buttons |
| `answer` | clear | an ordinal and a prompt id, as today ([`security.md`](./security.md) SEC-PROTO-4) |
| Other event text: errors, ready, restarted, stuck, engine words | sealed | as above |
| The Remote Control link in `url` | sealed | it is a live way into a session |

### Approvals

| Item | Verdict | What happens instead |
|---|---|---|
| `reasons` | clear, and rewritten | the coordinator's own sentence about metadata it holds (spend, work type, which rule). A member's name in it becomes the member's id, and the apps show the name |
| `told` | sealed, to the asker, the member's managers and the admins | the starting phone writes it; the coordinator never sees it |
| `digest` | clear, and salted | `startDigest` becomes the SHA-256 of a random salt and the words, profile, secret and machine; the salt travels sealed to the machine and in `told`. A digest of a short task without a salt is a dictionary away from its words |
| `note` on an answer | sealed, to the asker and the admins | — |
| Whether an approval is needed | clear | decided on spend and work type, both clear |

### Tasks

| Item | Verdict | What happens instead |
|---|---|---|
| Title (120) and brief (2,400) | sealed, to the task's audience | [Who can read what](#who-can-read-what) |
| Handoff note | sealed, to the task's audience | — |
| Result (`RESULT.md`, 4,000) | sealed, to the task's audience | the machine seals it |
| Outcome word | clear | the machine reads the first line (`parseOutcome` moves to the box, which is where the file is read) and reports the word |
| Branch | clear prefix, sealed slug | [below](#what-the-coordinator-does-instead) |
| Repository, work type | repository sealed; work type clear | — |

### Events and Activity

The ring keeps its shape: kind, time, machine id, session id, actor. Each
entry's text and link become one sealed record. Sealed entries are larger, so
a sealed fleet's ring is held to its count (200) with a byte cap raised to
fit them. Coordinator-written entries about metadata (enrolments,
fingerprints, routing changes, refusals) stay clear, because the coordinator
wrote them from what it already holds; one that quotes a machine's own words
(`runner.start-failed` with the host's reply, `host.refused`'s reason) carries
those words sealed. The Live Activity is numbers only already
([`push.md`](./push.md#live-activities)), and stays as it is.

### Files, peek and what a machine answers

Peek, logs, the file list, `readfile`, `writefile`, copy and delete answer one
person who asked. In a sealed fleet the asking phone puts a one-request key in
the signed intent, and the machine seals its answer to that key: the
construction the engine sign-in answer already uses
(`ENGINE_SIGNIN_AAD`, `src/fleet/seal.js`). The coordinator cannot swap the
key, because the signature covers it. Writes go the other way, sealed to the
machine's agreement key.

The fan-out answers (`list`, `status`, profiles, secret names, connections)
become clear metadata plus sealed blocks the machine made for each session's
audience, and the phone renders the prose that the coordinator renders today.
Health per session keeps clear what routes (id, status, resumable, owner,
member, task id, tree, spend) and seals the rest: cwd, the Claude account's
address, title, prompt, engine log, turn, context, egress. The recycle bin's
titles are sealed the same way.

Session trees, where a parent peeks a child on another machine, become
machine-to-machine requests sealed to a one-request key of the parent's
machine, under a delegation the person who started the parent signed.

### Secrets and credentials in flight

| Item | Today | Sealed fleet |
|---|---|---|
| A pasted provider token in `link.secret` | **relayed in clear** | sealed, to the machine |
| A Claude sign-in code in `setuptoken` | relayed in clear | sealed, to the machine |
| The older OAuth path where the coordinator finishes a box's GitHub or Cloudflare sign-in and holds the tokens in flight (`#storeAuthorizedToken`, `core.js`) | clear in flight | off; the vault's route through the minter is the only one |
| GitHub App client secret on the config frame | to the operator's own boxes | unchanged; a tenant's machines are never the operator's boxes |
| Vault requests, Claude deposits, org proofs, runner mint replies, sign-in answers | sealed to the minter or to a one-request key | unchanged in transport; what the minter can read is [The vault](#the-vault) |

### Invitations, notifications, Workers AI, export, logs

These need plaintext today in a way a seal does not fix by itself.
[Features that need plaintext](#features-that-need-plaintext) gives each its
verdict.

### What the coordinator does instead

The nine places the coordinator reads content to decide something:

**Task words equality (`wordsFor`).** Today a start on a task is refused
unless `params.task === wordsFor(task)` (`core.js`), which stopped a session
being told to force-push production while the record showed a docs brief. In
a sealed fleet the task record is a sealed, signed record with a version, and
inside it a random salt and the words. The starting phone signs, in the
clear part of the intent, the task id, the task's version and
`SHA-256(salt || words)`; it seals the words and the salt to the machine. The
coordinator checks the version is the task's current one, which it knows
because edits go through it. The machine checks the words hash to what was
signed. The record's own digest lets any phone that reads it confirm the start
and the record agree. The person who signs binds the words; the coordinator
compares versions.

**Branch slug from the title (`branchFor`).** The coordinator records
`task/<id>` and matches the branch by that prefix. The machine makes the slug
from the title it opened and names the branch `task/<id>-<slug>` on GitHub,
which sees branch names anyway. The apps show the slug from the sealed title.

**`parseOutcome`.** Moves to the machine, which already reads `RESULT.md`. The
machine sends the outcome word in clear and the text sealed.

**Size checks.** The coordinator checks ciphertext against the limit plus the
seal's overhead and the padding bucket. The exact limits (8,000 characters of
task, a first message's cap with the member's instructions, 4 KiB of
instructions) are checked on the phone before it seals and again on the
machine after it opens, which already composes the first message itself
(`composeTaskMessage`, `src/fleet/protocol/tasks.js`). What is lost is the
coordinator saying "too long" before a machine is woken; the phone says it
instead.

**Credential scan.** It guards the routing model (`GATE_PATTERNS`), which is
off for sealed fleets. The phone runs the same patterns over a title and brief
before sealing and asks before it sends one that looks like a credential.

**The approver's `told` excerpt.** Written and sealed by the starting phone
to the approval's audience, beside the salted digest.

**Injecting `memberBrief`.** Moved to the starting phone, as above.

**Fan-out list and status rendering.** Moved to the phone (and the local
client, Round 4): the coordinator merges clear metadata and passes on the
sealed blocks.

**Profile summaries.** Sealed by the machine in its answer; secret names the
same.

## Keys

### One construction, already in three places

The primitives stay what every party already runs: **ECDH on P-256,
HKDF-SHA-256, AES-256-GCM**, in WebCrypto on Node and Workers, CryptoKit on
iOS, the JCA and the Keystore on Android. Two constructions exist, each in
three implementations:

- `push-crypto.js`, to a phone's push key, with both public keys in HKDF's
  `info` ([`push-encryption.md`](./push-encryption.md));
- `seal.js`, ephemeral sender key, salt of the two public keys, info
  `fleetwright-mint/v1`, and a purpose string as AES-GCM's additional data.
  It already seals vault requests on both phones and answers on machines.

**Recommended: the seal.js construction for everything sealed here**, with
new purpose strings, and no third construction. It is HPKE's base mode in
shape, it binds the recipient, it carries a purpose, and its three
implementations are already held together by parity fixtures. CryptoKit has
RFC 9180 HPKE on every iPhone this app runs on (iOS 26 is the deployment
target), but Android and WebCrypto do not, so adopting it would mean writing
HPKE twice by hand to gain one native implementation and RFC test vectors.
That trade is [open question 2](#open-questions).

A sealed record:

```
record   = { v, fleet, kind, id, version, author, ct, wraps[], sig }
ct       = AES-256-GCM(dek, padded content, aad = "fleetwright-sealed/v1" fleet kind id version)
wraps[i] = seal(audienceKey_i, dek, aad = "fleetwright-wrap/v1" fleet kind id version keyId_i)
sig      = ES256 by the author's key over canonical JSON of everything above but sig
```

A fresh 32-byte `dek` per record, wrapped once for each audience that may
read it. A session's health block keeps one `dek` while its audience is
unchanged and re-encrypts under a fresh nonce each frame, so a box reporting
every fifteen seconds does not re-wrap every time.

### The keys each party holds

| Key | Kind | Held by | New? |
|---|---|---|---|
| Device signing key | ECDSA P-256, Secure Enclave or Keystore (StrongBox where present) | one phone, one browser, one local client | exists ([`signed-intents.md`](./signed-intents.md#phase-2-as-built)) |
| Device agreement key | ECDH P-256 | one phone | **exists as the push key**, promoted: signed into the roster by the device's signing key, so the notification extension that already holds it opens sealed pushes too |
| Person key | ECDH P-256 | each of a person's devices, wrapped to each device's agreement key | new |
| Host key | ECDSA P-256 | one machine | exists |
| Machine agreement key | ECDH P-256, beside the host key, signed by it | one machine | new; machines have no long-lived agreement key today |
| Admin key | ECDH P-256, versioned | every admin's person key holds a wrap of it | new |
| Member key | ECDH P-256, versioned, one per agent member | wrapped to its custodians' and managers' person keys, and to the admin key | new |
| Fleet key | ECDH P-256, versioned | wrapped to every person key and to the admin key | new |
| Fleet root | the first admin's device signing key | the founder's phone | new role for an existing key |
| Recovery key | 256 bits written as words, from which a wrapping key and a signing key are derived; the signing key is in the roster as that admin's recovery device | an admin, on paper or in a password manager | new |

**Machines hold no shared private key.** A machine seals to public keys it
reads from the roster and opens only what is sealed to its own agreement key
or to a one-request key it made. Removing a machine therefore rotates
nothing.

### Who can read what

Today's visibility rules, read from the code, and the audience each becomes:

| What | Today's rule | Sealed to |
|---|---|---|
| A session's events, health block, output | `visibleEvents` and `ownedBy` (`core.js`): admins, and the person the actor names | the actor's person key, the admin key |
| A host-level event (no actor, no session) | everybody | the fleet key |
| A task | `maySee` (`org-tasks.js`): admins, its creator, and whoever acts for its assignee | the creator's person key, the assignee's member key (or person key), the admin key |
| An approval | the asker, `#managersOf` the member, admins | the asker's person key, the member key, the admin key |
| The org chart: names, roles, descriptions, instructions | "Anybody in the fleet reads the org chart, instructions included" ([`members.md`](./members.md)) | the fleet key |
| Machine and session labels, the fleet's name | everybody in the fleet | the fleet key (session names: the session's audience) |
| A person's vault | that person; boxes they approved | the person key, each approved machine's agreement key |
| An agent member's vault | its custodians and managers ([`vault.md`](./vault.md#a-members-vault)) | the member key, each approved machine's agreement key |

A member key exists because `maySee` and custody follow the org tree, not one
person. The admin key holds a wrap of every member key, so an admin can
rotate any of them.

### The roster: who vouches for whose key

Today a machine learns which device keys are real from the minter's signed
directory ([`signed-intents.md`](./signed-intents.md#the-trust-root-is-the-minter-not-the-enrolment-pin)),
and the minter lists keys for whoever the coordinator says is a member. Both
are the operator's. A sealed fleet needs a trust root the operator does not
run, because a box that seals to whatever key it is told is a box that seals
to the operator.

Three ways to get one:

| | How | For | Against |
|---|---|---|---|
| **Fingerprint comparison**, as box approval does | each pair of parties compares a key's fingerprint out of band | no authority at all | grows with the square of the fleet; box approval already shows how often a comparison is skipped ([`vault.md`](./vault.md#what-it-cannot-do-said-plainly), "A box you did not check") |
| **Admin-signed membership** | a roster of signed entries, each person's and machine's keys signed in by an admin (or by the person, for their own devices), chaining to a root the founder's phone made | one comparison per join, with an admin, not with everybody; matches "admin is the ceiling" ([`security.md`](./security.md) §1) | an admin's phone that is compromised can sign in a key; the join step is where a person has to pay attention |
| **Key transparency** | roster heads published to an append-only log that clients audit, with outside witnesses | catches the operator showing two parties different rosters | detects rather than prevents; needs a witness that is not the operator, which is a service this project does not have |

**Recommended: admin-signed membership, with a hash chain.** Each roster
entry names the hash of the one before it, so a roster is a chain with one
head. Every signed intent carries the signer's head, and a machine that sees
a head it cannot reach from its own asks for the entries between, and refuses
the intent if they do not verify. A coordinator that shows a phone and a
machine different rosters is caught the first time they speak, because the
phone's signature carries its head past the coordinator. That gives the part
of key transparency that matters here without a log service. An outside
witness can be added later without changing the entries. The coordinator
orders entries; one signed against a head that has since moved is refused,
and the phone that signed it signs it again on the new head.

The root is only the first link. Any admin the roster lists signs entries, so
the founder's phone can be lost without losing the fleet, as long as another
admin or the founder's recovery words remain.

**The minter leaves the trust path for sealed fleets.** A machine of a sealed
fleet checks signatures against the roster, not against the minter's list,
which is [`tenancy.md`](./tenancy.md#where-it-stops)'s first "what would make
it stronger" item, and makes its fourth (a minter key per tenant) unneeded
for them. The minter still checks GitHub identities for runner mints and
organization proofs, which are the operator's powers either way.

Roster entries:

| Entry | Signed by |
|---|---|
| root: the fleet id, the founder's device signing key | the founder's device |
| person: address, person agreement key, role | an admin |
| device: a person's device signing key and agreement key | an admin, or another of that person's devices |
| agreement key replaced on a device | that device's signing key |
| machine: id, host key, agreement key, whom it acts for | the person who admitted it; an admin for a machine that acts for the fleet; the listed machine that made it, for a pool's own machine |
| runner rule: a repository, a run, for one hour | the phone that provisioned the runner |
| custody: a member's custodians and managers | an admin, or a manager above that member |
| audience key version: admin, fleet or member key's new public half | an admin, or a holder of that member key |
| removal of any of the above | an admin |

The roster's entries are public keys, addresses and ids, all of which the
coordinator holds anyway, so the roster itself is clear. The coordinator
stores it, serves it and reads it to gate its own routes, so its idea of who
is an admin cannot drift from the machines'.

### Joining

**The founder.** The operator makes the fleet naming its first admin, as
today. The first admin's phone signs in, finds a sealed fleet with no root,
makes the root, the person key, the admin key and the fleet key, and shows
the recovery key to write down. It does not finish until four of its words
are typed back. A phone that finds a root it did not make, for a fleet whose
founder is this person, says so and stops: "This fleet already has keys that
were not made on this phone. If you did not set it up on another phone, do
not use it, and tell whoever made the fleet." The operator could make a root
of its own before the founder signs in, and then nothing the founder admits
would ever verify against it, because everybody else's root comes from the
founder's phone.

**A new member.** An admin invites them in the app. The invitation has a
secret the admin's phone made, and two ways to carry it:

- **A link the admin sends themselves**, from the share sheet, through any
  channel that is not ours (a message, a chat). It holds the fleet's address,
  the root's fingerprint and the secret, in the part of the link that is not
  sent to a server. Opened in the app, it proves the secret to the admin's
  phone by an HMAC over the new person's keys, and the admin's phone signs
  them in without asking anybody anything.
- **Six words, compared once.** Without the link, the new person signs in,
  and both phones show the same six words, worked out from the root, the new
  person's keys and the secret. They compare them by voice or in person, and
  the admin presses Confirm. The admin's phone says: "Confirm only if these
  are the words on their phone. If you are not sure, do not confirm; nothing
  they write can be read until you do."

The invitation email still goes, and says only that the person was invited and
by whom; the admin's note and the fleet's name travel in the link or appear
once they are confirmed ([Invitation email](#invitation-email)).

**A new phone, same person.** The new phone shows a code; one of the person's
phones scans it, signs the new device into the roster and wraps the person key
to it. Without another device, it is [Lost-phone recovery](#lost-phone-recovery).
The local client on a computer (Round 4) is a device in the same sense, and
is the second device most people will have.

**A new machine.** Pins and join tokens commit to no key today: whoever
presents the pin, or the token, with any key is admitted. That is fine when
the coordinator is trusted to say who joined, and not here. So the install
line the app shows a sealed fleet carries three things the coordinator never
sees: the root's fingerprint, which the machine pins; a 128-bit binding
secret; and the installer's SHA-256 (Round 6). The machine makes its keys,
spends the pin or token with the coordinator as today, and sends an HMAC of
its public keys under the binding secret. The phone that made the line, or
any admin's phone, since the line's secret is also kept sealed to the admin
key, checks the HMAC and signs the machine into the roster. Until then the
machine is connected and holds nothing: no session is placed on it and
nothing is sealed to it. The holder-machine join already works this way
(`src/fleet/coordinator/holder-joins.js`: a phone-made secret, an HMAC, a
coordinator that never had the secret), so this generalizes a shape that is
built.

**Machines nobody types a line on.** A machine a pool's own box made is
signed in by that box, which the roster already lists, after the checks
`XoPools#handLogin` makes today. A GitHub runner is vouched for by GitHub:
the provisioning phone signs a roster rule for "a runner whose job token
binds this repository, this run and its key, for one hour", and a party that
meets the runner checks GitHub's signature on its job token against GitHub's
own keys, as the minter does for mints. GitHub is a platform party, so this
adds no trust the fleet does not already place in it.

### Leaving and removal

An admin's phone removes a person by signing a removal into the roster, and
in the same act rotates every audience key the person held: the fleet key,
each member key they had custody of, and the admin key if they were an admin.
New versions are wrapped to everybody who still holds the old one; new records
use the new versions; old records keep their old wraps.

**What a removed person keeps, said plainly:** whatever they read while they
were in the fleet, and the ability to open any record sealed before the
rotation to a key they held, if they get its ciphertext. The coordinator stops
serving it to them, but the claim cannot rest on the coordinator, so the
honest sentence is that a removal is forward only. Rotation does not re-seal
history: re-sealing a fleet's record on every departure would cost an admin's
phone minutes of work and would not take back what was already read.

Removing a machine rotates nothing, because machines hold no shared key. Its
own agreement key stops receiving wraps from the next record.

### Lost-phone recovery

The trade-off is between three things, and no choice gets all of them:

| | Keeps history | Needs nothing kept by the person | Needs nobody else |
|---|---|---|---|
| A recovery key | yes | no: words to keep for years | yes |
| Another device | yes | no: a second device | yes |
| Start again | no | yes | yes |

The sealed record format adds a fourth, which works for most people: **an
admin re-wraps what the person may read.** Every record a member may read is
also sealed to the admin key ([Who can read what](#who-can-read-what)), so an
admin's phone can open each record's `dek` and add a wrap for the person's
new key, without re-encrypting the record. Ring, tasks and approvals are
bounded (200, 500 and 200 records), so it takes seconds.

**Recommended:**

- **Members recover through an admin.** They keep no words. Their new phone
  signs in, an admin confirms them as for a join, and the admin's phone
  re-wraps their history. Their vault does not come back: it was sealed to
  their person key alone, and admins cannot read vaults today and should not
  start. They sign in to their providers again.
- **Admins keep a recovery key**, and the founder cannot finish making the
  fleet without one. Two admins are recommended, and the app says so while a
  fleet has one: "This fleet has one admin. If their phone and recovery words
  are both lost, nobody can read this fleet again or admit anybody to it."
- **Anyone may link a second device** at any time, and the local client
  counts.

A fleet that loses every admin's phone and every recovery key loses its
content and its roster for good. Its machines keep running, and the operator
can name a recovery admin (`/ops/tenants/<slug>/recovery-admin`), who gets the
coordinator's admin bit and nothing else: no key, and no signature any
machine will take. The way out is a new fleet, with the machines enrolled
again. That is the cost of the operator holding nothing, and the apps say it
before it can happen, not after.

### Android 11

The Keystore has no agreement purpose before API 31, and the app runs from
API 30, which is why Android 11 phones get plaintext notifications today
([`push-encryption.md`](./push-encryption.md#android-12-and-later-and-what-data-only-costs-there)).
Options:

- **A software agreement key**, made with the JCA, its private half kept
  encrypted under a non-exportable Keystore AES key (AES-GCM in the Keystore
  works on API 30). The agreement happens in the app's memory.
- **Refuse**: an Android 11 phone cannot join a sealed fleet.

**Recommended: the software key**, listed in the roster as software so admins
see it. It is what every iPhone's push key already is: a software
`P256.KeyAgreement` key in the Keychain, not the Secure Enclave
([`push-encryption.md`](./push-encryption.md)). And the person key is
software on every phone by construction, because it is shared between a
person's devices. Refusing would buy little over that and lock some people
out.

### The vault

Today the minter can read every vault: items are sealed at rest to its own
deposit key (`vaultAtRestAad`, `src/fleet/seal.js`), because it renews refresh
tokens in one place, under a lock, so two boxes never race
([`vault.md`](./vault.md)). [`vault.md`](./vault.md#what-it-cannot-do-said-plainly)
says the minter's bound is the Cloudflare account.

In a sealed fleet:

- **Named secrets, SSH keys, hypervisor records, API keys and Claude
  sign-ins** are sealed on the phone to the person key (or the member key)
  and to each approved machine's agreement key, signed by the phone, and
  stored by the minter as records it cannot open. A machine verifies the
  person's signature from the roster instead of the minter's, and the minter
  becomes storage and a lock.
- **Renewing a Claude sign-in** needs no secret: it is Claude Code's public
  client at `platform.claude.com`. One approved machine takes a lease from
  the minter (who renews now, and the item's version), renews, seals the new
  sign-in to every recipient from the roster, and writes it back. The minter
  keeps the one-renewer-at-a-time property without reading the token.
- **GitHub and Cloudflare sign-ins stay with the minter, readable by it.**
  Renewing either needs the OAuth client's secret with the refresh token in
  one request (`src/fleet/minter/github.js`), and the client secret is the
  operator's. Moving renewal to a machine would put the secret on every
  tenant's machine; keeping it would leave the refresh token with the
  operator; no arrangement of seals has neither. And for GitHub it would buy
  little while the operator holds the App's private key, which reaches every
  repository the App is installed on. A fleet could bring its own GitHub App
  and Cloudflare client, whose secrets live on its own machines
  ([open question 7](#open-questions)); this design does not, and the claim
  names both as outside it.

## Features that need plaintext

| Feature | Verdict for sealed fleets |
|---|---|
| Push composition | moved: the phone composes |
| Workers AI decide and routing | off, legacy fleet only |
| MCP inside the coordinator | moved: a local client on the person's computer |
| Invitation email | redesigned: metadata only |
| Operator Look and Look and fix | unchanged, and now shows only what the coordinator holds |
| Live Activities | unchanged: numbers only already |
| Export | moved: the admin's phone opens it |
| Workers Logs and Sentry | fixed for every fleet in Round 0 |
| Browse | sealed end to end |
| `/me` and the signing page | metadata only |

### Push composition

Two ways to do it: the machine composes each notification and seals it to
each device's push key, or the coordinator passes on the sealed record and the
phone composes. **Recommended: the phone composes.** The machine already
seals the event to its audience; the coordinator decides which devices are
pushed from clear metadata (the actor, the member, the managers, the admins),
as it does today, and puts the sealed record in the push, inside
the existing push-key envelope so Apple and Google do not see the wrap ids.
The iOS notification service extension, which already holds the push key,
unwraps the person key's or admin key's copy and writes "`<session name>` on
`<machine label>`" and the question from what it opened. Machines then need
no device keys at all, and a phone added tomorrow can open a notification
sealed today.

Notifications the coordinator writes about its own metadata (a deletion
scheduled, operator access on, the fleet moving, a budget reached) stay its
own words, with member names replaced by ids the app resolves. A phone with no
agreement key gets the fallback sentence, "Something needs you. Open to see.",
because the coordinator has no plaintext to send it. Both services cap a
payload at 4 KB. An event's text is at most 500 characters; padded to 1 KiB,
with three wraps and a signature, inside the push-key envelope and base64
twice, it comes to about 3 KB. A record that does not fit (text whose UTF-8
pads to the next bucket) is sent as its id, and the extension fetches it with
the phone's credential before it draws the notification.

### Workers AI decide and routing

Both read plaintext by nature: decide reads a session's masked screen, routing
reads a task's title and brief and the members' descriptions. A fleet made on
the operator's page already runs without them ([`tenancy.md`](./tenancy.md#making-suspending-and-deleting-a-fleet)).
**They stay legacy-fleet-only.** A machine pinned to a sealed fleet sends no
decide frame whatever the coordinator asks, so turning
`FLEETWRIGHT_DECIDE` on for the deployment cannot reach one. Moving decide to
the machine, using the session's own model, is possible later and is its own
design: it changes what the credential gate protects and who pays.

### MCP inside the coordinator

MCP clients get tool results the coordinator writes, and a standard MCP client
cannot open a seal. **Recommended: a local client.** `fleetwright mcp` runs
on the person's computer, started by the MCP client over stdio; the same
program answers in a terminal, and this page calls it the local client. It is
a device in the roster, with its own signing and agreement keys, linked from a
phone like a second phone. It signs its own intents, so it needs no delegation, opens
what its person may read, and renders the same prose the coordinator renders
now. The coordinator's `/mcp` for a sealed fleet answers with a sentence
saying where the local one is, and serves no tools. The model the MCP client
talks to then sees what it is given, which is the person's choice of provider,
not the operator's.

### Invitation email

Today it carries the fleet's name, the inviter's address, the invitee's
address, the admin's note and the app links (`invite-email.js`). In a sealed
fleet it carries the address (`<slug>.fltwrt.com`), the inviter's address and
the app links. The note and the fleet's name travel in the invitation link the
admin shares, or appear in the app once the person is confirmed. The email
says: "<inviter> invited you to the fleet at <address>. They will send you a
link to join, or compare six words with you in the app."

### Operator Look and fix

Nothing to add: Look shows what the coordinator holds, which is now only
metadata, and the existing filters in `operator.js` stay as a second line.
Look and fix's verbs reach a sealed fleet's machines only where a person
signed, since those machines refuse anything unsigned. A recovery admin is
metadata only ([Lost-phone recovery](#lost-phone-recovery)).

### Live Activities

`{ step, of, phase, state }` and a few numbers, the words in the app, the
address and machine name set on the phone ([`push.md`](./push.md#live-activities)).
Nothing to seal.

### Export

`GET /api/tenant/export` withholds credentials and hashes and nothing else
(`tenant-export.js`). For a sealed fleet the coordinator's export is the
roster, the clear metadata and the sealed records, and **the admin's phone
opens it**: You › Export a copy downloads it, opens every record the admin key
reaches, and writes the file on the phone. A copy that keeps the sealed
records as well can be restored into a new sealed fleet with the same keys.

### Workers Logs and Sentry

Two leaks, both fixed in Round 0 for every fleet, legacy included:

- **Workers Logs** get the first 80 characters of every machine frame
  (`console.log` in `webSocketMessage`, `worker/src/fleet-do.js`), which for a
  health frame is session titles and prompts, and lines naming a session.
  The line becomes the frame's type and length.
- **Sentry** scrubs URLs, headers, cookies, bodies, the user and span
  attributes (`worker/src/sentry.js`), and does not scrub a breadcrumb's
  message. Console lines are breadcrumbs if the SDK's console integration is
  on, which the research did not confirm against a live event. Round 0 drops
  console breadcrumbs in `beforeBreadcrumb` whatever the default is, and
  keeps exception messages to sentences the code wrote.

### Browse

A page through a machine is TLS from the phone today, relayed unread, but the
destination's name and port are visible, and a plain `http` page is clear
([`browse.md`](./browse.md)). In a sealed fleet the phone puts a one-request
key in a signed `browse` intent, the machine answers with an ephemeral key
signed by its host key, and the frames are sealed under the key the two agree.
The coordinator sees sizes and timing. This also closes
[`signed-intents.md`](./signed-intents.md#what-the-coordinator-still-says-alone)'s
"a phone-signed delegation for the socket would close it (not built)" for
sealed fleets.

## Migration

**The legacy fleet stays as it is.** Its history has been plaintext to the
operator from the start, and sealing it now would not take that back. Every
feature this page turns off for sealed fleets keeps working there: decide,
routing, the remote MCP server, `/me`, plaintext pushes to keyless phones. If
the owner wants `bbb`'s work sealed, the honest route is a new sealed fleet
and its machines enrolled again ([open question 11](#open-questions)).

**Sealed fleets start sealed.** Because no second fleet exists, there is no
hosted fleet to convert and no mixed state to support. The directory row
gains `sealed: true` when a fleet is made, and never changes.

**Protocol versions.** Sealing needs one new protocol version, called Z
here: the next one free when Round 1 starts. In a sealed fleet:

| Who | What it sees |
|---|---|
| A machine below Z | enrolment refused: "This fleet seals what it holds, and this machine's Fleetwright is too old to. Update it to version Z or later, then enrol again." A machine connected before is not possible, because the fleet is sealed from its first day |
| An app from before sealing | refused at sign-in with a sentence it already shows for any refusal: "This fleet needs a newer Fleetwright. Update the app from the App Store (or Google Play), then sign in again." Nothing sealed is ever sent to it |
| An app new enough, on the legacy fleet | nothing changes |
| A local client below Z, or a remote MCP client | the same refusal as the app |

`PROTOCOL_MIN` does not move. Only sealed fleets require Z, so no legacy
machine or phone is stranded.

## Rounds

One pull request per layer per round, opened together
([`CONTRIBUTING.md`](../CONTRIBUTING.md)), and each round whole across the
layers it touches ([`CLAUDE.md`](../CLAUDE.md), "A feature ships whole"). No
round claims "sealed" on any screen; Round 6 switches the claim on.

### Round 0: the logs carry no content

**Layers:** coordinator, docs.

The Workers Logs frame line becomes type and length; log lines that name a
session name it by id; Sentry drops console breadcrumbs; exception messages
are code-written sentences. For every fleet.

**Tests:** a health frame carrying a known title and prompt produces no log
line containing either, in Node and in workerd (`worker/test/live.test.js`); a
breadcrumb with a message survives `beforeBreadcrumb` only if it is not a
console crumb; an exception carrying a session's words reaches Sentry's
`beforeSend` without them. **On a device:** nothing.

### Round 1: membership the operator cannot change

**Layers:** coordinator, host, iOS, Android, docs.

The roster (entries, hash chain, the coordinator's store and routes), sealed
fleets on the operator's page, the founder's ceremony with the recovery key,
joining by link or six words, linking a second device, the push key promoted
to the device agreement key, machine agreement keys, the install line with
the root and the binding secret, machines checking signatures against the
roster, and the coordinator gating its routes from the roster. Content is not
sealed yet, and nothing says it is. What a person gets: in a sealed fleet, no
key the operator makes is ever taken by a machine.

**Tests:**

- The roster's verification as one fixture for all three implementations
  (`test/fixtures/parity/`), with the changes that must break it: an entry
  signed by a non-admin, a broken chain, a removed key used after its removal,
  a second root.
- A coordinator that adds a device to the roster unsigned, or serves a
  machine an older head than a phone signed with: the machine refuses, in
  `test/` and in workerd.
- A pin spent with a key other than the one the binding HMAC covers is never
  signed in; a machine not yet signed in has nothing placed on it.
- The six words: the same on both phones from the parity fixture, and
  different when either key changes.

**On a device:** the founder's ceremony on an iPhone and an Android phone;
two phones joining by link and by words; linking a second phone by scanning;
the Secure Enclave and StrongBox signing keys signing roster entries; the
promoted push key still opening notifications after the change; an Android 11
phone with the software key.

### Round 2: what a machine is told and what it answers, sealed

**Layers:** coordinator, host, iOS, Android, docs.

Signed intents carry a reply key and a sealed part. Task words, `memberBrief`,
profile and secret names, `link.secret`, `setuptoken`'s code and repositories
go to the machine sealed. Peek, logs, files, `readfile`, `writefile`, copy and
delete answer sealed. The salted digests for task words and approvals, the
version check in place of `wordsFor`, size checks on ciphertext. Machines of a
sealed fleet refuse anything unsigned that carries content, and send no decide
frames.

**Tests:** a start whose sealed words do not hash to the signed digest is
refused on the machine; a start for an older task version is refused by the
coordinator; a reply key changed in flight breaks the signature; every reply
in a sealed fleet's recorded traffic is ciphertext (the end-to-end test
records every frame the coordinator relays and searches it for the words it
sent); the coordinator asking a sealed machine for a decide frame gets
nothing.

**On a device:** start a session with a task from each phone on a real
machine and peek it; read and write a file; a Claude sign-in made on a
machine.

### Round 3: the fleet's record, sealed

**Layers:** coordinator, host, iOS, Android, docs.

Sealed records with audience wraps: events, health blocks, tasks, results,
notes, approvals' `told` and notes, the org chart, machine and session labels,
the fleet's name; opaque session ids; the outcome word from the machine; the
branch slug on the machine; padding; audience-key rotation on removal; admin
re-wrap for a member's lost phone; pushes composed on the phone.

**Tests:** the audience of each kind of record against the table in
[Who can read what](#who-can-read-what), as a test that reads
`visibleEvents`, `maySee` and `#managersOf` and fails if a rule changes
without the audience changing with it; a removed person's phone cannot open a
record written after the removal; a re-wrapped record opens on the new key
and its content is byte for byte the same; a sealed push stays under 4 KB at
the largest event; nothing the coordinator stores for a sealed fleet contains
a planted string (the end-to-end test writes one into every field a person or
session can set and searches the Durable Object's storage for it).

**On a device:** notifications opened on the lock screen on both phones,
including a question answered from the notification; an iPhone with the app
force-quit; Android with the phone in Doze; a member's phone wiped and
recovered through an admin; an admin's recovery key on a fresh install.

### Round 4: the edges

**Layers:** coordinator, host, iOS, Android, the local client, docs.

The local client (`fleetwright mcp`); export opened on the phone; the sealed browse tunnel;
the invitation email reduced to metadata; held runner starts sealed to the
runner once its job token checks; session-tree requests machine to machine.

**Tests:** the local client against `scripts/check-mcp-client.mjs`'s
client; a browse session whose relayed frames contain neither the destination
nor the page; an export opened on the phone matching what the app shows; a
runner start waiting while no device of the starter is online, and starting
once one is.

**On a device:** export on both phones; a page through a machine on both;
the local client in Claude Desktop on a Mac.

### Round 5: the vault the minter cannot read

**Layers:** minter (with the coordinator), host, iOS, Android, docs.

Items sealed to person and member keys and approved machines; machines
checking the person's signature; Claude renewal by lease on a machine;
GitHub and Cloudflare named as staying with the minter, in the app beside
each.

**Tests:** two machines asking for a renewal at once renew once
(`test/vault.test.js`'s existing case, with the minter holding only
ciphertext); a minter that answers with an item of its own making is refused
by the machine; nothing in the minter's rows for a sealed fleet opens with
the deposit key, except GitHub and Cloudflare.

**On a device:** keep a secret and an SSH key from each phone, approve a
machine, and use them in a session; a Claude sign-in renewed by a machine.

### Round 6: the code the operator serves, and the claim

**Layers:** coordinator, host (installer), iOS, Android, docs, the privacy
page.

The install line with the installer's SHA-256 and a fetch from the GitHub
release; `/me` and the signing page metadata-only for sealed fleets; the
privacy page and the store descriptions; the apps saying, under You, what
is sealed and the one paragraph of what is not, each line backed by a check
the app made (a roster that verified, keys present), never a constant. Then,
and only then, the operator's page makes a sealed fleet for somebody else.

**Tests:** an installer whose hash differs from the line's is refused before
it runs; `/me` for a sealed fleet never receives a sealed record; the claim's
paragraph is word for word the same on the privacy page, in this document and
in both apps, as `test/tenancy-docs.test.js` holds the operator's.

**On a device:** the whole path once, on both phones and a fresh machine:
make a fleet, join, add a machine, run a task, answer a notification, export.

## Open questions

Each needs the owner's decision. The recommendation is first.

1. **Session and machine names: sealed, with opaque ids routed?**
   Recommended: yes, for sealed fleets. The other option is keeping them
   clear, which is simpler and leaks what the work is in every log line and
   push collapse id.
2. **The construction: seal.js's, or RFC 9180 HPKE?** Recommended: seal.js's,
   which runs in production in all three implementations. HPKE gains
   CryptoKit's native implementation on iOS and the RFC's test vectors, and
   costs a hand-written HPKE in JavaScript and in Kotlin.
3. **Who vouches: admin-signed roster, the minter's directory, or key
   transparency?** Recommended: the admin-signed roster with a hash chain.
   The minter is the operator's; a transparency log needs a witness this
   project does not have.
4. **Joining: a shared link, six words, or both?** Recommended: both, the link
   first. Words alone are a call nobody wants to make; a link alone fails a
   person who joins without one.
5. **Lost phones.** Recommended: members recover through an admin's re-wrap
   and keep no words; admins keep a recovery key, required for the founder.
   The options are a recovery key for everyone (history kept, more people
   locked out by lost words) or none (any admin's lost phone can lose the
   fleet).
6. **Android 11: a software key, or refuse?** Recommended: the software key,
   shown as software in the roster.
7. **GitHub, Cloudflare and the App key.** Recommended: say plainly that they
   stay readable by the operator. The option is a fleet's own GitHub App and
   Cloudflare client, kept on its own machines, which is a feature of its
   own.
8. **The browser.** Recommended: no sealed content in a browser, because every
   page is served by the operator. The local client is the route for a member
   with no phone.
9. **MCP.** Recommended: the local client, and no tools on `/mcp` for a
   sealed fleet. The options are a remote server serving metadata tools only,
   or no MCP for sealed fleets.
10. **Decide and routing.** Recommended: legacy fleet only. Moving decide to
    the machine is a later design.
11. **The legacy fleet.** Recommended: it stays as it is, and `bbb` moves to
    sealing, if ever, as a new sealed fleet with its machines enrolled again.
12. **Padding.** Recommended: yes, the buckets above. The cost is storage and
    push size; the gain is that a record's size says much less about its words.
13. **Every hosted fleet sealed?** Recommended: yes. A hosted fleet that is
    not sealed is the thing the owner said he did not want, and offering both
    makes the claim depend on which one a person happened to get.

## Checked against the code

The design rests on two research reports, the data map and the key survey.
Each claim used here was checked at `origin/main` (`efb6abcd`). Where the code
said otherwise:

- **The GitHub App's private key.** [`security.md`](./security.md) §3's row
  says it is "nowhere in this system (ASPIRATIONAL)". The minter reads it as
  `FLEETWRIGHT_GITHUB_APP_KEY` (`worker/src/minter.js`, the runner mint), and
  a box may hold it too (`src/fleet/host/minter-config.js`). The key survey
  had this right; the security document's row is stale and should be fixed in
  its own change.
- **Who sees a session's events.** The data map gives the audience of a
  session's events as owner and admins. In the code, `visibleEvents` and
  `ownedBy` match the actor's exact address or an admin; whoever acts for a
  member does not see that member's session events, while `maySee` does let
  them see its tasks. The audiences above follow the code.
- **The first-message size check.** The data map lists it as the
  coordinator reading the words with the member's instructions. That check is
  an early answer: the machine composes the first message itself
  (`composeTaskMessage`) and refuses one too long, so sealing loses only the
  early answer.
- **CryptoKit's HPKE.** The key survey dates it to iOS 26. It has been in
  CryptoKit since iOS 17; iOS 26 matters here only as the app's deployment
  target, which means every phone the app runs on has it.
- **Removing a device key.** The key survey is right that no app sends
  `devicekey` with `remove: true` (`PhoneVault.swift`, `PhoneVault.kt`);
  [`signed-intents.md`](./signed-intents.md#the-trust-root-is-the-minter-not-the-enrolment-pin)
  says a key is removed that way or when the device is forgotten in the app,
  which no app code does. A sealed fleet's roster removal replaces this for
  sealed fleets; the legacy gap stays as written.
- **Sentry's console breadcrumbs.** Neither report confirmed against a live
  event that console lines arrive as breadcrumbs. This page does not claim
  they do; Round 0 drops them either way.
