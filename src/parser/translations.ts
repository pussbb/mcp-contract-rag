import { createHash } from 'node:crypto';
import path from 'node:path';
import { config, type Language } from '../config.js';

/** One translated string: the key as written in the locale file (nested objects joined with `.`) and its text. */
export interface TranslationEntry {
  key: string;
  value: string;
}

export interface LocaleFile {
  locale: string;
  /** i18next namespace: the file name in `locales/en/common.json`, empty for `locales/en.json`. */
  namespace: string;
  entries: TranslationEntry[];
}

/** One place in source code that asks for a translation key. */
export interface TranslationUsage {
  key: string;
  line: number;
  /** The key is the fixed start of a template literal (`t(\`status.${s}\`)`), so it stands for every key under it. */
  dynamic: boolean;
}

const LOCALE_CODE = /^[a-z]{2,3}(?:[-_][A-Za-z0-9]{2,4})?$/;
const MAX_KEY_LENGTH = 200;
const MAX_DEPTH = 12;

/** Extensions of locale files; `.json` is also checked against `translations.pattern`, `.po` and `.resx` always count. */
export const TRANSLATION_EXTENSIONS = ['.json', '.po', '.resx'];

/** True for a locale file: a `.po` / `.resx`, or a JSON file whose posix path relative to the service root matches `translations.pattern`. */
export function isTranslationFile(rel: string): boolean {
  const { enabled, pattern } = config.translations;
  const ext = path.posix.extname(rel).toLowerCase();
  if (!enabled) return false;
  if (ext === '.po' || ext === '.resx') return true;
  return ext === '.json' && new RegExp(pattern, 'i').test(rel);
}

/**
 * Locale and namespace from the path: `locales/en.json`, `locales/en/common.json`, `locale/de/LC_MESSAGES/django.po`
 * (domain `django`), `Resources/Strings.de.resx` (namespace `Strings`; the neutral `Strings.resx` is locale `default`).
 */
export function localeOf(rel: string): { locale: string; namespace: string } {
  const ext = path.posix.extname(rel);
  const base = path.posix.basename(rel, ext);
  const dir = path.posix.dirname(rel);
  if (ext.toLowerCase() === '.resx') {
    const m = /^(.*)\.([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,4})?)$/.exec(base);
    return m ? { locale: m[2]!, namespace: m[1]! } : { locale: 'default', namespace: base };
  }
  if (ext.toLowerCase() === '.po' && path.posix.basename(dir) === 'LC_MESSAGES') {
    return { locale: path.posix.basename(path.posix.dirname(dir)), namespace: base };
  }
  if (LOCALE_CODE.test(base)) return { locale: base, namespace: '' };
  const parent = path.posix.basename(dir);
  if (LOCALE_CODE.test(parent)) return { locale: parent, namespace: base };
  return { locale: base, namespace: '' };
}

/** Flattens nested JSON to dotted keys. Arrays use the index as the key segment; non-string leaves are stringified. */
export function flattenTranslations(value: unknown, prefix = '', depth = 0, out: TranslationEntry[] = []): TranslationEntry[] {
  if (depth > MAX_DEPTH) return out;
  if (typeof value === 'string') {
    if (prefix) out.push({ key: prefix, value });
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    if (prefix) out.push({ key: prefix, value: String(value) });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => flattenTranslations(v, prefix ? `${prefix}.${i}` : String(i), depth + 1, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flattenTranslations(v, prefix ? `${prefix}.${k}` : k, depth + 1, out);
  }
  return out;
}

const unescapeXml = (t: string) =>
  t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** `<data name="key"><value>text</value></data>` entries of a .resx file (metadata and binary entries are skipped). */
export function parseResx(text: string): TranslationEntry[] {
  const out: TranslationEntry[] = [];
  for (const m of text.matchAll(/<data\s+name="([^"]+)"(?![^>]*\btype=)[^>]*>\s*<value>([\s\S]*?)<\/value>/g)) {
    out.push({ key: unescapeXml(m[1]!), value: unescapeXml(m[2]!.replace(/^<!\[CDATA\[|\]\]>$/g, '')) });
  }
  return out;
}

