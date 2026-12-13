/** HTTP API facts from FastAPI source: one file's facts come from the Python extractor, endpoints are resolved across files here. */

export interface ApiParamFact {
  name: string;
  /** query, path, header, cookie, body, form or file when declared with `Query()` etc.; null when the type decides. */
  kind: string | null;
  type: string | null;
  description: string | null;
  required: boolean;
  in_path: boolean;
  default: string | null;
}

export interface ApiRouteFact {
  owner: string;
  methods: string[];
  path: string;
  summary: string | null;
  description: string | null;
  tags: string[];
  deprecated: boolean;
  handler: string;
  line: number;
  params: ApiParamFact[];
  dependencies: string[];
  response_model: string | null;
  status_code: string | null;
  /** Source text of `openapi_extra=...`: documents parameters the handler reads by hand. */
  extra: string | null;
}

export interface ApiModelFact {
  name: string;
  bases: string[];
  line: number;
  description: string | null;
  fields: { name: string; type: string | null; description: string | null; required: boolean }[];
}

export interface ApiFacts {
  aliases: Record<string, { module: string; name?: string }>;
  routers: { var: string; app: boolean; prefix: string; tags: string[]; deprecated: boolean; line: number }[];
  includes: { owner: string; target: string; prefix: string; tags: string[]; line: number }[];
  routes: ApiRouteFact[];
  models: ApiModelFact[];
  param_aliases: { name: string; kind: string; type: string | null; description: string | null }[];
}

export interface EndpointParam {
  name: string;
  in: string;
  type?: string;
  description?: string;
  required: boolean;
}

export interface EndpointRecord {
  path: string;
  line: number;
  method: string;
  route: string;
  summary: string | null;
  description: string | null;
  tags: string[];
  deprecated: boolean;
  handler: string;
  params: EndpointParam[];
  bodyModel: string | null;
  responseModel: string | null;
  statusCode: string | null;
  dependencies: string[];
  extra: string | null;
  /** The router was found under a FastAPI app through `include_router`; false for a router nobody includes. */
  mounted: boolean;
}

export interface ModelRecord {
  path: string;
  name: string;
  line: number;
  description: string | null;
  bases: string[];
  fields: ApiModelFact['fields'];
}

const SCALARS = new Set(['int', 'str', 'bool', 'float', 'UUID', 'datetime', 'date', 'time', 'Decimal', 'bytes']);
const MAX_CHAINS = 20;

const join = (...parts: string[]): string => parts.join('').replace(/\/{2,}/g, '/');
/** A prefix that is a plain string; a computed one (`<settings.PREFIX>`) cannot be known statically and counts as empty. */
const fixed = (v: unknown): string => (typeof v === 'string' && !v.startsWith('<') ? v : '');
const key = (file: string, name: string) => `${file}\u0000${name}`;

/** The type with `Optional[...]`, `| None` and container wrappers removed: `Optional[list[Foo]]` -> `Foo`. */
export function baseType(type: string | null): string {
  let t = (type ?? '').replace(/\s*\|\s*None\b|\bNone\s*\|\s*/g, '').trim();
  for (let i = 0; i < 4; i++) {
    const m = /^(?:typing\.)?(?:Optional|List|list|Sequence|Set|set|Union)\[(.+)\]$/.exec(t);
    if (!m) break;
    t = m[1]!.split(',')[0]!.trim();
  }
  return t.split('.').pop() ?? t;
}

interface Chain {
  prefix: string;
  tags: string[];
  deprecated: boolean;
  mounted: boolean;
}

/**
 * Joins the facts of all Python files of a service into endpoints: every route decorator, with the prefixes of its router
 * and of every `include_router` above it (a router included twice yields two endpoints). `resolveModule(file, spec)` maps
 * an import specifier to an indexed file, like the import-graph resolver.
 */
