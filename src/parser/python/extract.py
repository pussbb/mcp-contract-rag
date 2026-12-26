"""Extract public classes/functions and imports from Python files.

Reads a JSON object {path: source} on stdin, writes {path: {exports, imports}} or
{path: {error}} on stdout. Database access stays in the Node indexer.
"""
import ast
import json
import sys

MAX_DESC = 400
ABC_BASES = {"ABC", "abc.ABC"}
ABSTRACT_DECORATORS = {"abstractmethod", "abc.abstractmethod"}
ABC_METACLASSES = {"ABCMeta", "abc.ABCMeta"}


def describe(node):
    doc = ast.get_docstring(node)
    if not doc:
        return None
    text = " ".join(doc.split())
    return text if len(text) <= MAX_DESC else text[: MAX_DESC - 1] + "…"


def is_abstract_method(fn):
    return any(ast.unparse(d) in ABSTRACT_DECORATORS for d in fn.decorator_list)


def function_signature(fn, indent="", prefix=""):
    kw = "async def" if isinstance(fn, ast.AsyncFunctionDef) else "def"
    returns = f" -> {ast.unparse(fn.returns)}" if fn.returns else ""
    return f"{indent}{prefix}{kw} {fn.name}({ast.unparse(fn.args)}){returns}: ..."


def extract_class(node):
    bases = [ast.unparse(b) for b in node.bases]
    metaclasses = [ast.unparse(k.value) for k in node.keywords if k.arg == "metaclass"]
    abstract = any(b in ABC_BASES for b in bases) or any(m in ABC_METACLASSES for m in metaclasses)
    lines = []
    for member in node.body:
        if not isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if member.name.startswith("_") and not member.name.startswith("__"):
            continue
        method_abstract = is_abstract_method(member)
        abstract = abstract or method_abstract
        lines.append(function_signature(member, "  ", "abstract " if method_abstract else ""))
    head = f"{'abstract class' if abstract else 'class'} {node.name}"
    parents = [*bases, *(f"metaclass={m}" for m in metaclasses)]
    if parents:
        head += f"({', '.join(parents)})"
    return {
        "name": node.name,
        "type": "abstract_class" if abstract else "class",
        "signature": "\n".join([f"{head}:", *lines]),
        "description": describe(node),
    }


def extract_imports(tree):
    """Extract all imports from the AST, including those inside functions."""
    imports = []

    def visit(node):
        if isinstance(node, ast.Import):
            imports.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            # An imported name may be a submodule, so list it too; a plain attribute
            # falls back to the package when the indexer resolves it.
            base = "." * node.level + (node.module or "")
            sep = "." if node.module else ""
            imports.append(base)
            imports.extend(base + sep + alias.name for alias in node.names if alias.name != "*")
        # Recursively visit child nodes to catch imports inside functions
        for child in ast.iter_child_nodes(node):
            visit(child)

    visit(tree)
    kept = [i for i in imports if i.lstrip(".").split(".")[0] not in sys.stdlib_module_names or i.startswith(".")]
    return list(dict.fromkeys(kept))


def string_elements(value):
    return {e.value for e in value.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)}


def declared_all(tree):
    """Names in __all__ (plain, annotated or extended with +=), or None when not statically a list."""
    names = None
    for node in tree.body:
        if isinstance(node, ast.Assign):
            targets = node.targets
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
            targets = [node.target]
        else:
            continue
        if not any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets):
            continue
        if not isinstance(node.value, (ast.List, ast.Tuple)):
            continue
        if isinstance(node, ast.AugAssign):
            if names is not None:
                names |= string_elements(node.value)
        else:
            names = string_elements(node.value)
    return names


# ---------------------------------------------------------------------------
# FastAPI facts: routers, include_router calls, route decorators, Pydantic-style models.
# Paths are only joined across files on the Node side (src/parser/api.ts).
# ---------------------------------------------------------------------------
HTTP_METHODS = {"get", "post", "put", "delete", "patch", "options", "head", "trace"}
PARAM_KINDS = {"Query": "query", "Path": "path", "Header": "header", "Cookie": "cookie", "Body": "body", "Form": "form", "File": "file"}
SKIP_ARGS = {"self", "cls"}
SKIP_TYPES = {"Request", "Response", "BackgroundTasks", "WebSocket", "HTTPConnection", "SecurityScopes"}
MAX_TEXT = 600


