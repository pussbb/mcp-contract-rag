export type Provider = 'openai' | 'anthropic';

/** Everything needed to call a model, with provider defaults filled in. */
export interface ModelSettings {
  provider: Provider;
  url: string;
  model: string;
  apiKey?: string;
  /** `null` leaves it out of the request. */
  temperature: number | null;
  timeoutMs: number;
}

export interface Prompt {
  system: string;
  user: string;
}

export const PROVIDER_DEFAULTS = {
  openai: { url: 'http://localhost:1234/v1', model: 'local-model', keyEnv: 'OPENAI_API_KEY' },
  anthropic: { url: 'https://api.anthropic.com', model: 'claude-haiku-5-5', keyEnv: 'ANTHROPIC_API_KEY' },
} as const;

/** Used when no temperature is configured. Current Claude models reject any value but their default, so none is sent. */
export const DEFAULT_TEMPERATURE = { openai: 0, anthropic: null } as const;

const ANTHROPIC_VERSION = '2023-06-01';

/** The API base of a configured URL: also accepts a full endpoint such as `https://host/v1/models`, as provider docs show it. */
export const baseUrl = (url: string): string => url.trim().replace(/\/+$/, '').replace(/\/(?:models|chat\/completions|embeddings|messages)$/, '');

/** `provider model at url`, for log lines (never the key). */
export const describeModel = (s: ModelSettings): string => `${s.provider} model ${s.model} at ${s.url}`;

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
  return Object.assign(new Error(`${label} HTTP ${res.status}${reason ? `: ${reason.slice(0, 300)}` : ''}`), { status: res.status });
}

const deadline = (s: ModelSettings, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(s.timeoutMs)]) : AbortSignal.timeout(s.timeoutMs);

/** Models that refused `response_format` with a JSON schema, as `url model`: they get the schema in the prompt from then on. */
const withoutSchema = new Set<string>();

const refusesSchema = (err: unknown): boolean =>
  err instanceof Error && [400, 422].includes((err as { status?: number }).status ?? 0) && /response_format|json_schema|structured|guided/i.test(err.message);

/** The JSON object in a reply that may wrap it in a code fence, reasoning or other text. */
export function jsonIn(text: string): unknown {
  const answer = text.replace(/^[\s\S]*<\/think>/, '');
  const start = answer.indexOf('{');
  return JSON.parse(start < 0 ? answer : answer.slice(start, answer.lastIndexOf('}') + 1));
}

/**
 * Asks an OpenAI-compatible `/chat/completions` endpoint for JSON that follows `schema`, and returns it parsed.
 * Not every provider and model supports schemas; one that refuses is asked again with the schema in the prompt.
 * The caller must check the result either way.
 */
export async function openAiJson(prompt: Prompt, name: string, schema: object, s: ModelSettings, signal?: AbortSignal): Promise<unknown> {
  const model = `${s.url} ${s.model}`;
  if (!withoutSchema.has(model)) {
    try {
      return await openAiChat(prompt, { response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } } }, s, signal);
    } catch (err) {
      if (!refusesSchema(err)) throw err;
      withoutSchema.add(model);
    }
  }
  return openAiChat({ ...prompt, system: `${prompt.system}\n\nAnswer with one JSON object that matches this JSON schema, and nothing else:\n${JSON.stringify(schema)}` }, {}, s, signal);
}

async function openAiChat({ system, user }: Prompt, extra: object, s: ModelSettings, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(`${s.url}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}) },
    signal: deadline(s, signal),
    body: JSON.stringify({
      model: s.model,
      ...(s.temperature === null ? {} : { temperature: s.temperature }),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      ...extra,
    }),
  });
  if (!res.ok) throw await httpError(res, 'OpenAI-compatible API');
  const choice = ((await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null } }[] }).choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('the reply was cut off at the token limit');
  return jsonIn(choice?.message?.content ?? '');
}

const anthropicBase = (url: string): string => (url.endsWith('/v1') ? url : `${url}/v1`);
const anthropicHeaders = (s: ModelSettings) => ({ 'x-api-key': s.apiKey ?? '', 'anthropic-version': ANTHROPIC_VERSION });

/** Ids of the models the provider offers, sorted. */
export async function listModels(s: Omit<ModelSettings, 'model' | 'temperature'>): Promise<string[]> {
  const anthropic = s.provider === 'anthropic';
  const ids: string[] = [];
  for (let after = ''; ;) {
    const url = anthropic ? `${anthropicBase(s.url)}/models?limit=1000${after && `&after_id=${encodeURIComponent(after)}`}` : `${s.url}/models`;
    const headers: Record<string, string> = anthropic ? anthropicHeaders(s as ModelSettings) : s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {};
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(s.timeoutMs) });
    if (!res.ok) throw await httpError(res, s.url);
    const page = (await res.json()) as { data?: { id?: unknown }[]; has_more?: boolean; last_id?: string };
    if (!Array.isArray(page.data)) throw new Error(`${url} did not return a model list`);
    ids.push(...page.data.map((m) => m.id).filter((id): id is string => typeof id === 'string'));
    if (!page.has_more || !page.last_id || page.last_id === after) return ids.sort();
    after = page.last_id;
  }
}

/** Posts `body` to the Anthropic Messages API and returns the reply. */
export async function anthropicMessage<T>(body: Record<string, unknown>, s: ModelSettings, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${anthropicBase(s.url)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...anthropicHeaders(s) },
    signal: deadline(s, signal),
    body: JSON.stringify({ model: s.model, ...(s.temperature === null ? {} : { temperature: s.temperature }), ...body }),
  });
  if (!res.ok) throw await httpError(res, 'Anthropic API');
  return (await res.json()) as T;
}
