/**
 * Typo-tolerant search helpers (⌘K and the Customers list).
 *
 * Two layers:
 *  1. Finding candidates in Mongo cheaply: every customer stores `searchKeys` (words, a phonetic
 *     "sound key" per word, and digit strings). A query word is turned into the same keys, so
 *     "anjli", "anjaly" and "Anjali" all share the sound key "anjl", and "Sree", "Shri", "Sri" share
 *     "sr". Plain substring regexes still run alongside, so nothing that matched before is lost.
 *  2. Ranking candidates in JS like a search engine: exact word > word start > same sound >
 *     small spelling mistake (Damerau-Levenshtein, transpositions count as one) > substring.
 *     Every query word has to match something, then the best total score wins.
 */
// Standalone on purpose (the Customer model imports this file): no app imports here.
const escaped = (value) => String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const SEARCH_KEY_PREFIX = Object.freeze({ WORD: "w:", SOUND: "s:", DIGITS: "d:" });

const COMBINING_MARKS = /[̀-ͯ]/g;

/** Lowercase, strip accents and punctuation; keeps letters, digits and spaces. */
export function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function words(value) {
  const text = normalizeText(value);
  return text ? text.split(" ") : [];
}

export function digitsOnly(value) {
  return String(value ?? "").replace(/\D+/g, "");
}

/**
 * Sound key tuned for Indian names written in English: how a name sounds, not how it is spelt.
 * Sh/S, Th/T, Ph/F, W/V, Z/S, C/K/Q merge; vowels after the first letter drop; doubles collapse.
 * "Sreedevi" → "srdv", "Shridevi" → "srdv", "Muhammed" / "Mohammad" → "mhmd".
 */
export function soundKey(word) {
  let w = String(word ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return "";
  w = w
    .replace(/^shr|^sr/, "sr")
    .replace(/ksh/g, "ks")
    .replace(/sh/g, "s")
    .replace(/ch/g, "C")
    .replace(/th/g, "t")
    .replace(/dh/g, "d")
    .replace(/bh/g, "b")
    .replace(/kh/g, "k")
    .replace(/gh/g, "g")
    .replace(/jh/g, "j")
    .replace(/ph/g, "f")
    .replace(/[cq]/g, "k")
    .replace(/C/g, "c")
    .replace(/w/g, "v")
    .replace(/z/g, "s")
    .replace(/x/g, "ks");
  const first = /[aeiouy]/.test(w[0]) ? "a" : w[0];
  const rest = w.slice(1).replace(/[aeiouyh]/g, "");
  return (first + rest).replace(/(.)\1+/g, "$1");
}

/** Keys stored on each customer (see the Customer model's `searchKeys`). */
export function customerSearchKeys(customer) {
  const keys = new Set();
  const nameWords = words(customer?.name);
  for (const word of nameWords) {
    keys.add(SEARCH_KEY_PREFIX.WORD + word);
    const sound = soundKey(word);
    if (sound.length >= 2) keys.add(SEARCH_KEY_PREFIX.SOUND + sound);
  }
  // Whole name with no spaces, so "anjalinair" finds "Anjali Nair".
  if (nameWords.length > 1) {
    const joined = nameWords.join("");
    keys.add(SEARCH_KEY_PREFIX.WORD + joined);
    keys.add(SEARCH_KEY_PREFIX.SOUND + soundKey(joined));
  }
  const mobile = digitsOnly(customer?.mobile);
  if (mobile) keys.add(SEARCH_KEY_PREFIX.DIGITS + mobile.slice(-10));
  for (const ref of [customer?.customerNumber, customer?.passbookNumber]) {
    const digits = digitsOnly(ref);
    if (digits) keys.add(SEARCH_KEY_PREFIX.DIGITS + digits);
    const compact = normalizeText(ref).replace(/\s+/g, "");
    if (compact) keys.add(SEARCH_KEY_PREFIX.WORD + compact);
  }
  const emailUser = String(customer?.email ?? "").split("@")[0];
  for (const word of words(emailUser)) keys.add(SEARCH_KEY_PREFIX.WORD + word);
  return [...keys].filter((key) => key.length > 2).slice(0, 40);
}

export const CUSTOMER_SEARCH_KEY_FIELDS = Object.freeze(["name", "mobile", "customerNumber", "passbookNumber", "email"]);

/** Damerau-Levenshtein (optimal string alignment), stops early once over `max`. */
export function editDistance(a, b, max = 3) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prevPrev = null;
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prevPrev && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, prevPrev[j - 2] + 1);
      }
      cur[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    prevPrev = prev;
    prev = cur;
  }
  return prev[lb];
}

