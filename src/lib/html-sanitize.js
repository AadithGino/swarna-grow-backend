/**
 * Allowlist HTML sanitizer for platform-authored legal pages (Terms, Privacy Policy).
 *
 * Every tag in the output is rebuilt from the allowlist below; anything else is dropped and
 * its text kept (escaped). Script-like containers lose their contents too. Attributes are
 * limited to a few safe ones per tag, and links may only point at http(s), mailto, tel,
 * same-page anchors or site-relative paths. No inline styles, no event handlers, no classes.
 */

const ALLOWED_TAGS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "br", "hr", "div", "section", "span",
  "strong", "b", "em", "i", "u", "s", "small", "sub", "sup", "mark",
  "ul", "ol", "li", "dl", "dt", "dd",
  "blockquote", "pre", "code",
  "a",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
]);

const VOID_TAGS = new Set(["br", "hr"]);

/** Tags removed together with everything inside them. */
const DROP_WITH_CONTENT = new Set([
  "script", "style", "iframe", "object", "embed", "noscript", "template",
  "svg", "math", "textarea", "select", "option", "button", "form", "head", "title",
]);

const ALLOWED_ATTRS = {
  a: new Set(["href", "title"]),
  th: new Set(["colspan", "rowspan", "scope"]),
  td: new Set(["colspan", "rowspan"]),
  ol: new Set(["start", "type"]),
  "*": new Set(["id"]),
};

const SAFE_HREF = /^(https?:\/\/|mailto:|tel:|#|\/(?!\/))/i;
const SAFE_ID = /^[a-zA-Z][\w-]{0,63}$/;

export const LEGAL_HTML_MAX_LENGTH = 200_000;

function escapeText(value) {
  return String(value).replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeBasicEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&colon;/gi, ":")
    .replace(/&tab;|&newline;/gi, "")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function cleanHref(raw) {
  // Strip control characters and whitespace that browsers ignore inside schemes.
  // eslint-disable-next-line no-control-regex
  const decoded = decodeBasicEntities(raw).replace(/[\u0000- \u007f-\u009f]/g, "");
  return SAFE_HREF.test(decoded) ? decoded : null;
}

function cleanAttrs(tag, rawAttrs) {
  const allowed = ALLOWED_ATTRS[tag] ?? new Set();
  const out = [];
  const seen = new Set();
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const name = match[1].toLowerCase();
    if (seen.has(name)) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (!allowed.has(name) && !ALLOWED_ATTRS["*"].has(name)) continue;
    let safe = null;
    if (name === "href") safe = cleanHref(value);
    else if (name === "id") safe = SAFE_ID.test(value) ? value : null;
    else if (name === "colspan" || name === "rowspan" || name === "start") safe = /^\d{1,3}$/.test(value) ? value : null;
    else if (name === "scope") safe = /^(row|col|rowgroup|colgroup)$/i.test(value) ? value.toLowerCase() : null;
    else if (name === "type") safe = /^[1aAiI]$/.test(value) ? value : null;
    else if (name === "title") safe = value.slice(0, 200);
    if (safe === null) continue;
    seen.add(name);
    out.push(`${name}="${escapeHtml(safe)}"`);
  }
  if (tag === "a" && seen.has("href")) out.push('rel="noopener noreferrer nofollow"', 'target="_blank"');
  return out.length ? ` ${out.join(" ")}` : "";
}

/** Returns sanitized HTML. Unbalanced allowed tags are closed at the end. */
export function sanitizeLegalHtml(input) {
  let html = String(input ?? "");
  if (html.length > LEGAL_HTML_MAX_LENGTH) html = html.slice(0, LEGAL_HTML_MAX_LENGTH);
  html = html.replace(/<!--[\s\S]*?(-->|$)/g, "").replace(/<!\[CDATA\[[\s\S]*?(\]\]>|$)/gi, "");
  html = html.replace(/<!doctype[^>]*>/gi, "");

  const out = [];
  const stack = [];
  let dropDepth = 0;
  let dropTag = null;
  const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let last = 0;
  for (const match of html.matchAll(tagRe)) {
    const text = html.slice(last, match.index);
    if (!dropDepth && text) out.push(escapeText(text));
    last = match.index + match[0].length;

    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    const rawAttrs = match[3] ?? "";

    if (dropDepth) {
      if (tag === dropTag) dropDepth += closing ? -1 : (rawAttrs.trim().endsWith("/") ? 0 : 1);
      if (!dropDepth) dropTag = null;
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag)) {
      if (!closing && !rawAttrs.trim().endsWith("/")) {
        dropDepth = 1;
        dropTag = tag;
      }
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;

    if (VOID_TAGS.has(tag)) {
      if (!closing) out.push(`<${tag}>`);
      continue;
    }
    if (closing) {
      const idx = stack.lastIndexOf(tag);
      if (idx === -1) continue;
      while (stack.length > idx) out.push(`</${stack.pop()}>`);
      continue;
    }
    stack.push(tag);
    out.push(`<${tag}${cleanAttrs(tag, rawAttrs)}>`);
  }
  const tail = html.slice(last);
  if (!dropDepth && tail) out.push(escapeText(tail));
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join("").trim();
}

/** True when the sanitized HTML has visible text (not only empty tags). */
export function hasVisibleText(html) {
  return String(html ?? "").replace(/<[^>]*>/g, "").replace(/&nbsp;|\s/g, "").length > 0;
}
