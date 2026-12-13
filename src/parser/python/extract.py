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
    for d in dec.keywords:
        if d.arg == "dependencies" and isinstance(d.value, (ast.List, ast.Tuple)):
            deps.extend(clip(ast.unparse(e.args[0]) if call_name(e) == "Depends" and e.args else ast.unparse(e)) for e in d.value.elts)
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


def extract_api(tree):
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
                "tags": str_list(kwarg(node, "tags")), "line": node.lineno,
            })
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                route = route_from_decorator(dec, node)
                if route:
                    facts["routes"].append(route)
        elif isinstance(node, ast.ClassDef):
            fields = model_fields(node)
            if fields:
                facts["models"].append({"name": node.name, "bases": [ast.unparse(b) for b in node.bases], "line": node.lineno, "description": describe(node), "fields": fields})
    if not (facts["routers"] or facts["includes"] or facts["routes"] or facts["models"] or facts["param_aliases"]):
        return None
    return facts


def extract(source):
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
    api = extract_api(tree)
    if api:
        result["api"] = api
    return result


def main():
    files = json.load(sys.stdin.buffer)  # bytes: Node sends UTF-8 whatever the locale is
    out = {}
    for path, source in files.items():
        try:
            out[path] = extract(source)
        except SyntaxError as err:
            out[path] = {"error": f"SyntaxError: {err}"}
        except Exception as err:  # one bad file must never lose the rest of the batch
            out[path] = {"error": f"{type(err).__name__}: {err}"}
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
