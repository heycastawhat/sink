import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { openDb } from "./db";
import { Auth } from "./auth";
import { Oidc } from "./oidc";
import { createApp } from "./app";
import { liveFor, UPDATE } from "./live";
import { assistantWrites, parseLinks, rewriteLinks, Vault } from "./notes";

const make = () => {
  const dir = mkdtempSync(join(tmpdir(), "sink-review-"));
  return { dir, vault: new Vault(openDb(":memory:"), dir) };
};


test("a visitor's unclosed images don't stall the server", async () => {
  const { vault } = make();
  const auth = new Auth(vault.db);
  const oidc = new Oidc({ issuer: "https://a.test/", clientId: "c", clientSecret: "s", allowedUsers: [], allowedGroups: [], allowAnyone: true, name: "T" });
  const app = createApp({ db: vault.db, vault, auth, oidc, config: { secureCookies: false, maxUploadBytes: 1e6, webDir: undefined, publicUrls: ["https://sink.test"] } });
  const note = await vault.write("a.md", "hi", null);
  const share = (await (await app.request("/api/notes/share", { method: "POST", headers: { authorization: `Bearer ${auth.issueToken("t", "me")}`, "content-type": "application/json" }, body: JSON.stringify({ path: "a.md", editable: true }) })).json()) as any;
  const at = performance.now();
  const res = await app.request(`/api/public/share/${share.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "![](a".repeat(1000), base_hash: note.hash, name: "Kim" }) });
  const ms = performance.now() - at;
  expect(res.status).toBe(200);
  expect(ms).toBeLessThan(500);
}, 60_000);

test("a long run of unclosed links is read in good time", () => {
  const m = { oldFull: "old", oldName: "old", newFull: "new", newName: "new", byName: true };
  for (const part of ["[[", "[[a|", "[a](", "![](<", "](!["]) {
    const text = part.repeat(200_000 / part.length);
    const at = performance.now();
    parseLinks(text);
    rewriteLinks(text, m);
    expect(performance.now() - at).toBeLessThan(5_000);
  }
}, 60_000);

test("image links still parse", () => {
  const t = (s: string) => parseLinks(s).map((l) => l.target);
  expect(t('![a](attachments/Scan%201.png "x") ![](<b c.png>) ![|300](../d.png) ![](https://x/y.png)')).toEqual(["attachments/scan 1.png", "b c.png", "d.png"]);
});

test("an edit being saved while the note moves lands in the moved note", async () => {
  const { dir, vault } = make();
  await vault.write("a.md", "hello", null);
  const room = await liveFor(vault).open("a.md");
  const peer = room.join({ principal: "owner:x", name: "x", view: "full", editor: true, send() {}, close() {} });
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(room.doc));
  copy.getText("t").insert(5, " world");
  room.receive(peer, new Uint8Array([UPDATE, ...Y.encodeStateAsUpdate(copy)]));
  await Promise.all([vault.move("a.md", "b.md"), room.save()]);
  await Bun.sleep(300);
  expect(readFileSync(join(dir, "b.md"), "utf8")).toBe("hello world");
  expect(room.closed).toBe(false);
});

test("a new note doesn't open a deleted private one's history to assistants", async () => {
  const { dir, vault } = make();
  const first = await vault.write("Diary.md", "---\nprivate: true\n---\nsecret", null);
  await vault.write("Diary.md", "---\nprivate: true\n---\nmore", first.hash, { keepVersion: true });
  rmSync(join(dir, "Diary.md"));
  await vault.scan();
  await assistantWrites.run(true, async () => {
    await vault.write("Diary.md", "hi", null);
    expect(vault.versions("Diary.md")).toEqual([]);
    expect(() => vault.version("Diary.md", 1)).toThrow("no such version");
  });
  expect(vault.versions("Diary.md")).toHaveLength(1);
});

test("a link whose alias has code follows a rename", () => {
  const m = { oldFull: "old", oldName: "old", newFull: "new", newName: "new", byName: true };
  expect(rewriteLinks("[[old|`run()`]] `[[old]]` [[old]]", m)).toBe("[[new|`run()`]] `[[old]]` [[new]]");
});

test("a note live editing can't save says why", async () => {
  const { dir, vault } = make();
  writeFileSync(join(dir, "old.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9])); // "café" in Latin-1
  await vault.scan();
  const room = await liveFor(vault).open("old.md");
  const sent: string[] = [];
  const peer = room.join({ principal: "owner:x", name: "x", view: "full", editor: true, send: (m) => typeof m === "string" && sent.push(m), close() {} });
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(room.doc));
  copy.getText("t").insert(0, "x");
  room.receive(peer, new Uint8Array([UPDATE, ...Y.encodeStateAsUpdate(copy)]));
  await room.save();
  expect(sent.join()).toContain("UTF-8");
  expect(readFileSync(join(dir, "old.md"))).toHaveLength(4);
});