def literal(node):
    """A constant value, or the source text of an expression that is not constant (`<settings.PREFIX>`)."""
    if node is None:
        return None
    try:
        return ast.literal_eval(node)
    except Exception:
        return "<" + ast.unparse(node) + ">"


def call_name(node):
    if isinstance(node, ast.Call):
        f = node.func
        return f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", None)
    return None


def kwarg(call, name):
    for k in call.keywords:
        if k.arg == name:
            return k.value
    return None


def str_list(node):
    value = literal(node)
    if isinstance(value, (list, tuple)):
        return [str(v) for v in value]
    return []


def clip(text):
    if text is None:
        return None
    text = " ".join(str(text).split())
    return text if len(text) <= MAX_TEXT else text[: MAX_TEXT - 1] + "…"


def import_aliases(tree):
    """local name -> {module, name}: `from . import auth` -> {module: '.', name: 'auth'}; `import a.b as c` -> {module: 'a.b'}."""
    out = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            base = "." * node.level + (node.module or "")
            for a in node.names:
                if a.name != "*":
                    out[a.asname or a.name] = {"module": base, "name": a.name}
        elif isinstance(node, ast.Import):
            for a in node.names:
                if a.asname:
                    out[a.asname] = {"module": a.name}
    return out


def param_info(arg, default, path_names):
    """One handler parameter, or None when it is a dependency / framework object. `kind` is None when the Node side must decide."""
    if arg.arg in SKIP_ARGS:
        return None
    ann = arg.annotation
    type_text = ast.unparse(ann) if ann is not None else ""
    kind = None
    description = None
    required = default is None
    marker = None  # the Query(...)/Depends(...) style call that decides the kind
    if isinstance(ann, ast.Subscript) and ast.unparse(ann.value).split(".")[-1] == "Annotated":
        elts = ann.slice.elts if isinstance(ann.slice, ast.Tuple) else [ann.slice]
        type_text = ast.unparse(elts[0])
        for meta in elts[1:]:
            if call_name(meta) in PARAM_KINDS or call_name(meta) in ("Depends", "Security"):
                marker = meta
    if marker is None and default is not None and call_name(default) in (*PARAM_KINDS, "Depends", "Security"):
        marker = default
    if marker is not None:
        name = call_name(marker)
        if name in ("Depends", "Security"):
            return {"dependency": ast.unparse(marker.args[0]) if marker.args else ast.unparse(marker)}
        kind = PARAM_KINDS[name]
        d = kwarg(marker, "description")
        description = clip(literal(d)) if d is not None else None
        if marker is default:
            first = marker.args[0] if marker.args else kwarg(marker, "default")
            required = first is None or (isinstance(first, ast.Constant) and first.value is Ellipsis)
    base = type_text.split("[")[0].split(".")[-1]
    if base in SKIP_TYPES:
        return None
    return {
        "name": arg.arg,
        "kind": kind,
        "type": clip(type_text) or None,
        "description": description,
        "required": required,
        "in_path": arg.arg in path_names,
        "default": clip(ast.unparse(default)) if default is not None and marker is None else None,
    }


def handler_params(fn, path):
    args = fn.args
    positional = [*args.posonlyargs, *args.args]
    defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
    pairs = list(zip(positional, defaults)) + list(zip(args.kwonlyargs, args.kw_defaults))
    path_names = set()
    if isinstance(path, str):
        import re
        path_names = set(re.findall(r"\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]*)?\}", path))
    params, deps = [], []
    for arg, default in pairs:
        info = param_info(arg, default, path_names)
        if info is None:
            continue
        if "dependency" in info:
            deps.append(clip(info["dependency"]))
        else:
            params.append(info)
    return params, deps


def declared_dependencies(call):
    """`dependencies=[Depends(auth)]` of an app, router, include or route. A computed list is kept as its source text."""
    node = kwarg(call, "dependencies")
    if node is None or (isinstance(node, ast.Constant) and node.value is None):
        return []
    elements = node.elts if isinstance(node, (ast.List, ast.Tuple)) else [node]
    return [clip(ast.unparse(e.args[0] if call_name(e) in ("Depends", "Security") and e.args else e)) for e in elements]


