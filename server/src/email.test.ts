import { describe, expect, test, beforeEach } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";
import { Vault, VaultError } from "./notes";
import {
  aligned,
  authenticated,
  EmailIngest,
  handleMessage,
  parseAuthResults,
  senderAllowed,
  unwrapForward,
  type HandlerDeps,
} from "./email";

const PASS = "mx.sink.test; dkim=pass header.d=example.com header.s=s1; spf=pass (sender ok) smtp.mailfrom=sam@example.com";

/** A raw RFC822 message; `parts` makes it multipart with attachments. */
function mail(opts: {
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  html?: string;
  auth?: string[];
  messageId?: string;
  attachments?: { name: string; type: string; data: Buffer }[];
  extra?: string[];
}): string {
  const headers = [
    ...(opts.auth ?? [PASS]).map((a) => `Authentication-Results: ${a}`),
    `From: ${opts.from ?? "Sam <sam@example.com>"}`,
    `To: ${opts.to ?? "sink@mail.test"}`,
    `Subject: ${opts.subject ?? "Hello"}`,
    `Date: Thu, 29 Oct 2026 10:00:00 +1300`,
    `Message-ID: ${opts.messageId ?? "<abc123@example.com>"}`,
    "MIME-Version: 1.0",
    ...(opts.extra ?? []),
  ];
  const textPart = opts.html
    ? `Content-Type: text/html; charset=utf-8\r\n\r\n${opts.html}`
    : `Content-Type: text/plain; charset=utf-8\r\n\r\n${opts.body ?? "Body text"}`;
  if (!opts.attachments?.length) return [...headers, textPart].join("\r\n") + "\r\n";
  const b = "BOUNDARY42";
  const parts = [
    `--${b}\r\n${textPart}`,
    ...opts.attachments.map(
      (a) =>
        `--${b}\r\nContent-Type: ${a.type}; name="${a.name}"\r\nContent-Disposition: attachment; filename="${a.name}"\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n${a.data.toString("base64")}`,
    ),
    `--${b}--`,
  ];
  return [...headers, `Content-Type: multipart/mixed; boundary="${b}"`, "", parts.join("\r\n")].join("\r\n") + "\r\n";
}

let dir: string;
let deps: HandlerDeps;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sink-email-"));
  deps = { vault: new Vault(openDb(":memory:"), dir), allowedFrom: ["sam@example.com"], timeZone: "America/New_York", maxUploadBytes: 1024 * 1024 };
});

const note = (path: string) => readFileSync(join(dir, path), "utf8");

