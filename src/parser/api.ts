/** HTTP API facts from FastAPI, Flask and Django source: one file's facts come from the Python extractor, endpoints are resolved across files here. */
import { joinFlask, libraryMethods, mergeParams, parseUrl, resolveView, viewsetRoutes, type Located, type ResolvedView, type UrlPart } from './web-views.js';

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
  /** Set for `@x.route(...)`: the file imports Flask, so a router that cannot be resolved is taken for the app. */
  flask?: boolean;
  /** Flask only: values the handler reads from `request`, and its other decorators. */
  reads?: ApiReadFact[];
  guards?: string[];
}

export interface ApiReadFact {
  name: string;
  kind: string;
  type: string | null;
  required: boolean;
}

export interface ViewHandlerFact {
  line: number;
  description: string | null;
  params: ApiReadFact[];
  dependencies: string[];
}

/** A function view, or a class-based view, viewset or Flask-RESTful resource (`cls`; only those have the optional keys). */
export interface ApiViewFact extends ViewHandlerFact {
  name: string;
  cls: boolean;
  methods: string[] | null;
  bases?: string[];
  handlers?: Record<string, ViewHandlerFact>;
  actions: (ViewHandlerFact & { name: string; detail: boolean; methods: string[]; url_path: string; serializer: string | null; permissions: string[] | null })[];
  http_method_names?: string[] | null;
  permissions?: string[] | null;
  serializer?: string | null;
  lookup?: string | null;
}

/** A URL bound to a view elsewhere: Django `path()`, Flask `add_url_rule()` and `add_resource()`. */
export interface ApiViewRouteFact {
  owner: string;
  path: string;
  view: string;
  /** `as_view({'get': 'list'})` of a DRF viewset, by upper-case method. */
  actions: Record<string, string> | null;
  dependencies: string[];
  methods: string[] | null;
  line: number;
  kind: 'flask' | 'django';
  regex?: boolean;
}

/** Absent for FastAPI. `django` is a list of URL patterns, named after its variable; `drf` a REST framework router. */
export type RouterKind = 'flask' | 'django' | 'drf';

export interface ApiModelFact {
  name: string;
  bases: string[];
  line: number;
  description: string | null;
  fields: { name: string; type: string | null; description: string | null; required: boolean }[];
}

export interface ApiFacts {
  aliases: Record<string, { module: string; name?: string }>;
  routers: { var: string; app: boolean; prefix: string; tags: string[]; deprecated: boolean; line: number; dependencies?: string[]; kind?: RouterKind; trailing_slash?: boolean }[];
  /** `prefix` is null when Flask's `register_blueprint` gives none; `module` marks a Django `include('dotted.module')`. */
  includes: { owner: string; target: string; prefix: string | null; tags: string[]; line: number; dependencies?: string[]; kind?: 'flask' | 'django'; regex?: boolean; module?: boolean }[];
  routes: ApiRouteFact[];
  models: ApiModelFact[];
  param_aliases: { name: string; kind: string; type: string | null; description: string | null }[];
  view_routes?: ApiViewRouteFact[];
  registrations?: { owner: string; prefix: string; view: string; line: number }[];
  views?: ApiViewFact[];
  /** Modules of `from x import *`. */
  stars?: string[];
  root_urlconf?: string;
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
  /** `ANY` for a Django view that does not limit its methods. */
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
  /** The router was found under an app or the root URLconf; false for a router nobody includes. */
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
const absolute = (route: string): string => join('/', route);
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
  /** `dependencies=` of the FastAPI app, routers and `include_router` calls above, outermost first, as FastAPI runs them. */
  dependencies: string[];
  /** Parameters in the prefixes above; FastAPI handlers declare theirs, so it stays empty there. */
  params: EndpointParam[];
}

const ROOT: Chain = { prefix: '', tags: [], deprecated: false, mounted: true, dependencies: [], params: [] };
const URLCONF = 'urlpatterns';
const MAX_REEXPORTS = 8;

type Resolve = (file: string, spec: string) => string | null;

