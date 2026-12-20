// THE WORDS OF A MESSAGE SENT TO A RUNNING SESSION, once, for both phones
// (`send`, protocol 34; docs/task-at-start.md). Each phone keeps them in one
// table (`SendWords` in SendWords.swift and SendWords.kt); the two in-apps
// tests read that table's string literals and hold each phone to this list,
// so the two say the same thing without either test reading the other phone.
//
// An interpolation is `{}`: Swift's `\(x)` and Kotlin's `$x` or `${x}` are
// the same hole (test/helpers/lasting-words.js has the readers).
//
// WHAT IS NOT HERE: whether a message was typed, waits or was refused. That
// is the machine's own sentence, shown as it came (src/core/messages.js),
// and the row words for each refusal's code are `ReasonWords`, held on both
// phones by test/reasons-in-apps.test.js.

export const SEND_WORDS = Object.freeze([
  'Message',
  'Tell it what to do next',
  'Send',
  'Sending…',
  'Interrupt it first',
  'It’s working. Your message waits until it’s back at its prompt.',
  'It’s working. This stops what it’s doing, then sends your message.',
  'That’s more than 8,000 bytes, the most one message can be.',
  'Nothing was sent. Your message is still here.',
  'Send messages to my sessions',
  'Lets the MCP client type a message into a running session that is yours, as its next instructions. It can’t send one to anybody else’s session.',
  'Sending messages to your sessions',
  '1 message waiting to be typed',
  '{} messages waiting to be typed',
]);

/** The refusal codes a send can come back with, each of which has a row word on both phones. */
export const SEND_REFUSALS = Object.freeze(['not_yours', 'not_signed_in', 'queue_full', 'not_running', 'not_a_message', 'owner_unchecked', 'one_line', 'not_sent', 'host_outdated', 'signature_required', 'bad_params']);

/** The three things that happen to a message, as the Activity screen labels them. */
export const SEND_EVENTS = Object.freeze(['session.message-queued', 'session.message-delivered', 'session.message-dropped']);
