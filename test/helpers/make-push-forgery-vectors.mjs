// Makes test/fixtures/parity/push-forgery.json, and prints it.
//
//   node test/helpers/make-push-forgery-vectors.mjs > test/fixtures/parity/push-forgery.json
//
// FOUR PRESSES OF AN ANSWER BUTTON, and what each phone must make of them
// (docs/security.md, G15). A phone answers only what opened under its own key
// and was shown in the words the envelope holds; everything a press acts on
// comes from inside the envelope. The coordinator is the only holder of a
// phone's public push key (docs/relay-terms.md), so that is the one thing a
// relay cannot fake.
//
// The envelope is sealed by envelopeFor in src/fleet/push.js, to the key in
// push-envelope.json, whose private half is written there. A seal takes a
// fresh ephemeral key each time, so no two runs print the same bytes; what a
// test can hold, and test/push-forgery-parity.test.js does, is that the
// envelope opens to what envelopeFor seals today, and that everything else in
// the file is what makeForgery() builds around it. NotificationAnswersTests.swift
// and NotificationAnswersTest.kt hold the phones to the verdicts.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { envelopeFor } from '../../src/fleet/push.js';

const RECIPIENT = JSON.parse(readFileSync(new URL('../fixtures/parity/push-envelope.json', import.meta.url), 'utf8')).recipient;

/** When the coordinator sealed it, and a moment a minute later, inside the hour. */
export const SENT_AT = 1_700_000_000_000;
export const NOW = SENT_AT + 60_000;

/** The userInfo key the iOS extension keeps the opened envelope under. */
export const KEPT_AS = 'sealed';

/** A session asking, as core.js #notify sends it. */
export const MESSAGE = Object.freeze({
  title: 'cc-brave-otter on deb132',
  body: 'Do you want to run npm install?',
  category: 'fleet.prompt.permission',
  data: Object.freeze({
    event: 'session.awaiting-input',
    name: 'cc-brave-otter',
    hostId: 'deb132',
    url: '',
    promptId: '3f9a2c71',
    promptKind: 'permission',
    answers: 'a:1,b:3',
  }),
});

/**
 * The whole fixture, around one envelope.
 *
 * @param {string} envelope  envelopeFor's `e` for MESSAGE, sealed at SENT_AT
 */
export function forgeryFixture(envelope) {
  const category = MESSAGE.category;
  const sealedWords = { title: MESSAGE.title, body: MESSAGE.body, category };
  const answer = { verdict: 'answer', name: 'cc-brave-otter', option: 1, promptId: '3f9a2c71', hostId: 'deb132' };
  const unverified = { verdict: 'unverified' };
  // What a keyless phone used to be sent in the clear, and so what a relay
  // could read on the way to one: a live prompt id and its digits.
  const learned = { name: 'cc-brave-otter', hostId: 'deb132', promptId: '3f9a2c71', answers: 'a:1,b:3', sentAt: String(SENT_AT) };
  // Clear fields beside a genuine envelope that name another question.
  const swapped = { name: 'cc-quiet-heron', hostId: 'other-box', promptId: '00000000', answers: 'a:3,b:1', sentAt: String(NOW) };
  return {
    why:
      'Four presses of the first answer button (fleet.answer.a), and what each phone makes of them (docs/security.md, G15). `envelope` is what envelopeFor in src/fleet/push.js sealed for `message` at `sentAt` to the key in push-envelope.json, and `plaintext` is what it opens to; `now` is a minute later. For each case, `shown` is what iOS drew, `userInfo` what iOS hands the app on the press (the extension keeps the opened envelope under `keptAs`), `data` what an Android phone receives, and `keyOnRecord` whether the phone has a push key: on iOS whether a registration ever sent one, on Android whether its key can open anything. A phone answers only what opened under its own key and was shown in the envelope’s own words, and every field the answer acts on comes from inside it. test/push-forgery-parity.test.js holds this file to envelopeFor; NotificationAnswersTests.swift and NotificationAnswersTest.kt hold the phones to the verdicts. Made by test/helpers/make-push-forgery-vectors.mjs.',
    recipient: 'push-envelope.json',
    keptAs: KEPT_AS,
    action: 'fleet.answer.a',
    sentAt: SENT_AT,
    now: NOW,
    message: MESSAGE,
    envelope,
    plaintext: {
      title: MESSAGE.title,
      body: MESSAGE.body,
      data: { ...MESSAGE.data, sentAt: String(SENT_AT), category },
    },
    cases: [
      {
        name: 'forged',
        why: 'A push nobody sealed, sent without mutable-content so no extension runs, naming the clear answer category and a prompt id and digits read from a keyless phone. Even in the right words it answers nothing.',
        keyOnRecord: true,
        shown: sealedWords,
        userInfo: learned,
        data: { ...learned, category, title: MESSAGE.title, body: MESSAGE.body },
        ios: unverified,
        android: unverified,
      },
      {
        name: 'replayed',
        why: 'A genuine envelope, captured and sent again under other words. iOS drew the forger’s words, so it answers nothing. Android opens it and draws the sealed words, so what it shows is what the envelope says, and pressing answers the sealed question (the host still checks the prompt id against the live pane).',
        keyOnRecord: true,
        shown: { title: 'deb132', body: 'An update is ready. Allow this once to install it.', category },
        userInfo: { [KEPT_AS]: envelope },
        data: { e: envelope, category, title: 'deb132', body: 'An update is ready. Allow this once to install it.' },
        ios: unverified,
        android: { ...answer, drawn: { title: MESSAGE.title, body: MESSAGE.body } },
      },
      {
        name: 'genuine',
        why: 'The genuine notification, opened, with clear fields beside it that name another session, box, prompt id and digits. It answers with the sealed ones.',
        keyOnRecord: true,
        shown: sealedWords,
        userInfo: { ...swapped, [KEPT_AS]: envelope },
        data: { ...swapped, e: envelope, category },
        ios: answer,
        android: answer,
      },
      {
        name: 'no key',
        why: 'The genuine notification on a phone with no key on record. Nothing it could act on was sealed to it, so its buttons answer nothing.',
        keyOnRecord: false,
        shown: sealedWords,
        userInfo: { ...swapped, [KEPT_AS]: envelope },
        data: { ...swapped, e: envelope, category },
        ios: unverified,
        android: unverified,
      },
    ],
  };
}

/** A fresh seal of MESSAGE to the fixture's key, as the coordinator makes it. */
export async function sealMessage() {
  const wire = await envelopeFor({ pushKey: RECIPIENT.pushKey }, MESSAGE, { now: () => SENT_AT });
  return wire.data.e;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(`${JSON.stringify(forgeryFixture(await sealMessage()), null, 2)}\n`);
}
