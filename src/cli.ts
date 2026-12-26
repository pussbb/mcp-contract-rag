#!/usr/bin/env node
import path from 'node:path';
import { mcpAddCommand, installHooks, installSkill, distStatus, HOOKS } from './hooks/install.js';
import { runHook } from './hooks/run.js';

const [command, ...args] = process.argv.slice(2);

// Hooks and the server run from dist/ when it is current; warn when a pull left it behind the sources.
if (import.meta.url.includes('/dist/') && distStatus() === 'stale') {
  console.error('[contract-rag] dist/ is older than src/: run `yarn build` (and re-run install-hooks) to pick up the latest changes.');
}

const HELP = `contract-rag <command>

  init [dir] [--no-install] [--no-mcp] [--no-hooks] [--no-skill] [--shared] [--allow-tools]
                                 set a project up: package, contract-rag.yaml, .mcp.json, hooks and skill
  config [get <key> | set <key> <value> [--shared]]
                                 show or change settings; set writes your own contract-rag.local.yaml unless --shared
  db <up|down>                   start or stop the bundled PostgreSQL (Docker)
  serve                          run the MCP server (stdio, or http with server.transport)
  index [--service=N] [--root=P] [--watch]
                                 sync the index now; --watch keeps it current until Ctrl-C
  check [name...]                run the configured checks (tests, lint, ...) and store the results for check_results
  plugins                        load the configured plugins and list their tools and tables
  plugins enable|disable <name>  turn a plugin on or off; its tables stay
  plugins remove <name> [--yes]  take a plugin out of contract-rag.yaml and delete its tables
  enrich [--service=N] [--limit=N] [--dry-run] [--clear]
                                 let the configured model describe exports that have no doc comment (--clear removes that again)
  models [text] [--url=U] [--provider=openai|anthropic]
                                 list the models of the configured (or given) provider, to choose llm.model or triage.model
  new-plugin <file.mjs> [example|summarize-errors|unused-code]
                                 write a plugin to start from
  usage                          show recorded tool calls
  dead-code [--service=S] [--max-usage=N] [--limit=L]
                                 find potentially dead/unused exports
  hook <sync|usage|context|nudge|session> Claude Code hook handler (reads the event on stdin)
  install-hooks [dir] [--shared] [--allow-tools]
                                 add the hooks to a project's Claude Code settings (--allow-tools: also allow the read-only MCP tools without prompts)
  uninstall-hooks [dir] [--shared]
  install-skill [dir]            add the contract-rag skill (.claude/skills/contract-rag) to a project
  --version
`;

switch (command) {
  case 'init':
    (await import('./setup/init.js')).runInit(args);
    break;
  case 'config':
    (await import('./setup/config-cli.js')).runConfigCli(args);
    break;
  case 'db':
    (await import('./setup/db-cli.js')).runDbCli(args[0]);
    break;
  case '--version':
    console.log((await import('./version.js')).version);
    break;
  case 'serve':
    await import('./server/index.js');
    break;
  case 'index':
    await (await import('./parser/indexer.js')).runIndexCli(args);
    break;
  case 'check':
    await (await import('./plugins/cli.js')).runCheckCli(args);
    break;
  case 'plugins':
    await (await import('./plugins/cli.js')).runPluginsCli(args);
    break;
  case 'enrich':
    await (await import('./enrich/index.js')).runEnrichCli(args);
    break;
  case 'models':
    await (await import('./llm/models-cli.js')).runModelsCli(args);
    break;
  case 'new-plugin':
    (await import('./plugins/cli.js')).newPluginCli(args[0], args[1]);
    break;
  case 'usage':
    await import('./usage-cli.js');
    break;
  case 'dead-code':
    await (await import('./dead-code-cli.js')).runDeadCodeCli(args);
    break;
  case 'hook':
    await runHook(args[0]);
    break;
  case 'install-hooks':
  case 'uninstall-hooks': {
    const uninstall = command === 'uninstall-hooks';
    const projectDir = path.resolve(args.find((a) => !a.startsWith('--')) ?? process.cwd());
    const { file, changed } = installHooks({ projectDir, shared: args.includes('--shared'), uninstall, allowTools: args.includes('--allow-tools') });
    console.log(`${uninstall ? 'Removed hooks from' : changed ? 'Installed hooks in' : 'Hooks already up to date in'} ${file}`);
    if (!uninstall) {
      for (const h of HOOKS) console.log(`  ${h.event}${h.matcher ? ` (${h.matcher})` : ''} -> hook ${h.hook}`);
      if (distStatus() !== 'fresh') console.log(`\nNote: dist/ is ${distStatus()}, so hooks run through tsx (~0.5 s each). Run \`yarn build\` and re-run install-hooks to use the compiled build.`);
      console.log(`\nRegister the MCP server for that project (once):\n  cd ${projectDir} && ${mcpAddCommand(projectDir)}`);
    }
    break;
  }
  case 'install-skill': {
    const projectDir = path.resolve(args.find((a) => !a.startsWith('--')) ?? process.cwd());
    const { file, changed } = installSkill(projectDir);
    console.log(`${changed ? 'Wrote' : 'Skill already up to date at'} ${file}`);
    break;
  }
  default:
    console.log(HELP);
    process.exitCode = command ? 1 : 0;
}
