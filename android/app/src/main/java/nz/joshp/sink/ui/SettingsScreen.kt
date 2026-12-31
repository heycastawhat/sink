package nz.joshp.sink.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.BrightnessAuto
import androidx.compose.material.icons.outlined.BugReport
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DarkMode
import androidx.compose.material.icons.outlined.FolderOff
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.LightMode
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.SystemUpdate
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.ButtonDefaults
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.res.stringResource
import nz.joshp.sink.R
import io.github.ingoau.errata.Errata
import kotlinx.coroutines.launch
import nz.joshp.sink.BuildConfig
import nz.joshp.sink.data.Settings

@Composable
fun SettingsScreen(
    settings: Settings,
    vm: NotesViewModel,
    serverUrl: String,
    onBack: (() -> Unit)? = null,
    /** Asks GitHub for a newer APK; returns a message to show, or null when it's showing the update itself. */
    onCheckForUpdates: suspend () -> String? = { null },
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberHaptics()
    val dynamicColor by settings.dynamicColor.collectAsState(initial = false)
    val hideFoldered by settings.hideFoldered.collectAsState(initial = false)
    val themeMode by settings.themeMode.collectAsState(initial = "auto")
    val queuedEdits by vm.queuedEdits.collectAsStateWithLifecycle()
    var checking by remember { mutableStateOf(false) }

    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.surfaceContainerLowest)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .navigationBarsPadding()
            .padding(bottom = 16.dp),
    ) {
        ScreenTitle("Settings", onBack = onBack)
        Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Card("Appearance") {
                Text("Theme", style = MaterialTheme.typography.titleSmall)
                SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                    val modes = listOf(
                        Triple("auto", "System", Icons.Outlined.BrightnessAuto),
                        Triple("light", "Light", Icons.Outlined.LightMode),
                        Triple("dark", "Dark", Icons.Outlined.DarkMode),
                    )
                    modes.forEachIndexed { i, (mode, label, icon) ->
                        SegmentedButton(
                            selected = themeMode == mode,
                            onClick = {
                                if (themeMode != mode) haptics.tick()
                                scope.launch { settings.setThemeMode(mode) }
                            },
                            shape = SegmentedButtonDefaults.itemShape(i, modes.size),
                            icon = { Icon(icon, null, Modifier.size(SegmentedButtonDefaults.IconSize)) },
                        ) { Text(label) }
                    }
                }
                ToggleRow(Icons.Outlined.Palette, "Use wallpaper colours", "Off keeps the Sink purple theme.", dynamicColor) {
                    scope.launch { settings.setDynamicColor(it) }
                }
            }

            Card("Notes") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconBadge(Icons.Outlined.CloudOff)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text("Sync queue", style = MaterialTheme.typography.titleSmall)
                        Text(
                            if (queuedEdits == 0) stringResource(R.string.sync_all_synced)
                            else stringResource(R.string.sync_waiting, queuedEdits, stringResource(if (queuedEdits == 1) R.string.sync_edit else R.string.sync_edits)),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (queuedEdits == 0) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
                        )
                    }
                }
                ToggleRow(
                    Icons.Outlined.FolderOff,
                    "Keep filed notes in their folders",
                    "Home shows only notes that aren't in a folder, and each folder only its own, not its subfolders'. Search still finds everything.",
                    hideFoldered,
                ) {
                    scope.launch { settings.setHideFoldered(it) }
                }
            }

            Card("AI assistants") {
                Text(
                    "Let Claude, ChatGPT, Poke or another assistant search and write your notes. Add a custom connector (MCP server) " +
                        "with this URL; you'll sign in and approve it.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                val url = "$serverUrl/mcp"
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(MaterialTheme.colorScheme.surfaceContainerHighest)
                        .padding(start = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Hub, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.width(10.dp))
                    Text(url, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), modifier = Modifier.weight(1f))
                    IconButton(onClick = {
                        haptics.confirm()
                        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Sink MCP", url))
                        Toast.makeText(context, "Copied", Toast.LENGTH_SHORT).show()
                    }) { Icon(Icons.Outlined.ContentCopy, "Copy connector URL") }
                }
                Text(
                    "Revoke assistants and other devices from Settings in Sink on the web.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Card("App") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconBadge(Icons.Outlined.SystemUpdate)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text("Version ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.titleSmall)
                        Text("New versions come from GitHub releases.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                OutlinedButton(
                    enabled = !checking,
                    onClick = {
                        haptics.tick()
                        checking = true
                        scope.launch {
                            onCheckForUpdates()?.let { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
                            checking = false
                        }
                    },
                ) { Text(if (checking) "Checking…" else "Check for updates") }
            }

            Card("Developer") {
                var errata by remember { mutableStateOf(Errata.isEnabled(context)) }
                ToggleRow(
                    Icons.Outlined.BugReport,
                    "Errata",
                    "Write notes about bugs and ideas for Sink itself, and send them to your Errata server. This device only.",
                    errata,
                ) {
                    Errata.setEnabled(context, it)
                    errata = Errata.isEnabled(context)
                }
                if (errata) {
                    val writeErrataNote = LocalErrataNote.current
                    Text(
                        "The first time, it asks for a connection code: Add device in your Errata project. \"Note about Sink\" is also in " +
                            "the menus of Notes and each note, and at the top of Todos. Screenshots and recordings can be shared to Errata.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedButton(onClick = { haptics.tick(); writeErrataNote() }) { Text("Write a note") }
                }
            }

            Card("Account") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconBadge(Icons.Outlined.Dns)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text("Server", style = MaterialTheme.typography.titleSmall)
                        Text(serverUrl, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                OutlinedButton(
                    onClick = { haptics.reject(); scope.launch { vm.logout() } },
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.5f)),
                ) {
                    Icon(Icons.AutoMirrored.Outlined.Logout, null)
                    Spacer(Modifier.width(8.dp))
                    Text("Sign out")
                }
            }
        }
    }
}

@Composable
private fun Card(title: String, content: @Composable ColumnScope.() -> Unit) {
    Surface(shape = RoundedCornerShape(24.dp), color = MaterialTheme.colorScheme.surfaceContainerLow, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold))
            content()
        }
    }
}

@Composable
fun ToggleRow(icon: ImageVector?, title: String, sub: String, checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    val haptics = rememberHaptics()
    // The whole row flips the switch, not just the switch itself: a much bigger target, and one announcement for TalkBack.
    Row(
        Modifier
            .clip(RoundedCornerShape(16.dp))
            .toggleable(checked, enabled = enabled, role = Role.Switch) {
                haptics.toggle(it)
                onChange(it)
            }
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            IconBadge(icon)
            Spacer(Modifier.width(12.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleSmall)
            Text(sub, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Spacer(Modifier.width(12.dp))
        Switch(
            checked = checked,
            onCheckedChange = null,
            // The check in the thumb is Material 3's cue for "on" without relying on colour.
            thumbContent = if (checked) ({ Icon(Icons.Outlined.Check, null, Modifier.size(SwitchDefaults.IconSize)) }) else null,
            enabled = enabled,
        )
    }
}

@Composable
private fun IconBadge(icon: ImageVector) {
    Box(
        Modifier
            .size(36.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.secondaryContainer),
        Alignment.Center,
    ) { Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSecondaryContainer) }
}