/** How many mistakes a word of this length may have: 1 for 4–5 letters, 2 for longer. */
export function allowedTypos(length) {
  if (length <= 3) return 0;
  if (length <= 5) return 1;
  return 2;
}

/** Query → words with their sound keys and digits. Short noise words are kept (they still must match). */
export function parseQuery(q) {
  const raw = String(q ?? "").trim().slice(0, 120);
  return words(raw).map((word) => ({ word, sound: soundKey(word), digits: /^\d+$/.test(word) ? word : "" }));
}

/** Mongo filter that finds candidate customers for a parsed query (indexed on tenantId + searchKeys). */
export function customerCandidateFilter(terms) {
  const or = [];
  const keys = new Set();
  for (const term of terms) {
    if (term.digits) {
      if (term.digits.length >= 3) or.push({ searchKeys: new RegExp(`^${SEARCH_KEY_PREFIX.DIGITS}\\d*${escaped(term.digits)}`) });
      continue;
    }
    keys.add(SEARCH_KEY_PREFIX.WORD + term.word);
    // Middle of a name ("jali" → "Anjali").
    if (term.word.length >= 3) or.push({ name: new RegExp(escaped(term.word), "i") });
    // Word start ("anj" → "anjali") and sound start ("anjl…").
    if (term.word.length >= 2) or.push({ searchKeys: new RegExp(`^${SEARCH_KEY_PREFIX.WORD}${escaped(term.word)}`) });
    if (term.sound.length >= 2) {
      keys.add(SEARCH_KEY_PREFIX.SOUND + term.sound);
      // A mistake inside the word (even two swapped letters near the start): same first sound and
      // one of the next few sounds is enough to be a candidate; ranking then decides.
      if (term.word.length >= 4 && term.sound.length >= 2) {
        const next = [...new Set(term.sound.slice(1, 4))].map(escaped).join("");
        or.push({ searchKeys: new RegExp(`^${SEARCH_KEY_PREFIX.SOUND}${escaped(term.sound[0])}[${next}]`) });
      }
    }
  }
  if (keys.size) or.unshift({ searchKeys: { $in: [...keys] } });
  return or.length ? { $or: or } : null;
}

function tokensOf(customer) {
  const nameWords = words(customer?.name);
  return {
    nameWords,
    joined: nameWords.join(""),
    sounds: nameWords.map(soundKey),
    refs: [customer?.customerNumber, customer?.passbookNumber]
      .map((ref) => normalizeText(ref).replace(/\s+/g, ""))
      .filter(Boolean),
    digits: [digitsOnly(customer?.mobile), digitsOnly(customer?.customerNumber), digitsOnly(customer?.passbookNumber)].filter(Boolean),
    emailWords: words(String(customer?.email ?? "").split("@")[0]),
  };
}

function wordScore(term, word, sound) {
  if (!word) return 0;
  if (word === term.word) return 1;
  if (word.startsWith(term.word)) return term.word.length >= 2 ? 0.9 : 0.5;
  // Same sound. Short sound keys ("md") are common, so then the spelling must also be close.
  if (term.sound.length >= 2 && sound === term.sound && (sound.length >= 3 || editDistance(term.word, word, 3) <= 3)) return 0.82;
  const allowed = allowedTypos(term.word.length);
  if (allowed) {
    const whole = editDistance(term.word, word, allowed);
    if (whole <= allowed) return 0.78 - whole * 0.08;
    // Still typing, with a mistake: compare against the start of the word.
    if (word.length > term.word.length) {
      const start = editDistance(term.word, word.slice(0, term.word.length), allowed);
      if (start <= allowed && start < term.word.length / 2) return 0.7 - start * 0.08;
    }
  }
  if (term.word.length >= 3 && word.includes(term.word)) return 0.6;
  return 0;
}

