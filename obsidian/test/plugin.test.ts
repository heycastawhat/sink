import { afterEach, expect, mock, test } from "bun:test";
import { bridge, server, type Server } from "./helpers";
import type { Http } from "../src/api";

// The plugin itself, on a stand-in for the parts of Obsidian it uses: a vault in memory, and requestUrl into a real server.
class TAbstractFile {
  constructor(public path: string) {}
}
class TFile extends TAbstractFile {
  stat = { mtime: ++clock, size: 0 };
  data = new Uint8Array();
}
class TFolder extends TAbstractFile {}
class El {
  [k: string]: unknown;
  constructor(public app: unknown) {}
  addClass() {}
  setText() {}
  setAttr() {}
}
class Plugin {
  constructor(public app: App, private disk: { json: string | null }) {}
  addStatusBarItem = () => new El(null);
  addSettingTab() {}
  addCommand() {}
  registerDomEvent() {}
  registerEvent() {}
  registerInterval() {}
  registerObsidianProtocolHandler(_: string, fn: (p: { code: string }) => void) {
    this.app.signIn = fn;
  }
  loadData = async () => (this.disk.json ? JSON.parse(this.disk.json) : null);
  saveData = async (d: unknown) => void (this.disk.json = JSON.stringify(d));
}
// As in Obsidian (1.8.10): every path in a vault has been through this, whatever the file is called on disk.
const normalizePath = (path: string) => path.replace(/\u00a0|\u202f/g, " ").normalize("NFC");
let clock = 0;
let http: Http;
const notices: string[] = [];
mock.module("obsidian", () => ({
  TAbstractFile,
  TFile,
  TFolder,
  Plugin,
  PluginSettingTab: class extends El { display() {} },
  Modal: El,
  Setting: El,
  Notice: class { constructor(text: string) { notices.push(text); } },
  Platform: { isMobile: false },
  requestUrl: (req: Parameters<Http>[0]) => http(req),
  debounce: (fn: () => void) => fn,
}));

class App {
  files = new Map<string, TAbstractFile>();
  on: Record<string, (f: TAbstractFile, old: string) => void> = {};
  loadLocalStorage = (key: string) => JSON.parse(localStorage.getItem(`app-${key}`) ?? "null");
  saveLocalStorage = (key: string, data: unknown) => localStorage.setItem(`app-${key}`, JSON.stringify(data));
  /** Whether the disk is one where A.md and a.md are one file (Windows, a Mac, Android). */
  ignoreCase = false;
  private taken = (path: string) => [...this.files.keys()].some((p) => p === path || (this.ignoreCase && p.toLowerCase() === path.toLowerCase()));
  signIn!: (p: { code: string }) => void;
  workspace = { onLayoutReady: (fn: () => void) => fn(), getActiveFile: () => null };
  fileManager = { trashFile: async (f: TFile) => void this.files.delete(f.path) };
  vault = {
    configDir: ".obsidian",
    adapter: { stat: async (path: string) => (this.files.get(path) as TFile | undefined)?.stat ?? null },
    on: (type: string, fn: (f: TAbstractFile, old: string) => void) => (this.on[type] = fn),
    getFiles: () => [...this.files.values()].filter((f) => f instanceof TFile),
    getAbstractFileByPath: (path: string) => this.files.get(path) ?? null,
    read: async (f: TFile) => new TextDecoder().decode(f.data),
    readBinary: async (f: TFile) => f.data.slice().buffer,
    getAllLoadedFiles: () => [...this.files.values()],
    createFolder: async (path: string) => {
      if (this.taken(normalizePath(path))) throw new Error("Folder already exists.");
      this.files.set(normalizePath(path), new TFolder(normalizePath(path)));
    },
    rename: async (f: TAbstractFile, to: string) => {
      if (this.taken(to) && f.path.toLowerCase() !== to.toLowerCase()) throw new Error("Destination file already exists!");
      this.renameFolder(f.path, to);
    },
    create: async (path: string, data: string | ArrayBuffer) => {
      if (this.taken(normalizePath(path))) throw new Error("File already exists.");
      this.put(normalizePath(path), data);
    },
    createBinary: async (path: string, data: ArrayBuffer) => this.vault.create(path, data),
    process: async (f: TFile, fn: (now: string) => string) => this.put(f.path, fn(new TextDecoder().decode(f.data))),
  };

  put(path: string, data: string | ArrayBuffer) {
    const f = new TFile(path);
    f.data = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    f.stat.size = f.data.length;
    this.files.set(path, f);
  }

