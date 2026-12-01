package network.thetech.fleetwright

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Managing a Xen Orchestra pool from this phone, directly: the rules the
 * screens in PoolPage.kt draw, with no networking in them. docs/manage.md,
 * "The first slice". The same design as Manage.swift, rule for rule.
 *
 * A COMPONENT HAS THREE PARTS, and every row and every page is built from
 * them, so a pool, a host, a VM and a storage repository are the same kind of
 * row (RHYTHM 1): what it is (its name, its kind, where it lives and what it
 * belongs to), how it is (one state from a fixed set, and the numbers behind
 * it), and what it can do (the actions that exist for it now, and what each
 * costs).
 *
 * AN ACTION IS DRAWN ONLY WHEN THE SERVER LISTS ITS METHOD (C-2).
 * `system.getMethodsInfo` is Xen Orchestra's own list, so an action whose
 * method this server does not offer is not drawn, rather than drawn and
 * refused. A list that could not be read is cannot tell and draws nothing.
 *
 * WHAT IT COSTS TO UNDO decides how it is confirmed. Reversible (start,
 * resume, a snapshot, maintenance mode) is one tap. Interrupting (shut down,
 * reboot, pause, suspend) asks, naming what it interrupts. Destructive
 * (forcing a VM off or to restart, deleting one) asks for the name typed
 * back. Growing a disk asks too: nothing is lost, and it cannot be undone.
 *
 * MISSING IS CANNOT TELL. A token sees only what its user may see, so a VM
 * can sit on a host the list does not have, and a field Xen Orchestra did not
 * send is said as not known rather than drawn as a zero or a blank (C-5).
 *
 * HELD TO iOS BY A TABLE, test/fixtures/parity/manage.json, which
 * ManageParityTest runs here and ManageParityTests.swift runs there: change a
 * sentence or a rule in one and that table has to change, which fails the
 * other until it agrees.
 */
internal object Manage {

    // --- What is listed ---------------------------------------------------

    enum class Kind(val raw: String) { POOL("pool"), HOST("host"), VM("vm"), SR("sr") }

    /**
     * How a host or a VM is. Null is cannot tell, and a pool or a storage
     * repository has none of its own: its numbers say how it is.
     */
    enum class State { RUNNING, STOPPED, SUSPENDED, PAUSED, MAINTENANCE }

    data class Component(
        val id: String,
        val kind: Kind,
        val name: String,
        val state: State?,
        val poolId: String?,
        /**
         * Xen Orchestra's `$container`: the host a running VM or a local
         * storage repository is on, or the pool when it is on none.
         */
        val containerId: String?,
        /** A VM's vCPUs, a host's cores. */
        val cpus: Int?,
        /** A VM's memory, a host's total. */
        val memory: Long?,
        /** A host's memory in use. */
        val memoryUsed: Long?,
        /** A storage repository's size, and what is physically used of it. */
        val size: Long?,
        val used: Long?,
        /** A VM's main address, a host's management address. */
        val address: String?,
        /**
         * A VM's guest tools: true when either the agent or the drivers were
         * detected, false when both were said to be missing, null when
         * neither was said.
         */
        val toolsRunning: Boolean?,
        val storageType: String?,
        val shared: Boolean?,
        /** A host's "XCP-ng 8.3.0". */
        val software: String?,
        /**
         * A VM that is the pool's own Fleetwright machine (tagged
         * `fleetwright-holder`, xo-holder.js). It is made with the admin
         * sign-in, outside the resource set, so the limited user's token this
         * page signs in with can change nothing about it.
         */
        val holder: Boolean = false,
        /**
         * A storage repository's `$PBDs`: the ids of its connections, one to
         * each host it is on. Null when Xen Orchestra did not send them,
         * which is cannot tell, and then the page says nothing about them.
         */
        val connections: List<String>? = null,
    )

    /** The tag a pool's own machine carries (HOLDER.tag in src/fleet/host/xo-holder.js). */
    const val HOLDER_TAG = "fleetwright-holder"

    /** A VM's disk, for growing it. */
    data class Disk(val id: String, val name: String, val size: Long?, val storageId: String?)

    /** A VBD: which disk is attached to which VM, and where. */
    data class Attachment(val vm: String, val vdi: String?, val cd: Boolean, val position: String)

    /**
     * A PBD: one storage repository's connection to one host, as much of it
     * as the page says. Asked for with the reconnect watchdog for hosts and
     * storage: a storage's row says when it is not connected on some of its
     * hosts, and an admin can reconnect it from its page.
     *
     * THESE THREE AND NOTHING ELSE. Xen Orchestra sends a PBD's
     * `device_config` with it, and that can hold a secret (an iSCSI CHAP
     * password is not masked), and its `otherConfig`. Neither is read, so
     * neither is kept, saved, sent or shown. [attached] null is a PBD whose
     * state was not sent: cannot tell, never unplugged.
     */
    data class Connection(val attached: Boolean?, val host: String?, val sr: String?)

    /** The types read, each with its own `xo.getAllObjects` filter. */
    val objectTypes = listOf("pool", "host", "VM", "SR", "VBD", "VDI", "PBD")

    // --- Decoding what Xen Orchestra sent ---------------------------------

    fun text(any: Any?): String? = (any as? String)?.trim()?.takeIf { it.isNotEmpty() }

    /** A count or a size. org.json's booleans are not Numbers, so a flag is never one. */
    fun number(any: Any?): Long? {
        val n = any as? Number ?: return null
        val d = n.toDouble()
        if (!d.isFinite() || d < 0 || d >= 9.0e18) return null
        return d.toLong()
    }

    fun flag(any: Any?): Boolean? = any as? Boolean

    fun kindWord(kind: Kind): String = when (kind) {
        Kind.POOL -> "pool"
        Kind.HOST -> "host"
        Kind.VM -> "VM"
        Kind.SR -> "storage"
    }