export function resolveEndpoints(
  facts: ReadonlyMap<string, ApiFacts>,
  resolveModule: (file: string, spec: string) => string | null,
): { endpoints: EndpointRecord[]; models: ModelRecord[] } {
  const routers = new Map<string, ApiFacts['routers'][number]>();
  for (const [file, f] of facts) for (const r of f.routers) routers.set(key(file, r.var), r);

  /** Router or app a name in `file` refers to: a local variable, an imported variable, or `module.var`. */
  const target = (file: string, expr: string): string | null => {
    const f = facts.get(file);
    if (routers.has(key(file, expr))) return key(file, expr);
    const [head, ...rest] = expr.split('.');
    const alias = f?.aliases[head!];
    if (!alias) return null;
    // `from . import auth` (module alias) or `from .auth import router as r` (variable alias)
    const asModule = resolveModule(file, `${alias.module}${alias.module.endsWith('.') || !alias.name ? '' : '.'}${alias.name ?? ''}`);
    if (asModule && rest.length) return routers.has(key(asModule, rest.join('.'))) ? key(asModule, rest.join('.')) : null;
    const inModule = resolveModule(file, alias.module);
    if (inModule && alias.name && !rest.length && routers.has(key(inModule, alias.name))) return key(inModule, alias.name);
    return null;
  };

  const parents = new Map<string, { from: string; prefix: string; tags: string[] }[]>();
  for (const [file, f] of facts) {
    for (const inc of f.includes) {
      const to = target(file, inc.target);
      const from = routers.has(key(file, inc.owner)) ? key(file, inc.owner) : null;
      if (!to || !from || to === from) continue;
      const list = parents.get(to) ?? [];
      list.push({ from, prefix: fixed(inc.prefix), tags: inc.tags });
      parents.set(to, list);
    }
  }

  const chainsOf = (k: string, seen: Set<string>): Chain[] => {
    const own = routers.get(k)!;
    const above = (parents.get(k) ?? []).filter((p) => !seen.has(p.from));
    if (!above.length) return [{ prefix: fixed(own.prefix), tags: own.tags, deprecated: own.deprecated, mounted: own.app }];
    const out: Chain[] = [];
    for (const p of above) {
      for (const c of chainsOf(p.from, new Set([...seen, k]))) {
        out.push({ prefix: join(c.prefix, p.prefix, fixed(own.prefix)), tags: [...c.tags, ...p.tags, ...own.tags], deprecated: c.deprecated || own.deprecated, mounted: c.mounted });
      }
    }
    return out.slice(0, MAX_CHAINS);
  };

  const models: ModelRecord[] = [];
  const modelByName = new Map<string, ModelRecord>();
  const aliasByName = new Map<string, ApiFacts['param_aliases'][number]>();
  for (const [file, f] of facts) {
    for (const m of f.models) {
      const rec = { path: file, name: m.name, line: m.line, description: m.description, bases: m.bases, fields: m.fields };
      models.push(rec);
      if (!modelByName.has(m.name)) modelByName.set(m.name, rec);
    }
    for (const a of f.param_aliases) aliasByName.set(a.name, a);
  }

  const endpoints: EndpointRecord[] = [];
  for (const [file, f] of facts) {
    for (const r of f.routes) {
      const k = key(file, r.owner);
      if (!routers.has(k)) continue;
      const params: EndpointParam[] = [];
      let bodyModel: string | null = null;
      for (const p of r.params) {
        const base = baseType(p.type);
        const alias = aliasByName.get(base);
        let kind = p.kind ?? (p.in_path ? 'path' : alias ? alias.kind : modelByName.has(base) ? 'body' : 'query');
        if (!p.kind && !p.in_path && !alias && !modelByName.has(base) && !SCALARS.has(base) && /^[A-Z]/.test(base) && !/^(Optional|List|Union)$/.test(base)) kind = 'query'; // unknown capitalised type (enum): a query value
        if (kind === 'body' || kind === 'form') bodyModel ??= modelByName.has(base) ? base : null;
        const description = p.description ?? alias?.description ?? undefined;
        params.push({ name: p.name, in: kind, ...(p.type ? { type: p.type } : {}), ...(description ? { description } : {}), required: p.in_path ? true : p.required });
      }
      const responseModel = r.response_model && modelByName.has(baseType(r.response_model)) ? baseType(r.response_model) : null;
      for (const c of chainsOf(k, new Set())) {
        for (const method of r.methods) {
          endpoints.push({
            path: file, line: r.line, method, route: join(c.prefix, r.path), summary: r.summary, description: r.description,
            tags: [...new Set([...c.tags, ...r.tags])], deprecated: c.deprecated || r.deprecated, handler: r.handler, params,
            bodyModel, responseModel, statusCode: r.status_code, dependencies: [...new Set(r.dependencies)], extra: r.extra, mounted: c.mounted,
          });
        }
      }
    }
  }
  endpoints.sort((a, b) => a.route.localeCompare(b.route) || a.method.localeCompare(b.method));
  return { endpoints, models };
}
