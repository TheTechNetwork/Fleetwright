# Contract changelog

The version is `info.version` in [`v1.json`](v1.json), and
`scripts/check-contract.mjs` fails when it has no entry here.

- **Patch**: words only; no request or reply changes shape.
- **Minor**: a reply gains a field, or the relay starts accepting something it
  refused. Senders ignore reply fields they do not know.
- **Breaking**: anything a sender that works today would be refused for, or a
  reply field it relies on changing. That is `/v2/`, served beside `/v1/` until
  no sender uses v1, and never a change to this file.

While the relay lives in Fleetwright (`push-relay/`), Fleetwright's tests read
this file directly.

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
