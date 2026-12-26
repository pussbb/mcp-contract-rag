# Generated descriptions: `contract-rag enrich`

Search finds an export by its name, signature and description. Many exports have no doc comment, so a question in other words than the name misses them. `enrich` lets a model write the missing descriptions from the source.

In a trial with a small local model, 45 questions about undocumented exports had the answer in the top 3 for 19 instead of 8; see [`evaluation.md`](./evaluation.md).

## Use it

```
contract-rag enrich --dry-run              # how many are missing; asks no model
contract-rag enrich --limit=500            # the most imported ones first
contract-rag enrich                        # all
contract-rag enrich --service=api          # one service
contract-rag enrich --clear [--service=N]  # remove all generated text
```

It uses the model under `llm` ([`models.md`](./models.md)). Each run, `--dry-run` included, first syncs the index with the files.

- **Time**: about 0.8 s per export with `gemma-3-4b` and `parallel: 4` on the author's machine, so 700 take about 10 minutes.
- **Stop and continue**: results are stored one by one. Stop it whenever you like; the next run does what is missing.
- **Failures**: an export that fails is logged and stays without a description until the next run. After 10 failures in a row the model is taken to be down, and the run stops with exit code 1. Other failures do not change the exit code: read the last line.

## Settings

```yaml
enrich:
  types: [function, hook, component, class]   # kinds of exports to describe
  minLines: 4                                 # skip shorter definitions: they say no more than the signature
  parallel: 4                                 # requests at once
  allowRemote: false                          # true: source code may go to a model on another machine
```

`enrich` sends the definition of each export, at most 60 lines and 4000 characters, with its path. A model counts as local on `localhost`, `127.x.x.x`, `[::1]` and `host.docker.internal`; a machine in your own network does not.

## How the text is used

- Tools return it as `generatedDescription`, never as `description`, and the hook output marks it `generated:`. It is a model's guess and sometimes wrong: agents should read the code before relying on it.
- A doc comment always wins. Write one, and the generated text is no longer used.
- Keyword search, embeddings and triage use it where there is no doc comment.

## When code changes

Each text is stored with a hash of the definition it describes.

| Event | Generated text |
|---|---|
| another part of the file changes | kept |
| the definition changes | gone until the next `enrich` |
| the definition is changed back | returns, unless a newer text replaced it or a later `enrich` cleaned it up |
| `index --reset --service=N` | kept in storage, returns when the service is indexed again |
| `index --reset-all`, `enrich --clear` | deleted |

It does not run during a sync, because that happens inside tool calls and must be fast. Run it now and then, for example from cron. How it is stored: [`architecture.md`](./architecture.md).
