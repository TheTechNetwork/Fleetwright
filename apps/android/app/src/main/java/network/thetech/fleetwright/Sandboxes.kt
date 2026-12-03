package network.thetech.fleetwright

/*
 * The words every screen says about a machine on a box of your own
 * (docs/api-engines.md, "A machine on a box of your own"): one of your own
 * machines making a machine out of a container of its own.
 *
 * IT COMES THROUGH THE SANDBOX SEAM, as a place, an image and a machine of
 * the kind `sandbox` marked `own`, so the screens that already exist draw
 * it: New session offers its images, Hypervisors lists it, and a machine
 * made there has a page. What is here is what those screens say of it. No
 * key is kept for it and nothing here adds one: its operator turns it on,
 * on that machine.
 *
 * A SANDBOX ROW THE FLEET DID NOT MARK `own` IS NOT DRAWN AT ALL: Fleet.kt
 * drops it as it reads the list. This release makes machines at no other
 * sandbox place, so the phone cannot tell what such a row would be, and it
 * says nothing of it rather than call it one of yours (C-5).
 *
 * The same words as iOS (Sandboxes.swift), held equal by
 * test/api-engines-in-apps.test.js.
 */

/**
 * The words, in one place because five screens say them. On a box of your
 * own `provider` is that machine's name. Nothing here says rented, a cloud,
 * a template or who can read it: none is true of a container on a machine
 * you enrolled.
 */
object SandboxWords {
    /** What a row on Hypervisors calls it, where a hypervisor says its kind. */
    const val OWN_KIND = "One of your machines"

    /** The heading over machines made on one, in the list of machines. */
    const val OWN_HEADER = "On one of your machines"

    /** Where the machine's name would go, when the fleet sent none. */
    const val OWN_UNNAMED = "one of your machines"

    /** On a machine's page there: what a container has not got, said once where the controls for them would be on a hypervisor's machine. */
    const val OWN_NEEDS_HYPERVISOR = "A network, a lab, a restart, a resize and a console need a hypervisor."

    /** Under More time: the box adds the minutes to the end it already had, so the time is not counted from now. */
    const val OWN_TIME_FOOTER = "The time is added to when it would have ended."

    /** Under New session › Where, for an image there: what kind of machine it is and how it ends. */
    fun ownMachine(box: String): String =
        "A container on $box, one of your own machines. It ends when its time runs out, with everything on it."

    /** On a machine's own page there, under what it is. */
    fun ownMachineFooter(box: String): String = "A container on $box, one of your own machines."

    /** The row on a machine's own page that opens its page on the box. */
    fun ownHostLink(box: String): String = "On $box: more time and end"

    /**
     * On the place's page: whose switch it is, because no screen here turns
     * it on or off. With no name sent, the sentence has no owner to put an
     * apostrophe on, so it starts another way.
     */
    fun ownSwitch(box: String?): String =
        if (box == null) "Its operator turned this on, on that machine, and turns it off there."
        else "${box}’s operator turned this on, on that machine, and turns it off there."
}
