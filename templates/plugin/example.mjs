// A contract-rag plugin: a module that default-exports a function returning { name, tools }.
// Everything it needs is passed in, so there is nothing to install. See docs/plugins.md.

/** @param {import('mcp-contract-rag/src/plugins/types.js').PluginApi} api */
export default ({ z, query, options }) => ({
  name: 'example',
  tools: [
    {
      name: 'largest_modules',
      title: 'Files with the most exports',
      // The description is what makes the agent pick this tool: say when to use it.
      description: 'Lists the files that export the most, as candidates for splitting.',
      inputSchema: z.object({
        service: z.string().optional().describe('Limit to one indexed service'),
      }),
      readOnly: true, // it changes nothing, so clients may run it without asking
      needsIndex: true, // sync the index first
      async run({ service }) {
        const { rows } = await query(
          `SELECT service_name AS service, file_path AS path, count(*)::int AS exports
             FROM codebase_exports
            WHERE $1::text IS NULL OR service_name = $1
            GROUP BY service_name, file_path
            ORDER BY exports DESC, path
            LIMIT $2`,
          [service ?? null, options.limit ?? 10],
        );
        return rows;
      },
    },
  ],
});
