package network.thetech.fleetwright

/**
 * The words of a message sent to a running session, once, for Android
 * (`send`, protocol 34; docs/task-at-start.md, "A message for a session that
 * is already running").
 *
 * THE SAME TABLE AS THE IPHONE'S (`SendWords` in SendWords.swift): the two
 * in-apps tests read each table's string literals and hold both phones to
 * test/helpers/send-words.js, so the two say the same thing without either
 * test reading the other phone.
 *
 * WHAT THE MACHINE SAID IS NOT HERE. Whether a message was typed, waits, or
 * was refused is the machine's own sentence and is shown as it came: it is
 * the only thing that knows, and a phone that paraphrased it would be
 * claiming a state it was only told about (C-5).
 */
object SendWords {
    /** The field's visible label, and its name to TalkBack. */
    const val FIELD = "Message"

    /** Inside the empty field. An example of what goes there, not the label. */
    const val PLACEHOLDER = "Tell it what to do next"
    const val SEND = "Send"
    const val SENDING = "Sending…"

    /** The switch, drawn only while the session works and its machine says an interrupt would stop it. */
    const val INTERRUPT = "Interrupt it first"

    /** Under the field while it works: what Send will do. */
    const val WORKING = "It’s working. Your message waits until it’s back at its prompt."

    /** The same line with the switch on. */
    const val INTERRUPTING = "It’s working. This stops what it’s doing, then sends your message."

    /** A message the protocol would refuse for its size, said before it is sent. */
    const val TOO_LONG = "That’s more than 8,000 bytes, the most one message can be."

    /**
     * After a send that did not reach the fleet. A message is never held to
     * be sent later: an hour on, it would be typed into different work.
     */
    const val KEPT = "Nothing was sent. Your message is still here."

    /** The switch under An MCP client, off until turned on, and what it does. */
    const val GRANT = "Send messages to my sessions"
    const val GRANT_HINT = "Lets the MCP client type a message into a running session that is yours, as its next instructions. It can’t send one to anybody else’s session."

    /** The row of the grant that switch makes, in the list of delegations. */
    const val GRANT_NAME = "Sending messages to your sessions"

    /**
     * How many messages wait to be typed into the session, as its machine
     * counts them. Nothing for none, and nothing when the machine did not
     * say: that is cannot tell, and is not drawn as zero.
     */
    fun waiting(count: Int?): String? = when {
        count == null || count <= 0 -> null
        count == 1 -> "1 message waiting to be typed"
        else -> "$count messages waiting to be typed"
    }

    /** The most one message can be, in bytes as the terminal receives them (src/core/text.js MESSAGE_MAX). */
    const val MAX_BYTES = 8000

    /** Whether Send has something to send: words, and no more than the protocol takes. */
    fun sendable(text: String): Boolean = text.isNotBlank() && text.toByteArray(Charsets.UTF_8).size <= MAX_BYTES
}
