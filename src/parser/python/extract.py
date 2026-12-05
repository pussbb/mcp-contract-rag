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
    return {"exports": exports, "imports": imports}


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
