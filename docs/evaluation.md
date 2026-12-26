# Evaluating tool selection

`evals/contract-rag.xml` holds question/answer pairs over the test fixtures. They check that an agent picks the right contract-rag tool and gets the right answer, which is what tool descriptions and server `instructions` influence.

1. `yarn db:up`, then index the fixtures: point `CONTRACT_RAG_CONFIG` at a YAML with services `py-fixture` (`test/fixtures/py-service`) and `cs-fixture` (`test/fixtures/cs-service`), and run `yarn index`.
2. Run the harness from the installed `mcp-builder` skill (needs `ANTHROPIC_API_KEY` and the `anthropic` and `mcp` Python packages):

```
python .agents/skills/mcp-builder/scripts/evaluation.py -t stdio -c yarn -a --silent -a start -e CONTRACT_RAG_CONFIG=/path/to/that.yaml evals/contract-rag.xml
```

3. Change a tool description or the `instructions`, rerun, and compare accuracy and the tool calls per answer in the report.

Add pairs for your own codebase to a copy of the file; answers must be single, checkable strings.

`contract-rag usage` also shows `hook:nudge` (grep hints shown) next to the index tools, with total response bytes per tool.

# Trial: generated descriptions

`scripts/describe-trial.ts` measures whether descriptions written by a local model improve search for exports without a doc comment. It works on a throwaway index and compares the rank of a known answer before and after. The usage is at the top of the script.

Result of December 2026, `google/gemma-3-4b`, two real projects (TypeScript and Python), 1006 exports of which 200 undocumented, keyword plus semantic search without triage:

| Answer is | Questions | In the top 3 | In the top 12 |
|---|---|---|---|
| an undocumented export | 45 | 8 → 19 | 14 → 27 |
| a documented export (control) | 16 | 8 → 7 | 11 → 11 |

Limits: the questions were written by the author of the trial from the source, before any description existed. The index was smaller than a full one, where more exports compete. `contract-rag enrich` does this for a real index.
