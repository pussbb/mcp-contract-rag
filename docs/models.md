# Models and providers

contract-rag works without a model. Three features can use one, each with its own section in `contract-rag.yaml`:

| Section | Used by | What is sent | When it fails |
|---|---|---|---|
| `triage` | `match_internal_utilities` and `search_documents`: picks the best of the ranked rows | the query, and the contracts or doc sections found | the ranked rows are returned |
| `llm` | `llm()` in plugins, and `contract-rag enrich` | whatever the plugin passes; for `enrich` source code | `llm()` throws; `enrich` skips the export |
| `embeddings` | semantic search | contracts and doc text | keyword search only |

`llm` takes what it leaves out from `triage`, also when `triage.enabled` is off. All keys: [`configuration.md`](./configuration.md).

## Choose a provider

`provider` is the protocol, not the company: `openai` is any service with an OpenAI-compatible `/chat/completions`, `anthropic` is the Anthropic Messages API.

**Local (LM Studio, Ollama)**, the default. Nothing leaves your machine.

```yaml
llm:
  url: http://localhost:1234/v1     # LM Studio; Ollama: http://localhost:11434/v1
  model: google/gemma-3-4b
```

**OpenAI**

```yaml
llm:
  url: https://api.openai.com/v1
  model: gpt-4o-mini
  # key: OPENAI_API_KEY in the environment
```

**Anthropic**

```yaml
llm:
  provider: anthropic
  model: claude-haiku-5-5           # the default
  # key: ANTHROPIC_API_KEY in the environment
```

**Another provider**, for example NVIDIA:

```yaml
llm:
  url: https://integrate.api.nvidia.com/v1
  model: <an id from `contract-rag models`>
  apiKey: ${NVIDIA_API_KEY}
```

A `url` copied from provider docs may end in `/models`, `/chat/completions`, `/embeddings` or `/messages`; that part is dropped.

## Find a model

```
contract-rag models                                                       # the configured provider; * marks the models in use
contract-rag models gemma                                                 # ids that contain "gemma"
contract-rag models gemma --url=https://integrate.api.nvidia.com/v1       # another provider; no key is sent
contract-rag models --provider=anthropic                                  # needs ANTHROPIC_API_KEY
```

This lists what the provider offers. It does not tell whether a model is good at the task or free to use.

## Keys

- Put keys in the environment, or write `${NAME}` in the YAML, never a literal in a shared file. `contract-rag config` hides them.
- A key is sent only to the `url` it is configured for. `llm` does not reuse the `triage` key for another provider or another `url`.
- `OPENAI_API_KEY` is the fallback for **every** `openai` type `url` without an `apiKey`. Set `apiKey` when you use another provider and have that variable set.

## Behavior to know

- **JSON output.** Models are asked for JSON that follows a schema. One that refuses schemas is asked again with the schema in the prompt, and in that way for the rest of the process. The answer is checked in both cases.
- **Temperature.** `0` for `openai`; not sent for `anthropic`, because current Claude models reject any value but their default. `temperature: null` leaves it out for other models that do the same.
- **Triage with Anthropic** uses a forced tool call, so the model must allow one: Claude Haiku 5.5 does, Claude Sonnet 5.6 does not. `llm()` uses structured outputs and has no such limit.
- **`triage.cooldownMs`** applies to triage only: after a failure it skips the model for a minute.

What has been tried for real: LM Studio for all three, and the public model list of NVIDIA. Requests to OpenAI, Anthropic and NVIDIA are tested against fake servers only.