/**
 * Finds what a name used in `file` refers to: a local definition, an imported one (`from .auth import router as r`), an
 * attribute of an imported module (`views.UserList`), also through re-exports and star imports of packages.
 */
function createLookup(facts: ReadonlyMap<string, ApiFacts>, resolveModule: Resolve) {
  return function lookup(file: string, expr: string, has: (k: string) => boolean, depth = 0): { file: string; name: string } | null {
    if (has(key(file, expr))) return { file, name: expr };
    const f = facts.get(file);
    if (!f || depth > MAX_REEXPORTS) return null;
    const follow = (to: string | null, name: string) => (to && (to !== file || name !== expr) ? lookup(to, name, has, depth + 1) : null);
    const [head, ...rest] = expr.split('.');
    const alias = f.aliases[head!];
    if (alias) {
      // `from . import auth` (module alias) or `from .auth import router as r` (variable alias)
      if (rest.length) {
        const asModule = resolveModule(file, `${alias.module}${alias.module.endsWith('.') || !alias.name ? '' : '.'}${alias.name ?? ''}`);
        const hit = follow(asModule, rest.join('.'));
        if (hit) return hit;
      }
      return alias.name ? follow(resolveModule(file, alias.module), [alias.name, ...rest].join('.')) : null;
    }
    // `import shop.views` leaves the full module name in the expression
    if (rest.length) {
      const hit = follow(resolveModule(file, expr.slice(0, expr.lastIndexOf('.'))), rest.at(-1)!);
      if (hit) return hit;
    }
    for (const star of f.stars ?? []) {
      const hit = follow(resolveModule(file, star), expr);
      if (hit) return hit;
    }
    return null;
  };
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

  const lookup = createLookup(facts, resolveModule);
  const isRouter = (k: string) => routers.has(k);
  const target = (file: string, expr: string): string | null => {
    const hit = lookup(file, expr, isRouter);
    return hit && key(hit.file, hit.name);
  };
  /** What a Django `include()` or `urlpatterns += x` names: a list, `router.urls`, or a module with `urlpatterns`. */
  const djangoTarget = (file: string, inc: ApiFacts['includes'][number]): string | null => {
    if (inc.module) {
      const module = resolveModule(file, inc.target);
      return module && target(module, URLCONF);
    }
    return target(file, inc.target) ?? target(file, inc.target.replace(/\.urls$/, '')) ?? target(file, `${inc.target}.${URLCONF}`);
  };

  // `from` is null for a blueprint registered on an app that is only a function parameter
  const parents = new Map<string, { from: string | null; include: ApiFacts['includes'][number] }[]>();
  for (const [file, f] of facts) {
    for (const include of f.includes) {
      const to = include.kind === 'django' ? djangoTarget(file, include) : target(file, include.target);
      const from = target(file, include.owner);
      if (!to || to === from || (!from && include.kind !== 'flask')) continue;
      parents.set(to, [...(parents.get(to) ?? []), { from, include }]);
    }
  }

  // Django serves the URLconf named in the settings; without one, every URLconf nobody includes counts as served.
  const roots = new Set<string>();
  for (const [file, f] of facts) {
    const module = f.root_urlconf ? resolveModule(file, f.root_urlconf) : null;
    if (module && routers.has(key(module, URLCONF))) roots.add(key(module, URLCONF));
  }
  const isApp = (k: string, r: ApiFacts['routers'][number]) => r.app || (r.kind === 'django' && r.var === URLCONF && (!roots.size || roots.has(k)));

  const chainsOf = (k: string, seen: Set<string>): Chain[] => {
    const own = routers.get(k)!;
    const flask = own.kind === 'flask';
    const ownPrefix: UrlPart = flask ? parseUrl(own.prefix, 'flask') : { text: fixed(own.prefix), params: [] };
    const above = (parents.get(k) ?? []).filter((p) => !p.from || !seen.has(p.from));
    if (!above.length) return [{ prefix: ownPrefix.text, tags: own.tags, deprecated: own.deprecated, mounted: isApp(k, own), dependencies: own.dependencies ?? [], params: ownPrefix.params }];
    const out: Chain[] = [];
    for (const { from, include } of above) {
      for (const c of from ? chainsOf(from, new Set([...seen, k])) : [ROOT]) {
        let prefix: string;
        let params: EndpointParam[] = [];
        if (flask) {
          // Unlike FastAPI, a prefix given to register_blueprint replaces the blueprint's own one.
          const part = include.prefix === null ? ownPrefix : parseUrl(include.prefix, 'flask');
          prefix = joinFlask(c.prefix, part.text);
          params = part.params;
        } else if (include.kind === 'django') {
          const part = parseUrl(include.prefix ?? '', include.regex ? 'regex' : 'django');
          prefix = c.prefix + part.text;
          params = part.params;
        } else {
          prefix = join(c.prefix, fixed(include.prefix), ownPrefix.text);
        }
        out.push({ prefix, tags: [...c.tags, ...include.tags, ...own.tags], deprecated: c.deprecated || own.deprecated, mounted: c.mounted, dependencies: [...c.dependencies, ...(include.dependencies ?? []), ...(own.dependencies ?? [])], params: [...c.params, ...params] });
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
      const k = target(file, r.owner);
      if (routers.get(k ?? '')?.kind === 'flask' || (!k && r.flask)) {
        if (r.path && !r.path.startsWith('/')) continue; // a computed rule
        const url = parseUrl(r.path, 'flask');
        const model = baseType(r.response_model);
        for (const c of k ? chainsOf(k, new Set()) : [ROOT]) {
          for (const method of r.methods) {
            endpoints.push({
              path: file, line: r.line, method, route: absolute(joinFlask(c.prefix, url.text)), summary: null, description: r.description, tags: [], deprecated: false,
              handler: r.handler, params: mergeParams([...c.params, ...url.params], r.reads ?? []), bodyModel: null, responseModel: modelByName.has(model) ? model : null,
              statusCode: null, dependencies: [...new Set(r.guards ?? [])], extra: null, mounted: c.mounted,
            });
          }
        }
        continue;
      }
      if (!k || r.flask !== undefined) continue;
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
            bodyModel, responseModel, statusCode: r.status_code, dependencies: [...new Set([...c.dependencies, ...r.dependencies])], extra: r.extra, mounted: c.mounted,
          });
        }
      }
    }
  }
  endpoints.push(...viewEndpoints(facts, { lookup, target, chainsOf: (k) => chainsOf(k, new Set()), routers, modelByName }));
  endpoints.sort((a, b) => a.route.localeCompare(b.route) || a.method.localeCompare(b.method));
  return { endpoints, models };
}

