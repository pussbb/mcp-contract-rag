/** Where a code-first GraphQL schema (Pothos) defines its types and fields, so a schema field leads to its resolver. */
import { parseModule, type AstNode } from './extract.js';
import type { GraphqlRow } from './graphql.js';

interface Named {
  name: string;
  line: number;
}

/** A GraphQL type by name, or by the import that holds its ref: the exported `name` of `module`. */
type TypeRef = { type: string } | { module: string; name: string };

/** Builder methods that declare a type, with its kind. The plugin methods (Prisma, Drizzle, dataloader) take the same arguments. */
const DECLARE: Record<string, string> = {
  objectRef: 'object', objectType: 'object', prismaObject: 'object', drizzleObject: 'object', loadableObject: 'object', loadableObjectRef: 'object',
  interfaceRef: 'interface', interfaceType: 'interface', prismaInterface: 'interface', drizzleInterface: 'interface', loadableInterface: 'interface',
  inputRef: 'input', inputType: 'input', enumType: 'enum', unionType: 'union', scalarType: 'scalar',
};
const ROOTS: Record<string, string> = { queryType: 'Query', mutationType: 'Mutation', subscriptionType: 'Subscription' };
const ROOT_FIELD: Record<string, string> = { queryField: 'Query', mutationField: 'Mutation', subscriptionField: 'Subscription' };
const ROOT_FIELDS: Record<string, string> = { queryFields: 'Query', mutationFields: 'Mutation', subscriptionFields: 'Subscription' };
const TYPE_FIELD = new Set(['objectField', 'interfaceField', 'prismaObjectField', 'drizzleObjectField']);
const TYPE_FIELDS = new Set(['objectFields', 'interfaceFields', 'prismaObjectFields', 'drizzleObjectFields']);
const MAX_DEPTH = 10;

