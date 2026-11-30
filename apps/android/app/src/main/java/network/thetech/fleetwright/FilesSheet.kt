package network.thetech.fleetwright

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/**
 * Browsing a session's workspace from a phone.
 *
 * The last item on the roadmap, and the one it called "deliberately last —
 * largest new attack surface in the product". Everything that makes it safe is
 * on the host (docs/filesystem.md): the path is confined three times, the
 * container mounts one volume read-only and has no network.
 *
 * NOTHING HERE IS A SECURITY CONTROL, and this file should not read as though
 * it were — an app that validated paths would be an app somebody later trusted
 * to. What it is responsible for is the other half: not lying to the person
 * holding it. A refusal from the host is shown verbatim, because the host is
 * the only thing that knows why.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilesSheet(
    fleet: Fleet,
    session: String,
    host: String?,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var path by remember { mutableStateOf("") }
    var entries by remember { mutableStateOf<List<Fleet.Entry>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var reading by remember { mutableStateOf<Pair<String, String>?>(null) }
    var deleting by remember { mutableStateOf<Fleet.Entry?>(null) }
    /** Where a copy is going. Null when nobody is copying. */
    var copying by remember { mutableStateOf<Fleet.Entry?>(null) }
    var destination by remember { mutableStateOf("") }
    /** A new file being named, before it exists. */
    var creating by remember { mutableStateOf(false) }
    var newName by remember { mutableStateOf("") }
    /** The body being edited, alongside what was read, so Save can be offered
     *  only when they differ — a file opened and closed is never rewritten,
     *  which would change its mtime and show up as a modification nobody made. */
    var draft by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }

    suspend fun load() {
        loading = true
        val reply = fleet.files(session, path, host)
        loading = false
        if (!reply.ok) {
            // VERBATIM. The host distinguishes "no such directory" from "that
            // path leaves the workspace" from "this session has no workspace",
            // and each is a different thing to do next.
            problem = reply.text.ifBlank { "That directory could not be read." }
            entries = emptyList()
            return
        }
        problem = null
        // THE FIELD, NEVER THE TEXT. `entries` is data; `text` is a rendering
        // of it for a person, and an app that parsed the rendering would break
        // the first time somebody improved the wording.
        entries = reply.entries
    }

    LaunchedEffect(path) { load() }

    // A PAGE, NOT A SHEET (docs/design-system.md, one design for every
    // page): the workspace is a list of things, on the page's own ground
    // with a hairline between, and the title is where in it you are.
    FullScreen(title = if (path.isEmpty()) "Workspace" else path, onDismiss = onDismiss) {
        Hint(session)
        QuietButton("New file", onClick = { creating = true }, enabled = !saving)

        problem?.let { Hint(it, Design.Palette.bad.now) }

        if (loading && entries.isEmpty()) {
            CircularProgressIndicator(Modifier.padding(Design.Space.groupTight), color = Design.Palette.active.now)
        }

        // A PLAIN COLUMN, not a LazyColumn: the page already scrolls, and a
        // lazy list inside a scrolling page has no height to measure.
        Column(Modifier.fillMaxWidth()) {
            if (path.isNotEmpty()) {
                Text(
                    "⬆︎  Up",
                    style = Design.Style.body,
                    color = Design.Palette.ink.now,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clickable(role = Role.Button) { path = parentOf(path) }
                        .padding(vertical = Design.Space.inside),
                )
                RowHairline()
            }
            entries.forEachIndexed { i, entry ->
                if (i > 0) RowHairline()
                key(entry.name) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clickable(role = Role.Button) {
                                if (entry.isDirectory) {
                                    path = joinPath(path, entry.name)
                                } else {
                                    scope.launch {
                                        val reply = fleet.readFile(session, joinPath(path, entry.name), host)
                                        if (!reply.ok) {
                                            // "not text", "too big", "leaves the
                                            // workspace" — different facts, and
                                            // the host is what knows which.
                                            problem = reply.text.ifBlank { "That file could not be read." }
                                        } else {
                                            problem = null
                                            draft = reply.text
                                            reading = entry.name to reply.text
                                        }
                                    }
                                }
                            }
                            .padding(vertical = Design.Space.insideTight),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        // A symlink is drawn as what it is: the host may refuse
                        // to follow it out of the workspace, and somebody who
                        // can see it is a link is not surprised by that.
                        Text(if (entry.isDirectory) "📁" else if (entry.kind == "link") "🔗" else "📄")
                        Spacer(Modifier.padding(horizontal = Design.Space.hair))
                        Text(entry.name, Modifier.weight(1f), style = Design.Style.body, color = Design.Palette.ink.now)
                        if (!entry.isDirectory) {
                            Text(humanSize(entry.size), style = Design.Style.label, color = Design.Palette.inkDim.now)
                        }
                        QuietButton("Copy", onClick = {
                            copying = entry
                            // Prefilled with where it is, so the common case —
                            // a copy beside the original — is an edit rather
                            // than a retype.
                            destination = joinPath(path, entry.name) + ".copy"
                        })
                        IconButton(onClick = { deleting = entry }) {
                            Icon(Icons.Filled.Delete, contentDescription = "Delete ${entry.name}", tint = Design.Palette.bad.now)
                        }
                    }
                }
            }
            if (entries.isEmpty() && !loading && problem == null) {
                Hint("This directory is empty.")
            }
        }
    }

    reading?.let { (name, body) ->
        // AN EDITOR, NOT A VIEWER, and Save goes through the same
        // `writefile` the MCP server withholds by default. What makes that
        // consistent is that a person tapping Save has decided; an agent
        // reaching for it has not been asked. A page of its own: a file is
        // longer than a dialog, and its field sat under the keyboard there.
        FullScreen(title = name, onDismiss = { reading = null }) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                // MONOSPACED. This is source and output, and a proportional
                // font moves the columns somebody is reading. The page
                // scrolls, so the field grows with the file.
                textStyle = Design.Style.bodySmall.copy(fontFamily = FontFamily.Monospace),
                colors = fleetFieldColors(),
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight), verticalAlignment = Alignment.CenterVertically) {
                PrimaryButton(
                    "Save",
                    enabled = !saving && draft != body,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        val target = joinPath(path, name)
                        val toWrite = draft
                        reading = null
                        scope.launch {
                            saving = true
                            val reply = fleet.writeFile(session, target, toWrite, host)
                            saving = false
                            if (!reply.ok) problem = reply.text.ifBlank { "That could not be written." }
                            load()
                        }
                    },
                )
                QuietButton("Close", onClick = { reading = null })
            }
        }
    }

    if (creating) {
        FullScreen(title = "New file", onDismiss = { creating = false; newName = "" }) {
            Hint("Relative to this directory. Sub/directories are created as needed.")
            OutlinedTextField(value = newName, onValueChange = { newName = it }, singleLine = true, colors = fleetFieldColors(), modifier = Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight), verticalAlignment = Alignment.CenterVertically) {
                PrimaryButton("Create", modifier = Modifier.weight(1f), onClick = {
                    val name = newName
                    creating = false
                    newName = ""
                    if (name.isNotBlank()) {
                        scope.launch {
                            // Created empty, then opened. The failure that
                            // matters — a name the host refuses — should happen
                            // before somebody has typed a page into it.
                            saving = true
                            val reply = fleet.writeFile(session, joinPath(path, name), "", host)
                            saving = false
                            if (!reply.ok) problem = reply.text.ifBlank { "That could not be created." }
                            load()
                        }
                    }
                })
                QuietButton("Cancel", onClick = { creating = false; newName = "" })
            }
        }
    }

    copying?.let { source ->
        FullScreen(title = "Copy ${source.name}", onDismiss = { copying = null; destination = "" }) {
            // Relative to the WORKSPACE ROOT, not to here. Guessing
            // wrong puts somebody's file one directory off, and the
            // host cannot know which they meant.
            Hint("Relative to the workspace root, not to this directory.")
            OutlinedTextField(value = destination, onValueChange = { destination = it }, singleLine = true, colors = fleetFieldColors(), modifier = Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight), verticalAlignment = Alignment.CenterVertically) {
                PrimaryButton("Copy", modifier = Modifier.weight(1f), onClick = {
                    val from = joinPath(path, source.name)
                    val to = destination
                    copying = null
                    destination = ""
                    if (to.isNotBlank()) {
                        scope.launch {
                            val reply = fleet.copyFile(session, from, to, host)
                            if (!reply.ok) problem = reply.text.ifBlank { "That could not be copied." }
                            load()
                        }
                    }
                })
                QuietButton("Cancel", onClick = { copying = null; destination = "" })
            }
        }
    }

    deleting?.let { target ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete ${target.name}?") },
            // NOT RECOVERABLE, and said plainly. `forget` keeps a session for
            // seven days; this keeps nothing, which is the whole reason there
            // is a confirmation here at all. The contrast with Forget is the
            // reason for the dialog, not its text.
            text = { Text("This can't be undone.") },
            confirmButton = {
                QuietButton("Delete", destructive = true, onClick = {
                    val entry = target
                    deleting = null
                    scope.launch {
                        val reply = fleet.deleteFile(session, joinPath(path, entry.name), host)
                        if (!reply.ok) problem = reply.text.ifBlank { "That could not be deleted." }
                        load()
                    }
                })
            },
            dismissButton = { QuietButton("Cancel", onClick = { deleting = null }) },
        )
    }
}

// Paths, for display only.
//
// These build the string sent to the host. They are NOT a security check — the
// host confines the path three times and is the only thing that can, since a
// symlink is invisible from here. A `..` guard in this file would be something
// for somebody to rely on later.

private fun joinPath(base: String, name: String): String = if (base.isEmpty()) name else "$base/$name"

private fun parentOf(p: String): String = p.substringBeforeLast('/', "")

private fun humanSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${bytes / 1024} KB"
    else -> String.format("%.1f MB", bytes / 1_048_576.0)
}