    fun component(o: JSONObject): Component? {
        val id = text(o.opt("id")) ?: return null
        // As String because Android marks opt() @RecentlyNullable, and over that
        // type Kotlin 2.4 calls the when below not exhaustive, else and all.
        val kind = when (o.opt("type") as? String) {
            "pool" -> Kind.POOL
            "host" -> Kind.HOST
            "VM" -> Kind.VM
            "SR" -> Kind.SR
            else -> return null
        }
        val memory = o.optJSONObject("memory")
        val agent = flag(o.opt("managementAgentDetected"))
        val drivers = flag(o.opt("pvDriversDetected"))
        val tools = when {
            agent == true || drivers == true -> true
            agent == false || drivers == false -> false
            else -> null
        }
        val software = listOfNotNull(text(o.opt("productBrand")), text(o.opt("version"))).joinToString(" ")
        val count = when (kind) {
            Kind.VM -> number(o.optJSONObject("CPUs")?.opt("number"))
            Kind.HOST -> number(o.optJSONObject("cpus")?.opt("cores"))
            else -> null
        }
        val sized = kind == Kind.VM || kind == Kind.HOST
        val storage = kind == Kind.SR
        return Component(
            id = id,
            kind = kind,
            name = text(o.opt("name_label")) ?: "Unnamed ${kindWord(kind)} ${id.take(8)}",
            state = state(kind, o),
            poolId = text(o.opt("\$pool")),
            containerId = text(o.opt("\$container")),
            cpus = count?.toInt(),
            memory = if (sized) number(memory?.opt("size")) else null,
            memoryUsed = if (kind == Kind.HOST) number(memory?.opt("usage")) else null,
            size = if (storage) number(o.opt("size")) else null,
            used = if (storage) number(o.opt("physical_usage")) else null,
            address = when (kind) {
                Kind.VM -> vmAddress(o)
                Kind.HOST -> text(o.opt("address"))
                else -> null
            },
            toolsRunning = if (kind == Kind.VM) tools else null,
            storageType = if (storage) text(o.opt("SR_type")) else null,
            shared = if (storage) flag(o.opt("shared")) else null,
            software = if (kind == Kind.HOST && software.isNotEmpty()) software else null,
            holder = kind == Kind.VM && o.optJSONArray("tags")?.let { t -> (0 until t.length()).any { t.optString(it) == HOLDER_TAG } } == true,
            connections = if (storage) o.optJSONArray("\$PBDs")?.let { a -> (0 until a.length()).mapNotNull { text(a.opt(it)) } } else null,
        )
    }

    fun state(kind: Kind, o: JSONObject): State? {
        val power = o.opt("power_state") as? String
        return when (kind) {
            Kind.VM -> when (power) {
                "Running" -> State.RUNNING
                "Halted" -> State.STOPPED
                "Suspended" -> State.SUSPENDED
                "Paused" -> State.PAUSED
                else -> null
            }
            // A disabled host takes no new VMs: maintenance mode, as Xen
            // Orchestra's own screens call it.
            Kind.HOST -> when (power) {
                "Halted" -> State.STOPPED
                "Running" -> if (flag(o.opt("enabled")) == false) State.MAINTENANCE else State.RUNNING
                else -> null
            }
            Kind.POOL, Kind.SR -> null
        }
    }

    /** The address a VM's guest agent reported: the main one, or the first IPv4 one, as xo-pools.js reads it. */
    fun vmAddress(o: JSONObject): String? {
        text(o.opt("mainIpAddress"))?.let { return it }
        val all = o.optJSONObject("addresses") ?: return null
        val keys = all.keys().asSequence().toList().sorted()
        val key = keys.firstOrNull { it.contains("ipv4") } ?: keys.firstOrNull() ?: return null
        return text(all.opt(key))
    }

    fun attachment(o: JSONObject): Attachment? {
        val vm = text(o.opt("VM")) ?: return null
        return Attachment(vm, text(o.opt("VDI")), flag(o.opt("is_cd_drive")) == true, text(o.opt("position")) ?: "")
    }

    /** A PBD's three fields, read by name, and no other ([Connection] says why). */
    fun connection(o: JSONObject): Connection? {
        text(o.opt("id")) ?: return null
        return Connection(flag(o.opt("attached")), text(o.opt("host")), text(o.opt("SR")))
    }

    fun disk(o: JSONObject): Disk? {
        val id = text(o.opt("id")) ?: return null
        return Disk(id, text(o.opt("name_label")) ?: "Unnamed disk ${id.take(8)}", number(o.opt("size")), text(o.opt("\$SR")))
    }

    // --- What the phone knows about the pool ------------------------------

    /**
     * Everything read, kept current from the notifications Xen Orchestra
     * pushes on the same socket rather than by asking again. Each change is a
     * new picture, so the screen that reads it recomposes.
     */
    data class Snapshot(
        val components: Map<String, Component> = emptyMap(),
        val disks: Map<String, Disk> = emptyMap(),
        val attachments: Map<String, Attachment> = emptyMap(),
        val connections: Map<String, Connection> = emptyMap(),
    ) {
        /** What `xo.getAllObjects` answered: objects keyed by id, or a list of them from an older server. */
        fun taking(answer: Any?): Snapshot = edit { b ->
            when (answer) {
                is JSONObject -> answer.keys().forEach { id -> answer.optJSONObject(id)?.let { b.enter(it) } }
                is JSONArray -> for (i in 0 until answer.length()) answer.optJSONObject(i)?.let { b.enter(it) }
            }
        }

        /**
         * A notification from the socket. Only `all` carries objects: an
         * `enter` is an object that arrived or changed, an `exit` one that
         * went. Null for anything else, which changes nothing.
         */
        fun applying(method: String, params: Any?): Snapshot? {
            if (method != "all") return null
            val p = params as? JSONObject ?: return null
            val type = p.opt("type") as? String ?: return null
            val items = p.optJSONObject("items") ?: return null
            return edit { b ->
                items.keys().forEach { id ->
                    if (type == "exit") b.leave(id) else if (type == "enter") items.optJSONObject(id)?.let { b.enter(it) }
                }
            }
        }

        /** One kind, by name, the way a person scans for one. */
        fun list(kind: Kind): List<Component> =
            components.values.filter { it.kind == kind }.sortedWith(compareBy({ it.name.lowercase() }, { it.id }))

        val isEmpty: Boolean get() = components.isEmpty()

        /** The host a VM or a storage repository is on, when it is on one: `$container` names the pool otherwise. */
        fun hostId(c: Component): String? {
            val container = c.containerId ?: return null
            return if (container == c.poolId) null else container
        }

        /** How many VMs this token can see running on a host. */
        fun runningOn(hostId: String): Int =
            components.values.count { it.kind == Kind.VM && it.state == State.RUNNING && hostId(it) == hostId }

        /**
         * HOW MANY OF A STORAGE'S CONNECTIONS ARE UNPLUGGED, and of how many,
         * only when some are and this can be told: every one its `$PBDs`
         * names is listed, and says whether it is attached. Null otherwise,
         * which the row says as it always did, with no claim either way: a
         * token that cannot see a PBD is cannot tell, not connected (C-5).
         */
        fun storageOut(c: Component): Pair<Int, Int>? {
            if (c.kind != Kind.SR) return null
            val ids = c.connections?.takeIf { it.isNotEmpty() } ?: return null
            val all = ids.map { connections[it] ?: return null }
            if (all.any { it.attached == null }) return null
            val out = all.count { it.attached == false }
            return if (out == 0) null else out to all.size
        }

        /** A VM's disks, CD drives left out, in the order they are attached. */
        fun attachedDisks(vmId: String): List<Disk> =
            attachments.values
                .filter { it.vm == vmId && !it.cd && it.vdi != null }
                .sortedWith(compareBy({ it.position.toIntOrNull() ?: Int.MAX_VALUE }, { it.position }))
                .mapNotNull { a -> a.vdi?.let { disks[it] } }

        private fun edit(block: (Builder) -> Unit): Snapshot {
            val b = Builder(this)
            block(b)
            return b.build()
        }
    }