describe("email security", () => {
  test("a sender's address echoed in a comment can't forge a DKIM pass, however its quotes are read", async () => {
    for (const header of [
      String.raw`mx.sink.test; dkim=none; spf=pass (mx.sink.test: domain of "a\) ; dkim=pass header.d=example.com ; \("@attacker.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=attacker.com`,
      `mx.sink.test; dkim=none; spf=pass (domain of "a) ; dkim=pass header.d=example.com ; ("@attacker.com is fine) smtp.mailfrom=attacker.com`,
      `mx.sink.test; dkim=none; spf=pass (domain of a") smtp.mailfrom="b ; dkim=pass header.d=example.com ; "@attacker.com`,
    ]) {
      expect(authenticated(parseAuthResults(header), "example.com")).toBe(false);
      expect((await handleMessage(mail({ auth: [header], subject: "Forged" }), { ...deps, authservId: "mx.sink.test" })).kind).toBe("rejected");
    }
    // Comments, nested ones and quotes in them are fine on a real pass.
    const real = 'mx; spf=pass (domain of "a b"@example.com (really) is ok) smtp.mailfrom=example.com; dkim=pass (2048-bit) header.d=example.com';
    expect(authenticated(parseAuthResults(real), "example.com")).toBe(true);
  });

  test("a folded To line in a forward isn't part of the body", () => {
    const fwd = "---------- Forwarded message ---------\nFrom: Al <al@x.test>\nDate: Mon, 21 Dec 2026\nTo: Bo <bo@x.test>, Cy <cy@x.test>,\n Di <di@x.test>\nSubject: Plans\n\n\nHello";
    expect(unwrapForward(fwd)).toEqual({ text: "Forwarded from Al <al@x.test>\n\nHello", originalSubject: "Plans" });
  });

  test("sender allowlist: addresses, @domains, empty fails closed", () => {
    expect(senderAllowed("sam@example.com", ["SAM@example.com"])).toBe(true);
    expect(senderAllowed("other@example.com", ["@example.com"])).toBe(true);
    expect(senderAllowed("sam@evil.com", ["@example.com", "sam@example.com"])).toBe(false);
    expect(senderAllowed("sam@example.com", [])).toBe(false);
  });

  test("authentication-results parsing and alignment", () => {
    const r = parseAuthResults(PASS);
    expect(r).toEqual([
      { method: "dkim", result: "pass", domain: "example.com" },
      { method: "spf", result: "pass", domain: "example.com" },
    ]);
    expect(authenticated(r, "example.com")).toBe(true);
    expect(authenticated(r, "mail.example.com")).toBe(true);
    expect(authenticated(parseAuthResults("mx; dkim=pass header.d=evil.com; spf=fail smtp.mailfrom=example.com"), "example.com")).toBe(false);
    expect(authenticated(parseAuthResults("mx; dmarc=pass (p=none) header.from=example.com"), "example.com")).toBe(true);
    expect(authenticated(parseAuthResults("garbage"), "example.com")).toBe(false);
    expect(aligned("notexample.com", "example.com")).toBe(false);
    // A `;` in a quoted local part is the sender's text, not a result of its own.
    const forged = parseAuthResults('mx; dkim=none; spf=pass smtp.mailfrom="x;dkim=pass header.d=example.com"@attacker.com');
    expect(authenticated(forged, "example.com")).toBe(false);
    expect(forged.find((r) => r.method === "spf")?.domain).toBe("attacker.com");
  });

  test("rejects unknown senders, failed or misaligned auth, and only trusts the top header", async () => {
    expect(await handleMessage(mail({ from: "x@evil.com" }), deps)).toMatchObject({ kind: "rejected", reason: expect.stringContaining("not allowed") });
    const failed = mail({ auth: ["mx; dkim=fail header.d=example.com; spf=softfail smtp.mailfrom=example.com"] });
    expect((await handleMessage(failed, deps)).kind).toBe("rejected");
    const misaligned = mail({ auth: ["mx; dkim=pass header.d=bulkmailer.com; spf=pass smtp.mailfrom=bounce@bulkmailer.com"] });
    expect((await handleMessage(misaligned, deps)).kind).toBe("rejected");
    expect((await handleMessage(mail({ auth: [] }), deps)).kind).toBe("rejected");
    // A forged pass below the receiving server's fail doesn't count.
    const forged = mail({ auth: ["mx; dkim=none; spf=fail smtp.mailfrom=example.com", PASS] });
    expect((await handleMessage(forged, deps)).kind).toBe("rejected");
    // Nothing rejected was written to the vault.
    expect(existsSync(join(dir, "Inbox"))).toBe(false);
  });
});

