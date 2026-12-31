import { config } from "./config";
import { openDb } from "./db";
import { Auth } from "./auth";
import { Oidc } from "./oidc";
import { createApp } from "./app";
import { Backups } from "./backup";
import { Vault } from "./notes";
import { EmailIngest } from "./email";
import { PluginHost } from "./plugins";
import { builtinPlugins } from "./builtin";
import { Users } from "./users";
import { sendReminders, vapidKeys, webPush } from "./push";
import { extractTools } from "./extract";
import { liveFor, liveSocket } from "./live";

const db = openDb(config.dbPath);
const vault = new Vault(db, config.notesDir, config.timeZone);
for (const key of ["issuer", "clientId"] as const) {
  if (!config.oidc[key]) throw new Error(`Set SINK_OIDC_${key.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()}`);
}
const addedInSettings = !!db.query("SELECT 1 FROM allowed_users").get();
if (!config.oidc.allowedUsers.length && !config.oidc.allowedGroups.length && !config.oidc.allowAnyone && !addedInSettings) {
  throw new Error(
    "Nobody could sign in: set SINK_OIDC_ALLOWED_USERS (your username, sub or verified email) or SINK_OIDC_ALLOWED_GROUPS. " +
      "SINK_OIDC_ALLOW_ANY_USER=true lets every account at the provider in.",
  );
}
if (!config.publicUrls.length) throw new Error("Set SINK_PUBLIC_URLS (comma-separated origins Sink is reached on)");
if (config.errataUrl && !/^https?:$/.test(URL.parse(config.errataUrl)?.protocol ?? "")) {
  throw new Error("SINK_ERRATA_URL must be a full address, e.g. https://errata.example.com");
}
if (config.imap.host && !config.imap.authservId) {
  // Without it, a mail host that adds no Authentication-Results of its own would leave a forged one on top.
  throw new Error("Set SINK_IMAP_AUTHSERV_ID to your mail server's name in Authentication-Results (e.g. mx.google.com)");
}
const auth = new Auth(db);
const oidc = new Oidc(config.oidc);

// Left alone, a promise nobody waits for that fails (in a plugin, say) ends the process. A failure while starting up
// still does: that's this module's own.
process.on("unhandledRejection", (err) => console.error("[sink] unhandled rejection:", err));
const plugins = new PluginHost(vault, { timeZone: config.timeZone, dir: config.pluginsDir, disabled: config.pluginsDisabled });
await plugins.load(builtinPlugins());
const users = new Users(db, { db, vault }, {
  dir: config.usersDir,
  timeZone: config.timeZone,
  scanMs: config.notesScanSeconds * 1000,
  backupKeep: config.backupKeep,
});
const app = createApp({ db, vault, plugins, users, auth, oidc, config });
vault.start(config.notesScanSeconds * 1000);
let email: EmailIngest | null = null;
if (config.imap.host) {
  email = new EmailIngest(
    config.imap,
    {
      vault,
      allowedFrom: config.imap.allowedFrom,
      authservId: config.imap.authservId,
      timeZone: config.timeZone,
      maxUploadBytes: config.maxUploadBytes,
    },
    db,
  );
  email.start();
}
const backups = new Backups(db, config.backupDir, config.backupKeep);
backups.start();
const purgeTrash = () =>
  Promise.all([vault.purgeTrash(config.trashDays), users.purgeTrash(config.trashDays)]).catch((err) =>
    console.warn(`[notes] trash purge failed: ${err.message}`),
  );
void purgeTrash();
const trashTimer = setInterval(purgeTrash, 60 * 60 * 1000);
const push = webPush(vapidKeys(db), config.publicUrls[0]!);
const remind = () => sendReminders(users.all().map((s) => s.db), push).catch((err) => console.warn(`[push] reminders failed: ${err.message}`));
const remindTimer = setInterval(remind, 30 * 1000);

const server = Bun.serve({
  port: config.port,
  fetch: app.fetch,
  websocket: liveSocket,
  // Bun's most. Its default drops a request after 10s without an answer: exporting a big vault, a slow sign-in provider.
  idleTimeout: 255,
  maxRequestBodySize: config.maxUploadBytes + 1024 * 1024,
});

console.log(
  `[sink] listening on :${server.port}, data in ${config.dataDir}, notes in ${config.notesDir}, ` +
    `email ${config.imap.host ? config.imap.user : "off"}, attachment text ${extractTools.join(" + ") || "off"}`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    // Notes being edited live are written a moment after typing stops: write them now (a few seconds at most).
    await Promise.race([Promise.all(users.all().map((s) => liveFor(s.vault).stop())).catch(() => {}), Bun.sleep(3000)]);
    vault.stop();
    users.stop();
    plugins.stop();
    void email?.stop();
    backups.stop();
    clearInterval(trashTimer);
    clearInterval(remindTimer);
    server.stop();
    db.close();
    process.exit(0);
  });
}