def route_from_decorator(dec, fn):
    if not isinstance(dec, ast.Call) or not isinstance(dec.func, ast.Attribute):
        return None
    attr = dec.func.attr
    if attr not in HTTP_METHODS and attr != "api_route":
        return None
    path = literal(dec.args[0]) if dec.args else literal(kwarg(dec, "path"))
    if not isinstance(path, str):
        return None
    methods = [attr.upper()] if attr in HTTP_METHODS else [m.upper() for m in str_list(kwarg(dec, "methods"))]
    summary = kwarg(dec, "summary")
    description = kwarg(dec, "description")
    extra = kwarg(dec, "openapi_extra")
    params, deps = handler_params(fn, path)
    deps.extend(declared_dependencies(dec))
    resp = kwarg(dec, "response_model")
    status = kwarg(dec, "status_code")
    return {
        "owner": ast.unparse(dec.func.value),
        "methods": methods or ["GET"],
        "path": path,
        "summary": clip(literal(summary)) if summary is not None else None,
        "description": clip(literal(description)) if description is not None else clip(ast.get_docstring(fn)),
        "tags": str_list(kwarg(dec, "tags")),
        "deprecated": bool(literal(kwarg(dec, "deprecated"))) if kwarg(dec, "deprecated") is not None else False,
        "handler": fn.name,
        "line": fn.lineno,
        "params": params,
        "dependencies": deps,
        "response_model": clip(ast.unparse(resp)) if resp is not None else (clip(ast.unparse(fn.returns)) if fn.returns is not None else None),
        "status_code": str(literal(status)) if status is not None else None,
        "extra": clip(ast.unparse(extra)) if extra is not None else None,
    }


def model_fields(cls):
    fields = []
    for node in cls.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and not node.target.id.startswith("_"):
            default = node.value
            description = None
            required = default is None
            if call_name(default) == "Field":
                first = default.args[0] if default.args else kwarg(default, "default")
                required = first is None or (isinstance(first, ast.Constant) and first.value is Ellipsis)
                if kwarg(default, "default_factory") is not None:
                    required = False
                d = kwarg(default, "description")
                description = clip(literal(d)) if d is not None else None
            fields.append({"name": node.target.id, "type": clip(ast.unparse(node.annotation)), "description": description, "required": required})
    return fields


# ---------------------------------------------------------------------------
# Flask and Django facts. Same split as FastAPI: only what one file says; prefixes, view classes and inherited
# methods are resolved across files on the Node side (src/parser/api.ts, src/parser/web-views.ts).
#   Flask:  Flask()/Blueprint()/Api() -> routers, register_blueprint() -> includes, @x.route -> routes,
#           add_url_rule()/add_resource() -> view_routes.
#   Django: each list of path()/re_path() -> a router named after its variable, include() -> includes,
#           path(..., view) -> view_routes, DRF router.register() -> registrations.
# ---------------------------------------------------------------------------
VIEW_METHODS = ("get", "post", "put", "patch", "delete")
VIEWSET_ACTIONS = ("list", "create", "retrieve", "update", "partial_update", "destroy")
REQUEST_READS = {
    "args": "query", "GET": "query", "query_params": "query", "form": "form", "POST": "form", "json": "body", "data": "body",
    "headers": "header", "cookies": "cookie", "COOKIES": "cookie", "files": "file", "FILES": "file",
}
METHOD_DECORATORS = {"require_GET": ["GET"], "require_POST": ["POST"], "require_safe": ["GET"]}
VIEW_ATTRS = {"serializer_class", "permission_classes", "http_method_names", "queryset", "methods", "lookup_field"}
VIEW_BASES = ("View", "ViewSet", "Mixin", "Resource")
PATTERN_CALLS = {"path", "re_path", "url"}
GETTEXT = {"_", "gettext", "gettext_lazy"}


def last_name(node):
    """`views.generic.ListView` -> `ListView`; a call or subscript counts as what it is applied to."""
    while isinstance(node, (ast.Call, ast.Subscript)):
        node = node.func if isinstance(node, ast.Call) else node.value
    return node.attr if isinstance(node, ast.Attribute) else getattr(node, "id", "")


def text_value(node):
    """A string constant (also inside `_()`), else None: a computed string is not known statically."""
    if isinstance(node, ast.Call) and last_name(node) in GETTEXT and node.args:
        node = node.args[0]
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def argument(call, index, *names):
    """A call argument given by position or by one of its keyword names."""
    if len(call.args) > index:
        return call.args[index]
    return next((k.value for k in call.keywords if k.arg in names), None)


def method_names(node):
    """`["GET", "post"]`, a tuple or set of them, or `[HTTPMethod.POST]` -> upper-case names; None when not a literal list.
    HEAD and OPTIONS go along with other methods, so they are only named when they are alone."""
    if not isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return None
    names = [e.attr if isinstance(e, ast.Attribute) else getattr(e, "value", None) for e in node.elts]
    names = [n.upper() for n in names if isinstance(n, str)]
    return [n for n in names if n not in ("HEAD", "OPTIONS")] or names


