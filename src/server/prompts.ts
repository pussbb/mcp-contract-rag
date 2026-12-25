import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const user = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });

/** Ready-made workflows over the tools; Claude Code shows them as `/mcp__contract-rag__<name>`. */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'reuse-check',
    {
      title: 'Check for existing code first',
      description: 'Look for existing code before writing something new',
      argsSchema: z.object({ need: z.string().describe('What you want to build, in plain words') }),
    },
    ({ need }) => user([
      `I am about to build this: ${need}`,
      'Before writing code, find out what already exists:',
      '1. Call match_internal_utilities with two or three different phrasings, and search_documents once.',
      '2. For each good candidate call find_symbol to see who uses it, and Read its file to confirm that it does what the name says.',
      'Then answer: reuse as is, extend (say what is missing), or write new (say why nothing fits). Give file paths. Do not change code yet.',
    ].join('\n')),
  );

  server.registerPrompt(
    'impact',
    {
      title: 'Impact of a change',
      description: 'What a change to an export or file would affect',
      argsSchema: z.object({ target: z.string().describe('Export name or file path') }),
    },
    ({ target }) => user([
      `Work out what a change to \`${target}\` would affect.`,
      '1. Locate it with find_symbol (a name) or find_file (a path).',
      '2. Call get_imports for the importers, and again for importers that only re-export it. For an object or hook, call get_field_usage to see which fields are read.',
      '3. The import graph is file-level: grep the importers for the name to confirm real uses.',
      'Report the affected files grouped by risk, the tests that cover them, and what the index cannot show.',
    ].join('\n')),
  );

  server.registerPrompt(
    'unused-code',
    {
      title: 'Find removable code',
      description: 'Verified list of exports that can be removed',
      argsSchema: z.object({ service: z.string().optional().describe('Indexed service; all when empty') }),
    },
    ({ service }) => user([
      `Find exports that can be removed${service ? ` in service \`${service}\`` : ''}.`,
      '1. Call find_dead_code.',
      '2. Zero importers does not prove a symbol is unused: entry points, framework conventions (routes, pages, decorators), dynamic imports, tests and other repositories do not show up. Grep each candidate before listing it.',
      'Report two lists, safe to remove and unsure, with the reason for each. Do not delete anything.',
    ].join('\n')),
  );
}
