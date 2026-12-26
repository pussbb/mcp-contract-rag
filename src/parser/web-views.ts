/** Flask and Django rules: URL syntaxes, which methods a view answers, and the routes a DRF router generates. */
import type { ApiReadFact, ApiViewFact, EndpointParam, ViewHandlerFact } from './api.js';

export type UrlSyntax = 'flask' | 'django' | 'regex';

export interface UrlPart {
  text: string;
  params: EndpointParam[];
}

/** Built-in converters of Django and Flask; a custom one is reported by its name. */
const CONVERTERS: Record<string, string> = { string: 'str', slug: 'str', path: 'str', any: 'str', uuid: 'UUID' };

const lastPart = (name: string) => name.replace(/\[.*$/, '').split('.').pop()!;
const pathParam = (name: string, type: string): EndpointParam => ({ name, in: 'path', type, required: true });

/** Index of the parenthesis closing the group opened at `start`; skips escapes and character classes. */
function groupEnd(re: string, start: number): number {
  let depth = 0;
  let inClass = false;
  for (let i = start; i < re.length; i++) {
    const c = re[i];
    if (c === '\\') i++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return re.length;
}

/** `^articles/(?P<year>[0-9]{4})/$` -> `articles/{year}/`. An unnamed group is a parameter only when no group is named, as in Django. */
function regexUrl(source: string): UrlPart {
  const named = source.includes('(?P<');
  const params: EndpointParam[] = [];
  const walk = (re: string): string => {
    let out = '';
    for (let i = 0; i < re.length; i++) {
      const c = re[i]!;
      if (c === '\\') {
        const next = re[++i] ?? '';
        if (!/[AZbB]/.test(next)) out += /\w/.test(next) ? `\\${next}` : next;
      } else if (c === '(') {
        const end = groupEnd(re, i);
        const body = re.slice(i + 1, end);
        const name = /^\?P<(\w+)>/.exec(body)?.[1];
        if (name || (!named && !body.startsWith('?'))) {
          const param = name ?? `arg${params.length + 1}`;
          params.push(pathParam(param, 'str'));
          out += `{${param}}`;
        } else if (!/^\?[=!<]/.test(body)) {
          out += walk(body.replace(/^\?[a-zA-Z]*:/, ''));
        }
        i = re[end + 1] === '?' ? end + 1 : end;
      } else if (c !== '^' && c !== '$' && !(c === '?' && re[i - 1] === '/')) {
        out += c;
      }
    }
    return out;
  };
  return { text: walk(source), params };
}

/** A route or prefix with its parameters written as `{name}`, whatever the framework's own syntax is. */
export function parseUrl(source: string, syntax: UrlSyntax): UrlPart {
  if (syntax === 'regex') return regexUrl(source);
  const params: EndpointParam[] = [];
  const text = source.replace(/<(?:\s*([A-Za-z_]\w*)(?:\([^)]*\))?\s*:)?\s*([A-Za-z_]\w*)\s*>/g, (_, converter: string | undefined, name: string) => {
    params.push(pathParam(name, converter ? (CONVERTERS[converter] ?? converter) : 'str'));
    return `{${name}}`;
  });
  return { text, params };
}

/** Flask joins a prefix and a rule with exactly one slash; an empty rule is the prefix itself. */
export function joinFlask(prefix: string, rule: string): string {
  if (!prefix || !rule) return prefix || rule;
  return `${prefix.replace(/\/+$/, '')}/${rule.replace(/^\/+/, '')}`;
}

/**
 * Methods of the generic views, which a project inherits without defining them. HEAD and OPTIONS are left out, as every
 * view answers them, and so is the PUT that Django's form views only forward to `post`.
 */
const GENERIC_VIEWS: Record<string, string[]> = {
  TemplateView: ['GET'], ListView: ['GET'], DetailView: ['GET'], ArchiveIndexView: ['GET'], YearArchiveView: ['GET'], MonthArchiveView: ['GET'],
  WeekArchiveView: ['GET'], DayArchiveView: ['GET'], TodayArchiveView: ['GET'], DateDetailView: ['GET'],
  RedirectView: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  FormView: ['GET', 'POST'], CreateView: ['GET', 'POST'], UpdateView: ['GET', 'POST'], DeleteView: ['GET', 'POST', 'DELETE'],
  LoginView: ['GET', 'POST'], LogoutView: ['POST'], PasswordChangeView: ['GET', 'POST'], PasswordResetView: ['GET', 'POST'], PasswordResetConfirmView: ['GET', 'POST'],
  CreateAPIView: ['POST'], ListAPIView: ['GET'], RetrieveAPIView: ['GET'], DestroyAPIView: ['DELETE'], UpdateAPIView: ['PUT', 'PATCH'],
  ListCreateAPIView: ['GET', 'POST'], RetrieveUpdateAPIView: ['GET', 'PUT', 'PATCH'], RetrieveDestroyAPIView: ['GET', 'DELETE'],
  RetrieveUpdateDestroyAPIView: ['GET', 'PUT', 'PATCH', 'DELETE'],
};

const GENERIC_ACTIONS: Record<string, string[]> = {
  ListModelMixin: ['list'], CreateModelMixin: ['create'], RetrieveModelMixin: ['retrieve'], UpdateModelMixin: ['update', 'partial_update'], DestroyModelMixin: ['destroy'],
  ReadOnlyModelViewSet: ['list', 'retrieve'],
  ModelViewSet: ['list', 'create', 'retrieve', 'update', 'partial_update', 'destroy'],
};

/** Methods of a library view used directly in a URLconf, e.g. `TemplateView.as_view(...)`. */
export const libraryMethods = (view: string): string[] | null => GENERIC_VIEWS[lastPart(view)] ?? null;

const LIST_ROUTE: [string, string][] = [['GET', 'list'], ['POST', 'create']];
const DETAIL_ROUTE: [string, string][] = [['GET', 'retrieve'], ['PUT', 'update'], ['PATCH', 'partial_update'], ['DELETE', 'destroy']];
const HTTP = new Set(['get', 'post', 'put', 'patch', 'delete']);

export interface Located {
  file: string;
  view: ApiViewFact;
}

/** A view class with what it inherits from classes of the project and from the framework's generic views. */
export interface ResolvedView {
  own: ApiViewFact;
  handlers: Record<string, ViewHandlerFact>;
  actions: ApiViewFact['actions'];
  /** Methods by HTTP verb, or null when nothing says which ones it answers. */
  methods: string[] | null;
  viewsetActions: Set<string>;
  /** False for a method that `http_method_names` leaves out. */
  permits: (method: string) => boolean;
  serializer: string | null;
  permissions: string[];
  dependencies: string[];
  lookup: string;
}

/** Follows the base classes in order; the first class that sets something wins, like Python's lookup. */
export function resolveView(start: Located, find: (file: string, name: string) => Located | null): ResolvedView {
  const chain: ApiViewFact[] = [];
  const library: string[] = [];
  const seen = new Set<ApiViewFact>();
  const visit = ({ file, view }: Located) => {
    if (seen.has(view)) return;
    seen.add(view);
    chain.push(view);
    for (const base of view.bases ?? []) {
      const parent = find(file, base);
      if (parent?.view.cls) visit(parent);
      else library.push(lastPart(base));
    }
  };
  visit(start);

  const first = <T>(pick: (v: ApiViewFact) => T | null | undefined): T | null => chain.map(pick).find((x) => x != null) ?? null;
  const handlers: Record<string, ViewHandlerFact> = {};
  const actions = new Map<string, ApiViewFact['actions'][number]>();
  for (const v of [...chain].reverse()) {
    Object.assign(handlers, v.handlers);
    for (const a of v.actions ?? []) actions.set(a.name, a);
  }

  const allowed = first((v) => v.http_method_names);
  const verbs = [...Object.keys(handlers).filter((h) => HTTP.has(h)).map((h) => h.toUpperCase()), ...library.flatMap((b) => GENERIC_VIEWS[b] ?? [])];
  const methods = first((v) => v.methods) ?? [...new Set(verbs)];
  const permits = (m: string) => !allowed || allowed.includes(m);
  return {
    own: start.view,
    handlers,
    actions: [...actions.values()],
    permits,
    methods: methods.length ? methods.filter(permits) : allowed,
    viewsetActions: new Set([...Object.keys(handlers).filter((h) => !HTTP.has(h)), ...library.flatMap((b) => GENERIC_ACTIONS[b] ?? [])]),
    serializer: first((v) => v.serializer),
    permissions: first((v) => v.permissions) ?? [],
    dependencies: [...new Set(chain.flatMap((v) => v.dependencies))],
    lookup: first((v) => v.lookup) ?? 'pk',
  };
}

/** The URLs a DRF `SimpleRouter` or `DefaultRouter` makes for a viewset: list, `@action(detail=False)`, detail, `@action(detail=True)`. */
export function viewsetRoutes(view: ResolvedView, prefix: string, trailingSlash: boolean): { url: UrlPart; actions: [string, string][] }[] {
  const slash = trailingSlash ? '/' : '';
  const parse = (s: string) => parseUrl(s, s.includes('(') ? 'regex' : 'django');
  const base = parse(prefix);
  const detail: UrlPart = { text: `${base.text}/{${view.lookup}}`, params: [...base.params, pathParam(view.lookup, 'str')] };
  const permitted = (route: [string, string][]) => route.filter(([, action]) => view.viewsetActions.has(action));
  const extra = (on: UrlPart, isDetail: boolean) =>
    view.actions.filter((a) => a.detail === isDetail).map((a) => {
      const part = parse(a.url_path);
      return { url: { text: `${on.text}/${part.text}${slash}`, params: [...on.params, ...part.params] }, actions: a.methods.map((m): [string, string] => [m, a.name]) };
    });
  return [
    { url: { ...base, text: base.text + slash }, actions: permitted(LIST_ROUTE) },
    ...extra(base, false),
    { url: { ...detail, text: detail.text + slash }, actions: permitted(DETAIL_ROUTE) },
    ...extra(detail, true),
  ].map((r) => ({ ...r, actions: r.actions.filter(([method]) => view.permits(method)) }))
    .filter((r) => r.actions.length)
    // Without a prefix the first slash belongs to the URLconf that includes the router.
    .map((r) => (prefix ? r : { ...r, url: { ...r.url, text: r.url.text.replace(/^\//, '') } }));
}

/** URL parameters first, then the values the handler reads from the request. */
export function mergeParams(url: EndpointParam[], reads: ApiReadFact[]): EndpointParam[] {
  const all = [...url, ...reads.map((r): EndpointParam => ({ name: r.name, in: r.kind, ...(r.type ? { type: r.type } : {}), required: r.required }))];
  return [...new Map(all.map((p) => [`${p.in} ${p.name}`, p])).values()];
}
