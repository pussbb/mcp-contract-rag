import { config } from '../config.js';
import { createPool, ensureSchema, findFiles, listServiceSummaries, recordToolUsage, searchExports, searchEndpoints, searchGraphql, searchTranslations, streamSymbols, type Contract } from '../db/index.js';
import { embedQuery } from '../embeddings/index.js';
import { syncAll } from '../parser/indexer.js';
import { unseen } from './seen.js';
import { skillStatus } from './install.js';

/** Hook input as sent by Claude Code on stdin (only the fields used here). */
export interface HookEvent {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
}

export const TOOL_PREFIX = 'mcp__contract-rag__';

/** PreToolUse (contract-rag tools): bring the index up to date before the tool reads it. */
export async function syncHook(): Promise<void> {
  const results = await syncAll({ log: (m) => console.error(`[contract-rag sync] ${m}`) });
  for (const s of results) {
    if (s.changed || s.removed) console.error(`[contract-rag sync] ${s.service}: changed=${s.changed} removed=${s.removed}`);
  }
}

/** PostToolUse (contract-rag tools): record the call for `contract-rag usage`. */
export async function usageHook(event: HookEvent): Promise<void> {
  if (!config.usage.enabled || !event.tool_name?.startsWith(TOOL_PREFIX)) return;
  const pool = createPool();
  try {
    await ensureSchema(pool);
    await recordToolUsage(pool, {
      tool: event.tool_name.slice(TOOL_PREFIX.length),
      sessionId: event.session_id,
      input: config.usage.storeInput ? event.tool_input : undefined,
      responseBytes: event.tool_response === undefined ? null : Buffer.byteLength(JSON.stringify(event.tool_response)),
    });
  } finally {
    await pool.end();
  }
}

/** The tools are deferred in Claude Code: calling one before loading its schema fails argument validation. */
const LOAD_TOOLS = 'Tools are deferred: load first with ToolSearch `select:mcp__contract-rag__list_file_exports`, then pass service and path as shown above.';

/** Compact one-line-per-contract text for injection into a prompt. */
export function formatContext(contracts: Contract[], maxChars: number): string {
  const lines = contracts.map((c) => {
    const signature = (c.signature.split('\n')[0] ?? '').slice(0, 160);
    const doc = c.description ? ` // ${c.description.slice(0, 100)}` : c.generatedDescription ? ` // generated: ${c.generatedDescription.slice(0, 100)}` : '';
    return `- ${c.name} [${c.type}] ${c.service}:${c.path} :: ${signature}${doc}`;
  });
  const head = [
    'contract-rag: existing internal code that may match this request (signatures only, from the index).',
    'Prefer reusing these over writing new code; call match_internal_utilities or list_file_exports for more.',
  ];
  // The footer is the part agents need to act, so the cap trims the contract lines, not it.
  const body = [...head, ...lines].join('\n');
  const room = Math.max(0, maxChars - LOAD_TOOLS.length - 1);
  const trimmed = body.length > room ? `${body.slice(0, Math.max(0, room - 1))}…` : body;
  return `${trimmed}\n${LOAD_TOOLS}`;
}

/**
 * UserPromptSubmit: look the prompt up in the index (Tier 1 only, no LLM, so it stays fast) and
 * return text to add to the context, or null when nothing matches well enough.
 */
export async function contextHook(event: HookEvent): Promise<string | null> {
  const { enabled, limit, minRelevance, minPromptChars, maxChars } = config.hooks.context;
  const prompt = event.prompt?.trim() ?? '';
  if (!enabled || prompt.length < minPromptChars || prompt.startsWith('/')) return null;
  const pool = createPool();
  try {
    // No ensureSchema here: this runs on every prompt, and a missing schema just means "nothing indexed" (the hook swallows the error).
    const contracts = await searchExports(pool, prompt, limit, undefined, minRelevance, await embedQuery(prompt));
    const fresh = new Set(unseen(event.session_id, contracts.map((c) => `ctx:${c.service}:${c.path}:${c.name}`)));
    const shown = contracts.filter((c) => fresh.has(`ctx:${c.service}:${c.path}:${c.name}`));
    return shown.length ? formatContext(shown, maxChars) : null;
  } finally {
    await pool.end();
  }
}

/** What a Grep/Glob call is looking for, when it looks like a symbol or a file name. */
export type NudgeTerm = { kind: 'symbol' | 'file' | 'text' | 'route'; term: string };

/**
 * Reads a Grep/Glob tool input and returns the symbol or file name it is after, or null for
 * anything else (regexes, content searches, extension-only globs). Pure, so it is easy to test.
 */
export function nudgeTerm(toolName: string | undefined, input: unknown): NudgeTerm | null {
  const pattern = (input as { pattern?: unknown } | null)?.pattern;
  if (typeof pattern !== 'string') return null;
  if (toolName === 'Grep') {
    const word = pattern.trim().replace(/^\\b|\\b$/g, '');
    if (/^[A-Za-z_$][\w$]{2,}$/.test(word)) return { kind: 'symbol', term: word };
    // A URL path such as `/v3/admin/customers` may be an endpoint.
    if (/^\/[\w./{}-]{3,}$/.test(word.replace(/\\\./g, '.'))) return { kind: 'route', term: word.replace(/\\\./g, '.') };
    // A dotted key such as `impersonation.banner` (dots may be escaped in a regex) may be a translation key.
    const dotted = word.replace(/\\\./g, '.');
    return /^[A-Za-z_][\w-]*(\.[\w-]+)+$/.test(dotted) ? { kind: 'text', term: dotted } : null;
  }
  if (toolName === 'Glob') {
    const base = pattern.split('/').pop() ?? '';
    const parts = base.split(/[*?{}[\],]|\.[A-Za-z0-9]+$/).filter((p) => /^[\w-]{3,}$/.test(p));
    const best = parts.sort((a, b) => b.length - a.length)[0];
    return best ? { kind: 'file', term: best } : null;
  }
  return null;
}