    private class Builder(s: Snapshot) {
        val components = s.components.toMutableMap()
        val disks = s.disks.toMutableMap()
        val attachments = s.attachments.toMutableMap()
        val connections = s.connections.toMutableMap()

        fun enter(o: JSONObject) {
            val id = text(o.opt("id")) ?: return
            when (o.opt("type") as? String) {
                "VBD" -> attachment(o)?.let { attachments[id] = it }
                "VDI" -> disk(o)?.let { disks[id] = it }
                "PBD" -> connection(o)?.let { connections[id] = it }
                else -> component(o)?.let { components[id] = it }
            }
        }

        fun leave(id: String) {
            components.remove(id)
            disks.remove(id)
            attachments.remove(id)
            connections.remove(id)
        }

        fun build() = Snapshot(components.toMap(), disks.toMap(), attachments.toMap(), connections.toMap())
    }

    // --- Words ------------------------------------------------------------

    /**
     * Sizes in powers of 1024, as Xen Orchestra reports them, to a tenth,
     * rounded half up by hand so both phones round alike.
     */
    fun bytes(b: Long): String {
        val units = listOf((1L shl 40) to "TiB", (1L shl 30) to "GiB", (1L shl 20) to "MiB")
        for ((size, unit) in units) {
            if (b >= size) {
                val tenths = Math.round(b.toDouble() / size * 10)
                return if (tenths % 10 == 0L) "${tenths / 10} $unit" else "${tenths / 10}.${tenths % 10} $unit"
            }
        }
        return "$b byte${if (b == 1L) "" else "s"}"
    }

    fun stateWords(state: State?): String = when (state) {
        State.RUNNING -> "running"
        State.STOPPED -> "stopped"
        State.SUSPENDED -> "suspended"
        State.PAUSED -> "paused"
        State.MAINTENANCE -> "in maintenance mode"
        // Null is cannot tell, said as the one word a row has room for (C-5): Unknown, never a blank and never a state.
        null -> "Unknown"
    }

    /** The state word a row carries, or null for a kind that has no state. */
    fun stateWords(c: Component): String? =
        if (c.kind == Kind.VM || c.kind == Kind.HOST) stateWords(c.state) else null

    /**
     * A storage not connected on some of its hosts, in words: its row's state
     * and its page's, set in the attention tone. Null when every connection is
     * plugged in, or that cannot be told, and the row is as it was.
     */
    fun storageWords(c: Component, s: Snapshot): String? =
        s.storageOut(c)?.let { (out, of) -> Words.storageOut(out, of) }

    fun poolWords(id: String?, s: Snapshot): String {
        val p = id?.let { s.components[it] }
        // A pool this phone's access does not reach is unknown, not none.
        return if (p != null && p.kind == Kind.POOL) "pool ${p.name}" else "an unknown pool"
    }

    /** What it is: its kind, and where it lives. */
    fun what(c: Component, s: Snapshot): String = when (c.kind) {
        Kind.POOL -> {
            val n = s.components.values.count { it.kind == Kind.HOST && it.poolId == c.id }
            "Pool of $n host${if (n == 1) "" else "s"}"
        }
        Kind.HOST -> {
            val place = "Host in ${poolWords(c.poolId, s)}"
            c.software?.let { "$place · $it" } ?: place
        }
        Kind.VM -> {
            val hostId = s.hostId(c)
            if (hostId != null) {
                val host = s.components[hostId]
                if (host == null || host.kind != Kind.HOST) "VM on an unknown host"
                else "VM on ${host.name} in ${poolWords(c.poolId, s)}"
            } else {
                "VM in ${poolWords(c.poolId, s)}, not on a host"
            }
        }
        Kind.SR -> {
            val parts = mutableListOf("Storage")
            c.storageType?.let { parts.add(it) }
            val hostId = s.hostId(c)
            if (hostId != null) {
                val host = s.components[hostId]
                parts.add(if (host != null && host.kind == Kind.HOST) "on ${host.name}" else "on an unknown host")
            } else if (c.shared == true || c.containerId != null) {
                parts.add("shared by ${poolWords(c.poolId, s)}")
            }
            parts.joinToString(", ")
        }
    }

    /** The numbers behind how it is. Each one Xen Orchestra did not send is said as Unknown, in its place (C-5). */
    fun numbers(c: Component, s: Snapshot): String = when (c.kind) {
        Kind.POOL -> {
            val vms = s.components.values.filter { it.kind == Kind.VM && it.poolId == c.id }
            val running = vms.count { it.state == State.RUNNING }
            if (vms.isEmpty()) "No VMs" else "$running of ${vms.size} VMs running"
        }
        Kind.HOST -> {
            val cores = c.cpus?.let { "$it core${if (it == 1) "" else "s"}" } ?: "cores: Unknown"
            val size = c.memory
            val used = c.memoryUsed
            val memory = when {
                size != null && used != null -> "${bytes(used)} of ${bytes(size)} in use"
                size != null -> "${bytes(size)}, in use: Unknown"
                else -> "memory: Unknown"
            }
            val n = s.runningOn(c.id)
            val vms = if (n == 0) "no VMs running" else "$n VM${if (n == 1) "" else "s"} running"
            listOf(cores, memory, vms).joinToString(" · ")
        }
        Kind.VM -> {
            val parts = mutableListOf(
                c.cpus?.let { "$it vCPU${if (it == 1) "" else "s"}" } ?: "vCPUs: Unknown",
                c.memory?.let { bytes(it) } ?: "memory: Unknown",
            )
            c.address?.let { parts.add(it) }
            parts.joinToString(" · ")
        }
        Kind.SR -> {
            val size = c.size
            val used = c.used
            if (size == null || used == null) "space: Unknown" else "${bytes(maxOf(0L, size - used))} free of ${bytes(size)}"
        }
    }

