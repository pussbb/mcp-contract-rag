-- In public, not the first schema on the search_path: another contract-rag schema in the same database must see gin_trgm_ops too.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- Tables are created in the schema named by `database.schema` in contract-rag.yaml
-- (the connection's search_path points at it), so names here are unqualified.
--
-- Every table is namespaced by service_name so several codebases (TypeScript, Python, ...)
-- can share one database without path collisions.
CREATE TABLE IF NOT EXISTS codebase_files (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    file_name    TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    language     TEXT NOT NULL,
    size_bytes   BIGINT,
    mtime_ms     BIGINT,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    updated_at   TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT codebase_files_pk PRIMARY KEY (service_name, file_path)
);

CREATE TABLE IF NOT EXISTS codebase_exports (
    id             SERIAL PRIMARY KEY,
    service_name   TEXT NOT NULL,
    file_path      TEXT NOT NULL,
    entity_name    TEXT NOT NULL,
    entity_type    TEXT NOT NULL,
    signature      TEXT NOT NULL,
    description    TEXT,
    priority_score INT DEFAULT 0,
    CONSTRAINT unique_export_in_file UNIQUE (service_name, file_path, entity_name),
    CONSTRAINT fk_export_file FOREIGN KEY (service_name, file_path)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE
);

-- Import graph inside one service: from_file (consumer) -> to_file (provider).
CREATE TABLE IF NOT EXISTS codebase_edges (
    id           SERIAL PRIMARY KEY,
    service_name TEXT NOT NULL,
    from_file    TEXT NOT NULL,
    to_file      TEXT NOT NULL,
    CONSTRAINT unique_edge UNIQUE (service_name, from_file, to_file),
    CONSTRAINT fk_edge_from FOREIGN KEY (service_name, from_file)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE,
    CONSTRAINT fk_edge_to FOREIGN KEY (service_name, to_file)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE
);

-- Third-party packages imported by each file (npm for TypeScript, PyPI for Python).
CREATE TABLE IF NOT EXISTS codebase_external_deps (
    id           SERIAL PRIMARY KEY,
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    package_name TEXT NOT NULL,
    ecosystem    TEXT NOT NULL,
    CONSTRAINT unique_external_dep UNIQUE (service_name, file_path, package_name),
    CONSTRAINT fk_dep_file FOREIGN KEY (service_name, file_path)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE
);

-- One row per MCP tool call, written by the PostToolUse hook.
CREATE TABLE IF NOT EXISTS codebase_tool_usage (
    id             SERIAL PRIMARY KEY,
    tool_name      TEXT NOT NULL,
    called_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    session_id     TEXT,
    input          JSONB,
    response_bytes INT
);

CREATE INDEX IF NOT EXISTS idx_exports_name_trgm ON codebase_exports USING gin (entity_name gin_trgm_ops);
-- Written by `contract-rag enrich` for exports without a doc comment. Never set when `description` is.
ALTER TABLE codebase_exports ADD COLUMN IF NOT EXISTS generated_description TEXT;
-- The search vector of older versions does not cover it: drop that one, it is added again below.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'codebase_exports'::regclass AND a.attname = 'search_tsv'
          AND pg_get_expr(d.adbin, d.adrelid) NOT LIKE '%generated_description%'
    ) THEN
        ALTER TABLE codebase_exports DROP COLUMN search_tsv;
    END IF;
