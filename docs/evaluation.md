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
