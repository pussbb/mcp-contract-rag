import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse, print, type ASTNode, type DocumentNode, type SelectionSetNode, type TypeNode } from 'graphql';
import { config, type Language } from '../config.js';

/**
 * One indexed GraphQL name.
 * - `type`: a schema type (`type` holds its kind: object, input, enum, interface, union, scalar)
 * - `field` / `enum_value`: a schema field (`parent` = its type, `type` = `(args): Type!`) or enum value
 * - `selection`: a field selected in an operation or fragment (`parent` = dotted path of the parent fields, `op` = operation name)
 * - `variable`: an operation variable (`type` = its declared type)
 * - `code_type` / `resolver`: a type or field defined in code, see `findPothos`
 */
export interface GraphqlRow {
  kind: 'type' | 'field' | 'enum_value' | 'selection' | 'variable' | 'code_type' | 'resolver';
  parent: string;
  name: string;
  type: string;
  op: string;
  line: number;
  description: string | null;
}

export const GRAPHQL_EXTENSIONS = ['.graphql', '.gql', '.graphqls'];

/** True for a schema / operation file that is not under an excluded folder (generated code by default). */
export function isGraphqlFile(rel: string): boolean {
  const { enabled, exclude } = config.graphql;
  return enabled && GRAPHQL_EXTENSIONS.includes(path.posix.extname(rel).toLowerCase()) && !new RegExp(exclude, 'i').test(rel);
}

/** True for a source file whose embedded GraphQL should be scanned. */
export function isGraphqlSource(rel: string): boolean {
  return config.graphql.enabled && !new RegExp(config.graphql.exclude, 'i').test(rel);
}

const SDL_KINDS: Record<string, string> = {
  ObjectTypeDefinition: 'object', ObjectTypeExtension: 'object',
  InterfaceTypeDefinition: 'interface', InterfaceTypeExtension: 'interface',
  InputObjectTypeDefinition: 'input', InputObjectTypeExtension: 'input',
  EnumTypeDefinition: 'enum', EnumTypeExtension: 'enum',
  UnionTypeDefinition: 'union', UnionTypeExtension: 'union',
  ScalarTypeDefinition: 'scalar', ScalarTypeExtension: 'scalar',
};

const lineOf = (node: ASTNode, base: number): number => (node.loc?.startToken.line ?? 1) + base - 1;
const typeText = (t: TypeNode): string => print(t);

/** Rows of one GraphQL document. `baseLine` is the 1-based line where its text starts in the file (for embedded documents). */
export function extractGraphql(document: DocumentNode, baseLine = 1): GraphqlRow[] {
  const rows: GraphqlRow[] = [];
  const row = (r: Omit<GraphqlRow, 'description'> & { description?: string | null }) => rows.push({ description: null, ...r });

  const walkSelections = (set: SelectionSetNode | undefined, parentPath: string, op: string) => {
    for (const sel of set?.selections ?? []) {
      if (sel.kind === 'Field') {
        row({ kind: 'selection', parent: parentPath, name: sel.name.value, type: '', op, line: lineOf(sel, baseLine) });
        walkSelections(sel.selectionSet, parentPath ? `${parentPath}.${sel.name.value}` : sel.name.value, op);
      } else if (sel.kind === 'InlineFragment') {
        walkSelections(sel.selectionSet, parentPath, op);
      }
    }
  };

  for (const def of document.definitions) {
    const kind = SDL_KINDS[def.kind];
    if (kind && 'name' in def && def.name) {
      const typeName = def.name.value;
      row({ kind: 'type', parent: '', name: typeName, type: kind, op: '', line: lineOf(def.name, baseLine), description: 'description' in def ? (def.description?.value ?? null) : null });
      if ('fields' in def) {
        for (const f of def.fields ?? []) {
          const args = 'arguments' in f && f.arguments?.length ? `(${f.arguments.map((a) => `${a.name.value}: ${typeText(a.type)}${a.defaultValue ? ` = ${print(a.defaultValue)}` : ''}`).join(', ')})` : '';
          row({ kind: 'field', parent: typeName, name: f.name.value, type: `${args}${args ? ': ' : ''}${typeText(f.type)}`, op: '', line: lineOf(f.name, baseLine), description: f.description?.value ?? null });
        }
      }
      if ('values' in def) {
        for (const v of def.values ?? []) row({ kind: 'enum_value', parent: typeName, name: v.name.value, type: '', op: '', line: lineOf(v.name, baseLine), description: v.description?.value ?? null });
      }
    } else if (def.kind === 'OperationDefinition') {
      const op = def.name?.value ?? `anonymous ${def.operation}`;
      for (const v of def.variableDefinitions ?? []) row({ kind: 'variable', parent: '', name: v.variable.name.value, type: typeText(v.type), op, line: lineOf(v, baseLine) });
      walkSelections(def.selectionSet, '', op);
    } else if (def.kind === 'FragmentDefinition') {
      walkSelections(def.selectionSet, def.typeCondition.name.value, def.name.value);
    }
  }
  return rows;
}

/** Parses GraphQL text; null when it is not valid GraphQL, so one broken document never fails a sync. */
export function parseGraphqlText(text: string, baseLine = 1): GraphqlRow[] | null {
  try {
    return extractGraphql(parse(text), baseLine);
  } catch {
    return null;
  }
}

const EMBEDDED: Partial<Record<Language, RegExp>> = {
  // gql`...`, graphql`...`, graphql(`...`), gql(`...`): `${fragment}` interpolations are dropped.
  typescript: /(?<![\w$])(?:gql|graphql)\s*(?:\(\s*)?`([^`]*)`/g,
  python: /(?<![\w$])gql\(\s*r?("""|''')([\s\S]*?)\1/g,
};

/** Rows of every GraphQL document embedded in a source file (TypeScript/JavaScript tagged templates, Python `gql("""...""")`). */
export function findEmbeddedGraphql(source: string, language: Language): GraphqlRow[] {
  const pattern = EMBEDDED[language];
  if (!pattern || !/gql|graphql/.test(source)) return [];
  const rows: GraphqlRow[] = [];
  for (const m of source.matchAll(pattern)) {
    const body = m[m.length - 1]!;
    const bodyStart = (m.index ?? 0) + m[0].indexOf(body);
    const baseLine = source.slice(0, bodyStart).split('\n').length;
    rows.push(...(parseGraphqlText(language === 'typescript' ? body.replace(/\$\{[^}]*\}/g, '') : body, baseLine) ?? []));
  }
  return rows;
}

/** Changes when the settings that decide what is found change, so the index is rescanned. */
export function graphqlScanSignature(): string {
  const { enabled, exclude } = config.graphql;
  return createHash('md5').update(JSON.stringify([enabled, exclude, 2])).digest('hex');
}
