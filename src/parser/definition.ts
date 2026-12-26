import { createHash } from 'node:crypto';

const MAX_LINES = 60;
const MAX_CHARS = 4000;

/** The source of `name`: its first line and what is indented below it, shortened. Null when the file does not define it in a known way. */
export function definitionOf(text: string, name: string): string | null {
  const lines = text.split(/\r?\n/);
  const escaped = name.replace(/\$/g, '\\$');
  const start = new RegExp(String.raw`^\s*(?:export\s+)?(?:default\s+)?(?:(?:public|internal|static|sealed|partial|abstract|async)\s+)*(?:def|class|function\*?|const|let|interface|record|struct|enum)\s+${escaped}(?![\w$])`);
  const at = lines.findIndex((l) => start.test(l));
  if (at < 0) return null;
  const indent = lines[at]!.search(/\S/);
  let end = at + 1;
  while (end < lines.length && end - at < MAX_LINES) {
    const line = lines[end]!;
    if (line.trim() && line.search(/\S/) <= indent && !/^\s*[)\]}{]/.test(line)) break;
    end++;
  }
  return lines.slice(at, end).join('\n').trim().slice(0, MAX_CHARS);
}

/** Identifies the code a generated description was written for. */
export const definitionHash = (source: string): string => createHash('md5').update(source).digest('hex');