    /** A disk, as its row says it: its size and where it is kept. */
    fun diskLine(d: Disk, s: Snapshot): String {
        val size = d.size?.let { bytes(it) } ?: "size: Unknown"
        val sr = d.storageId?.let { s.components[it] }
        return if (sr != null && sr.kind == Kind.SR) "$size on ${sr.name}" else "$size on unknown storage"
    }

    // --- What it can do ---------------------------------------------------

    enum class Cost(val raw: String) { REVERSIBLE("reversible"), INTERRUPTING("interrupting"), DESTRUCTIVE("destructive") }

    enum class Verb(val raw: String) {
        START("start"), RESUME("resume"), UNPAUSE("unpause"), SNAPSHOT("snapshot"), CLONE("clone"),
        SHUTDOWN("shutdown"), REBOOT("reboot"), PAUSE("pause"), SUSPEND("suspend"),
        FORCE_REBOOT("forceReboot"), FORCE_SHUTDOWN("forceShutdown"), DELETE("delete"),
        MAINTENANCE_ON("maintenanceOn"), MAINTENANCE_OFF("maintenanceOff"), HOST_REBOOT("hostReboot"),
    }

    /** An action that exists now: what it is called, the method it calls (one the server listed), and its cost. */
    data class Action(val verb: Verb, val label: String, val method: String, val cost: Cost) {
        val id: String get() = verb.raw
    }

    /** How an action is confirmed, decided by what it costs to undo. */
    sealed interface Confirmation {
        object None : Confirmation
        data class Ask(val title: String, val button: String) : Confirmation
        data class TypeName(val title: String, val name: String, val button: String) : Confirmation
    }

    /**
     * The actions that exist for this component now, in the order they are
     * drawn: the ones that undo themselves first, the ones that cannot last.
     * Nothing when the methods could not be read, and nothing when its state
     * is not known, because every one of these depends on it.
     */
    fun offered(c: Component, methods: Set<String>?): List<Action> {
        if (methods == null) return emptyList()
        // NOT THIS TOKEN'S TO WORK: Xen Orchestra lists the method, and
        // refuses it for this machine with "not enough permissions" (C-2).
        if (c.holder) return emptyList()
        val state = c.state ?: return emptyList()
        val out = mutableListOf<Action>()
        fun add(verb: Verb, label: String, method: String, cost: Cost, ok: Boolean) {
            if (ok && method in methods) out.add(Action(verb, label, method, cost))
        }
        when (c.kind) {
            Kind.VM -> {
                // NO GUEST TOOLS, NO CLEAN SHUTDOWN: Xen Orchestra asks the
                // guest to shut itself down, and a guest with no agent cannot
                // hear it. Not drawn when it was said to be missing; drawn when
                // nothing was said, because that is cannot tell, not no.
                val tools = c.toolsRunning != false
                add(Verb.START, "Start", "vm.start", Cost.REVERSIBLE, state == State.STOPPED)
                add(Verb.RESUME, "Resume", "vm.resume", Cost.REVERSIBLE, state == State.SUSPENDED)
                add(Verb.UNPAUSE, "Unpause", "vm.unpause", Cost.REVERSIBLE, state == State.PAUSED)
                add(Verb.SNAPSHOT, "Take a snapshot", "vm.snapshot", Cost.REVERSIBLE, true)
                add(Verb.CLONE, "Clone", "vm.clone", Cost.REVERSIBLE, state == State.STOPPED)
                add(Verb.SHUTDOWN, "Shut down", "vm.stop", Cost.INTERRUPTING, state == State.RUNNING && tools)
                add(Verb.REBOOT, "Reboot", "vm.restart", Cost.INTERRUPTING, state == State.RUNNING && tools)
                add(Verb.PAUSE, "Pause", "vm.pause", Cost.INTERRUPTING, state == State.RUNNING)
                add(Verb.SUSPEND, "Suspend", "vm.suspend", Cost.INTERRUPTING, state == State.RUNNING)
                add(Verb.FORCE_REBOOT, "Force a restart", "vm.restart", Cost.DESTRUCTIVE, state == State.RUNNING || state == State.PAUSED)
                add(
                    Verb.FORCE_SHUTDOWN, "Force off", "vm.stop", Cost.DESTRUCTIVE,
                    state == State.RUNNING || state == State.PAUSED || state == State.SUSPENDED,
                )
                add(Verb.DELETE, "Delete", "vm.delete", Cost.DESTRUCTIVE, state == State.STOPPED)
            }
            Kind.HOST -> {
                // setMaintenanceMode moves a host's VMs off first; an older Xen
                // Orchestra has only disable and enable, which is the same mode.
                val modern = "host.setMaintenanceMode" in methods
                add(
                    Verb.MAINTENANCE_ON, "Enter maintenance mode", if (modern) "host.setMaintenanceMode" else "host.disable",
                    Cost.REVERSIBLE, state == State.RUNNING,
                )
                add(
                    Verb.MAINTENANCE_OFF, "Leave maintenance mode", if (modern) "host.setMaintenanceMode" else "host.enable",
                    Cost.REVERSIBLE, state == State.MAINTENANCE,
                )
                add(Verb.HOST_REBOOT, "Reboot", "host.restart", Cost.INTERRUPTING, state == State.RUNNING || state == State.MAINTENANCE)
            }
            Kind.POOL, Kind.SR -> {}
        }
        return out
    }

    fun cloneName(c: Component): String = "${c.name} (clone)"

