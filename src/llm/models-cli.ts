import { config } from '../config.js';
import { describeError } from '../log.js';
import { baseUrl, listModels, PROVIDER_DEFAULTS, type Provider } from './http.js';
import { resolveLlm } from './index.js';

const TIMEOUT_MS = 15_000;

/**
 * `contract-rag models [text] [--url=U] [--provider=P]`: the models a provider offers whose id contains `text`.
 * Without options it asks the provider configured under `llm` / `triage`. No key is sent to a url given here.
 */
export async function runModelsCli(args: string[]): Promise<void> {
  const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const text = args.find((a) => !a.startsWith('--'))?.toLowerCase() ?? '';
  const provider = option('provider') as Provider | undefined;
  if (provider && !(provider in PROVIDER_DEFAULTS)) {
    console.error(`Unknown provider "${provider}": use ${Object.keys(PROVIDER_DEFAULTS).join(' or ')}. For any OpenAI-compatible API use openai with --url`);
    process.exitCode = 1;
    return;
  }
  const current = resolveLlm();
  const other = Boolean(option('url') || provider);
  const url = option('url');
  const target = url
    ? { provider: provider ?? 'openai', url: baseUrl(url), timeoutMs: TIMEOUT_MS }
    : { ...(provider ? resolveLlm({ triage: config.triage, llm: { ...config.llm, provider, url: undefined, apiKey: undefined } }) : current), timeoutMs: TIMEOUT_MS };
  try {
    const ids = await listModels(target);
    const found = ids.filter((id) => id.toLowerCase().includes(text));
    console.log(`${target.url}: ${found.length} of ${ids.length} models\n${found.map((id) => `${!other && (id === current.model || id === config.triage.model) ? '*' : ' '} ${id}`).join('\n')}`);
  } catch (err) {
    console.error(`${target.url}: ${describeError(err)}`);
    process.exitCode = 1;
  }
}