interface ViewContext {
  lookup: ReturnType<typeof createLookup>;
  target: (file: string, expr: string) => string | null;
  chainsOf: (k: string) => Chain[];
  routers: ReadonlyMap<string, ApiFacts['routers'][number]>;
  modelByName: ReadonlyMap<string, ModelRecord>;
}

/** Endpoints whose URL and handler are declared apart: Django URLconfs, DRF routers, Flask `add_url_rule` and `add_resource`. */
function viewEndpoints(facts: ReadonlyMap<string, ApiFacts>, ctx: ViewContext): EndpointRecord[] {
  const views = new Map<string, Located>();
  for (const [file, f] of facts) for (const view of f.views ?? []) views.set(key(file, view.name), { file, view });
  const isView = (k: string) => views.has(k);
  const find = (file: string, expr: string): Located | null => {
    const hit = ctx.lookup(file, expr, isView);
    return hit && views.get(key(hit.file, hit.name))!;
  };
  const resolved = new Map<ApiViewFact, ResolvedView>();
  const resolve = (at: Located): ResolvedView => {
    let view = resolved.get(at.view);
    if (!view) resolved.set(at.view, (view = resolveView(at, find)));
    return view;
  };

  const out: EndpointRecord[] = [];
  const emit = (chains: Chain[], url: UrlPart, flask: boolean, e: Pick<EndpointRecord, 'path' | 'line' | 'method' | 'handler' | 'description' | 'dependencies'> & { reads: ApiReadFact[]; serializer?: string | null }) => {
    const model = e.serializer && ctx.modelByName.has(e.serializer) ? e.serializer : null;
    const { reads, serializer: _, ...rest } = e;
    for (const c of chains) {
      out.push({
        ...rest, dependencies: [...new Set(e.dependencies)], route: absolute(flask ? joinFlask(c.prefix, url.text) : c.prefix + url.text),
        summary: null, tags: c.tags, deprecated: false, params: mergeParams([...c.params, ...url.params], reads),
        bodyModel: ['POST', 'PUT', 'PATCH'].includes(e.method) ? model : null, responseModel: e.method === 'DELETE' ? null : model,
        statusCode: null, extra: null, mounted: c.mounted,
      });
    }
  };

  /** One method of a class: `member` is the class method behind it (`get`, or a viewset action). */
  const emitMember = (chains: Chain[], url: UrlPart, flask: boolean, at: Located, method: string, member: string, wrappers: string[]) => {
    const view = resolve(at);
    const action = view.actions.find((a) => a.name === member);
    const handler = action ?? view.handlers[member];
    const own = view.own.handlers?.[member] ?? view.own.actions?.find((a) => a.name === member);
    const permissions = action?.permissions ?? view.permissions;
    emit(chains, url, flask, {
      path: at.file, line: own?.line ?? at.view.line, method, handler: member === 'any' ? at.view.name : `${at.view.name}.${member}`, description: handler?.description ?? at.view.description,
      dependencies: [...wrappers, ...view.dependencies, ...permissions, ...(handler?.dependencies ?? [])], reads: handler?.params ?? [],
      // An extra action often takes something else than the viewset's serializer, so only its own one is shown.
      serializer: action ? action.serializer : view.serializer,
    });
  };

  for (const [file, f] of facts) {
    for (const r of f.view_routes ?? []) {
      const k = ctx.target(file, r.owner);
      const flask = r.kind === 'flask';
      if (!k && !flask) continue;
      const chains = k ? ctx.chainsOf(k) : [ROOT];
      const url = parseUrl(r.path, flask ? 'flask' : r.regex ? 'regex' : 'django');
      const at = find(file, r.view);
      if (at?.view.cls) {
        if (r.actions) {
          for (const [method, action] of Object.entries(r.actions)) if (resolve(at).permits(method)) emitMember(chains, url, flask, at, method, action, r.dependencies);
          continue;
        }
        for (const method of r.methods ?? resolve(at).methods ?? [flask ? 'GET' : 'ANY']) {
          emitMember(chains, url, flask, at, method, method.toLowerCase(), r.dependencies);
        }
        continue;
      }
      // A function, or a view from a library: the line of the URL is all there is to show for the latter.
      const methods = r.actions ? Object.keys(r.actions) : (r.methods ?? at?.view.methods ?? libraryMethods(r.view) ?? [flask ? 'GET' : 'ANY']);
      for (const method of methods) {
        emit(chains, url, flask, {
          path: at?.file ?? file, line: at?.view.line ?? r.line, method, handler: at?.view.name ?? r.view, description: at?.view.description ?? null,
          dependencies: [...r.dependencies, ...(at?.view.dependencies ?? [])], reads: at?.view.params ?? [],
        });
      }
    }
    for (const r of f.registrations ?? []) {
      const k = ctx.target(file, r.owner);
      const router = k ? ctx.routers.get(k) : undefined;
      const at = find(file, r.view);
      if (!k || router?.kind !== 'drf' || !at) continue;
      for (const { url, actions } of viewsetRoutes(resolve(at), r.prefix, router.trailing_slash !== false)) {
        for (const [method, action] of actions) emitMember(ctx.chainsOf(k), url, false, at, method, action, []);
      }
    }
  }
  return out;
}