    /** A snapshot's name: the VM's, and when, in UTC so both phones and Xen Orchestra's own list agree on it. */
    fun stamp(at: Long): String {
        val f = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US)
        f.timeZone = TimeZone.getTimeZone("UTC")
        return "${f.format(Date(at))} UTC"
    }

    /** What is sent, in the shapes xo-pools.js and vm-image.js already send. */
    fun params(a: Action, c: Component, now: Long): Map<String, Any> = when (a.verb) {
        Verb.SHUTDOWN, Verb.REBOOT -> mapOf("id" to c.id, "force" to false)
        Verb.FORCE_SHUTDOWN, Verb.FORCE_REBOOT -> mapOf("id" to c.id, "force" to true)
        Verb.SNAPSHOT -> mapOf("id" to c.id, "name" to "${c.name} ${stamp(now)}")
        Verb.CLONE -> mapOf("id" to c.id, "name" to cloneName(c), "full_copy" to false)
        Verb.DELETE -> mapOf("id" to c.id, "deleteDisks" to true)
        Verb.MAINTENANCE_ON ->
            if (a.method == "host.setMaintenanceMode") mapOf("id" to c.id, "maintenance" to true) else mapOf("id" to c.id)
        Verb.MAINTENANCE_OFF ->
            if (a.method == "host.setMaintenanceMode") mapOf("id" to c.id, "maintenance" to false) else mapOf("id" to c.id)
        Verb.START, Verb.RESUME, Verb.UNPAUSE, Verb.PAUSE, Verb.SUSPEND, Verb.HOST_REBOOT -> mapOf("id" to c.id)
    }

    fun confirmation(a: Action, c: Component, s: Snapshot): Confirmation {
        val n = c.name
        return when (a.verb) {
            Verb.SHUTDOWN -> Confirmation.Ask("Shut down $n? Everything running on it stops.", "Shut down")
            Verb.REBOOT -> Confirmation.Ask("Reboot $n? Everything running on it restarts.", "Reboot")
            Verb.PAUSE -> Confirmation.Ask("Pause $n? Everything running on it is frozen until it is unpaused.", "Pause")
            Verb.SUSPEND -> Confirmation.Ask(
                "Suspend $n? Everything running on it stops until it is resumed, from where it left off.", "Suspend",
            )
            Verb.HOST_REBOOT -> {
                val k = s.runningOn(c.id)
                val cost = when (k) {
                    0 -> "No VM this phone can see is running on it."
                    1 -> "1 VM running on it stops with it unless Xen Orchestra moves it to another host first."
                    else -> "$k VMs running on it stop with it unless Xen Orchestra moves them to another host first."
                }
                Confirmation.Ask("Reboot $n? $cost", "Reboot")
            }
            Verb.FORCE_REBOOT -> Confirmation.TypeName(
                "Force $n to restart? It is reset as if its power button were held: anything not saved on it is lost.",
                n, "Force a restart",
            )
            Verb.FORCE_SHUTDOWN -> Confirmation.TypeName(
                "Force $n off? It is cut off as if unplugged: anything not saved on it is lost.", n, "Force it off",
            )
            Verb.DELETE -> Confirmation.TypeName("Delete $n and its disks? This cannot be undone.", n, "Delete it")
            Verb.START, Verb.RESUME, Verb.UNPAUSE, Verb.SNAPSHOT, Verb.CLONE, Verb.MAINTENANCE_ON, Verb.MAINTENANCE_OFF ->
                Confirmation.None
        }
    }

    /** What is said once Xen Orchestra has answered yes. */
    fun done(a: Action, c: Component): String {
        val n = c.name
        return when (a.verb) {
            Verb.START -> "Started $n."
            Verb.RESUME -> "Resumed $n."
            Verb.UNPAUSE -> "Unpaused $n."
            Verb.SNAPSHOT -> "Took a snapshot of $n."
            Verb.CLONE -> "Cloned $n as ${cloneName(c)}."
            Verb.SHUTDOWN -> "Shut down $n."
            Verb.REBOOT -> "Rebooted $n."
            Verb.PAUSE -> "Paused $n."
            Verb.SUSPEND -> "Suspended $n."
            Verb.FORCE_REBOOT -> "Forced $n to restart."
            Verb.FORCE_SHUTDOWN -> "Forced $n off."
            Verb.DELETE -> "Deleted $n and its disks."
            Verb.MAINTENANCE_ON -> "$n is in maintenance mode."
            Verb.MAINTENANCE_OFF -> "$n is out of maintenance mode."
            Verb.HOST_REBOOT -> "Rebooting $n."
        }
    }

    // --- Its size ---------------------------------------------------------

    const val GIB = 1L shl 30

    /**
     * vCPUs and memory, offered only while the VM is stopped: Xen Orchestra
     * changes a running VM's only within limits set while it was stopped,
     * and a change that might be refused is not offered as one.
     */
    fun canResize(c: Component, methods: Set<String>?): Boolean =
        c.kind == Kind.VM && !c.holder && c.state == State.STOPPED && methods?.contains("vm.set") == true

    /** The sentence in its place on a VM that could be resized if stopped. */
    fun resizeNeedsStopped(c: Component, methods: Set<String>?): Boolean =
        c.kind == Kind.VM && !c.holder && c.state != null && c.state != State.STOPPED && methods?.contains("vm.set") == true

    /** How a disk is grown, in the host's order (RESIZE_METHODS in src/fleet/host/xo-setup.js). */
    val growMethods = listOf("disk.resize", "vdi.set")

    /** Running or not; null when neither method is listed or the VM's state is not known. */
    fun growMethod(c: Component, methods: Set<String>?): String? {
        if (c.kind != Kind.VM || c.holder || c.state == null || methods == null) return null
        return growMethods.firstOrNull { it in methods }
    }

    fun resizeParams(c: Component, cpus: Int, memoryGib: Int): Map<String, Any> =
        mapOf("id" to c.id, "CPUs" to cpus, "memory" to memoryGib.toLong() * GIB)

    fun resized(c: Component, cpus: Int, memoryGib: Int): String =
        "${c.name} now has $cpus vCPU${if (cpus == 1) "" else "s"} and ${bytes(memoryGib.toLong() * GIB)}."

    fun growParams(d: Disk, toGib: Int): Map<String, Any> = mapOf("id" to d.id, "size" to toGib.toLong() * GIB)

    fun growConfirmation(d: Disk, toGib: Int): Confirmation =
        Confirmation.Ask("Grow ${d.name} to ${bytes(toGib.toLong() * GIB)}? A disk cannot be made smaller again.", "Grow it")

    fun grown(d: Disk, toGib: Int): String = "${d.name} is now ${bytes(toGib.toLong() * GIB)}."

    // --- The token this phone holds ---------------------------------------

    /**
     * What setup sealed back to this phone (XoHandoff), as much of it as
     * connecting needs. The admin sign-in is not in it and never was: a
     * password used to make a token is dropped on the machine that used it.
     * [expires] null is the server's own default length, which it does not say.
     */
    data class Record(val token: String, val pin: String?, val plain: Boolean, val user: String?, val expires: Long?)

    fun record(raw: String, address: String): Record? {
        val o = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        if (o.opt("address") != address) return null
        val token = o.opt("token") as? String
        if (token.isNullOrEmpty()) return null
        val expires = (o.opt("tokenExpires") as? String)?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() }
        return Record(token, text(o.opt("pin")), flag(o.opt("plain")) == true, text(o.opt("user")), expires)
    }

    /** A certificate's SHA-256 as the host writes a pin: lowercase hex of the DER (certSha256 in xo-ws.js). */
    fun fingerprint(der: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(der).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

    // --- When it was last looked at ---------------------------------------

    /**
     * Nothing watches a phone-direct pool while the app is closed, so the
     * screen says when it last knew. Kept per address, as epoch
     * milliseconds in plain preferences; not a secret.
     */
    fun lastLooked(settings: Settings, address: String): Long? = runCatching {
        JSONObject(settings.xoLooked.ifBlank { "{}" }).optLong(address, -1L).takeIf { it > 0 }
    }.getOrNull()

    fun rememberLooked(settings: Settings, address: String, at: Long) {
        val all = runCatching { JSONObject(settings.xoLooked.ifBlank { "{}" }) }.getOrDefault(JSONObject())
        settings.xoLooked = all.put(address, at).toString()
    }

    /**
     * THE PAGE AS IT WAS LAST SEEN, drawn the moment the pool's page opens and
     * replaced when the pool answers. Asked for: "why does connecting and
     * loading info take so long": the page was blank for every second of the
     * socket, the sign-in and seven reads. The same as Manage.swift.
     *
     * What is kept is what the page draws (names, states, sizes, addresses),
     * never the token or anything that signs in, and never a storage's
     * connections, so a page from last time says nothing about storage being
     * unplugged until the pool answers (C-5): a file in the app's own
     * storage that Android leaves out of backups, under a name made from the
     * address. The screen says when it is from (C-5), and nothing can be done
     * to a row until the pool itself has answered.
     */
    fun savedPage(settings: Settings, address: String): Snapshot? = runCatching {
        val o = JSONObject(pageFile(settings, address).readText())
        val components = o.getJSONObject("components").let { m -> m.keys().asSequence().associateWith { componentOf(m.getJSONObject(it)) } }
        val disks = o.getJSONObject("disks").let { m ->
            m.keys().asSequence().associateWith { id ->
                val d = m.getJSONObject(id)
                Disk(d.getString("id"), d.getString("name"), d.optLongOrNull("size"), d.optStringOrNull("storageId"))
            }
        }
        val attachments = o.getJSONObject("attachments").let { m ->
            m.keys().asSequence().associateWith { id ->
                val a = m.getJSONObject(id)
                Attachment(a.getString("vm"), a.optStringOrNull("vdi"), a.getBoolean("cd"), a.getString("position"))
            }
        }
        Snapshot(components, disks, attachments)
    }.getOrNull()

    fun savePage(settings: Settings, address: String, page: Snapshot) {
        runCatching {
            val o = JSONObject()
                .put("components", JSONObject().also { m -> page.components.forEach { (id, c) -> m.put(id, componentJson(c)) } })
                .put("disks", JSONObject().also { m ->
                    page.disks.forEach { (id, d) ->
                        m.put(id, JSONObject().put("id", d.id).put("name", d.name).putOpt("size", d.size).putOpt("storageId", d.storageId))
                    }
                })
                .put("attachments", JSONObject().also { m ->
                    page.attachments.forEach { (id, a) ->
                        m.put(id, JSONObject().put("vm", a.vm).putOpt("vdi", a.vdi).put("cd", a.cd).put("position", a.position))
                    }
                })
            val file = pageFile(settings, address)
            file.parentFile?.mkdirs()
            val next = java.io.File(file.path + ".new")
            next.writeText(o.toString())
            next.renameTo(file)
        }
    }

    private fun pageFile(settings: Settings, address: String): java.io.File {
        val name = java.security.MessageDigest.getInstance("SHA-256").digest(address.toByteArray()).joinToString("") { "%02x".format(it) }
        return java.io.File(settings.poolPages, "$name.json")
    }

    private fun componentJson(c: Component): JSONObject = JSONObject()
        .put("id", c.id).put("kind", c.kind.name).put("name", c.name).putOpt("state", c.state?.name)
        .putOpt("poolId", c.poolId).putOpt("containerId", c.containerId).putOpt("cpus", c.cpus)
        .putOpt("memory", c.memory).putOpt("memoryUsed", c.memoryUsed).putOpt("size", c.size).putOpt("used", c.used)
        .putOpt("address", c.address).putOpt("toolsRunning", c.toolsRunning).putOpt("storageType", c.storageType)
        .putOpt("shared", c.shared).putOpt("software", c.software).put("holder", c.holder)

    private fun componentOf(o: JSONObject): Component = Component(
        id = o.getString("id"),
        kind = Kind.valueOf(o.getString("kind")),
        name = o.getString("name"),
        state = o.optStringOrNull("state")?.let { State.valueOf(it) },
        poolId = o.optStringOrNull("poolId"),
        containerId = o.optStringOrNull("containerId"),
        cpus = if (o.has("cpus")) o.getInt("cpus") else null,
        memory = o.optLongOrNull("memory"),
        memoryUsed = o.optLongOrNull("memoryUsed"),
        size = o.optLongOrNull("size"),
        used = o.optLongOrNull("used"),
        address = o.optStringOrNull("address"),
        toolsRunning = if (o.has("toolsRunning")) o.getBoolean("toolsRunning") else null,
        storageType = o.optStringOrNull("storageType"),
        shared = if (o.has("shared")) o.getBoolean("shared") else null,
        software = o.optStringOrNull("software"),
        holder = o.optBoolean("holder", false),
    )

    private fun JSONObject.optStringOrNull(key: String): String? = if (has(key) && !isNull(key)) getString(key) else null
    private fun JSONObject.optLongOrNull(key: String): Long? = if (has(key) && !isNull(key)) getLong(key) else null

    // --- Sentences --------------------------------------------------------

    /** Every sentence the screens say about a pool, in one place, held equal to Manage.swift's by the shared table. */
    object Words {
        // How current the page is, in a row's words (docs/reviews/copy-2026-11-06.md, "The rule to adopt"): a verdict and a time, never the polling.
        const val watching = "Live"
        fun connecting(address: String) = "Connecting to $address…"
        fun savedPage(time: String) = "Showing the page from $time."

        /** Why a machine was asked while the socket was still opening. */
        const val notYet = "it had not answered yet"
        const val never = "Not checked yet."
        fun lookedAt(time: String) = "Updated $time"
        fun rowLooked(time: String) = "Updated $time"
        /** Said when nothing is connected, in place of the actions. */
        const val notConnected = "Not connected."
        // Why it stopped. Each is the result in one sentence; the remedy, where there is one, is the Set up again button beside it (§6), not a clause in the text. The refusal of a certificate that is not the pinned one stays what it was; only its words are shorter.
        fun plainPool(address: String) = "Can’t connect: $address doesn’t use HTTPS."
        fun noToken(address: String) = "No access saved for $address."
        fun expired(address: String, date: String) = "Access to $address expired on $date."
        fun wrongCertificate(address: String) = "The certificate at $address changed, so nothing was sent."
        fun signInRefused(address: String, why: String) = "$address refused this phone’s access: $why."
        const val noObjects = "This Xen Orchestra version isn’t supported."
        fun lost(why: String) = "Connection ended: $why."
        /** Away from the pool's network, said as that rather than as a connection that ended (Manage.swift says why). The error is its own line. */
        fun unreachable(address: String, why: String) = "Can’t reach $address from here.\n$why"
        /** While a machine is asked to read it instead. */
        fun askingFleet(address: String) = "Can’t reach $address from here. Asking one of your machines…"
        /** Read through a machine, said with when: nothing pushes changes that way, so "Live" would claim what is not happening (C-5). */
        fun through(host: String, time: String) = "Via $host · updated $time"
        fun throughLost(host: String, why: String) = "$host stopped reading the pool: $why."
        /** Neither this phone nor a machine could read it: the machines' reason is the one that says what to do, on its own line. */
        @Suppress("UNUSED_PARAMETER")
        fun unreachableEverywhere(address: String, why: String, fleetWhy: String) =
            "Can’t reach $address from here or through your machines.\n$fleetWhy"
        /** When the fleet did not say which machine read it. */
        const val oneOfYours = "one of your machines"

        // The edge routers, as the machine reading them last did (src/fleet/host/edge-watch.js). The card says one word per router; the numbers, the log and what was refused are on its own page. Cannot tell is said as Unknown, never as none (C-5).
        const val edgeHeading = "Edge routers"
        const val edgeNobody = "No router data yet. Use Change what the fleet may use once to start it."
        const val edgeUnasked = "Couldn’t check the edge routers."
        const val edgeEvents = "Recent log lines"
        fun edgeRead(host: String, time: String) = "Via $host · $time"
        /** The router's part in the uplink's shared address, when there are two. */
        fun edgeRole(role: String?): String? = when (role) {
            "master" -> "Primary"
            "backup" -> "Standby"
            "init" -> "Starting"
            else -> null
        }
        fun edgeDns(answering: Boolean?) = when (answering) {
            // Running, uncounted: a router built before it counted, or one whose count has nothing in it yet (edge-watch.js, statusOf). "DNS up" is true of both, and claims no count.
            true -> "DNS up"
            false -> "DNS down"
            null -> "DNS: Unknown"
        }
        fun edgeGateway(up: Boolean?) = when (up) {
            true -> "Internet up"
            false -> "Internet down"
            null -> "Internet: Unknown"
        }
        /** What dnsmasq has out. Null is the count not read, and is said (C-5): a quiet pool has none out, which is a different thing. */
        fun edgeLeases(n: Int?) = when (n) {
            null -> "Leases: Unknown"
            0 -> "No leases"
            1 -> "1 lease"
            else -> "$n leases"
        }
        /** The card's word for a router no machine reached; the why is on its page. */
        const val edgeUnreachable = "Unreachable"
        /** The card's one word for a router, and whether it is trouble: not reached first, then its way out when that is down, then its part in the shared address, then its way out. A read that could not tell is Unknown (C-5). */
        fun edgeStatus(reached: Boolean?, problem: String?, gateway: Boolean?, role: String?): Pair<String, Boolean> {
            val part = edgeRole(role)
            return when {
                reached == false -> edgeUnreachable to true
                reached == null && problem != null -> "Unknown" to false
                gateway == false -> edgeGateway(false) to true
                part != null -> part to false
                else -> edgeGateway(gateway) to false
            }
        }
        /** The card's second line: names by count where the router keeps one, the flag alone before that; null for a router nobody reached. */
        fun edgeDnsLine(reached: Boolean?, dns: Boolean?, answered: Int?, blocked: Int?): Pair<String, Boolean>? = when {
            reached != true -> null
            dns == false -> edgeDns(false) to true
            answered != null -> edgeNames(answered, blocked ?: 0, null) to false
            else -> edgeDns(dns) to false
        }
        /** A router no machine reached: the verdict, with the machine's words on why under Details. It was "Unreachable: " and the sentence on one line; the sentence is the mechanism. */
        const val edgeUnreached = "Unreachable"
        /** A router nothing has asked yet: Unknown, never a sentence naming what did not answer (docs/design-system.md, Words, §7). */
        const val edgeUnknown = "Unknown"
        /** The disclosure under a verdict that holds the sentence behind it. */
        const val details = "Details"
        /** Its last log line, as the machine reading it heard it. None is said as none received: whether the router logged nothing or sends its log elsewhere is not known from here. */
        fun edgeHeard(time: String?) = time?.let { "Last log line $it" } ?: "No log lines received"
        /** The way out with dpinger's numbers, once a router measures it (edge-router.js, MEASURED); a router built before that has none, and the flag alone is said. */
        fun edgeWayOut(up: Boolean?, ms: Double?, loss: Double?): String {
            if (up != true || ms == null) return edgeGateway(up)
            val latency = if (ms < 1) "under 1 ms" else "${Math.round(ms)} ms"
            val l = loss ?: 0.0
            // No loss is said, not left out: a measured way out with nothing lost is the good case, and silence read as the number missing.
            val lost = when {
                l <= 0 -> ", no loss"
                Math.round(l) >= 1 -> ", ${Math.round(l)}% loss"
                else -> ", under 1% loss"
            }
            return "Internet up · $latency$lost"
        }
        /** Names by Unbound's own count since it started keeping one; blocked is what the threat lists stopped. [since] is said on the routers' page and not on the card. */
        fun edgeNames(answered: Int, refused: Int, since: String?): String =
            "DNS: $answered answered, $refused blocked" + (since?.let { " · started counting $it" } ?: "")
        /** The names the lists blocked most, each with how often. */
        fun edgeRefused(names: List<Pair<String, Int>>) = "Blocked most: " + names.joinToString(", ") { "${it.first} (${it.second})" }
        const val edgeNotListening = "Router logs not received: another program has the port."
        /**
         * A ROUTER WITH LESS MEMORY THAN IT NEEDS, one sentence per router,
         * under the card and first on its own page. Reported from a running
         * pool: "fleetwright-edge needs at least 4GB of ram otherwise it
         * crashes". Both sizes are the ones read, in bytes, said the way a
         * VM's memory is on these pages ([bytes]). The same words as iOS.
         */
        fun edgeShort(name: String, memory: Long, needs: Long) =
            "$name has ${Manage.bytes(memory)} of memory and needs ${Manage.bytes(needs)}. It crashes with less."
        /**
         * THE ONE BUTTON UNDER IT, named for what it does and with what
         * (asked for: "prompt users to one click fix"). For a pair where
         * both are short it is still one, with the larger of what they need.
         * What it costs is the line a rebuild already has
         * (HypervisorWords.MAKE_EDGE_AGAIN_FOOTER), not a second copy here.
         */
        fun edgeFix(needs: Long) = "Rebuild it with ${Manage.bytes(needs)}"
        /** The methods could not be read: unknown, which is not none (C-5). */
        const val methodsUnknown = "Couldn’t read which actions this Xen Orchestra offers."
        const val nothingOffered = "Nothing can be done to it in this state."

        /** In place of the actions on the pool's own machine. The same words as iOS. */
        fun holder(name: String) = "$name is the pool’s own machine; to replace it, use Make it again under Change what the fleet may use."
        const val seesNothing = "Nothing to show."
        fun limitedUser(user: String) = "Signed in as $user: showing only what Fleetwright may use."
        /**
         * The pool master's addresses as setup saw them, the management one
         * first: what to try when it stops answering on one. The same words
         * as iOS.
         */
        fun poolMaster(masters: List<String>): String {
            val first = masters.firstOrNull() ?: return ""
            val rest = masters.drop(1)
            return "Pool master: $first" + (if (rest.isEmpty()) "" else ", also ${rest.joinToString(", ")}")
        }
        const val tuneNeedsStopped = "vCPUs and memory change only while it is stopped."
        /** Who refused. Xen Orchestra's own refusal carries its name; one that never reached it does not, because saying it did would misattribute it. */
        fun refused(why: String) = "Xen Orchestra refused: $why"
        const val couldNotSend = "Couldn’t send the action."
        const val machineRefused = "One of your machines refused the action."
        const val slow = "Xen Orchestra didn’t answer in time. It may still be doing it."
        fun typePrompt(name: String) = "Type $name to confirm."
        /** THE CONSOLE (ConsolePage): offered for a running VM while this phone watches the pool itself. docs/manage.md, "The console". From away it is a chip naming the machine; the encryption is in the docs. */
        const val console = "Console"
        fun consoleAwayVia(host: String) = "Via $host"
        const val consoleAwayOpening = "Connecting through one of your machines…"
        fun consoleOpening(name: String) = "Opening the console of $name…"
        const val consoleShut = "Console closed. Your pool account may not have access to this machine."
        const val consoleEnded = "The console closed."
        fun consoleRefused(why: String) = "Couldn’t open the console: $why."
        const val openAgain = "Open again"
        const val keyboard = "Keyboard"
        const val ctrlAltDel = "Ctrl-Alt-Del"
        const val gone = "No longer listed. It may have been deleted or hidden from this account."
        const val lookAgain = "Look again"
        const val setUpAgain = "Set up again"
        const val changePolicy = "Change what the fleet may use"
        /** An admin's row, when the page shows none of the pool's pools or not every one this phone kept (XoReconnect.offered). */
        const val reconnectServers = "Reconnect its servers"
        /** On a storage's page, for an admin, when some of its connections are unplugged (XoReconnect.storageOffered): the same Reconnect, which plugs storage in after the servers. */
        const val reconnectStorage = "Reconnect its storage"
        /** A storage with [out] of its [of] connections unplugged, as its state. */
        fun storageOut(out: Int, of: Int) = "not connected on $out of $of host${if (of == 1) "" else "s"}"
        /** An admin's row, always: through the pool master, for a Xen Orchestra installed without the watchdog (XoWatchdog). */
        const val addWatchdog = "Add the reconnect watchdog"
        const val whatItIs = "What it is"
        const val howItIs = "How it is"
        const val whatItCanDo = "What it can do"
        fun resizeButton(cpus: Int, memoryGib: Int) = "Set to $cpus vCPU${if (cpus == 1) "" else "s"} and $memoryGib GiB"
        fun growButton(disk: String, toGib: Int) = "Grow $disk to $toGib GiB"

        /** A section of the pool's page. */
        fun heading(kind: Kind) = when (kind) {
            Kind.POOL -> "Pools"
            Kind.HOST -> "Hosts"
            Kind.VM -> "VMs"
            Kind.SR -> "Storage"
        }

        /** What a component is, on its own page. */
        fun kindTitle(kind: Kind) = when (kind) {
            Kind.POOL -> "Pool"
            Kind.HOST -> "Host"
            Kind.VM -> "VM"
            Kind.SR -> "Storage"
        }
    }
}
