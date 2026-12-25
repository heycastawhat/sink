import { vaultPath } from "./paths";

/** Sink's HTTP API as the plugin uses it. `Http` is `requestUrl` in Obsidian (no CORS on mobile) and a test server in tests. */
export type Http = (req: {
  url: string;
  method: string;
  headers: Record<string, string>;
  contentType?: string;
  body?: string | ArrayBuffer;
}) => Promise<{ status: number; text: string; arrayBuffer: ArrayBuffer }>;

export type FileMeta = { path: string; mtime: number; size: number; hash: string };
export type NoteFile = FileMeta & { content: string };
export type Version = { id: number; at: number; size: number; preview: string };

/** No answer: offline, the server is down, or its storage is. Nothing is lost; the next sync retries. */
export class OfflineError extends Error {}
/** The token isn't valid any more (signed out from Sink's settings). */
export class AuthError extends Error {}
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
/** A save found the file changed since it was last seen; `current` is what's there now (a note with its text). */
export class Conflict extends ApiError {
  constructor(
    message: string,
    public current?: FileMeta | NoteFile,
  ) {
    super(409, message);
  }
}

export class SinkApi {
  constructor(
    private base: string,
    private token: string,
    private http: Http,
    /** The server's own name for each file and folder, by the name Obsidian has for it. */
    private names = new Map<string, string>(),
    /** requestUrl waits forever, and one sync runs at a time. Long, so a big vault's scan isn't given up on. */
    private timeoutMs = 5 * 60_000,
  ) {}

  /** Takes the names in a listing. Where two are one to Obsidian, the one spelled its way is the file it means. */
  learn(paths: string[]) {
    this.names.clear();
    for (const path of paths) {
      for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
        const name = path.slice(0, end);
        const here = vaultPath(name);
        if (name === here || !this.names.has(here)) this.names.set(here, name);
      }
    }
  }

  /** The server's path for one of Obsidian's. A new file goes in the folder that's there. */
  real(path: string): string {
    const slash = path.lastIndexOf("/");
    return this.names.get(path) ?? (slash < 0 ? path : `${this.real(path.slice(0, slash))}${path.slice(slash)}`);
  }

  private async call(method: string, path: string, init: { query?: Record<string, string>; json?: unknown; body?: ArrayBuffer } = {}) {
    const query = init.query ? "?" + new URLSearchParams(init.query) : "";
    let res;
    let timer: ReturnType<typeof setTimeout>;
    try {
      const request = this.http({
        url: `${this.base}/api${path}${query}`,
        method,
        headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
        contentType: init.json !== undefined ? "application/json" : init.body ? "application/octet-stream" : undefined,
        body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
      });
      // A big file on a slow connection is still on its way long after a note would be.
      const wait = path === "/notes/attachment" ? this.timeoutMs * 6 : this.timeoutMs;
      res = await Promise.race([request, new Promise<never>((_, reject) => (timer = setTimeout(reject, wait)))]);
    } catch {
      throw new OfflineError("can't reach the server");
    } finally {
      clearTimeout(timer!);
    }
    if (res.status === 401 && this.token) throw new AuthError("signed out");
    if (res.status >= 502) throw new OfflineError(`server unavailable (${res.status})`);
    if (res.status >= 400) {
      const body = (() => {
        try {
          return JSON.parse(res.text) as { error?: string; current?: FileMeta | NoteFile };
        } catch {
          return {};
        }
      })();
      const message = body.error ?? `HTTP ${res.status}`;
      throw res.status === 409 ? new Conflict(message, body.current) : new ApiError(res.status, message);
    }
    return res;
  }

  private async json<T>(method: string, path: string, init?: Parameters<SinkApi["call"]>[2]): Promise<T> {
    return JSON.parse((await this.call(method, path, init)).text) as T;
  }

  /** Makes the server look for edits made outside Sink before the next list. */
  async scan() {
    await this.call("POST", "/notes/scan");
  }

  async notes(): Promise<FileMeta[]> {
    return (await this.json<{ notes: FileMeta[] }>("GET", "/notes", { query: { brief: "true" } })).notes;
  }

  /** `unreadable`: files and folders that are there but the server can't read (an older one fails instead). */
  files() {
    return this.json<{ items: FileMeta[]; unreadable?: string[] }>("GET", "/notes/attachments", { query: { unreadable: "list" } });
  }

  getNote(path: string) {
    return this.json<NoteFile>("GET", "/notes/file", { query: { path: this.real(path) } });
  }

  putNote(path: string, content: string, base: string | null, keepVersion = false) {
    return this.json<FileMeta>("PUT", "/notes/file", { query: { path: this.real(path) }, json: { content, base_hash: base, ...(keepVersion && { keep_version: true }) } });
  }

  async getFile(path: string): Promise<ArrayBuffer> {
    return (await this.call("GET", "/notes/attachment", { query: { path: this.real(path) } })).arrayBuffer;
  }

  putFile(path: string, bytes: ArrayBuffer, base: string | null) {
    return this.json<FileMeta>("PUT", "/notes/attachment", { query: { path: this.real(path), ...(base && { base_hash: base }) }, body: bytes });
  }

  async move(from: string, to: string) {
    await this.call("POST", "/notes/move", { json: { from: this.real(from), to: this.real(to) } });
  }

  /** To Sink's trash. Already gone is fine. */
  async trash(path: string, base: string) {
    try {
      await this.call("DELETE", "/notes/file", { query: { path: this.real(path), base_hash: base } });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
  }

  async versions(path: string): Promise<Version[]> {
    return (await this.json<{ items: Version[] }>("GET", "/notes/versions", { query: { path: this.real(path) } })).items;
  }

  async version(path: string, id: number): Promise<{ id: number; at: number; content: string }> {
    return this.json("GET", `/notes/versions/${id}`, { query: { path: this.real(path) } });
  }

  async share(path: string): Promise<string> {
    return (await this.json<{ id: string }>("POST", "/notes/share", { json: { path: this.real(path) } })).id;
  }

  async logout() {
    await this.call("POST", "/auth/logout");
  }
}

/** Swaps the hand-back code from the browser (plus the PKCE verifier) for a device token. */
export async function exchangeCode(base: string, code: string, verifier: string, http: Http): Promise<string> {
  const res = await http({ url: `${base}/api/auth/oidc/exchange`, method: "POST", headers: {}, contentType: "application/json", body: JSON.stringify({ code, verifier }) });
  if (res.status !== 200) throw new ApiError(res.status, "sign-in code expired or invalid");
  return (JSON.parse(res.text) as { token: string }).token;
}