/** Counts a shown nudge as `hook:nudge` in the usage table, so `contract-rag usage` compares hints with index tool calls. */
async function recordNudge(pool: ReturnType<typeof createPool>, event: HookEvent, target: NudgeTerm): Promise<void> {
  if (!config.usage.enabled) return;
  await recordToolUsage(pool, { tool: 'hook:nudge', sessionId: event.session_id, input: config.usage.storeInput ? { tool: event.tool_name, ...target } : undefined }).catch(() => undefined);
}

/**
 * PreToolUse on Grep/Glob: when the pattern is a symbol or file name that the index knows, return a
 * hint naming the matches, so the agent uses the index tools instead. Null when there is nothing to say.
 */
export async function nudgeHook(event: HookEvent): Promise<string | null> {
  const { enabled, limit } = config.hooks.nudge;
  const target = enabled ? nudgeTerm(event.tool_name, event.tool_input) : null;
  if (!target || unseen(event.session_id, [`nudge:${target.kind}:${target.term}`]).length === 0) return null;
  const pool = createPool();
  try {
    // No ensureSchema (hot path, see contextHook).
    if (target.kind === 'route') {
      const { hits } = await searchEndpoints(pool, target.term, limit);
      if (!hits.length) return null;
      await recordNudge(pool, event, target);
      return [`contract-rag has endpoints matching "${target.term}":`,
        ...hits.map((h) => `- ${h.method} ${h.route} -> ${h.handler} (${h.service}:${h.path}:${h.line})`),
        'find_endpoint returns the full path, parameters, request/response models and handler location, with no grep. Tools are deferred: load first with ToolSearch `select:mcp__contract-rag__find_endpoint`.'].join('\n');
    }
    if (target.kind === 'symbol' || target.kind === 'text') {
      const lines: string[] = [];
      if (target.kind === 'symbol') {
        for await (const c of streamSymbols(pool, target.term, limit)) lines.push(`- ${c.name} [${c.type}] ${c.service}:${c.path} (usedBy ${c.usedBy})`);
      }
      if (!lines.length) {
        // Not an export: it may be a translation key or a UI text.
        const { hits } = await searchTranslations(pool, target.term, limit);
        if (hits.length) {
          await recordNudge(pool, event, target);
          return [`contract-rag has translations matching "${target.term}":`,
            ...hits.map((h) => `- ${h.service}: ${h.key} = ${JSON.stringify(h.values.en ?? Object.values(h.values)[0])} (${Object.keys(h.values).join(', ')}; used in ${h.usedCount} places)`),
            'find_text returns the text in every language and the source lines that use the key, with no grep. Tools are deferred: load first with ToolSearch `select:mcp__contract-rag__find_text`.'].join('\n');
        }
        const gql = await searchGraphql(pool, target.term, limit);
        if (!gql.definitions.length && !gql.usedIn.length) return null;
        await recordNudge(pool, event, target);
        return [`contract-rag has GraphQL names matching "${target.term}":`,
          ...gql.definitions.slice(0, limit).map((d) => `- ${d.service}: ${d.parent ? `${d.parent}.` : ''}${d.name}${d.type ? `: ${d.type}` : ''} (${d.path}:${d.line})`),
          `selected or declared in ${gql.usedCount} operation places.`,
          'find_graphql returns the schema definition and every operation (file:line) that uses it, with no grep. Tools are deferred: load first with ToolSearch `select:mcp__contract-rag__find_graphql`.'].join('\n');
      }
      await recordNudge(pool, event, target);
      return [`contract-rag knows "${target.term}" (exact export match):`, ...lines,
        'find_symbol gives the signature, get_imports the importers, get_field_usage the files that read a field of an export, with no grep. Grep only for calls of standalone functions and line numbers.', LOAD_TOOLS].join('\n');
    }
    const files = await findFiles(pool, target.term, limit);
    if (!files.length) return null;
    await recordNudge(pool, event, target);
    return [`contract-rag has indexed files matching "${target.term}":`, ...files.map((f) => `- ${f.service}:${f.path} (${f.exports} exports)`),
      'find_file lists more, list_file_exports shows what a file exports.', LOAD_TOOLS].join('\n');
  } finally {
    await pool.end();
  }
}

/** What the SessionStart hook says: `context` goes to the model, `notice` is shown to the user. */
export interface SessionOutput {
  context: string | null;
  notice: string | null;
}

/**
 * SessionStart: bring the index up to date, then describe it in a few lines. When the project has an
 * installed contract-rag skill that no longer matches the template, tell the user to re-install it.
 */
export async function sessionHook(event: HookEvent = {}): Promise<SessionOutput> {
  if (!config.hooks.session.enabled) return { context: null, notice: null };
  await syncHook();
  let notice: string | null = null;
  try {
    if (event.cwd && skillStatus(event.cwd) === 'stale') {
      notice = `contract-rag: the skill in ${event.cwd}/.claude/skills is outdated. Run \`npx contract-rag init\` there (or \`yarn install-skill ${event.cwd}\` in the contract-rag checkout) to update it.`;
    }
  } catch {
    // an unreadable project config must not hide the index summary
  }
  const pool = createPool();
  try {
    await ensureSchema(pool);
    const services = await listServiceSummaries(pool);
    const context = services.length
      ? [
          'contract-rag index (use its MCP tools instead of grep/find for symbols, files and importers; `service` is the name below):',
          ...services.map((s) => `- ${s.service}: ${s.files} files, ${s.exports} exports`),
        ].join('\n')
      : null;
    return { context, notice };
  } finally {
    await pool.end();
  }
}