END $$;
-- Full-text vector over name (A), description (B) and signature (C). The 'simple' config keeps code words
-- unstemmed; camelCase names are split so `getUserById` yields get, user, by, id. Generated + STORED, so it
-- stays consistent with the columns without a trigger.
ALTER TABLE codebase_exports ADD COLUMN IF NOT EXISTS search_tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', regexp_replace(regexp_replace(entity_name, '([a-z0-9])([A-Z])', '\1 \2', 'g'), '([A-Z]+)([A-Z][a-z])', '\1 \2', 'g')), 'A')
    || setweight(to_tsvector('simple', coalesce(description, generated_description, '')), 'B')
    || setweight(to_tsvector('simple', left(signature, 1000)), 'C')
) STORED;
-- Case-insensitive exact and prefix lookups of find_symbol's fallback.
CREATE INDEX IF NOT EXISTS idx_exports_name_lower ON codebase_exports (lower(entity_name) text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_exports_search_tsv ON codebase_exports USING gin (search_tsv);
CREATE INDEX IF NOT EXISTS idx_exports_priority ON codebase_exports (priority_score DESC);
CREATE INDEX IF NOT EXISTS idx_graph_edges ON codebase_edges (service_name, to_file, from_file);
CREATE INDEX IF NOT EXISTS idx_tool_usage_tool ON codebase_tool_usage (tool_name, called_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_deps_pkg ON codebase_external_deps (package_name);

-- Columns added after the first release; no-ops on a fresh database.
ALTER TABLE codebase_files ADD COLUMN IF NOT EXISTS size_bytes BIGINT;
ALTER TABLE codebase_files ADD COLUMN IF NOT EXISTS mtime_ms BIGINT;
ALTER TABLE codebase_exports ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;

-- Generated descriptions with the hash of the code they describe. They outlive re-indexing: the sync puts one back
-- on its export while the code is unchanged. No foreign key, because files are deleted and inserted again.
CREATE TABLE IF NOT EXISTS codebase_generated_descriptions (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    entity_name  TEXT NOT NULL,
    source_hash  TEXT NOT NULL,
    description  TEXT NOT NULL,
    model        TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT codebase_generated_descriptions_pk PRIMARY KEY (service_name, file_path, entity_name)
);

CREATE TABLE IF NOT EXISTS codebase_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Field-level usage: how often `importer_path` reads `field_name` off the value of `entity_name`
-- exported by `file_path`. One row per importer, so re-indexing a file replaces only its own rows.
-- The first draft of this table had no importer_path and was never populated; drop it once.
DO $$
BEGIN
    IF to_regclass('codebase_field_usage') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'codebase_field_usage' AND column_name = 'importer_path'
    ) THEN
        DROP TABLE codebase_field_usage;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS codebase_field_usage (
    id            SERIAL PRIMARY KEY,
    service_name  TEXT NOT NULL,
    importer_path TEXT NOT NULL,
    file_path     TEXT NOT NULL,
    entity_name   TEXT NOT NULL,
    field_name    TEXT NOT NULL,
    usage_count   INT NOT NULL DEFAULT 1,
    CONSTRAINT unique_field_usage UNIQUE (service_name, importer_path, file_path, entity_name, field_name),
    CONSTRAINT fk_field_usage_importer FOREIGN KEY (service_name, importer_path)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE,
    CONSTRAINT fk_field_usage_file FOREIGN KEY (service_name, file_path)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_field_usage_entity ON codebase_field_usage (service_name, file_path, entity_name, field_name);

-- Documentation files: Markdown, reStructuredText, and other docs for search
CREATE TABLE IF NOT EXISTS codebase_docs (
    service_name   TEXT NOT NULL,
    file_path      TEXT NOT NULL,
    file_name      TEXT NOT NULL,
    content_hash   TEXT NOT NULL,
    content        TEXT NOT NULL,
    language       TEXT NOT NULL,
    size_bytes     BIGINT,
    mtime_ms       BIGINT,
    folder_multiplier INT DEFAULT 1,
    created_at     TIMESTAMPTZ DEFAULT NOW(),
    updated_at     TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT codebase_docs_pk PRIMARY KEY (service_name, file_path)
);

-- Full-text search on document content
CREATE INDEX IF NOT EXISTS idx_docs_content_tsv ON codebase_docs USING gin (to_tsvector('english', content));

-- Index for searching by file name
CREATE INDEX IF NOT EXISTS idx_docs_name_trgm ON codebase_docs USING gin (file_name gin_trgm_ops);

-- Index for folder multiplier
CREATE INDEX IF NOT EXISTS idx_docs_folder_multiplier ON codebase_docs (folder_multiplier DESC);

-- Translations: locale JSON files flattened to one row per key and language, so an agent can find a key or a visible text without grep.
CREATE TABLE IF NOT EXISTS codebase_translation_files (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    locale       TEXT NOT NULL,
    namespace    TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL,
    size_bytes   BIGINT,
    mtime_ms     BIGINT,
    CONSTRAINT codebase_translation_files_pk PRIMARY KEY (service_name, file_path)
);

CREATE TABLE IF NOT EXISTS codebase_translations (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    locale       TEXT NOT NULL,
    namespace    TEXT NOT NULL DEFAULT '',
    key          TEXT NOT NULL,
    value        TEXT NOT NULL,
    CONSTRAINT codebase_translations_pk PRIMARY KEY (service_name, file_path, key),
    CONSTRAINT fk_translation_file FOREIGN KEY (service_name, file_path)
        REFERENCES codebase_translation_files (service_name, file_path) ON DELETE CASCADE
);

-- Source lines that ask for a key (`t('a.b')`). `dynamic`: the key is the fixed start of a template literal.
CREATE TABLE IF NOT EXISTS codebase_translation_usage (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    key          TEXT NOT NULL,
    line         INT NOT NULL,
    dynamic      BOOLEAN NOT NULL DEFAULT FALSE,
    CONSTRAINT codebase_translation_usage_pk PRIMARY KEY (service_name, file_path, key, line),
    CONSTRAINT fk_translation_usage_file FOREIGN KEY (service_name, file_path)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_translations_key_trgm ON codebase_translations USING gin (key gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_translations_value_trgm ON codebase_translations USING gin (value gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_translations_key ON codebase_translations (service_name, key);
CREATE INDEX IF NOT EXISTS idx_translation_usage_key ON codebase_translation_usage (service_name, key);

-- GraphQL names: schema types/fields/enum values (SDL files) and the fields/variables used by operations
-- (.graphql files and gql/graphql templates in source). file_path has no FK: it is a .graphql file or a source file.
CREATE TABLE IF NOT EXISTS codebase_graphql_files (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    size_bytes   BIGINT,
    mtime_ms     BIGINT,
    CONSTRAINT codebase_graphql_files_pk PRIMARY KEY (service_name, file_path)
);

CREATE TABLE IF NOT EXISTS codebase_graphql (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    kind         TEXT NOT NULL,
    parent       TEXT NOT NULL DEFAULT '',
    name         TEXT NOT NULL,
    type         TEXT NOT NULL DEFAULT '',
    op           TEXT NOT NULL DEFAULT '',
    line         INT NOT NULL,
    description  TEXT
);

CREATE INDEX IF NOT EXISTS idx_graphql_name ON codebase_graphql (service_name, lower(name));
CREATE INDEX IF NOT EXISTS idx_graphql_name_trgm ON codebase_graphql USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_graphql_file ON codebase_graphql (service_name, file_path);

-- FastAPI, Flask and Django endpoints. `codebase_api_facts` keeps the routers, includes, routes and models of each Python file, so the
-- full paths (prefixes of routers included in routers in other files) can be recomputed when one file changes.
-- `codebase_api_endpoints` and `codebase_api_models` are derived from the facts and replaced as a whole per service.
CREATE TABLE IF NOT EXISTS codebase_api_facts (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    facts        JSONB NOT NULL,
    CONSTRAINT codebase_api_facts_pk PRIMARY KEY (service_name, file_path),
    CONSTRAINT fk_api_facts_file FOREIGN KEY (service_name, file_path)
        REFERENCES codebase_files (service_name, file_path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS codebase_api_endpoints (
    service_name   TEXT NOT NULL,
    file_path      TEXT NOT NULL,
    line           INT NOT NULL,
    method         TEXT NOT NULL,
    route          TEXT NOT NULL,
    summary        TEXT,
    description    TEXT,
    tags           TEXT[] NOT NULL DEFAULT '{}',
    deprecated     BOOLEAN NOT NULL DEFAULT FALSE,
    handler        TEXT NOT NULL,
    params         JSONB NOT NULL DEFAULT '[]',
    body_model     TEXT,
    response_model TEXT,
    status_code    TEXT,
    dependencies   TEXT[] NOT NULL DEFAULT '{}',
    extra          TEXT,
    mounted        BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS codebase_api_models (
    service_name TEXT NOT NULL,
    file_path    TEXT NOT NULL,
    name         TEXT NOT NULL,
    line         INT NOT NULL,
    description  TEXT,
    bases        TEXT[] NOT NULL DEFAULT '{}',
    fields       JSONB NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_api_endpoints_route ON codebase_api_endpoints (service_name, lower(route));
CREATE INDEX IF NOT EXISTS idx_api_endpoints_route_trgm ON codebase_api_endpoints USING gin (route gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_api_endpoints_handler ON codebase_api_endpoints (service_name, lower(handler));
CREATE INDEX IF NOT EXISTS idx_api_models_name ON codebase_api_models (service_name, name);

-- Runs of the commands in `checks:` (tests, lint, ...), newest 20 per check, for the run_check / check_results tools.
CREATE TABLE IF NOT EXISTS codebase_check_runs (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    check_name  TEXT NOT NULL,
    status      TEXT NOT NULL,
    exit_code   INT,
    started_at  TIMESTAMPTZ NOT NULL,
    duration_ms INT NOT NULL,
    failures    TEXT[] NOT NULL DEFAULT '{}',
    output      TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_check_runs_latest ON codebase_check_runs (check_name, started_at DESC, id DESC);