def expressions(node):
    """Source of every element of a list/tuple, or of the expression itself."""
    return [clip(ast.unparse(e)) for e in (node.elts if isinstance(node, (ast.List, ast.Tuple)) else [node])]


def request_reads(fn):
    """Values a handler reads from the request by hand: `request.args.get("q")`, `self.request.POST["name"]`."""
    found = {}
    for node in ast.walk(fn):
        if isinstance(node, ast.Subscript):
            source, name, required = node.value, text_value(node.slice), isinstance(node.ctx, ast.Load)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("get", "getlist") and node.args:
            source, name, required = node.func.value, text_value(node.args[0]), False
        else:
            continue
        if name is None or not isinstance(source, ast.Attribute) or source.attr not in REQUEST_READS or last_name(source.value) != "request":
            continue
        kind = REQUEST_READS[source.attr]
        type_node = kwarg(node, "type") if isinstance(node, ast.Call) else None
        entry = found.setdefault((kind, name), {"name": name, "kind": kind, "type": None, "required": False})
        entry["required"] = entry["required"] or required
        entry["type"] = entry["type"] or (ast.unparse(type_node) if type_node is not None else None)
    return list(found.values())


def is_route_decorator(dec):
    return isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute) and (dec.func.attr == "route" or dec.func.attr in HTTP_METHODS)


def is_mapping(dec):
    """`@password.mapping.delete`: one more method on the URL of an existing `@action`."""
    return isinstance(dec, ast.Attribute) and isinstance(dec.value, ast.Attribute) and dec.value.attr == "mapping"


def guards(decorators):
    """Decorators that say how a view is protected or wrapped, without those that only route or limit methods."""
    out = []
    for dec in decorators:
        name = last_name(dec)
        if is_route_decorator(dec) or name in METHOD_DECORATORS or name in ("require_http_methods", "api_view", "action") or is_mapping(dec):
            continue
        if isinstance(dec, ast.Call) and name in ("permission_classes", "method_decorator") and dec.args:
            out.extend(expressions(dec.args[0]))
        else:
            out.append(clip(ast.unparse(dec)))
    return out


def allowed_methods(fn):
    """Methods a function view is limited to by its decorators, or None: Django sends every method to the view."""
    for dec in fn.decorator_list:
        name = last_name(dec)
        if name in METHOD_DECORATORS:
            return METHOD_DECORATORS[name]
        if name in ("require_http_methods", "api_view"):
            node = argument(dec, 0, "request_method_list", "http_method_names") if isinstance(dec, ast.Call) else None
            return method_names(node) if node is not None else (["GET"] if name == "api_view" else None)
    return None


def view_handler(fn):
    return {"line": fn.lineno, "description": clip(ast.get_docstring(fn)), "params": request_reads(fn), "dependencies": guards(fn.decorator_list)}


def function_view(fn, flask):
    first = next(iter([*fn.args.posonlyargs, *fn.args.args]), None)
    methods = allowed_methods(fn)
    takes_request = first is not None and (first.arg == "request" or (first.annotation is not None and ast.unparse(first.annotation).endswith("Request")))
    if not (flask or takes_request or methods):
        return None
    return {"name": fn.name, "cls": False, **view_handler(fn), "methods": methods}