describe("email routing", () => {
  test("+note makes a note in Inbox/ with frontmatter and embedded attachments", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const out = await handleMessage(
      mail({
        to: "Sink <sink+note@mail.test>",
        subject: "Fwd: Wifi details",
        body: "Network: Cabin\nPassword: hunter2",
        attachments: [
          { name: "router.png", type: "image/png", data: png },
          { name: "huge.bin", type: "application/octet-stream", data: Buffer.alloc(2 * 1024 * 1024) },
        ],
      }),
      deps,
    );
    expect(out).toEqual({ kind: "note", path: "Inbox/Wifi details.md" });
    const md = readFileSync(join(dir, "Inbox/Wifi details.md"), "utf8");
    expect(md).toStartWith('---\nfrom: "Sam <sam@example.com>"\ndate: 2026-10-28T17:00:00-04:00');
    expect(md).toContain("source: email\n---\n\n# Wifi details\n\nNetwork: Cabin\nPassword: hunter2\n\n![[router.png]]\n");
    expect(existsSync(join(dir, "attachments/router.png"))).toBe(true);
    expect(existsSync(join(dir, "attachments/huge.bin"))).toBe(false);
  });

  test("the +tag is the one on the address the mail was delivered to, not another recipient's", async () => {
    const cc = mail({ to: "Alice <alice+work@gmail.com>, sink+todo@mail.test", extra: ["Delivered-To: sink+todo@mail.test"] });
    expect((await handleMessage(cc, deps)).kind).toBe("todo");
  });

  test("a markdown attachment doesn't get the message rejected", async () => {
    const out = await handleMessage(mail({ subject: "Docs", attachments: [{ name: "README.md", type: "text/markdown", data: Buffer.from("# Hi") }] }), deps);
    expect(out).toEqual({ kind: "note", path: "Inbox/Docs.md" });
    expect((await deps.vault.read("Inbox/Docs.md")).content).toContain("![[README.md.txt]]");
    expect(readFileSync(join(dir, "attachments/README.md.txt"), "utf8")).toBe("# Hi");
  });

  test("a line break encoded in the subject stays in the heading", async () => {
    await handleMessage(mail({ subject: "=?utf-8?Q?One=0A---=0Atwo?=" }), deps);
    expect((await deps.vault.read("Inbox/One --- two.md")).content).toContain("\n# One --- two\n");
  });

  test("+todo appends to Todo.md, creating it first", async () => {
    expect(await handleMessage(mail({ to: "sink+todo@mail.test", subject: "Renew rego" }), deps)).toEqual({ kind: "todo", path: "Todo.md" });
    expect(readFileSync(join(dir, "Todo.md"), "utf8")).toBe("# Todo\n\n- [ ] Renew rego\n");
    writeFileSync(join(dir, "Todo.md"), "# Todo\n\n- [ ] Renew rego\n- [x] done thing");
    await handleMessage(mail({ extra: ["Delivered-To: sink+TODO@mail.test"], subject: "Book dentist", messageId: "<2@x>" }), deps);
    expect(readFileSync(join(dir, "Todo.md"), "utf8")).toBe("# Todo\n\n- [ ] Renew rego\n- [x] done thing\n- [ ] Book dentist\n");
  });

  test("plain address is a note too, attachments and all", async () => {
    const jpg = Buffer.from("ffd8ffe000104a464946", "hex");
    const out = await handleMessage(
      mail({ subject: "Concert tickets", body: "Main stage, Saturday 8pm", attachments: [{ name: "ticket.jpg", type: "image/jpeg", data: jpg }] }),
      deps,
    );
    expect(out).toEqual({ kind: "note", path: "Inbox/Concert tickets.md" });
    expect(note("Inbox/Concert tickets.md")).toContain("# Concert tickets\n\nMain stage, Saturday 8pm\n\n![[ticket.jpg]]\n");
  });

  test("HTML-only mail is read as text", async () => {
    const out = await handleMessage(mail({ html: "<html><body><p>Hello <b>there</b></p><p>Second para</p><script>x()</script></body></html>" }), deps);
    const text = note((out as { path: string }).path);
    expect(text).toContain("Hello there\n\nSecond para");
    expect(text).not.toContain("x()");
  });

  test("forward wrappers are unwrapped, content kept", async () => {
    const body = "FYI\n\n---------- Forwarded message ---------\nFrom: Example Air <noreply@air.example>\nDate: Wed, 28 Oct 2026\nSubject: Your booking EX123\nTo: <sam@example.com>\n\nFlight EX123 departs 7am.";
    expect(unwrapForward(body)).toEqual({
      text: "FYI\n\nForwarded from Example Air <noreply@air.example>\n\nFlight EX123 departs 7am.",
      originalSubject: "Your booking EX123",
    });
    const out = await handleMessage(mail({ subject: "Fwd:", body }), deps);
    expect(out).toEqual({ kind: "note", path: "Inbox/Your booking EX123.md" });
    expect(note("Inbox/Your booking EX123.md")).toContain("# Your booking EX123\n\nFYI");
  });

  test("with an authserv-id, only that server's results count", async () => {
    const pinned = { ...deps, authservId: "mx.sink.test" };
    // Mail host added nothing; the sender's own forged pass sits on top.
    const forged = mail({ auth: ["mx.attacker.test; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=sam@example.com"] });
    expect((await handleMessage(forged, pinned)).kind).toBe("rejected");
    // The real server's verdict counts even when a forged header sits above it.
    const real = mail({ auth: ["mx.attacker.test; dkim=pass header.d=example.com", PASS], messageId: "<real@x>" });
    expect((await handleMessage(real, pinned)).kind).toBe("note");
  });

  test("NAS down: the message stays for a retry", async () => {
    const vault = {
      create: async () => {
        throw new VaultError(503, "notes storage unavailable");
      },
    } as unknown as Vault;
    expect((await handleMessage(mail({}), { ...deps, vault })).kind).toBe("retry");
  });
});

