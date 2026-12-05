import path from 'node:path';
import { mcpAddCommand, installHooks, installSkill, distStatus, HOOKS } from './hooks/install.js';
import { runHook } from './hooks/run.js';

const [command, ...args] = process.argv.slice(2);

// Hooks and the server run from dist/ when it is current; warn when a pull left it behind the sources.
if (import.meta.url.includes('/dist/') && distStatus() === 'stale') {
  console.error('[contract-rag] dist/ is older than src/: run `yarn build` (and re-run install-hooks) to pick up the latest changes.');
}

const HELP = `contract-rag <command>

  serve                          run the MCP server on stdio
  index [--service=N] [--root=P] [--watch]
                                 sync the index now; --watch keeps it current until Ctrl-C
  usage                          show recorded tool calls
  dead-code [--service=S] [--max-usage=N] [--limit=L]
                                 find potentially dead/unused exports
  hook <sync|usage|context|nudge|session> Claude Code hook handler (reads the event on stdin)
  install-hooks [dir] [--shared] [--allow-tools]
                                 add the hooks to a project's Claude Code settings (--allow-tools: also allow the read-only MCP tools without prompts)
  uninstall-hooks [dir] [--shared]
  install-skill [dir]            add the contract-rag skill (.claude/skills/contract-rag) to a project
`;

switch (command) {
  case 'serve':
    await import('./server/index.js');
    break;
  case 'index':
    await (await import('./parser/indexer.js')).runIndexCli(args);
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
      console.log(`\nRegister the MCP server for that project (once):\n  cd ${projectDir} && ${mcpAddCommand()}`);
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