def class_view(cls):
    """A class-based view, viewset or Flask-RESTful resource, or None when the class does not look like one."""
    if not cls.bases:
        return None
    handlers, actions, attrs = {}, {}, {}
    for node in cls.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            attrs[node.targets[0].id] = node.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
            attrs[node.target.id] = node.value
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in VIEW_METHODS or node.name in VIEWSET_ACTIONS:
                handlers[node.name] = view_handler(node)
            for dec in node.decorator_list:
                if isinstance(dec, ast.Call) and last_name(dec) == "action":
                    detail, perms = kwarg(dec, "detail"), kwarg(dec, "permission_classes")
                    serializer = kwarg(dec, "serializer_class")
                    info = view_handler(node)
                    actions[node.name] = {
                        "name": node.name, **info, "detail": literal(detail) is True,
                        "methods": method_names(argument(dec, 0, "methods")) or ["GET"],
                        "url_path": text_value(kwarg(dec, "url_path")) or node.name,
                        "serializer": last_name(serializer) if serializer is not None else None,
                        "permissions": expressions(perms) if perms is not None else None,
                    }
                elif is_mapping(dec):
                    base = actions.get(last_name(dec.value.value))
                    if base:
                        actions[node.name] = {**base, "name": node.name, **view_handler(node), "methods": [dec.attr.upper()]}
    if not (handlers or actions or VIEW_ATTRS & attrs.keys() or any(last_name(b).endswith(VIEW_BASES) for b in cls.bases)):
        return None
    perms = attrs.get("permission_classes")
    return {
        "name": cls.name, "cls": True, "line": cls.lineno, "description": clip(ast.get_docstring(cls)), "params": [],
        "dependencies": guards(cls.decorator_list) + [last_name(b) for b in cls.bases if last_name(b).endswith("RequiredMixin")],
        "permissions": expressions(perms) if perms is not None else None,
        "bases": [ast.unparse(b) for b in cls.bases],
        "handlers": handlers, "actions": list(actions.values()),
        "methods": method_names(attrs.get("methods")),
        "http_method_names": method_names(attrs.get("http_method_names")),
        "serializer": last_name(attrs["serializer_class"]) or None if "serializer_class" in attrs else None,
        "lookup": text_value(attrs.get("lookup_url_kwarg")) or text_value(attrs.get("lookup_field")),
    }


def serializer_fields(cls):
    """Fields of a DRF serializer: declared ones, then the names in `Meta.fields` (typed by the model they come from)."""
    if not any(last_name(b).endswith("Serializer") for b in cls.bases):
        return []
    fields, meta = {}, {}
    for node in cls.body:
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and isinstance(node.value, ast.Call):
            kind = last_name(node.value)
            if not kind.endswith(("Field", "Serializer")):
                continue
            help_text = kwarg(node.value, "help_text")
            required = kwarg(node.value, "required")
            optional = kwarg(node.value, "default") is not None or literal(kwarg(node.value, "read_only")) is True
            fields[node.targets[0].id] = {
                "name": node.targets[0].id, "type": kind, "description": clip(text_value(help_text)),
                "required": literal(required) is True if required is not None else not optional,
            }
        elif isinstance(node, ast.ClassDef) and node.name == "Meta":
            meta = {n.targets[0].id: n.value for n in node.body if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name)}
    model = last_name(meta["model"]) if "model" in meta else None
    listed = meta.get("fields")
    names = ["__all__"] if text_value(listed) == "__all__" else [text_value(e) for e in getattr(listed, "elts", [])]
    for name in names:
        if name and name not in fields:
            fields[name] = {"name": name, "type": f"{model}.{'*' if name == '__all__' else name}" if model else None, "description": None, "required": False}
    return list(fields.values())


def view_reference(node, assigned):
    """What a URL points to: the view expression, the `as_view({...})` action map, and the decorators wrapped around it."""
    wrappers = []
    for _ in range(10):
        if isinstance(node, ast.Name) and node.id in assigned:
            node = assigned[node.id]
        if not isinstance(node, ast.Call):
            break
        if isinstance(node.func, ast.Attribute) and node.func.attr == "as_view":
            mapping = literal(node.args[0]) if node.args and isinstance(node.args[0], ast.Dict) else None
            actions = {str(k).upper(): str(v) for k, v in mapping.items()} if isinstance(mapping, dict) else None
            return {"view": ast.unparse(node.func.value), "actions": actions, "dependencies": wrappers}
        if not node.args:
            break
        wrappers.append(clip(ast.unparse(node.func)))
        node = node.args[0]
    return {"view": text_value(node) or clip(ast.unparse(node)), "actions": None, "dependencies": wrappers}


def router_fact(var, kind, line, **extra):
    return {"var": var, "app": False, "prefix": "", "tags": [], "deprecated": False, "line": line, "kind": kind, **extra}


def flask_prefix(node):
    """A `url_prefix`: None when not given (the blueprint's own one applies), "" when computed."""
    if node is None or (isinstance(node, ast.Constant) and node.value is None):
        return None
    return text_value(node) or ""


