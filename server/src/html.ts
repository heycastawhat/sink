/** HTML to readable text (for HTML-only emails) and to markdown (for clipped pages). */

const PAGE_TEXT_CHARS = 8000;

const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** HTML entities to text, in one pass so "&amp;lt;" stays "&lt;". Out-of-range code points are dropped, not thrown. */
const decode = (s: string) =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec: string, hex: string, name: string) => {
    if (name) return NAMED[name.toLowerCase()] ?? all;
    const n = dec ? Number(dec) : parseInt(hex, 16);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });

/**
 * Where each element with one of these names starts and ends (at its first closing tag). A name found unclosed isn't
 * looked for again: as one regex, a page of unclosed tags took minutes, with the whole server waiting.
 */
function spans(html: string, names: string): [number, number][] {
  const open = new RegExp(`<(${names})[\\s>]`, "gi");
  const unclosed = new Set<string>();
  const out: [number, number][] = [];
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const name = m[1]!.toLowerCase();
    if (unclosed.has(name)) continue;
    const close = new RegExp(`</${name}>`, "gi");
    close.lastIndex = open.lastIndex;
    if (!close.exec(html)) unclosed.add(name);
    else out.push([m.index, (open.lastIndex = close.lastIndex)]);
  }
  return out;
}

/** Title, description and readable text of an HTML document. */
export function pageText(html: string): string {
  // Up to the last ">", so that every "<" the tag patterns start at has an end to find.
  const tagged = (s: string) => s.slice(0, s.lastIndexOf(">") + 1);
  const attr = (tag: string, name: string) => {
    const m = tag.match(new RegExp(`[\\s"']${name}=(?:"([^"]*)"|'([^']*)')`, "i"));
    return m?.[1] ?? m?.[2];
  };
  // Quoted values can hold a ">" ("Home > Shop"). It always matches, if only to the end, so nothing is read twice.
  const metas = Array.from(html.matchAll(/<meta\s(?:=(?:"[^"]*(?:"|$)|'[^']*(?:'|$))|[^>])*/gi), ([t]) => ({ keys: [attr(t, "name"), attr(t, "property")], content: attr(t, "content") }));
  const meta = (name: string) => metas.find((m) => m.content !== undefined && m.keys.some((k) => k?.toLowerCase() === name))?.content;
  const title = meta("og:title") ?? html.match(/<title[^<>]*>([^<]*)<\/title>/i)?.[1];
  const description = meta("og:description") ?? meta("description");
  const [main] = spans(html, "article|main");
  const start = html.search(/<body[\s>]/i);
  let body = main ? html.slice(...main) : start >= 0 ? html.slice(start) : html;
  for (const [from, to] of spans(body, "script|style|noscript|svg|nav|header|footer|form").reverse()) body = `${body.slice(0, from)} ${body.slice(to)}`;
  body = body.replace(/<\/(p|div|li|h[1-6]|br|tr|section)>|<br\s*\/?>/gi, "\n");
  body = tagged(body).replace(/<[^>]+>/g, " ") + body.slice(body.lastIndexOf(">") + 1);
  const clean = (s: string) =>
    decode(s)
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  return [title && `Title: ${clean(title)}`, description && `Description: ${clean(description)}`, clean(body)]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, PAGE_TEXT_CHARS);
}

type Dom = {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  parentNode: Dom | null;
  previousSibling: Dom | null;
  nextSibling: Dom | null;
  textContent: string | null;
  childNodes: ArrayLike<Dom>;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<Dom>;
};

const SKIPPED = new Set(["script", "style", "noscript", "svg", "iframe", "form", "button", "select", "textarea", "template", "title"]);
const BLOCKS = new Set(["p", "div", "section", "article", "main", "figure", "figcaption", "header", "address", "details", "summary", "dl", "dt", "dd", "li"]);

// A page's text is literal, so whatever Sink or Obsidian would read as markup in it is escaped: a stray `%%` would hide
// the rest of the note, `[ ]` would add a todo, `[[x]]` a link and `#word` a tag.
const literal = (t: string) =>
  t
    .replace(/[\\`*[\]]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&")
    .replace(/%%/g, "%\\%")
    .replace(/(^|\s)#(?=[\p{L}\p{N}_])/gu, "$1\\#")
    .replace(/<(?=[a-z/!?]|$)/gi, "\\<");
// The same for what a line starts with: a heading, list item, quote, rule or code fence marker.
const leading = (t: string) => t.replace(/^(?:(?:#{1,6}|[-+]|\d+[.)])(?=\s|$)|>|~~~|-(?=[- ]+$)|=(?==*\s*$))/, (m) => m.replace(/[#\-+>.)~=]/, "\\$&"));
/** A run of backticks longer than any inside `code`, so the code can't close its own fence. */
const ticks = (code: string, min: number) => "`".repeat((code.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), min));
/** `text` with `fn` applied to it between the spaces around it. */
const inside = (text: string, fn: (t: string) => string) => {
  const t = text.trim();
  const at = text.indexOf(t);
  return text.slice(0, at) + fn(t) + text.slice(at + t.length);
};

const BREAKS = /^(p|div|section|article|main|figure|figcaption|h[1-6]|ul|ol|li|pre|table|blockquote|hr|br)$/i;
const STARTS = /^(div|section|article|main|figure|figcaption|blockquote|li|body)$/i;

/** A parsed DOM subtree as markdown, with links and images made absolute against `base`. Only http(s) and mailto links survive. */
export function htmlToMarkdown(root: Dom, base: string): string {
  const absolute = (raw: string | null, schemes = /^(https?|mailto):$/) => {
    // No address isn't this page's address: `<a name="top">` is an anchor, `<img>` without src shows nothing.
    if (!raw?.trim()) return null;
    try {
      const u = new URL(raw.trim(), base);
      return schemes.test(u.protocol) ? u.href.replace(/\(/g, "%28").replace(/\)/g, "%29") : null;
    } catch {
      return null;
    }
  };
  const kids = (n: Dom): string => Array.from(n.childNodes, walk).join("");
  const wrap = (n: Dom, mark: string) => {
    const inner = kids(n);
    // Marks can't reach over a paragraph break: around blocks (or when already there) they'd show as asterisks.
    if (!inner.trim() || inner.includes("\n\n")) return inner;
    return inside(inner, (t) => (t.startsWith(mark) && t.endsWith(mark) && !t.slice(mark.length, -mark.length).includes("*") ? t : mark + t + mark));
  };
  const cell = (n: Dom) => kids(n).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();

  function walk(n: Dom): string {
    if (n.nodeType === 3) {
      const t = (n.nodeValue ?? "").replace(/\s+/g, " ");
      // Spacing next to a block (or at the edge of a container) is layout, not content.
      if (t === " " && [n.previousSibling, n.nextSibling].some((s) => !s || (s.nodeType === 1 && BREAKS.test(s.nodeName)))) return "";
      const prev = n.previousSibling;
      return (prev ? BREAKS.test(prev.nodeName) : STARTS.test(n.parentNode?.nodeName ?? "")) ? leading(literal(t).trimStart()) : literal(t);
    }
    if (n.nodeType !== 1) return "";
    const tag = n.nodeName.toLowerCase();
    if (SKIPPED.has(tag)) return "";
    if (/^h[1-6]$/.test(tag)) {
      const heading = kids(n).replace(/\s+/g, " ").trim();
      return heading && `\n\n${"#".repeat(Number(tag[1]))} ${heading}\n\n`;
    }
    if (tag === "p") return `\n\n${leading(kids(n).trim())}\n\n`;
    if (BLOCKS.has(tag)) return `\n\n${kids(n).trim()}\n\n`;
    switch (tag) {
      case "br":
        return "\n";
      case "hr":
        return "\n\n---\n\n";
      case "strong":
      case "b":
        return wrap(n, "**");
      case "em":
      case "i":
        return wrap(n, "*");
      case "code": {
        const code = (n.textContent ?? "").replace(/\n/g, " ");
        if (!code.trim()) return "";
        const fence = ticks(code, 1);
        const pad = /^`|`$/.test(code) ? " " : "";
        return `${fence}${pad}${code}${pad}${fence}`;
      }
      case "pre": {
        const lines = (d: Dom): string => (d.nodeType === 3 ? (d.nodeValue ?? "") : d.nodeName.toLowerCase() === "br" ? "\n" : Array.from(d.childNodes ?? [], lines).join(""));
        const code = lines(n).replace(/\n$/, "");
        const fence = ticks(code, 3);
        // Line ends are marked so the tidying of blank lines and trailing spaces at the end leaves code alone.
        return `\n\n${fence}\n${code.replace(/\n/g, "\0\n")}\n${fence}\n\n`;
      }
      case "a": {
        // A link can't hold blocks in markdown: a card's heading and text become one line.
        const inner = kids(n);
        const text = inner.includes("\n\n") ? inner.replace(/^#{1,6} /gm, "").replace(/(?<!\s)\s*\n\s*/g, " ") : inner;
        const href = absolute(n.getAttribute("href"));
        return href && text.trim() ? inside(text, (t) => `[${t}](${href})`) : text;
      }
      case "img": {
        const src = absolute(n.getAttribute("src"), /^https?:$/) ?? absolute(n.getAttribute("data-src"), /^https?:$/);
        return src ? `![${(n.getAttribute("alt") ?? "").replace(/[\[\]\n]/g, " ").trim()}](${src})` : "";
      }
      case "blockquote":
        return `\n\n${kids(n).trim().replace(/^/gm, "> ")}\n\n`;
      case "ul":
      case "ol": {
        // A list put straight inside a list (no <li> around it, as many pages do) belongs to the item before it.
        const items: string[] = [];
        for (const c of Array.from(n.childNodes)) {
          const name = c.nodeName.toLowerCase();
          if (name === "li") items.push(kids(c));
          else if ((name === "ul" || name === "ol") && items.length) items[items.length - 1] += `\n${walk(c).trim()}`;
          else if (c.nodeType === 1) {
            const item = walk(c);
            if (item.trim()) items.push(item);
          }
        }
        const start = Math.max(1, Math.min(Number.parseInt(n.getAttribute("start") ?? "") || 1, 1e8));
        const lines = items.map((item, i) => {
          const bullet = tag === "ol" ? `${start + i}. ` : "- ";
          return bullet + item.trim().replace(/(?<!\n)\n{2,}(?=(?:- |\d+\. ))/g, "\n").replace(/\n/g, "\n" + " ".repeat(bullet.length));
        });
        return `\n\n${lines.join("\n")}\n\n`;
      }
      case "table": {
        // Only this table's own rows and cells: a nested table's are part of the cell that holds it.
        const own = (d: Dom, names: RegExp) => Array.from(d.childNodes).filter((k) => names.test(k.nodeName));
        const trs = Array.from(n.childNodes).flatMap((k) => (/^tr$/i.test(k.nodeName) ? [k] : /^(thead|tbody|tfoot)$/i.test(k.nodeName) ? own(k, /^tr$/i) : []));
        const rows = trs.map((tr) => own(tr, /^t[hd]$/i).flatMap((c) => [cell(c), ...Array(Math.max(1, Math.min(Number.parseInt(c.getAttribute("colspan") ?? "") || 1, 100)) - 1).fill("")]));
        const width = Math.max(0, ...rows.map((r) => r.length));
        if (!width) return "";
        const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
        const caption = own(n, /^caption$/i).map((c) => kids(c).trim()).join(" ");
        return `\n\n${caption && `${caption}\n\n`}${[line(rows[0]!), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n")}\n\n`;
      }
      default:
        return kids(n);
    }
  }

  return walk(root).replace(/(?<![ \t])[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").replaceAll("\0", "").trim();
}
