import { config } from '../config.js';

export type Provider = 'openai' | 'anthropic';

/** Everything needed to call the triage model, with provider defaults filled in. */
export interface TriageSettings {
  provider: Provider;
  url: string;
  model: string;
  apiKey?: string;
  temperature: number | null;
  timeoutMs: number;
}

const DEFAULTS = {
  openai: { url: 'http://localhost:1234/v1', model: 'local-model', keyEnv: 'OPENAI_API_KEY' },
  anthropic: { url: 'https://api.anthropic.com', model: 'claude-haiku-5-5', keyEnv: 'ANTHROPIC_API_KEY' },
} as const;

const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_MAX_TOKENS = 256;

/** The `triage` config with the provider's default URL and model, and the key from the environment when not set. */
export function resolveTriage(cfg: typeof config.triage = config.triage, env: Record<string, string | undefined> = process.env): TriageSettings {
  const d = DEFAULTS[cfg.provider];
  return {
    provider: cfg.provider,
    url: (cfg.url || d.url).replace(/\/+$/, ''),
    model: cfg.model || d.model,
    apiKey: cfg.apiKey || env[d.keyEnv] || undefined,
    temperature: cfg.temperature,
    timeoutMs: cfg.timeoutMs,
  };
}

/** `provider model at url`, for log lines (never the key). */
export const describeTriage = (s: TriageSettings = resolveTriage()): string => `${s.provider} model ${s.model} at ${s.url}`;

/** An Error for a non-2xx reply that carries the provider's reason (e.g. "model needs 47 GB", "invalid x-api-key"), not just the status. */
export async function httpError(res: Response, label = 'LM Studio'): Promise<Error> {
  let reason = '';
  try {
    const body = (await res.text()).trim();
    try {
      const msg = (JSON.parse(body) as { error?: { message?: unknown } | string }).error;
      reason = typeof msg === 'string' ? msg : typeof msg?.message === 'string' ? msg.message : body;
    } catch {
      reason = body;
    }
  } catch {
    // an unreadable body leaves just the status
  }
  return new Error(`${label} HTTP ${res.status}${reason ? `: ${reason.slice(0, 300)}` : ''}`);
}

const SELECTION_SCHEMA = {
  type: 'object',
  properties: { selected: { type: 'array', items: { type: 'integer' } } },
  required: ['selected'],
  additionalProperties: false,
} as const;

/**
 * Asks the configured model which of `count` numbered candidates to keep (`{"selected":[0,1]}`).
 * Returns the distinct integers in `0..count-1`, in the model's order; anything else it says is ignored.
 * One entry point for both providers: LM Studio and other OpenAI-compatible servers, and the Anthropic API.
 */
export async function selectIndexes(prompt: { system: string; user: string }, count: number, s: TriageSettings = resolveTriage()): Promise<number[]> {
  const parsed = s.provider === 'anthropic' ? await askAnthropic(prompt, s) : await askOpenAi(prompt, s);
  const selected = (parsed as { selected?: unknown } | null)?.selected;
  if (!Array.isArray(selected)) throw new Error('malformed triage response');
  const seen = new Set<number>();
  for (const i of selected) {
    if (Number.isInteger(i) && i >= 0 && i < count) seen.add(i as number);
  }
  return [...seen];
}

async function askOpenAi({ system, user }: { system: string; user: string }, s: TriageSettings): Promise<unknown> {
  const res = await fetch(`${s.url}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}) },
    signal: AbortSignal.timeout(s.timeoutMs),
    body: JSON.stringify({
      model: s.model,
      ...(s.temperature === null ? {} : { temperature: s.temperature }),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'selection', strict: true, schema: SELECTION_SCHEMA } },
    }),
  });
  if (!res.ok) throw await httpError(res, 'OpenAI-compatible API');
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return JSON.parse(data.choices?.[0]?.message?.content ?? '');
}

/** The Messages API has no JSON mode: a forced tool call returns the arguments as a parsed object. */
async function askAnthropic({ system, user }: { system: string; user: string }, s: TriageSettings): Promise<unknown> {
  if (!s.apiKey) throw new Error('triage.provider is anthropic but no API key is set (triage.apiKey or ANTHROPIC_API_KEY)');
  const base = s.url.endsWith('/v1') ? s.url : `${s.url}/v1`;
  const res = await fetch(`${base}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': s.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    signal: AbortSignal.timeout(s.timeoutMs),
    body: JSON.stringify({
      model: s.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      ...(s.temperature === null ? {} : { temperature: s.temperature }),
      system,
      messages: [{ role: 'user', content: user }],
      tools: [{ name: 'select', description: 'Report the indexes of the selected candidates, best first.', input_schema: SELECTION_SCHEMA }],
      tool_choice: { type: 'tool', name: 'select' },
    }),
  });
  if (!res.ok) throw await httpError(res, 'Anthropic API');
  const data = (await res.json()) as { content?: { type: string; input?: unknown }[] };
  return data.content?.find((b) => b.type === 'tool_use')?.input;
}
