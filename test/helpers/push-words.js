// The words both phones say about a notification they could not check as
// their fleet's (docs/security.md, G15).
//
// ONE LIST FOR THE PHONES' LAYERS. Each phone's layer holds its own phone to
// it in test/push-in-apps.test.js, so the two say the same sentence without
// either layer having to change the other phone.
//
// A press on an answer button answers only what opened under the phone's own
// key, in the words the envelope holds. When it cannot, nothing is sent, and
// this is the notice that says so and what to do instead.

export const PUSH_WORDS = Object.freeze({
  unverified: "This notification could not be checked as your fleet's, so nothing was answered. Open the app to answer.",
});
