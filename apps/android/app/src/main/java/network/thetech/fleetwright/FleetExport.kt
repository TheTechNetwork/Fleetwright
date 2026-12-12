package network.thetech.fleetwright

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * A COPY OF THIS FLEET, for its admin to keep somewhere other than Cloudflare
 * (`GET /api/tenant/export`, src/fleet/coordinator/tenant-export.js).
 *
 * WHY IT IS ON THE PHONE. The admin token is gone, so the only way to the
 * export is a signed-in admin's device credential, and the copy has to be
 * taken before the release that moves the fleet to being one tenant of
 * several. Nothing else asked for it, so without this a person would need a
 * terminal and a credential they cannot see.
 *
 * WHAT IT KEEPS IS WHAT CAME. The reply is written to the file unchanged: the
 * copy is the fleet's, and a phone that re-encoded it would be keeping its own
 * reading of it. It is checked first, so a reply that is not a copy (a
 * refusal, a proxy's error page) is never offered as one, and it is written
 * beside its name and renamed into place in a folder of its own, so a write
 * that fails leaves nothing behind and a second copy replaces the first.
 *
 * The same words as iOS (test/helpers/fleet-export-words.js).
 */
object FleetExport {
    const val BUTTON = "Export a copy of this fleet"
    const val ABOUT = "Its people, machines and settings as one file, without credentials, to keep somewhere other than Cloudflare."
    const val WORKING = "Taking a copy…"
    const val NOT_ADMIN = "Only an admin can take a copy of this fleet."
    const val NOT_TAKEN = "The copy was not taken."
    const val NOT_A_COPY = "The reply was not a copy of this fleet."

    /** The one folder res/xml/fleet_exports.xml lets the share sheet read. */
    private const val FOLDER = "fleet-export"

    /** What a reply comes to. */
    sealed interface Outcome {
        /** A copy: how many rows it holds, how many it names as left out, and the fleet's short name when it has one. */
        data class Taken(val rows: Int, val withheld: Int, val slug: String?) : Outcome

        /** Refused because this person is not an admin. */
        object NotAdmin : Outcome

        /** Anything else, with the reason to show under "not taken". */
        data class Failed(val why: String) : Outcome
    }

    /** What the row says, now. */
    sealed interface Said {
        object Working : Said
        data class Taken(val sentence: String) : Said
        object Refused : Said
        data class Failed(val why: String) : Said
    }

    /**
     * The reply read as a copy, or as why it is not one. A copy has `ok`, its
     * rows as an object and what it left out as a list; a 403 is the one
     * refusal that is about this person.
     */
    fun outcome(status: Int, body: String): Outcome {
        if (status == 403) return Outcome.NotAdmin
        val reply = runCatching { JSONObject(body) }.getOrNull() ?: return Outcome.Failed(NOT_A_COPY)
        val rows = reply.optJSONObject("rows")
        val withheld = reply.optJSONArray("withheld")
        if (status !in 200..299 || reply.opt("ok") != true || rows == null || withheld == null) {
            val text = reply.optString("text").takeIf { it.isNotBlank() && it != "null" }
            return Outcome.Failed(text ?: NOT_A_COPY)
        }
        val slug = reply.optJSONObject("fleet")?.optString("slug")?.takeIf { it.isNotBlank() && it != "null" }
        return Outcome.Taken(rows.length(), withheld.length(), slug)
    }

    /**
     * The sentence for a copy taken. Credentials are left out of every copy
     * (tenant-export.js), and the rows it skipped are named inside it.
     */
    fun taken(rows: Int, withheld: Int): String {
        val copied = "Copied ${count(rows)}, with credentials left out."
        if (withheld <= 0) return copied
        return "$copied The copy names the ${count(withheld)} it skipped and why."
    }

    private fun count(n: Int): String = if (n == 1) "1 row" else "$n rows"

    /** `fleetwright-<the fleet's short name, or "fleet">-<the UTC date>.json`. */
    fun fileName(slug: String?, at: Instant): String {
        val named = slug.orEmpty().lowercase().filter { it in 'a'..'z' || it in '0'..'9' || it == '-' }
        val day = DateTimeFormatter.ISO_LOCAL_DATE.withZone(ZoneOffset.UTC).format(at)
        return "fleetwright-${named.ifEmpty { "fleet" }}-$day.json"
    }

    /**
     * The reply, unchanged, written beside its name and renamed into place, in
     * a folder emptied first. On any failure the folder is removed, so no part
     * of a copy is left on the phone.
     */
    fun write(cacheDir: File, body: String, name: String): File {
        val folder = File(cacheDir, FOLDER)
        folder.deleteRecursively()
        try {
            if (!folder.mkdirs()) throw IOException("There was nowhere on this phone to write the copy.")
            val partial = File(folder, "$name.partial")
            partial.writeText(body, Charsets.UTF_8)
            val file = File(folder, name)
            if (!partial.renameTo(file)) throw IOException("The copy could not be written on this phone.")
            return file
        } catch (e: Exception) {
            folder.deleteRecursively()
            throw e
        }
    }

    /** Remove whatever copy is waiting, which the next copy does anyway. */
    fun discard(cacheDir: File) {
        File(cacheDir, FOLDER).deleteRecursively()
    }

    /**
     * The system's share sheet for the file, so the copy can go to Files, Drive
     * or anywhere else the person keeps things. The chosen app is granted read
     * access to this one URI for this one share.
     */
    fun share(context: Context, file: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.exports", file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "application/json"
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newRawUri(file.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(Intent.createChooser(send, BUTTON))
    }

    /**
     * Ask for the copy, check it is one, write it unchanged, and offer it to
     * the share sheet. Nothing is written unless the reply is a copy, and a
     * write that fails leaves nothing.
     */
    suspend fun take(context: Context, settings: Settings): Said {
        val (status, body) = Fleet(settings).tenantExport()
            .getOrElse { return Said.Failed(it.message ?: "no answer") }
        return when (val read = outcome(status, body)) {
            Outcome.NotAdmin -> Said.Refused
            is Outcome.Failed -> Said.Failed(read.why)
            is Outcome.Taken -> {
                val file = withContext(Dispatchers.IO) {
                    runCatching { write(context.cacheDir, body, fileName(read.slug, Instant.now())) }
                }.getOrElse { return Said.Failed(it.message ?: "It could not be written on this phone.") }
                try {
                    share(context, file)
                } catch (e: ActivityNotFoundException) {
                    discard(context.cacheDir)
                    return Said.Failed("Nothing on this phone can take the file.")
                }
                Said.Taken(taken(read.rows, read.withheld))
            }
        }
    }
}