/** 0 (no match) … 1 (exact). Every query word must match a name word, number, phone or email. */
export function scoreCustomer(terms, customer) {
  if (!terms.length) return 0;
  const t = tokensOf(customer);
  let total = 0;
  for (const term of terms) {
    let best = 0;
    if (term.digits) {
      for (const digits of t.digits) {
        if (digits === term.digits || digits.endsWith(term.digits)) best = Math.max(best, 1);
        else if (term.digits.length >= 3 && digits.includes(term.digits)) best = Math.max(best, 0.9);
        else if (term.digits.length >= 6 && editDistance(term.digits, digits.slice(-term.digits.length), 1) <= 1) best = Math.max(best, 0.7);
      }
    }
    t.nameWords.forEach((word, i) => { best = Math.max(best, wordScore(term, word, t.sounds[i])); });
    if (t.nameWords.length > 1) best = Math.max(best, wordScore(term, t.joined, soundKey(t.joined)) * 0.95);
    for (const ref of t.refs) {
      if (ref === term.word) best = Math.max(best, 1);
      else if (term.word.length >= 3 && ref.includes(term.word)) best = Math.max(best, 0.85);
    }
    for (const word of t.emailWords) best = Math.max(best, wordScore(term, word, soundKey(word)) * 0.8);
    if (best === 0) return 0;
    total += best;
  }
  return total / terms.length;
}

/** Best first; ties by name. Drops weak typo matches when strong matches exist. */
export function rankCustomers(terms, rows, limit) {
  const scored = rows
    .map((row) => ({ row, score: scoreCustomer(terms, row) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || String(a.row.name ?? "").localeCompare(String(b.row.name ?? "")));
  const top = scored[0]?.score ?? 0;
  const floor = top >= 0.9 ? 0.55 : 0;
  return scored.filter((item) => item.score >= floor).slice(0, limit).map((item) => ({ ...item.row, _score: item.score }));
}

/**
 * Reference numbers like "ENR-24074" or "RCP/2609/0184": match ignoring dashes, slashes and spaces,
 * so "enr24074", "ENR 24074" and "24074" all work. Pure-digit or digit-bearing parts match anywhere.
 */
export function referenceRegex(q) {
  const compact = String(q ?? "").replace(/[\s_/.-]+/g, "");
  if (compact.length < 2) return null;
  const pattern = [...compact].map((ch) => escaped(ch)).join("[\\s_/.-]*");
  return new RegExp(/\d/.test(compact) ? pattern : `^${pattern}`, "i");
}

/**
 * One mistake allowed in a reference number (a wrong, missing, extra or swapped character).
 * Used only when the exact pattern finds nothing. Returns null for short input.
 */
export function referenceOneTypoRegex(q) {
  const s = String(q ?? "").replace(/[\s_/.-]+/g, "").toLowerCase();
  if (s.length < 5 || s.length > 20) return null;
  const sep = "[\\s_/.-]*";
  const join = (chars) => chars.map((ch) => (ch === "." ? "[a-z0-9]" : escaped(ch))).join(sep);
  const variants = new Set();
  const chars = [...s];
  for (let i = 0; i < chars.length; i += 1) {
    variants.add(join([...chars.slice(0, i), ".", ...chars.slice(i + 1)])); // wrong character
    variants.add(join([...chars.slice(0, i), ...chars.slice(i + 1)])); // missing one
    variants.add(join([...chars.slice(0, i), ".", ...chars.slice(i)])); // extra one
    if (i < chars.length - 1) variants.add(join([...chars.slice(0, i), chars[i + 1], chars[i], ...chars.slice(i + 2)])); // swapped
  }
  variants.add(join([...chars, "."]));
  return new RegExp(`(?:${[...variants].join("|")})`, "i");
}

/** Score a reference number against the query, for ordering results. */
export function referenceScore(q, ref) {
  const a = String(q ?? "").replace(/[\s_/.-]+/g, "").toLowerCase();
  const b = String(ref ?? "").replace(/[\s_/.-]+/g, "").toLowerCase();
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.endsWith(a) || b.startsWith(a)) return 0.9;
  if (b.includes(a)) return 0.8;
  return Math.max(0, 0.7 - editDistance(a, b.slice(-a.length), 2) * 0.15);
}