def collect_flask(tree, facts, assigned):
    modules = [a["module"] for a in facts["aliases"].values()]
    flask = any(m.split(".")[0] == "flask" for m in modules) or any(
        isinstance(n, ast.Import) and any(a.name == "flask" for a in n.names) for n in ast.walk(tree))
    restful = any(m.split(".")[0] in ("flask_restful", "flask_restx") for m in modules)

    def include(owner, target, prefix, line):
        facts["includes"].append({"owner": ast.unparse(owner), "target": ast.unparse(target), "prefix": prefix, "tags": [], "line": line, "kind": "flask"})

    def view_route(owner, path, ref, methods, line):
        facts["view_routes"].append({"owner": owner, "path": path, **ref, "methods": methods, "line": line, "kind": "flask"})

    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call):
            target = node.targets[0] if isinstance(node, ast.Assign) else node.target
            name = call_name(node.value)
            if not isinstance(target, (ast.Name, ast.Attribute)):
                continue
            if name in ("Flask", "Blueprint") or (name == "Api" and restful):
                prefix = flask_prefix(kwarg(node.value, "prefix" if name == "Api" else "url_prefix"))
                facts["routers"].append(router_fact(ast.unparse(target), "flask", node.lineno, app=name == "Flask", prefix=prefix or ""))
                if name == "Api" and node.value.args:
                    include(node.value.args[0], target, None, node.lineno)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            owner, attr = node.func.value, node.func.attr
            if attr == "register_blueprint" and argument(node, 0, "blueprint") is not None:
                include(owner, argument(node, 0, "blueprint"), flask_prefix(kwarg(node, "url_prefix")), node.lineno)
            elif attr == "init_app" and restful and node.args:
                include(node.args[0], owner, None, node.lineno)
            elif attr == "add_url_rule":
                path, view = text_value(argument(node, 0, "rule")), argument(node, 2, "view_func")
                if path is not None and view is not None:
                    view_route(ast.unparse(owner), path, view_reference(view, assigned), method_names(kwarg(node, "methods")), node.lineno)
            elif attr == "add_resource" and node.args:
                for url in node.args[1:]:
                    if text_value(url) is not None:
                        view_route(ast.unparse(owner), text_value(url), view_reference(node.args[0], assigned), None, node.lineno)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for dec in node.decorator_list:
                if not is_route_decorator(dec) or dec.func.attr != "route":
                    continue
                path = text_value(argument(dec, 0, "rule"))
                if path is None:
                    continue
                owner, methods = ast.unparse(dec.func.value), method_names(kwarg(dec, "methods"))
                if isinstance(node, ast.ClassDef):  # flask-smorest: @blp.route on a MethodView
                    view_route(owner, path, {"view": node.name, "actions": None, "dependencies": []}, methods, node.lineno)
                    continue
                facts["routes"].append({
                    "owner": owner, "methods": methods or ["GET"], "path": path, "summary": None,
                    "description": clip(ast.get_docstring(node)), "tags": [], "deprecated": False, "handler": node.name, "line": node.lineno,
                    "params": [], "dependencies": [], "response_model": clip(ast.unparse(node.returns)) if node.returns is not None else None,
                    "status_code": None, "extra": None, "flask": flask,
                })
    return flask