const POTHOS = /builder\s*\.\s*\w+|\.\s*implement\s*\(/i;

/**
 * Rows of kind `code_type` (`op` = the constant that holds the ref) and `resolver` (`parent` = the GraphQL type). When the
 * type comes from an import, `parent` is empty, `type` is the module specifier and `op` the imported name; the search
 * joins them with the `code_type` row, so a renamed type needs no rescan of the files that extend it.
 */
export function findPothos(source: string, filePath: string): GraphqlRow[] {
  if (!POTHOS.test(source)) return [];
  let program: AstNode;
  try {
    program = parseModule(source, filePath).program;
  } catch {
    return []; // the export extractor reports files that do not parse
  }

  const values = new Map<string, AstNode>(); // constants and functions, by name
  const imports = new Map<string, { module: string; name: string }>();
  each(program, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init && !values.has(n.id.name)) values.set(n.id.name, unwrap(n.init));
    else if (n.type === 'FunctionDeclaration' && n.id && !values.has(n.id.name)) values.set(n.id.name, n);
    else if (n.type === 'ImportDeclaration') {
      for (const s of n.specifiers) imports.set(s.local.name, { module: n.source.value, name: s.type === 'ImportSpecifier' ? (s.imported.name ?? s.imported.value) : s.type === 'ImportDefaultSpecifier' ? 'default' : '*' });
    }
  });

  const isBuilder = (node: AstNode): boolean => {
    const name = node.type === 'MemberExpression' ? node.property.name : node.name;
    if (typeof name !== 'string') return false;
    const init = values.get(name);
    return /builder$/i.test(name) || (init?.type === 'NewExpression' && init.callee.name === 'SchemaBuilder');
  };
  /** The builder method a call uses, or null when it is not a call on a builder. */
  const builderMethod = (n: AstNode): string | null =>
    n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed && isBuilder(unwrap(n.callee.object)) ? n.callee.property.name : null;

  /** `objectRef('Book')`, `objectType(BookClass, { name: 'Book' })`, `enumType(Color, { name: 'Color' })`. */
  const declaredName = (call: AstNode): string | null => {
    const [first, options] = call.arguments as AstNode[];
    return (options && text(property(options, 'name'))) ?? text(first) ?? (first?.type === 'Identifier' ? first.name : null);
  };

  const typeOf = (node: AstNode | undefined, depth = 0): TypeRef | null => {
    if (!node || depth > MAX_DEPTH) return null;
    const n = unwrap(node);
    const literal = text(n);
    if (literal) return { type: literal };
    if (n.type === 'Identifier') {
      const imported = imports.get(n.name);
      return imported ?? typeOf(values.get(n.name), depth + 1);
    }
    if (n.type === 'MemberExpression' && n.object.type === 'Identifier' && imports.get(n.object.name)?.name === '*') return { module: imports.get(n.object.name)!.module, name: n.property.name };
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression') return null;
    if (n.callee.property.name === 'implement') return typeOf(n.callee.object, depth + 1);
    const name = DECLARE[builderMethod(n) ?? ''] ? declaredName(n) : null;
    return name ? { type: name } : null;
  };

  /** Fields of `(t) => ({ ... })`, of a function or constant with that shape, and of what they spread. */
  const fieldsOf = (node: AstNode | null | undefined, depth = 0): Named[] => {
    if (!node || depth > MAX_DEPTH) return [];
    const n = unwrap(node);
    switch (n.type) {
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration':
      case 'ObjectMethod':
        return fieldsOf(n.body.type === 'BlockStatement' ? n.body.body.findLast((s: AstNode) => s.type === 'ReturnStatement')?.argument : n.body, depth + 1);
      case 'Identifier': return fieldsOf(values.get(n.name), depth + 1);
      case 'CallExpression': return n.callee.type === 'Identifier' ? fieldsOf(values.get(n.callee.name), depth + 1) : [];
      case 'ObjectExpression':
        return n.properties.flatMap((p: AstNode) => {
          if (p.type === 'SpreadElement') return fieldsOf(p.argument, depth + 1);
          const name = p.computed ? null : (p.key.name ?? p.key.value);
          return typeof name === 'string' ? [{ name, line: lineOf(p) }] : [];
        });
      default: return [];
    }
  };

  const rows: GraphqlRow[] = [];
  const addFields = (type: TypeRef | null, fields: Named[]) => {
    if (!type) return;
    const owner = 'type' in type ? { parent: type.type, type: '', op: '' } : { parent: '', type: type.module, op: type.name };
    for (const f of fields) rows.push({ kind: 'resolver', name: f.name, line: f.line, description: null, ...owner });
  };

  const visit = (node: AstNode, holder: string, loops: ReadonlyMap<string, Named[]>): void => {
    if (node.type === 'VariableDeclarator') holder = node.id.name ?? '';
    if (node.type === 'ForOfStatement') loops = new Map([...loops, ...loopNames(node)]);
    if (node.type === 'CallExpression') {
      const args = node.arguments as AstNode[];
      const method = builderMethod(node) ?? '';
      const named = (arg: AstNode | undefined): Named[] => {
        const n = arg && unwrap(arg);
        const literal = text(n) ?? (n?.type === 'Identifier' ? text(values.get(n.name)) : null);
        return literal ? [{ name: literal, line: lineOf(node) }] : n?.type === 'Identifier' ? (loops.get(n.name) ?? []) : [];
      };
      if (DECLARE[method]) {
        const name = declaredName(node);
        if (name) {
          rows.push({ kind: 'code_type', parent: '', name, type: DECLARE[method], op: holder, line: lineOf(node), description: null });
          for (const options of args) addFields({ type: name }, fieldsOf(property(options, 'fields')));
        }
      } else if (ROOTS[method]) addFields({ type: ROOTS[method] }, fieldsOf(args[0] && property(args[0], 'fields')));
      else if (ROOT_FIELD[method]) addFields({ type: ROOT_FIELD[method] }, named(args[0]));
      else if (ROOT_FIELDS[method]) addFields({ type: ROOT_FIELDS[method] }, fieldsOf(args[0]));
      else if (TYPE_FIELD.has(method)) addFields(typeOf(args[0]), named(args[1]));
      else if (TYPE_FIELDS.has(method)) addFields(typeOf(args[0]), fieldsOf(args[1]));
      else if (node.callee.type === 'MemberExpression' && node.callee.property.name === 'implement' && args[0]) addFields(typeOf(node.callee.object), fieldsOf(property(args[0], 'fields')));
    }
    for (const child of children(node)) visit(child, holder, loops);
  };

  /** Names a loop over a literal table gives its variables: `for (const [name, run] of [['approve', approve], ...])`. */
  const loopNames = (loop: AstNode): [string, Named[]][] => {
    const right = unwrap(loop.right);
    const table = right.type === 'Identifier' ? values.get(right.name) : right;
    const target = loop.left.type === 'VariableDeclaration' ? loop.left.declarations[0].id : loop.left;
    if (table?.type !== 'ArrayExpression') return [];
    const column = (pick: (row: AstNode) => AstNode | null | undefined): Named[] =>
      table.elements.flatMap((e: AstNode | null) => {
        const cell = e && pick(unwrap(e));
        const name = cell && text(unwrap(cell));
        return name ? [{ name, line: lineOf(cell) }] : [];
      });
    if (target.type === 'Identifier') return [[target.name, column((row) => row)]];
    if (target.type === 'ArrayPattern') return target.elements.flatMap((e: AstNode | null, i: number) => (e?.type === 'Identifier' ? [[e.name, column((row) => row.elements?.[i])]] : []));
    if (target.type === 'ObjectPattern') return target.properties.flatMap((p: AstNode) => (p.value?.type === 'Identifier' ? [[p.value.name, column((row) => property(row, p.key.name))]] : []));
    return [];
  };

  visit(program, '', new Map());
  return rows;
}

const lineOf = (n: AstNode): number => n.loc?.start.line ?? 1;

/** The expression without `as const`, `satisfies T`, `!` and parentheses. */
function unwrap(node: AstNode): AstNode {
  let n = node;
  while (['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'ParenthesizedExpression'].includes(n.type)) n = n.expression;
  return n;
}

function text(node: AstNode | null | undefined): string | null {
  if (node?.type === 'StringLiteral') return node.value;
  return node?.type === 'TemplateLiteral' && node.quasis.length === 1 ? node.quasis[0].value.cooked : null;
}

function property(object: AstNode, name: string): AstNode | null {
  const p = object.type === 'ObjectExpression' ? object.properties.find((x: AstNode) => !x.computed && (x.key?.name ?? x.key?.value) === name) : undefined;
  return p ? (p.type === 'ObjectMethod' ? p : p.value) : null;
}

function children(node: AstNode): AstNode[] {
  return Object.entries(node).flatMap(([k, v]) => (k === 'loc' || k.endsWith('Comments') ? [] : Array.isArray(v) ? v : [v])).filter((v) => typeof v?.type === 'string');
}

function each(node: AstNode, visit: (n: AstNode) => void): void {
  visit(node);
  for (const child of children(node)) each(child, visit);
}