  /** As Obsidian does it: everything inside moves, then the folder's own event is heard. */
  renameFolder(from: string, to: string) {
    const inside = [...this.files.values()].filter((f) => f.path === from || f.path.startsWith(from + "/"));
    for (const f of inside) {
      this.files.delete(f.path);
      f.path = to + f.path.slice(from.length);
      this.files.set(f.path, f);
    }
    for (const f of inside) this.on.rename?.(f, from + f.path.slice(to.length));
  }
}

const running: { onunload(): void }[] = [];
afterEach(() => {
  for (const p of running.splice(0)) p.onunload();
  notices.length = 0;
});

/** Starts the plugin on a vault, with what's in its data.json. */
async function start(app: App, disk: { json: string | null }, storage = new Map<string, string>()) {
  // Not a literal: the plugin is typed against the browser's globals, and the tests against Bun's.
  const main = "../main";
  const { default: SinkPlugin } = await import(main);
  Object.assign(globalThis, {
    window: { setInterval: () => 0 },
    document: {},
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
  });
  const p = new SinkPlugin(app, disk);
  running.push(p);
  await p.onload();
  await p.syncNow();
  return p;
}
const settings = (s: Server, folder = "") => ({ json: JSON.stringify({ server: "http://127.0.0.1:9", token: s.token, folder }) as string | null });

test("renaming or moving the synced folder doesn't delete its notes on the server", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("a.md", "a");
  await s.edit("Work/b.md", "b");
  const app = new App();
  const p = await start(app, settings(s, "Sink"));
  expect([...app.files.keys()].sort()).toEqual(["Sink", "Sink/Work", "Sink/Work/b.md", "Sink/a.md"]);
  app.renameFolder("Sink", "Notes");
  await p.syncNow();
  expect(s.paths()).toEqual(["Work/b.md", "a.md"]);
  app.put("Notes/new.md", "still syncing");
  await p.syncNow();
  expect(s.read("new.md")).toBe("still syncing");
});

test("a synced folder renamed during a sync isn't made again under its old name", async () => {
  const s = server();
  await s.edit("a.md", "a");
  await s.edit("b.md", "b");
  http = bridge(s);
  const app = new App();
  const p = await start(app, settings(s, "Sink"));
  await s.edit("c.md", "c");
  http = bridge(s, (req) => {
    if (req.url.endsWith("c.md") && app.files.has("Sink")) app.renameFolder("Sink", "Notes");
  });
  await p.syncNow();
  await p.syncNow();
  expect(s.paths()).toEqual(["a.md", "b.md", "c.md"]);
  expect([...app.files.keys()].sort()).toEqual(["Notes", "Notes/a.md", "Notes/b.md", "Notes/c.md"]);
});

test("a synced folder that's gone when Obsidian starts stops the sync instead of emptying the server", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("a.md", "a");
  const disk = settings(s, "Sink");
  const storage = new Map();
  const app = new App();
  (await start(app, disk, storage)).onunload();
  // Renamed in a file manager, with Obsidian closed.
  app.on = {};
  app.renameFolder("Sink", "Notes");
  const p = await start(app, disk, storage);
  expect(s.paths()).toEqual(["a.md"]);
  expect(p.statusText()).toBe("sync failed");
  expect(notices.join()).toContain('"Sink"');
  await p.setFolder("Notes");
  await p.syncNow();
  expect(p.statusText()).toBe("synced");
  expect(s.paths()).toEqual(["a.md"]);
});

test("the plugin's data reaching another device before the notes do doesn't delete them", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("a.md", "a");
  await s.edit("b.md", "b");
  const disk = settings(s);
  await start(new App(), disk);
  // The phone gets .obsidian/ and one of the notes from the same sync tool; the other is still on its way.
  const phone = new App();
  phone.put("a.md", "a");
  await start(phone, disk);
  expect(s.paths()).toEqual(["a.md", "b.md"]);
  expect([...phone.files.keys()].sort()).toEqual(["a.md", "b.md"]);
});

test("a device whose data.json was replaced by another's still knows what it synced itself", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("a.md", "a");
  await s.edit("b.md", "b");
  // .obsidian/ is shared by a sync tool; what the notes hold on the phone lags behind.
  const disk = settings(s);
  const [laptop, phone] = [{ app: new App(), storage: new Map() }, { app: new App(), storage: new Map() }];
  (await start(phone.app, disk, phone.storage)).onunload();
  const p = await start(laptop.app, disk, laptop.storage);
  laptop.app.put("a.md", "a, edited on the laptop");
  laptop.app.files.delete("b.md");
  await p.syncNow();
  p.onunload();
  expect(s.paths()).toEqual(["a.md"]);
  await start(phone.app, disk, phone.storage);
  expect([...phone.app.files.keys()]).toEqual(["a.md"]);
  expect(s.paths()).toEqual(["a.md"]);
  expect(s.read("a.md")).toBe("a, edited on the laptop");

  // The vault made again on the phone, its notes still on their way: they aren't deletions.
  const again = new App();
  (await start(new App(), disk, laptop.storage)).onunload();
  await start(again, disk, phone.storage);
  expect([...again.files.keys()]).toEqual(["a.md"]);
  expect(s.paths()).toEqual(["a.md"]);
});