const unquotePo = (s: string) => s.replace(/\\(n|t|"|\\)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));

/** gettext `.po` entries: key is the `msgid` (with `msgctxt` prefixed as `ctx|`), value the `msgstr`, or the msgid when still untranslated. */
export function parsePo(text: string): TranslationEntry[] {
  const out: TranslationEntry[] = [];
  let field: 'msgctxt' | 'msgid' | 'msgstr' | null = null;
  let cur: { msgctxt: string; msgid: string; msgstr: string } = { msgctxt: '', msgid: '', msgstr: '' };
  const flush = () => {
    if (cur.msgid) out.push({ key: cur.msgctxt ? `${cur.msgctxt}|${cur.msgid}` : cur.msgid, value: cur.msgstr || cur.msgid });
    cur = { msgctxt: '', msgid: '', msgstr: '' };
    field = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^(msgctxt|msgid|msgstr(?:\[0\])?)\s+"(.*)"$/.exec(line);
    if (m) {
      const name = m[1]!.startsWith('msgstr') ? 'msgstr' : (m[1] as 'msgctxt' | 'msgid');
      if (name === 'msgctxt' || (name === 'msgid' && field === 'msgstr')) flush();
      field = name;
      cur[name] += unquotePo(m[2]!);
    } else if (field && /^".*"$/.test(line)) {
      cur[field] += unquotePo(line.slice(1, -1));
    } else if (!line) {
      flush();
    }
  }
  flush();
  return out;
}

/** Parses one locale file; null when it holds no strings or is not valid (a `package.json` under `config/` for example). */
export function parseLocaleFile(rel: string, text: string): LocaleFile | null {
  const ext = path.posix.extname(rel).toLowerCase();
  let raw: TranslationEntry[];
  if (ext === '.po') raw = parsePo(text);
  else if (ext === '.resx') raw = parseResx(text);
  else {
    try {
      raw = flattenTranslations(JSON.parse(text));
    } catch {
      return null;
    }
  }
  const entries = raw.filter((e) => !e.key.includes('\0') && !e.value.includes('\0'));
  return entries.length ? { ...localeOf(rel), entries } : null;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches `t('key')`, `_("key")`, `Localizer["key"]` and `i18nKey="key"` for one language; the names come from `translations.*`. */
function usagePattern(language: Language): RegExp | null {
  const { functions, indexers, attributes } = config.translations;
  const names = (list: string[]) => list.map(escapeRegex).join('|');
  const heads: string[] = [];
  if (functions[language].length) heads.push(`(?<![\\w$])(?:${names(functions[language])})\\(\\s*`);
  if (language === 'csharp' && indexers.length) heads.push(`(?<![\\w$])(?:${names(indexers)})\\s*\\[\\s*@?`);
  if (language === 'typescript' && attributes.length) heads.push(`(?<![\\w$])(?:${names(attributes)})\\s*=\\s*\\{?\\s*`);
  if (!heads.length) return null;
  // Group 1 is the quote; the key runs to the same quote. A backtick key may contain `${...}`.
  return new RegExp(`(?:${heads.join('|')})(['"\`])((?:(?!\\1)[^\\n\\\\])+)\\1`, 'g');
}

/** Translation keys requested by one source file, with their line numbers. Template literals count by their fixed prefix. */
export function findTranslationUsages(source: string, language: Language = 'typescript'): TranslationUsage[] {
  const pattern = usagePattern(language);
  if (!pattern) return [];
  const found = new Map<string, TranslationUsage>();
  const lineStarts: number[] = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const add = (quote: string, raw: string, offset: number) => {
    let key = raw.trim();
    let dynamic = false;
    if (quote === '`' && key.includes('${')) {
      key = key.slice(0, key.indexOf('${'));
      dynamic = true;
    }
    if (!key || key.length > MAX_KEY_LENGTH || key.includes('\0')) return;
    const line = lineOf(offset);
    found.set(`${key}\u0000${line}`, { key, line, dynamic });
  };
  for (const m of source.matchAll(pattern)) add(m[1]!, m[2]!, m.index ?? 0);

  // `t(cond ? 'a.b' : 'c.d')`: the argument is not a literal, but both branches are keys.
  const fns = config.translations.functions[language];
  if (fns.length) {
    const calls = new RegExp(`(?<![\\w$])(?:${fns.map(escapeRegex).join('|')})\\(\\s*(?!['"\`])`, 'g');
    for (const m of source.matchAll(calls)) {
      const start = (m.index ?? 0) + m[0].length;
      const arg = readArgument(source, start);
      if (!arg.includes('?')) continue;
      for (const b of arg.matchAll(/[?:]\s*(['"`])((?:(?!\1)[^\n\\])+)\1/g)) add(b[1]!, b[2]!, start + (b.index ?? 0));
    }
  }
  return [...found.values()];
}

/** The text of a call's first argument: from `start` to the first top-level `,` or `)`, skipping strings and brackets (at most 400 characters). */
function readArgument(source: string, start: number): string {
  let depth = 0;
  let quote = '';
  const end = Math.min(source.length, start + 400);
  for (let i = start; i < end; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return source.slice(start, i);
      depth--;
    } else if (c === ',' && depth === 0) return source.slice(start, i);
  }
  return source.slice(start, end);
}

/** Changes whenever the settings that decide which usages are found change, so the index is rescanned. */
export function usageScanSignature(): string {
  const { enabled, functions, indexers, attributes } = config.translations;
  return createHash('md5').update(JSON.stringify([enabled, functions, indexers, attributes, 2])).digest('hex');
}