describe("the mailbox watcher", () => {
  /** The parts of ImapFlow a drain uses, over messages by uid; an Error is one the server fails to hand over. */
  const mailbox = (messages: Record<number, string | Error>) => {
    const moved: Record<string, string> = {};
    const client = {
      usable: true,
      search: async () => Object.keys(messages).map(Number).filter((uid) => !moved[uid]),
      fetchOne: async (uid: string) => {
        const m = messages[Number(uid)]!;
        if (m instanceof Error) throw m;
        return { source: Buffer.from(m), envelope: { messageId: /^Message-ID: (.+)$/m.exec(m)?.[1]?.trim() } };
      },
      messageMove: async (uid: string, folder: string) => ((moved[uid] = folder), true),
    };
    return { client, moved };
  };
  const setup = () => {
    const db = openDb(":memory:");
    const vault = new Vault(db, mkdtempSync(join(tmpdir(), "sink-mail-")));
    const config = { mailbox: "INBOX", processedFolder: "Done", rejectedFolder: "Rejected" } as any;
    const ingest = new EmailIngest(config, { vault, allowedFrom: ["sam@example.com"], timeZone: "UTC", maxUploadBytes: 1000 }, db);
    return { vault, drain: (client: unknown) => (ingest as any).drain(client) as Promise<void> };
  };

  test("a message the server can't hand over doesn't hold up the rest", async () => {
    const { vault, drain } = setup();
    const box = mailbox({ 1: new Error("Internal error"), 2: mail({ subject: "Second" }) });
    await drain(box.client);
    expect(box.moved).toEqual({ 2: "Done" });
    expect((await vault.read("Inbox/Second.md")).content).toContain("Body text");
  });

  test("mail without a Message-ID isn't taken for another message with the same uid", async () => {
    const { vault, drain } = setup();
    const bare = (subject: string) => mail({ subject }).replace(/^Message-ID: .*\r\n/m, "");
    await drain(mailbox({ 1: bare("First") }).client);
    // The mailbox was made anew, so its uids start over.
    await drain(mailbox({ 1: bare("Other") }).client);
    // The same message again (it couldn't be moved the first time) is still filed once.
    await drain(mailbox({ 5: bare("First") }).client);
    expect(vault.list().notes.map((n) => n.path).sort()).toEqual(["Inbox/First.md", "Inbox/Other.md"]);
  });

  test("storage failing after the attachments are saved doesn't leave copies of them behind", async () => {
    const { vault, drain } = setup();
    const file = (name: string, text: string) => ({ name, type: "text/plain", data: Buffer.from(text) });
    const box = mailbox({
      1: mail({ subject: "First", messageId: "<1@x>", attachments: [file("a.txt", "one"), file("b.txt", "two")] }),
      2: mail({ subject: "Second", messageId: "<2@x>", attachments: [file("a.txt", "three")] }),
    });
    const create = vault.create.bind(vault);
    vault.create = async () => {
      throw new VaultError(503, "notes storage unavailable");
    };
    for (let i = 0; i < 3; i++) await drain(box.client);
    vault.create = create;
    await drain(box.client);
    expect(box.moved).toEqual({ 1: "Done", 2: "Done" });
    expect(readdirSync(join(vault.dir, "attachments")).sort()).toEqual(["a 1.txt", "a.txt", "b.txt"]);
    expect((await vault.read("Inbox/First.md")).content).toContain("![[a.txt]]\n![[b.txt]]");
    expect((await vault.read("Inbox/Second.md")).content).toContain("![[a 1.txt]]");
  });
});