test("a list of synced files too long for local storage is dropped, not left out of date, and data.json is still saved", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("a.md", "a");
  await s.edit("b.md", "b");
  const disk = settings(s);
  // Holds two notes' worth, as a browser's holds some 30,000.
  const storage = new (class extends Map<string, string> {
    override set(k: string, v: string) {
      if (v.length > 330) throw new DOMException("quota", "QuotaExceededError");
      return super.set(k, v);
    }
  })();
  const app = new App();
  const p = await start(app, disk, storage);
  expect(JSON.parse(storage.get("app-sink-synced")!).files).toHaveProperty(["a.md"]);
  app.put("c.md", "c");
  await p.syncNow();
  expect(p.statusText()).toBe("synced");
  expect(storage.get("app-sink-synced")).toBe("null");
  p.onunload();
  expect(Object.keys(JSON.parse(disk.json!).state.files).sort()).toEqual(["a.md", "b.md", "c.md"]);

  // Another device's data.json arrives, and a note here is still on its way: a merge, with nothing deleted.
  disk.json = JSON.stringify({ ...JSON.parse(disk.json!), device: "another" });
  app.files.delete("b.md");
  await start(app, disk, storage);
  expect(s.paths()).toEqual(["a.md", "b.md", "c.md"]);
  expect([...app.files.keys()].sort()).toEqual(["a.md", "b.md", "c.md"]);
});

test("a note deleted while Obsidian was closed is still deleted on the server", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("a.md", "a");
  await s.edit("b.md", "b");
  const disk = settings(s);
  const storage = new Map();
  const app = new App();
  (await start(app, disk, storage)).onunload();
  app.files.delete("b.md");
  await start(app, disk, storage);
  expect(s.paths()).toEqual(["a.md"]);
});

test("a sync left over from the last account doesn't sign the new one out", async () => {
  const s = server();
  http = bridge(s);
  const app = new App();
  const p = await start(app, settings(s));
  Object.assign(p, { tab: { display() {} } });
  let answer!: () => void;
  const slow = new Promise<void>((r) => (answer = r));
  const next = s.auth.issueToken("next", "owner");
  http = async (req) => {
    if (req.url.endsWith("/exchange")) return { status: 200, text: JSON.stringify({ token: next }), arrayBuffer: new ArrayBuffer(0) };
    if (req.url.endsWith("/scan") && !req.headers.authorization!.includes(next)) await slow;
    return bridge(s)(req);
  };
  const old = p.syncNow();
  await p.signOut();
  p.data.login = { verifier: "v", server: p.data.server, at: Date.now() };
  app.signIn({ code: "c" });
  await Bun.sleep(5);
  expect(p.data.token).toBe(next);
  answer();
  await old;
  expect(p.data.token).toBe(next);
  expect(notices.join()).not.toContain("you've been signed out");
});

test("names Obsidian spells its own way (a Mac's accents, its screenshots) sync as one file each", async () => {
  const s = server();
  http = bridge(s);
  const [note, shot] = ["Cafe\u0301/Mu\u0308sli.md", "Cafe\u0301/Screenshot at 5.00.00\u202fPM.png"];
  await s.edit(note, "oats");
  await s.edit(shot, "png");
  const app = new App();
  const p = await start(app, settings(s));
  await p.syncNow();
  expect(p.statusText()).toBe("synced");
  expect(s.paths()).toEqual([note, shot].sort());
  const here = [...app.files.keys()].filter((f) => f.includes("/"));
  expect(here.sort()).toEqual(["Caf\u00e9/M\u00fcsli.md", "Caf\u00e9/Screenshot at 5.00.00 PM.png"]);

  // Edits, new notes beside them and deletions all reach the files that are there.
  app.put("Caf\u00e9/M\u00fcsli.md", "oats, nuts");
  app.put("Caf\u00e9/new.md", "new");
  app.files.delete("Caf\u00e9/Screenshot at 5.00.00 PM.png");
  await p.syncNow();
  expect(s.read(note)).toBe("oats, nuts");
  expect(s.paths()).toEqual([note, "Cafe\u0301/new.md"].sort());
  await s.edit(note, "oats, nuts, milk");
  await p.syncNow();
  expect(new TextDecoder().decode((app.files.get("Caf\u00e9/M\u00fcsli.md") as TFile).data)).toBe("oats, nuts, milk");
  expect(p.statusText()).toBe("synced");
});