def collect_django(tree, facts, assigned):
    def is_pattern(node):
        if not isinstance(node, ast.Call) or last_name(node.func) not in PATTERN_CALLS:
            return False
        return isinstance(node.func, ast.Attribute) or facts["aliases"].get(node.func.id, {}).get("module", "").startswith("django")

    def add_list(owner, line):
        if not any(r["var"] == owner for r in facts["routers"]):
            facts["routers"].append(router_fact(owner, "django", line))

    def include(owner, target, prefix, line, regex=False, module=False):
        facts["includes"].append({"owner": owner, "target": target, "prefix": prefix, "tags": [], "line": line, "kind": "django", "regex": regex, "module": module})

    def nested(owner, node, prefix, regex=False):
        """Patterns written in place get a list of their own, named by position."""
        name = f"{owner}@{node.lineno}:{node.col_offset}"
        add_list(name, node.lineno)
        include(owner, name, prefix, node.lineno, regex)
        return name

    def add_pattern(owner, call):
        route, view = text_value(argument(call, 0, "route", "regex")), argument(call, 1, "view")
        regex = last_name(call.func) != "path"
        if view is None:
            return
        if call_name(view) == "include":
            target = argument(view, 0, "arg")
            if isinstance(target, ast.Tuple) and target.elts:  # include((patterns, "app_name"))
                target = target.elts[0]
            if text_value(target) is not None:
                include(owner, text_value(target), route or "", call.lineno, regex, module=True)
            elif isinstance(target, (ast.Name, ast.Attribute)):
                include(owner, ast.unparse(target), route or "", call.lineno, regex)
            elif target is not None:
                add_patterns(nested(owner, target, route or "", regex), target)
        elif route is not None:
            facts["view_routes"].append({"owner": owner, "path": route, **view_reference(view, assigned), "methods": None, "line": call.lineno, "kind": "django", "regex": regex})

    def add_patterns(owner, node):
        if isinstance(node, (ast.List, ast.Tuple)):
            for item in node.elts:
                if isinstance(item, ast.Starred):
                    add_patterns(owner, item.value)
                elif is_pattern(item):
                    add_pattern(owner, item)
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            add_patterns(owner, node.left)
            add_patterns(owner, node.right)
        elif isinstance(node, (ast.Name, ast.Attribute)):
            if ast.unparse(node) != owner:  # `urlpatterns = urlpatterns + [...]`
                include(owner, ast.unparse(node), "", node.lineno)
        elif call_name(node) == "i18n_patterns":
            add_patterns(nested(owner, node, "<language_code>/"), ast.List(elts=node.args))
        elif call_name(node) == "format_suffix_patterns" and node.args:
            add_patterns(owner, node.args[0])

    def register(call):
        prefix, viewset = text_value(argument(call, 0, "prefix")), argument(call, 1, "viewset")
        if prefix is not None and isinstance(viewset, (ast.Name, ast.Attribute)):
            facts["registrations"].append({"owner": ast.unparse(call.func.value), "prefix": prefix, "view": ast.unparse(viewset), "line": call.lineno})

    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            target = node.targets[0] if isinstance(node, ast.Assign) else node.target
            if not isinstance(target, (ast.Name, ast.Attribute)) or node.value is None:
                continue
            name = ast.unparse(target)
            ctor = call_name(node.value) or ""
            if name == "ROOT_URLCONF" and text_value(node.value):
                facts["root_urlconf"] = text_value(node.value)
            elif ctor.endswith(("DefaultRouter", "SimpleRouter")) and "Nested" not in ctor:
                slash = kwarg(node.value, "trailing_slash")
                facts["routers"].append(router_fact(name, "drf", node.lineno, trailing_slash=literal(slash) is not False if slash is not None else True))
            elif name == "urlpatterns" or (isinstance(node.value, (ast.List, ast.Tuple)) and any(is_pattern(e) for e in node.value.elts)):
                add_list(name, node.lineno)
                add_patterns(name, node.value)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            owner = node.func.value
            if node.func.attr == "register":
                register(node)
            elif node.func.attr in ("append", "extend") and node.args and last_name(owner) == "urlpatterns":
                add_patterns("urlpatterns", ast.List(elts=node.args) if node.func.attr == "append" else node.args[0])
            elif node.func.attr == "extend" and isinstance(owner, ast.Attribute) and owner.attr == "registry" and node.args:
                include(ast.unparse(owner.value), ast.unparse(node.args[0]).removesuffix(".registry"), "", node.lineno)


