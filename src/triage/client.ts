import { config } from '../config.js';
import { anthropicMessage, DEFAULT_TEMPERATURE, describeModel, openAiJson, PROVIDER_DEFAULTS, type ModelSettings, type Prompt } from '../llm/http.js';

export type TriageSettings = ModelSettings;

const ANTHROPIC_MAX_TOKENS = 256;

/** The `triage` config with the provider's default URL and model, and the key from the environment when not set. */
export function resolveTriage(cfg: typeof config.triage = config.triage, env: Record<string, string | undefined> = process.env): TriageSettings {
  const d = PROVIDER_DEFAULTS[cfg.provider];
  return {
    provider: cfg.provider,
    url: (cfg.url || d.url).replace(/\/+$/, ''),
    model: cfg.model || d.model,
    apiKey: cfg.apiKey || env[d.keyEnv] || undefined,
    temperature: cfg.temperature === undefined ? DEFAULT_TEMPERATURE[cfg.provider] : cfg.temperature,
    timeoutMs: cfg.timeoutMs,
  };
}

/** `provider model at url`, for log lines (never the key). */
export const describeTriage = (s: TriageSettings = resolveTriage()): string => describeModel(s);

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
export async function selectIndexes(prompt: Prompt, count: number, s: TriageSettings = resolveTriage()): Promise<number[]> {
  const parsed = s.provider === 'anthropic' ? await askAnthropic(prompt, s) : await openAiJson(prompt, 'selection', SELECTION_SCHEMA, s);
  const selected = (parsed as { selected?: unknown } | null)?.selected;
  if (!Array.isArray(selected)) throw new Error('malformed triage response');
  const seen = new Set<number>();
  for (const i of selected) {
    if (Number.isInteger(i) && i >= 0 && i < count) seen.add(i as number);
  }
  return [...seen];
}

/** A forced tool call returns the arguments as a parsed object. */
async function askAnthropic({ system, user }: Prompt, s: TriageSettings): Promise<unknown> {
  if (!s.apiKey) throw new Error('triage.provider is anthropic but no API key is set (triage.apiKey or ANTHROPIC_API_KEY)');
  const data = await anthropicMessage<{ content?: { type: string; input?: unknown }[] }>({
    max_tokens: ANTHROPIC_MAX_TOKENS,
    system,
    messages: [{ role: 'user', content: user }],
    tools: [{ name: 'select', description: 'Report the indexes of the selected candidates, best first.', input_schema: SELECTION_SCHEMA }],
    tool_choice: { type: 'tool', name: 'select' },
  }, s);
  return data.content?.find((b) => b.type === 'tool_use')?.input;
}