for (const ignoreCase of [true, false])
  test(`names whose case changed on the server change here, ${ignoreCase ? "where case doesn't matter" : "and where it does"}`, async () => {
    const s = server();
    http = bridge(s);
    await s.edit("shopping.md", "milk");
    await s.edit("work/plan.md", "plan");
    await s.edit("work/deep/more.md", "more");
    const app = new App();
    app.ignoreCase = ignoreCase;
    const p = await start(app, settings(s));
    app.put("work/plan.md", "plan, edited here");
    await s.vault.move("shopping.md", "Shopping.md");
    await s.edit("Shopping.md", "milk, eggs");
    await s.vault.move("work", "Work");
    await p.syncNow();
    expect(p.statusText()).toBe("synced");
    const notes = ["Shopping.md", "Work/deep/more.md", "Work/plan.md"];
    expect([...app.files.keys()].filter((f) => f.endsWith(".md")).sort()).toEqual(notes);
    expect(new TextDecoder().decode((app.files.get("Shopping.md") as TFile).data)).toBe("milk, eggs");
    expect(s.paths()).toEqual(notes);
    expect(s.read("Work/plan.md")).toBe("plan, edited here");
    expect(p.data.state.renames).toEqual([]);
    expect(s.has(".trash")).toBe(false);
    await p.syncNow();
    expect(p.last).toMatchObject({ pulled: 0, pushed: 0, deleted: 0, errors: [] });
  });

test("a note left behind in a folder whose case changed for the rest isn't deleted", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("work/a.md", "a");
  await s.edit("work/b.md", "b");
  const app = new App();
  app.ignoreCase = true;
  const p = await start(app, settings(s));
  await s.vault.move("work/a.md", "Work/a.md");
  await p.syncNow();
  await p.syncNow();
  expect(p.statusText()).toBe("synced");
  expect([...app.files.keys()].sort()).toEqual(["Work", "Work/a.md", "Work/b.md"]);
  expect(s.paths()).toEqual(["Work/a.md", "Work/b.md"]);
  expect(s.has(".trash")).toBe(false);
});

test("a server that already has both spellings of a name keeps both", async () => {
  const s = server();
  http = bridge(s);
  await s.edit("Cafe\u0301.md", "a Mac's");
  await s.edit("Caf\u00e9.md", "the vault's");
  const app = new App();
  const p = await start(app, settings(s));
  await p.syncNow();
  // Only one can be in the vault, so it says which is left out.
  expect(p.statusText()).toBe("1 problem");
  expect(p.last.errors[0].path).toBe("Cafe\u0301.md");
  expect(s.read("Cafe\u0301.md")).toBe("a Mac's");
  expect(s.read("Caf\u00e9.md")).toBe("the vault's");
  expect([...app.files.keys()]).toEqual(["Caf\u00e9.md"]);

  // Doing as it says settles it, whichever of the two is renamed.
  expect(p.last.errors[0].message).toContain("Rename either one");
  await s.vault.move("Caf\u00e9.md", "Tea.md");
  await p.syncNow();
  expect(p.statusText()).toBe("synced");
  const text = (path: string) => new TextDecoder().decode((app.files.get(path) as TFile).data);
  expect([text("Caf\u00e9.md"), text("Tea.md")]).toEqual(["a Mac's", "the vault's"]);
  expect(s.paths()).toEqual(["Cafe\u0301.md", "Tea.md"]);
});

for (const gone of ["Cafe\u0301.md", "Caf\u00e9.md"])
  test(`the same note under both spellings is settled by deleting ${gone.length === 8 ? "the one Obsidian uses" : "the other"}`, async () => {
    const s = server();
    http = bridge(s);
    await s.edit("Cafe\u0301.md", "menu");
    await s.edit("Caf\u00e9.md", "menu");
    const app = new App();
    const p = await start(app, settings(s));
    expect(p.last.errors[0].message).toContain("Delete either one");
    expect(s.paths()).toHaveLength(2);
    await s.vault.trash(gone);
    await p.syncNow();
    expect(p.statusText()).toBe("synced");
    expect(p.last).toMatchObject({ pulled: 0, pushed: 0, deleted: 0 });
    expect(app.files.has("Caf\u00e9.md")).toBe(true);
    expect(s.paths()).toHaveLength(1);
  });
