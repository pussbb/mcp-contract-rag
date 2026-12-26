// All SQL lives in this folder. Callers import from here, never from `pg` queries elsewhere.
export { createPool, createExternalPool, ensureSchema, ping, dropSchema } from './pool.js';
export { searchExports, streamTopExports, streamSymbols, streamSymbolsLoose, streamFileExports, streamServiceExports, getImporters, getTopImporters, getFieldUsage, type FieldUsageRow, findFieldOwners, type FieldOwnerRow, getFieldReaders, listServices, listServiceSummaries, type ServiceSummary, listFiles, findFiles, type IndexedFile, getDependencies, searchByType, streamAllExports, streamEdges, type DependencyEdge, tokenize, type Contract, findDeadCode, type DeadCodeRow, withCopies, type ExportCopy } from './search.js';
export { readOnlyQuery, describeTables, isReadStatement, type ReadOnlyResult, type ReadOnlyLimits } from './readonly.js';
export { recordCheckResult, latestCheckResults, type CheckResult, type CheckStatus, type StoredCheckResult } from './checks.js';
export { deferredPluginStore, dropPluginSchema, openPluginStore, pluginSchema, pluginTables, type PluginTables, type PluginStore } from './plugin-store.js';
export * from './descriptions.js';
export { recordToolUsage, usageSummary, type ToolUsage, type UsageSummaryRow } from './usage.js';
export { streamRows } from './stream.js';
export * from './sync.js';
export * from './docs.js';
export * from './translations.js';
export * from './graphql.js';
export * from './api.js';
export { ensureEmbeddingSchema, pendingEmbeddings, countPendingEmbeddings, storeEmbeddings, type PendingExport } from './embeddings.js';
