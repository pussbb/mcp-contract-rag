/** The built-in tools. All of them only read the index, so `install-hooks --allow-tools` may allow them by name. */
export const BUILTIN_TOOLS = [
  'match_internal_utilities', 'find_symbol', 'list_file_exports', 'get_imports', 'list_services', 'find_file',
  'get_field_usage', 'find_dead_code', 'search_documents', 'find_text', 'find_graphql', 'find_endpoint',
] as const;