def collect_views(tree, facts, flask):
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            view = class_view(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            view = function_view(node, flask)
        else:
            continue
        if view:
            facts["views"].append(view)
    # What a Flask handler reads and how it is guarded; the Node side uses it only for routes of a Flask router.
    functions = {(n.name, n.lineno): n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    if flask:
        for route in facts["routes"]:
            fn = functions[(route["handler"], route["line"])]
            route["reads"], route["guards"] = request_reads(fn), guards(fn.decorator_list)


def collect_web(tree, facts):
    """Adds the Flask and Django facts of a file to its FastAPI facts."""
    facts.update({"view_routes": [], "registrations": [], "views": [], "stars": []})
    facts["stars"] = ["." * n.level + (n.module or "") for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and any(a.name == "*" for a in n.names)]
    # `post_list = PostViewSet.as_view({...})`, later used in path() or add_url_rule()
    assigned = {
        n.targets[0].id: n.value for n in ast.walk(tree)
        if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name) and call_name(n.value) == "as_view"
    }
    flask = collect_flask(tree, facts, assigned)
    collect_django(tree, facts, assigned)
    collect_views(tree, facts, flask)


def extract_api(tree, package=False):
    """Web facts of a file, or None. A package `__init__` that only re-exports names is kept so that they can be followed."""
    facts = {"aliases": import_aliases(tree), "routers": [], "includes": [], "routes": [], "models": [], "param_aliases": []}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign)):
            value = node.value
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            name = call_name(value)
            if name in ("APIRouter", "FastAPI") and len(targets) == 1 and isinstance(targets[0], (ast.Name, ast.Attribute)):
                prefix = kwarg(value, "prefix")
                facts["routers"].append({
                    "var": ast.unparse(targets[0]), "app": name == "FastAPI",
                    "prefix": literal(prefix) if prefix is not None else "",
                    "tags": str_list(kwarg(value, "tags")),
                    "deprecated": bool(literal(kwarg(value, "deprecated"))) if kwarg(value, "deprecated") is not None else False,
                    "dependencies": declared_dependencies(value),
                    "line": node.lineno,
                })
            # Documentation-only parameter types: `LimitParam = Annotated[int, Query(description=...)]`
            elif isinstance(value, ast.Subscript) and ast.unparse(value.value).split(".")[-1] == "Annotated" and isinstance(targets[0], ast.Name):
                elts = value.slice.elts if isinstance(value.slice, ast.Tuple) else [value.slice]
                for meta in elts[1:]:
                    if call_name(meta) in PARAM_KINDS:
                        d = kwarg(meta, "description")
                        facts["param_aliases"].append({"name": targets[0].id, "kind": PARAM_KINDS[call_name(meta)], "type": clip(ast.unparse(elts[0])), "description": clip(literal(d)) if d is not None else None})
                        break
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "include_router" and node.args:
            prefix = kwarg(node, "prefix")
            facts["includes"].append({
                "owner": ast.unparse(node.func.value), "target": ast.unparse(node.args[0]),
                "prefix": literal(prefix) if prefix is not None else "",
                "tags": str_list(kwarg(node, "tags")), "dependencies": declared_dependencies(node), "line": node.lineno,
            })
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                route = route_from_decorator(dec, node)
                if route:
                    facts["routes"].append(route)
        elif isinstance(node, ast.ClassDef):
            fields = model_fields(node) or serializer_fields(node)
            if fields:
                facts["models"].append({"name": node.name, "bases": [ast.unparse(b) for b in node.bases], "line": node.lineno, "description": describe(node), "fields": fields})
    collect_web(tree, facts)
    found = any(value for key, value in facts.items() if key not in ("aliases", "stars"))
    if not (found or (package and (facts["aliases"] or facts["stars"]))):
        return None
    return facts


def extract(source, path=""):
    tree = ast.parse(source)
    exports = []
    all_names = declared_all(tree)

    for node in tree.body:
        if isinstance(node, ast.ClassDef) and not node.name.startswith("_"):
            exports.append(extract_class(node))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("_"):
            exports.append({
                "name": node.name,
                "type": "function",
                "signature": function_signature(node),
                "description": describe(node),
            })
        elif isinstance(node, ast.Assign):
            # Extract module-level constants (UPPER_CASE names)
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id.isupper() and not target.id.startswith("_"):
                    const_value = ast.unparse(node.value)
                    # Truncate long values
                    if len(const_value) > 200:
                        const_value = const_value[:197] + "..."
                    exports.append({
                        "name": target.id,
                        "type": "const",
                        "signature": f"{target.id} = {const_value}",
                        "description": None,
                    })
        # PEP 695 `type X = ...` (the node exists from Python 3.12)
        elif isinstance(node, getattr(ast, "TypeAlias", ())) and not node.name.id.startswith("_"):
            exports.append({
                "name": node.name.id,
                "type": "type",
                "signature": ast.unparse(node),
                "description": None,
            })
        # Extract type aliases from AnnAssign (PEP 526)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and not node.target.id.startswith("_"):
            type_annotation = ast.unparse(node.annotation)
            value_str = f" = {ast.unparse(node.value)}" if node.value else ""
            exports.append({
                "name": node.target.id,
                "type": "type",
                "signature": f"{node.target.id}: {type_annotation}{value_str}",
                "description": None,
            })

    # Filter exports by __all__ if present
    if all_names is not None:
        exports = [e for e in exports if e["name"] in all_names]

    imports = extract_imports(tree)
    result = {"exports": exports, "imports": imports}
    api = extract_api(tree, package=path.endswith("__init__.py"))
    if api:
        result["api"] = api
    return result


def main():
    files = json.load(sys.stdin.buffer)  # bytes: Node sends UTF-8 whatever the locale is
    out = {}
    for path, source in files.items():
        try:
            out[path] = extract(source, path)
        except SyntaxError as err:
            out[path] = {"error": f"SyntaxError: {err}"}
        except Exception as err:  # one bad file must never lose the rest of the batch
            out[path] = {"error": f"{type(err).__name__}: {err}"}
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
