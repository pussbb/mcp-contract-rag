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
  return new Error(`${label} HTTP ${res.status}${reason ? `: ${reason.slice(0, 300)}` : ''}`);
}

const deadline = (s: ModelSettings, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(s.timeoutMs)]) : AbortSignal.timeout(s.timeoutMs);

/** Asks an OpenAI-compatible `/chat/completions` endpoint for JSON that follows `schema`, and returns it parsed. */
export async function openAiJson({ system, user }: Prompt, name: string, schema: object, s: ModelSettings, signal?: AbortSignal): Promise<unknown> {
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
      response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } },
    }),
  });
  if (!res.ok) throw await httpError(res, 'OpenAI-compatible API');
  const choice = ((await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null } }[] }).choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('the reply was cut off at the token limit');
  return JSON.parse(choice?.message?.content ?? '');
}

/** Posts `body` to the Anthropic Messages API and returns the reply. */
export async function anthropicMessage<T>(body: Record<string, unknown>, s: ModelSettings, signal?: AbortSignal): Promise<T> {
  const base = s.url.endsWith('/v1') ? s.url : `${s.url}/v1`;
  const res = await fetch(`${base}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': s.apiKey ?? '', 'anthropic-version': ANTHROPIC_VERSION },
    signal: deadline(s, signal),
    body: JSON.stringify({ model: s.model, ...(s.temperature === null ? {} : { temperature: s.temperature }), ...body }),
  });
  if (!res.ok) throw await httpError(res, 'Anthropic API');
  return (await res.json()) as T;
}
