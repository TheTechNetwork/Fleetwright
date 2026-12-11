# Contract changelog

The version is `info.version` in [`v2.json`](v2.json) and [`v1.json`](v1.json),
and `scripts/check-contract.mjs` fails when either has no entry here.

- **Patch**: words only; no request or reply changes shape.
- **Minor**: a reply gains a field, or the relay starts accepting something it
  refused. Senders ignore reply fields they do not know.
- **Breaking**: anything a sender that works today would be refused for, or a
  reply field it relies on changing. That is `/v2/`, served beside `/v1/` until
  no sender uses v1, and never a change to this file.

While the relay lives in Fleetwright (`push-relay/`), Fleetwright's tests read
this file directly.

## 2.0.0

2026-12-10. Who may be a sender, under `/v2/`, served beside `/v1/` until each
app's `v1Until`. v1's contract is unchanged.

- A sender is an owner-invited public key. `POST /v2/senders`
  `{ app, invite, key, domain? }` → `202 { ok, challenge, expiresAt }`, then
  `POST /v2/senders/verify` `{ challenge, ts, proof }` → `201 { ok, sender }`.
  An app whose `senders` is `invite+domain` (Fleetwright's) also has the host
  the invite names show the key at
  `https://<domain>/.well-known/push-apn-relay/<challenge>`.
- Every request after that is signed:
  `Authorization: Signed <sender>.<ts>.<nonce>.<signature>` over the method,
  the path, the relay's host, the time, a nonce and the body's SHA-256. There
  is no secret. A v2 path takes no query string.
- `POST /v2/push` takes v1's body and gives v1's replies. `DELETE
  /v2/senders/self` is signed. `GET /v2/status` is public counts.
- New error codes: `invites_not_configured` (503), `invite_invalid`,
  `invite_expired`, `invite_wrong_app`, `invite_wrong_key`,
  `invite_wrong_domain` (403), `invite_used` (409), `challenge_unknown` (404),
  `proof_invalid`, `stale`, `replayed`, `revoked` (401),
  `domain_check_failed` (422, with `error.reason`), and `version_retired`
  (410), which v1's paths answer from an app's `v1Until`.
- `429 limited` can name a fifth cap, `replay`: more signed requests in five
  minutes than the relay keeps nonces for (1,024).
- `401 unknown_sender`: a signed request naming a sender the relay has no
  row for (forgotten, or never registered). Every other refusal of a
  signature stays `unauthorised`, so a sender forgets its id only on this.
- Registering is capped per invite when it begins (3 an hour), and across
  everybody when it finishes (100 senders an hour), so a public invite
  replayed cannot close registering for anybody else.
  `POST /v2/senders/verify` can answer `429 limited` and `403
  invite_expired`, and answers the same `201` again for a challenge it has
  already finished, until that challenge would have expired.
- `GET /v2/status` is served from the cache for up to 60 seconds.
- The binding entrypoint `Sender.push(body)` is unchanged and still needs no
  signature: it is not versioned by path.

## 1.0.0

2026-12-10. The first contract.

- `POST /v1/senders` `{ app }` → `201 { ok, sender, secret }`.
- `DELETE /v1/senders/self` → `200 { ok }`.
- `POST /v1/push` `{ app, scope?, items }` → `200 { ok, sent, dead }`, or
  `429 { ok: false, limited, limit, resetAt, error }` with `retry-after`.
- The binding entrypoint `Sender.push(body)`, the same body and the same reply
  objects.
- Every refusal is `{ ok: false, error: { code, text } }`, including `500
  failed` when the relay's state cannot be reached.
