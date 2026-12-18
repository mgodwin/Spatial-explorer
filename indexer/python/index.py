#!/usr/bin/env python3
"""Spatial Software Explorer — Python indexer.

Compiles Python source (stdlib `ast`, a real parser) into the same
language-independent behavioral IR that indexer/index.rb produces for Ruby:
  INPUT TRANSFORM DECIDE CALL READ WRITE EMIT SPAWN RETURN THROW REGION
plus framework dialects: Django ORM (models, managers, querysets, transactions,
signals), Django HTTP (views, urls, request inputs, responses), Celery tasks,
and external interfaces (requests/httpx/urllib/smtplib/boto3...).

Usage: python3 -I indexer/python/index.py REPO_ROOT [REV] > index.json

Ids follow the Ruby IR conventions so every view works unchanged:
  entity  = module path with '::' (hc::api::models) or module::Class
  method  = Owner#name (instance) or Owner.name (module function, static/classmethod)
"""
import ast
import hashlib
import json
import os
import re
import subprocess
import sys
import time

IR_VERSION = 3

# ------------------------------------------------------------------ source access
class Source:
    def __init__(self, root, rev=None):
        self.root = os.path.abspath(root)
        self.rev = rev

    def files(self):
        if self.rev:
            out = subprocess.run(["git", "-C", self.root, "ls-tree", "-r", "--name-only", self.rev], capture_output=True, text=True, check=True).stdout
        else:
            r = subprocess.run(["git", "-C", self.root, "ls-files", "--cached", "--others", "--exclude-standard"], capture_output=True, text=True)
            out = r.stdout if r.returncode == 0 else "\n".join(
                os.path.relpath(os.path.join(d, f), self.root) for d, _, fs in os.walk(self.root) for f in fs)
        return [p for p in out.split("\n") if p]

    def read_all(self, paths):
        res = {}
        if not self.rev:
            for p in paths:
                try:
                    with open(os.path.join(self.root, p), encoding="utf-8", errors="replace") as f:
                        res[p] = f.read()
                except OSError:
                    pass
            return res
        proc = subprocess.Popen(["git", "-C", self.root, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        data, _ = proc.communicate("".join(f"{self.rev}:{p}\n" for p in paths).encode())
        i = 0
        for p in paths:
            nl = data.index(b"\n", i)
            header = data[i:nl].decode()
            i = nl + 1
            if header.endswith("missing"):
                continue
            size = int(header.split(" ")[2])
            res[p] = data[i:i + size].decode("utf-8", "replace")
            i += size + 1
        return res


# ------------------------------------------------------------------ dialect tables
DJANGO_PERSIST = {  # instance methods
    "save": dict(lifecycle=["validation", "save"], callbacks=True, transaction=True),
    "delete": dict(lifecycle=["destroy"], callbacks=True, transaction=True),
    "full_clean": None,
}
QS_WRITE = {  # queryset / manager methods that write
    "create": dict(lifecycle=["save", "create"], callbacks=True, constructs=True),
    "get_or_create": dict(lifecycle=["save", "create"], callbacks=True, constructs=True),
    "update_or_create": dict(lifecycle=["save"], callbacks=True, constructs=True),
    "update": dict(lifecycle=[], callbacks=False, bulk=True),
    "delete": dict(lifecycle=["destroy"], callbacks=True, bulk=True),
    "bulk_create": dict(lifecycle=[], callbacks=False, bulk=True),
    "bulk_update": dict(lifecycle=[], callbacks=False, bulk=True),
}
QS_CHAIN = set("all filter exclude order_by select_related prefetch_related annotate only defer distinct reverse using "
               "select_for_update values values_list none union intersection difference alias extra".split())
QS_ONE = set("get first last latest earliest get_or_none".split())
QS_SCALAR = set("count exists aggregate in_bulk iterator contains explain".split())
SIGNAL_EVENTS = {"pre_save": "before_save", "post_save": "after_save", "pre_delete": "before_destroy",
                 "post_delete": "after_destroy", "m2m_changed": "after_save"}
EXTERNAL_MODULES = {"requests": "HTTP", "httpx": "HTTP", "urllib": "HTTP", "urllib3": "HTTP", "aiohttp": "HTTP",
                    "http": "HTTP", "smtplib": "SMTP", "boto3": "AWS", "botocore": "AWS", "stripe": "Stripe",
                    "redis": "Redis", "socket": "Socket", "subprocess": "Process", "paramiko": "SSH",
                    "twilio": "Twilio", "slack_sdk": "Slack", "apns2": "APNs", "pycurl": "HTTP"}
BENIGN_MODULES = {"os", "re", "json", "math", "time", "datetime", "uuid", "hashlib", "hmac", "base64", "random",
                  "itertools", "functools", "collections", "typing", "string", "decimal", "logging", "copy",
                  "secrets", "enum", "dataclasses", "zoneinfo", "calendar", "textwrap", "operator", "statistics"}
BUILTINS = set(dir(__builtins__) if isinstance(__builtins__, dict) is False else __builtins__.keys()) | {
    "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "isinstance", "print", "range",
    "enumerate", "zip", "sorted", "min", "max", "sum", "any", "all", "map", "filter", "repr", "getattr",
    "setattr", "hasattr", "type", "abs", "round", "iter", "next", "reversed", "format", "id", "hash", "open",
    "super", "vars", "callable", "frozenset", "bytes", "divmod", "ord", "chr", "hex"}
BENIGN_METHODS = set("""append extend pop get items keys values split rsplit join strip lstrip rstrip format lower upper
startswith endswith replace encode decode isoformat total_seconds copy update add remove discard setdefault
index count find splitlines title capitalize zfill ljust rjust partition timestamp date time astimezone
replace sort hexdigest digest read write close strftime group groups match search sub fullmatch
debug info warning error exception critical""".split())
HTTP_RESPONSES = {"render", "redirect", "HttpResponse", "JsonResponse", "HttpResponseRedirect", "HttpResponseBadRequest",
                  "HttpResponseForbidden", "HttpResponseNotFound", "HttpResponseNotAllowed", "FileResponse",
                  "StreamingHttpResponse", "HttpResponseServerError", "render_to_response", "TemplateResponse"}
HTTP_INPUT_ATTRS = {"GET", "POST", "body", "headers", "META", "FILES", "COOKIES", "data", "json"}


def loc(n):
    return [n.lineno, n.col_offset + 1, getattr(n, "end_lineno", n.lineno) or n.lineno, (getattr(n, "end_col_offset", n.col_offset) or 0) + 1]


def text(n, mx=120):
    try:
        s = re.sub(r"\s+", " ", ast.unparse(n))
    except Exception:
        s = "…"
    return s if len(s) <= mx else s[: mx - 1] + "…"


def dotted(n):
    """a.b.C -> 'a.b.C' for Name/Attribute chains, else None."""
    parts = []
    while isinstance(n, ast.Attribute):
        parts.append(n.attr)
        n = n.value
    if isinstance(n, ast.Name):
        parts.append(n.id)
        return ".".join(reversed(parts))
    return None


def tableize_lower(name):
    return name.lower()


# ------------------------------------------------------------------ index
class Index:
    def __init__(self, source):
        self.source = source
        self.entities = {}
        self.methods = {}
        self.tables = {}
        self.files = {}
        self.tests = []
        self.texts = {}
        self.asts = {}
        self.modules = {}      # path -> module id
        self.mod_by_dotted = {}  # 'hc.api.models' -> path
        self.imports = {}      # module id -> {alias: dotted target}
        self.mod_funcs = {}    # module id -> {name: method id}
        self.ret_ann = {}      # method id -> annotation node (resolved lazily)
        self.attr_ann = {}     # entity id -> {attr: (annotation-or-ctor node, module id)}
        self.routes = {}       # method id -> route text
        self.by_name = {}      # short class name -> [entity ids]

    def build(self):
        allf = self.source.files()
        skip = re.compile(r"(^|/)(venv|\.venv|env|site-packages|node_modules|build|dist|\.tox|migrations|__pycache__|docs?)/")
        py = [p for p in allf if p.endswith(".py") and not skip.search(p)]
        tests = [p for p in py if re.search(r"(^|/)(tests?|testing)/", p) or re.search(r"(^|/)(test_[^/]*|[^/]*_tests?|conftest)\.py$", p)]
        code = [p for p in py if p not in set(tests)]
        self.tests = tests
        texts = self.source.read_all(code)
        for path, src in texts.items():
            if len(src) > 600_000:
                continue
            try:
                tree = ast.parse(src, filename=path)
            except SyntaxError:
                continue
            self.texts[path] = src
            self.asts[path] = tree
            self.files[path] = {"lines": src.count("\n") + 1, "digest": hashlib.sha1(src.encode()).hexdigest()[:12]}
            mid = path[:-3].replace("/", "::")
            if mid.endswith("::__init__"):
                mid = mid[: -len("::__init__")]
            self.modules[path] = mid
            self.mod_by_dotted[mid.replace("::", ".")] = path
        for path, tree in self.asts.items():
            Skeleton(self, path, tree).run()
        self.finalize()
        for path, tree in self.asts.items():
            UrlConf(self, path, tree).run()
        self.resolve_routes()
        for path, tree in self.asts.items():
            ModuleCompiler(self, path, tree).run()
        return self

    # ------------------------------------------------------------ names
    def add_entity(self, eid, kind, path, node, superclass=None):
        e = self.entities.get(eid)
        if not e:
            e = self.entities[eid] = {
                "id": eid, "name": eid.split("::")[-1], "kind": kind, "files": [], "locs": [], "superclass": superclass,
                "includes": [], "members": [], "rails": {"associations": [], "callbacks": [], "validations": [], "scopes": []},
                "consts": [], "lang": "python",
            }
            self.by_name.setdefault(e["name"], []).append(eid)
        if path not in e["files"]:
            e["files"].append(path)
        e["locs"].append([path, node.lineno if node else 1, getattr(node, "end_lineno", 1) if node else 1])
        return e

    def add_method(self, m):
        self.methods[m["id"]] = m
        e = self.entities[m["owner"]]
        if m["id"] not in e["members"]:
            e["members"].append(m["id"])

    def resolve_dotted(self, d, mod):
        """Resolve a dotted name as written in module `mod` to an entity id or method id."""
        if not d:
            return None
        head, _, rest = d.partition(".")
        imp = self.imports.get(mod, {})
        if head in imp:
            full = imp[head] + ("." + rest if rest else "")
        else:
            # same module: class or function
            cand = f"{mod}::{d.replace('.', '::')}"
            if cand in self.entities:
                return cand
            if not rest and head in self.mod_funcs.get(mod, {}):
                return self.mod_funcs[mod][head]
            return None
        return self.resolve_full(full)

    def resolve_full(self, full):
        cand = full.replace(".", "::")
        if cand in self.entities:
            return cand
        # module.function
        if "." in full:
            m, _, f = full.rpartition(".")
            mid = m.replace(".", "::")
            if mid in self.mod_funcs and f in self.mod_funcs[mid]:
                return self.mod_funcs[mid][f]
            # package re-export: from pkg import X where pkg/__init__ imports X
            imp = self.imports.get(mid, {})
            if f in imp and imp[f] != full:
                return self.resolve_full(imp[f])
        return None

    def ext_root(self, d, mod):
        """Top-level module an imported dotted name comes from, if not in the repo."""
        if not d:
            return None
        head = d.split(".")[0]
        imp = self.imports.get(mod, {})
        if head in imp:
            full = imp[head]
            if self.resolve_full(full) or full.replace(".", "::") in self.mod_funcs:
                return None
            root = full.split(".")[0]
            if root.replace(".", "::") in self.mod_funcs or any(k.startswith(root + ".") or k == root for k in self.mod_by_dotted):
                return None
            return full
        return None

    def ancestors(self, eid, seen=None):
        seen = seen if seen is not None else set()
        if eid in seen or eid not in self.entities:
            return []
        seen.add(eid)
        e = self.entities[eid]
        out = []
        for s in [e.get("superclass_id")] + e.get("include_ids", []):
            if s:
                out.append(s)
                out.extend(self.ancestors(s, seen))
        return out

    def find_method(self, cls, name, singleton=None):
        for c in [cls] + self.ancestors(cls):
            for sep in (["#", "."] if singleton is None else (["."] if singleton else ["#", "."])):
                mid = f"{c}{sep}{name}"
                if mid in self.methods:
                    return mid
        return None

    # ------------------------------------------------------------ finalize
    def finalize(self):
        for e in self.entities.values():
            mod = e.get("_mod")
            bases = e.pop("_bases", [])
            ids = [self.resolve_dotted(b, mod) for b in bases]
            ids = [i for i in ids if i in self.entities]
            e["superclass_id"] = ids[0] if ids else None
            e["include_ids"] = ids[1:]
            e["includes"] = bases[1:]
        for e in self.entities.values():
            chain = [e] + [self.entities[a] for a in self.ancestors(e["id"])]
            raw = [b for x in chain for b in ([x["superclass"]] + x["includes"]) if b]
            e["ar"] = e["kind"] == "class" and any(re.search(r"(^|\.)Model$", b) and not re.search(r"(Form|Serializer|Admin)", b) for b in raw) \
                and not e.get("_abstract")
            e["framework_bases"] = raw
        # tables and associations for Django models
        for e in self.entities.values():
            if not e["ar"]:
                e["table"] = None
                continue
            app = e["files"][0].split("/")
            app_label = app[-2] if app[-1] == "models.py" else (app[-3] if len(app) > 2 and app[-2] == "models" else app[-2] if len(app) > 1 else "app")
            t = e.get("_db_table") or f"{app_label}_{e['name'].lower()}"
            e["table"] = t
            cols = ["id"]
            for a in [e] + [self.entities[x] for x in self.ancestors(e["id"])]:
                for f in a.get("_fields", []):
                    cols.append(f["name"] + ("_id" if f["kind"] in ("ForeignKey", "OneToOneField") else ""))
            self.tables[t] = list(dict.fromkeys(cols))
        for e in list(self.entities.values()):
            for f in e.get("_fields", []):
                if f["kind"] not in ("ForeignKey", "OneToOneField", "ManyToManyField"):
                    continue
                tgt = f["target"]
                tid = e["id"] if tgt == "self" else self.resolve_dotted(tgt, e["_mod"]) if tgt and "." not in tgt.strip("'\"") or tgt and not tgt.startswith(("'", '"')) else None
                if not tid and tgt:
                    nm = tgt.strip("'\"").split(".")[-1]
                    tid = (self.by_name.get(nm) or [None])[0]
                kind = {"ForeignKey": "belongs_to", "OneToOneField": "has_one", "ManyToManyField": "has_and_belongs_to_many"}[f["kind"]]
                e["rails"]["associations"].append({"kind": "belongs_to" if kind != "has_and_belongs_to_many" else kind, "name": f["name"],
                                                   "class_name": tid, "foreign_key": f["name"] + "_id", "dependent": f.get("on_delete"),
                                                   "line": f["line"], "file": e["files"][0], "through": None, "polymorphic": False})
                if tid in self.entities:
                    rel = f.get("related_name") or (e["name"].lower() + ("" if f["kind"] == "OneToOneField" else "_set"))
                    if rel and rel != "+":
                        self.entities[tid]["rails"]["associations"].append({
                            "kind": "has_one" if f["kind"] == "OneToOneField" else "has_many", "name": rel, "class_name": e["id"],
                            "line": f["line"], "file": e["files"][0], "through": None, "dependent": None, "polymorphic": False, "reverse": True})
        for e in self.entities.values():
            e["lane"] = self.classify_lane(e)
            e["role"] = e["lane"]

    def classify_lane(self, e):
        f = e["files"][0] if e["files"] else ""
        bases = " ".join(e.get("framework_bases", []))
        if re.search(r"(^|/)views?(/|\.py$)|(^|/)(api|endpoints|routes|routers)\.py$", f) or re.search(r"\b(View|ViewSet|APIView)\b", bases):
            return "http"
        if re.search(r"(^|/)management/commands/|(^|/)(tasks|jobs|workers|celery)\.py$|(^|/)(tasks|jobs|workers)/", f) or "BaseCommand" in bases:
            return "job"
        if e["ar"] or re.search(r"(^|/)models(/|\.py$)", f):
            return "model"
        if re.search(r"(^|/)(mail|emails?)\.py$", f):
            return "mail"
        if re.search(r"(^|/)(forms|admin|templatetags|serializers|widgets)(/|\.py$)", f):
            return "view"
        if re.search(r"(^|/)(settings|urls|apps|wsgi|asgi|config)(/|\.py$)|local_settings", f):
            return "config"
        if re.search(r"(^|/)(services?|transports|integrations|commands|operations)(/|\.py$)", f):
            return "service"
        if re.search(r"(^|/)lib(/|$)|(^|/)utils?(/|\.py$)", f):
            return "lib"
        return "app"

    def resolve_routes(self):
        for mid, r in self.routes.items():
            if mid in self.methods:
                self.methods[mid]["route"] = r

    def to_h(self):
        for e in self.entities.values():
            for k in [k for k in e if k.startswith("_")]:
                del e[k]
        return {"ir_version": IR_VERSION, "lang": "python", "root": self.source.root, "rev": self.source.rev,
                "entities": list(self.entities.values()), "methods": list(self.methods.values()),
                "tables": self.tables, "files": self.files, "tests": self.tests}


# ------------------------------------------------------------------ pass 1: skeleton
class Skeleton:
    def __init__(self, index, path, tree):
        self.ix = index
        self.path = path
        self.tree = tree
        self.mod = index.modules[path]

    def run(self):
        ix = self.ix
        imps = ix.imports.setdefault(self.mod, {})
        pkg = self.mod.replace("::", ".")
        is_pkg = self.path.endswith("__init__.py")
        for n in ast.walk(self.tree):
            if isinstance(n, ast.Import):
                for a in n.names:
                    imps[a.asname or a.name.split(".")[0]] = a.name if a.asname else a.name.split(".")[0]
            elif isinstance(n, ast.ImportFrom):
                base = n.module or ""
                if n.level:
                    parts = pkg.split(".")
                    up = parts[: len(parts) - n.level + (1 if is_pkg else 0)]
                    base = ".".join(up + ([n.module] if n.module else []))
                for a in n.names:
                    if a.name != "*":
                        imps[a.asname or a.name] = f"{base}.{a.name}" if base else a.name
        funcs = ix.mod_funcs.setdefault(self.mod, {})
        top_defs = [s for s in self.tree.body if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef))]
        if top_defs or True:
            ix.add_entity(self.mod, "module", self.path, None)["_mod"] = self.mod
        for s in top_defs:
            mid = f"{self.mod}.{s.name}"
            funcs[s.name] = mid
            self.add_def(s, self.mod, singleton=True)
            self.decorators(s, mid)
        for s in self.tree.body:
            if isinstance(s, ast.ClassDef):
                self.add_class(s, self.mod)

    def add_class(self, c, outer):
        eid = f"{outer}::{c.name}"
        bases = [dotted(b) or text(b, 60) for b in c.bases]
        e = self.ix.add_entity(eid, "class", self.path, c, superclass=bases[0] if bases else None)
        e["_mod"] = self.mod
        e["_bases"] = bases
        fields, ann = [], self.ix.attr_ann.setdefault(eid, {})
        for s in c.body:
            if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                decos = [dotted(d) or "" for d in s.decorator_list]
                single = any(d in ("staticmethod", "classmethod") for d in decos)
                self.add_def(s, eid, singleton=single, prop="property" in decos or any(d.endswith(".setter") for d in decos))
                if s.name == "__init__":
                    for st in ast.walk(s):
                        if isinstance(st, ast.Assign) and len(st.targets) == 1:
                            t = st.targets[0]
                            if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                                ann.setdefault(t.attr, (st.value, self.mod, "value"))
                        elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Attribute) and isinstance(st.target.value, ast.Name) and st.target.value.id == "self":
                            ann[st.target.attr] = (st.annotation, self.mod, "ann")
            elif isinstance(s, ast.ClassDef):
                if s.name == "Meta":
                    for m in s.body:
                        if isinstance(m, ast.Assign) and isinstance(m.targets[0], ast.Name):
                            if m.targets[0].id == "db_table" and isinstance(m.value, ast.Constant):
                                e["_db_table"] = m.value.value
                            if m.targets[0].id == "abstract" and isinstance(m.value, ast.Constant) and m.value.value:
                                e["_abstract"] = True
                else:
                    self.add_class(s, eid)
            elif isinstance(s, (ast.Assign, ast.AnnAssign)):
                tgt = s.targets[0] if isinstance(s, ast.Assign) else s.target
                if not isinstance(tgt, ast.Name):
                    continue
                if isinstance(s, ast.AnnAssign):
                    ann[tgt.id] = (s.annotation, self.mod, "ann")
                v = s.value
                if isinstance(v, ast.Call):
                    fn = dotted(v.func) or ""
                    kind = fn.split(".")[-1]
                    if kind.endswith("Field") or kind in ("ForeignKey", "OneToOneField", "ManyToManyField"):
                        f = {"name": tgt.id, "kind": kind, "line": s.lineno}
                        if kind in ("ForeignKey", "OneToOneField", "ManyToManyField") and v.args:
                            a0 = v.args[0]
                            f["target"] = a0.value if isinstance(a0, ast.Constant) else dotted(a0)
                            for kw in v.keywords:
                                if kw.arg == "related_name" and isinstance(kw.value, ast.Constant):
                                    f["related_name"] = kw.value.value
                                if kw.arg == "on_delete":
                                    f["on_delete"] = (dotted(kw.value) or "").split(".")[-1].lower()
                        fields.append(f)
                    elif kind in ("Manager",) or kind.endswith("Manager") or fn.endswith("as_manager"):
                        e.setdefault("_managers", []).append(tgt.id)
                    e["consts"].append(tgt.id)
        e["_fields"] = fields

    def decorators(self, fn, mid):
        """@receiver(post_save, sender=Check) / @shared_task / @app.task"""
        for d in fn.decorator_list:
            call = d if isinstance(d, ast.Call) else None
            name = dotted(call.func if call else d) or ""
            if name.split(".")[-1] == "receiver" and call and call.args:
                sigs = call.args[0].elts if isinstance(call.args[0], (ast.List, ast.Tuple)) else [call.args[0]]
                sender = next((kw.value for kw in call.keywords if kw.arg == "sender"), None)
                for s in sigs:
                    ev = SIGNAL_EVENTS.get((dotted(s) or "").split(".")[-1])
                    if ev and sender is not None:
                        self.ix.__dict__.setdefault("signals", []).append((dotted(sender), self.mod, ev, mid, fn.lineno, self.path))
            if name.split(".")[-1] in ("shared_task", "task", "periodic_task", "actor", "job"):
                self.ix.__dict__.setdefault("tasks", set()).add(mid)

    def add_def(self, node, owner, singleton, prop=False):
        mid = f"{owner}{'.' if singleton else '#'}{node.name}"
        a = node.args
        params = []
        for p in a.posonlyargs + a.args:
            params.append({"name": p.arg, "kind": "req"})
        nd = len(a.defaults)
        for i in range(nd):
            params[len(params) - nd + i]["kind"] = "opt"
        if a.vararg:
            params.append({"name": a.vararg.arg, "kind": "rest"})
        for p, d in zip(a.kwonlyargs, a.kw_defaults):
            params.append({"name": p.arg, "kind": "keyopt" if d is not None else "key"})
        if a.kwarg:
            params.append({"name": a.kwarg.arg, "kind": "keyrest"})
        if params and params[0]["name"] in ("self", "cls") and owner != self.mod:
            params = params[1:]
        vis = "private" if node.name.startswith("_") and not node.name.startswith("__") else "public"
        self.ix.add_method({
            "id": mid, "owner": owner, "name": node.name, "singleton": singleton, "visibility": vis,
            "file": self.path, "loc": loc(node), "params": params, "ops": [], "returns": {"fields": [], "kinds": []},
            "field_uses": [], "sig": None, "lines": (node.end_lineno or node.lineno) - node.lineno + 1,
            "async": isinstance(node, ast.AsyncFunctionDef), "property": prop or None,
        })
        if node.returns is not None:
            self.ix.ret_ann[mid] = (node.returns, self.mod)
        self.ix.methods[mid]["_node"] = node


# ------------------------------------------------------------------ urls.py -> routes
class UrlConf:
    def __init__(self, index, path, tree):
        self.ix, self.path, self.tree, self.mod = index, path, tree, index.modules[path]

    def run(self):
        if not self.path.endswith("urls.py"):
            return
        ix = self.ix
        lists = {}
        for s in self.tree.body:
            if isinstance(s, ast.Assign) and isinstance(s.targets[0], ast.Name) and isinstance(s.value, (ast.List, ast.BinOp)):
                lists[s.targets[0].id] = s.value
        ix.__dict__.setdefault("urlconfs", {})[self.mod] = (lists, self)

    def entries(self, node, prefix, depth=0):
        """Yield (route, view node) for a list expression of path()/re_path() calls."""
        if depth > 6 or node is None:
            return
        if isinstance(node, ast.BinOp):
            yield from self.entries(node.left, prefix, depth)
            yield from self.entries(node.right, prefix, depth)
            return
        if not isinstance(node, ast.List):
            return
        lists = self.ix.urlconfs[self.mod][0]
        for c in node.elts:
            if not (isinstance(c, ast.Call) and (dotted(c.func) or "").split(".")[-1] in ("path", "re_path", "url") and len(c.args) >= 2):
                continue
            a0 = c.args[0]
            if isinstance(a0, ast.Constant):
                r = str(a0.value)
            elif isinstance(a0, ast.JoinedStr):
                r = "".join(str(x.value) for x in a0.values if isinstance(x, ast.Constant))
            else:
                r = ""
            v = c.args[1]
            if isinstance(v, ast.Call) and (dotted(v.func) or "").endswith("include"):
                a = v.args[0] if v.args else None
                if isinstance(a, ast.Tuple) and a.elts:
                    a = a.elts[0]
                if isinstance(a, ast.Name) and a.id in lists:
                    yield from self.entries(lists[a.id], prefix + r, depth + 1)
                elif isinstance(a, ast.Constant) and isinstance(a.value, str):
                    sub = self.ix.urlconfs.get(a.value.replace(".", "::"))
                    if sub and "urlpatterns" in sub[0]:
                        yield from sub[1].entries(sub[0]["urlpatterns"], prefix + r, depth + 1)
                elif isinstance(a, ast.List):
                    yield from self.entries(a, prefix + r, depth + 1)
            else:
                yield prefix + r, v, self.mod


def collect_routes(ix):
    confs = getattr(ix, "urlconfs", {})
    if not confs:
        return
    included = set()
    for mod, (lists, uc) in confs.items():
        for n in ast.walk(uc.tree):
            if isinstance(n, ast.Call) and (dotted(n.func) or "").endswith("include") and n.args and isinstance(n.args[0], ast.Constant):
                included.add(str(n.args[0].value).replace(".", "::"))
    roots = [m for m in confs if m not in included and "urlpatterns" in confs[m][0]] or list(confs)
    for mod in roots:
        lists, uc = confs[mod]
        for route, v, vmod in uc.entries(lists.get("urlpatterns"), "/"):
            target = v.func.value if isinstance(v, ast.Call) and isinstance(v.func, ast.Attribute) and v.func.attr == "as_view" else v
            tid = ix.resolve_dotted(dotted(target), vmod)
            if not tid:
                continue
            if tid in ix.methods:
                ix.routes.setdefault(tid, {"kind": "http", "text": route})
            elif tid in ix.entities:
                for verb in ("get", "post", "put", "patch", "delete"):
                    mid = ix.find_method(tid, verb, False)
                    if mid:
                        ix.routes.setdefault(mid, {"kind": "http", "text": f"{verb.upper()} {route}"})


# ------------------------------------------------------------------ pass 2: compile methods
class ModuleCompiler:
    def __init__(self, index, path, tree):
        self.ix, self.path, self.tree, self.mod = index, path, tree, index.modules[path]

    def run(self):
        for mid in list(self.ix.entities[self.mod]["members"]):
            self.compile(mid)
        for s in ast.walk(self.tree):
            if isinstance(s, ast.ClassDef):
                pass
        for e in list(self.ix.entities.values()):
            if e["files"] and e["files"][0] == self.path and e["id"] != self.mod:
                for mid in e["members"]:
                    self.compile(mid)

    def compile(self, mid):
        m = self.ix.methods[mid]
        node = m.pop("_node", None)
        if node is None or m["file"] != self.path:
            return
        MethodCompiler(self.ix, m, self.mod, node).compile()


class MethodCompiler:
    def __init__(self, ix, m, mod, node):
        self.ix, self.m, self.mod, self.node = ix, m, mod, node
        self.owner = m["owner"]
        self.ops = m["ops"]
        self.guards = []
        self.regions = []
        self.vars = {}
        self.var_def = {}
        self.seen_inputs = set()
        self.is_class = self.owner != mod

    # ------------------------------------------------------------ types
    def ann_type(self, a, mod=None):
        mod = mod or self.mod
        if a is None:
            return None
        if isinstance(a, ast.Constant) and isinstance(a.value, str):
            try:
                a = ast.parse(a.value, mode="eval").body
            except SyntaxError:
                return None
        if isinstance(a, ast.BinOp) and isinstance(a.op, ast.BitOr):
            return self.ann_type(a.left, mod) or self.ann_type(a.right, mod)
        if isinstance(a, ast.Subscript):
            base = (dotted(a.value) or "").split(".")[-1]
            inner = a.slice
            if base in ("Optional", "Type", "type"):
                t = self.ann_type(inner, mod)
                return dict(t, cls=True) if t and base in ("Type", "type") else t
            if base in ("list", "List", "Sequence", "Iterable", "QuerySet", "set", "Set", "Iterator", "Collection", "tuple"):
                t = self.ann_type(inner.elts[0] if isinstance(inner, ast.Tuple) else inner, mod)
                return dict(t, coll=True) if t else None
            return None
        tid = self.ix.resolve_dotted(dotted(a), mod)
        if tid in self.ix.entities and self.ix.entities[tid]["kind"] == "class":
            return {"c": tid, "conf": "exact"}
        return None

    def type_from_name(self, name):
        base = name[:-1] if name.endswith("s") and len(name) > 3 else name
        cam = "".join(p.capitalize() for p in base.split("_"))
        ids = [i for i in self.ix.by_name.get(cam, []) if self.ix.entities[i].get("ar")]
        if len(ids) == 1:
            return {"c": ids[0], "conf": "name", "coll": base != name}
        return None

    def self_type(self):
        return {"c": self.owner, "conf": "exact", "cls": self.m["singleton"], "implicit": True} if self.is_class else None

    def infer(self, n):
        ix = self.ix
        if isinstance(n, ast.Name):
            if n.id in self.vars:
                return self.vars[n.id]
            if n.id in ("self", "cls") and self.is_class:
                return {"c": self.owner, "conf": "exact", "cls": n.id == "cls"}
            tid = ix.resolve_dotted(n.id, self.mod)
            if tid in ix.entities and ix.entities[tid]["kind"] == "class":
                return {"c": tid, "conf": "exact", "cls": True}
            return None
        if isinstance(n, ast.Attribute):
            if isinstance(n.value, ast.Name) and n.value.id == "self" and self.is_class:
                for c in [self.owner] + ix.ancestors(self.owner):
                    a = ix.attr_ann.get(c, {}).get(n.attr)
                    if a:
                        node, mod, how = a
                        if how == "ann":
                            return self.ann_type(node, mod)
                        if isinstance(node, ast.Call):
                            tid = ix.resolve_dotted(dotted(node.func), mod)
                            if tid in ix.entities and ix.entities[tid]["kind"] == "class":
                                return {"c": tid, "conf": "default"}
                        return None
            rt = self.infer(n.value)
            if rt and rt.get("cls") and n.attr == "objects" or rt and rt.get("cls") and n.attr in ix.entities.get(rt["c"], {}).get("_managers", []):
                return {"c": rt["c"], "conf": rt["conf"], "coll": True, "manager": True}
            if rt and not rt.get("cls") and not rt.get("coll"):
                a = self.assoc(rt["c"], n.attr)
                if a and a.get("class_name") in ix.entities:
                    return {"c": a["class_name"], "conf": rt["conf"], "coll": a["kind"] in ("has_many", "has_and_belongs_to_many")}
                pm = ix.find_method(rt["c"], n.attr)
                if pm and ix.methods[pm].get("property"):
                    return self.ret_type(pm)
            dn = dotted(n)
            if dn:
                tid = ix.resolve_dotted(dn, self.mod)
                if tid in ix.entities and ix.entities[tid]["kind"] == "class":
                    return {"c": tid, "conf": "exact", "cls": True}
            return None
        if isinstance(n, ast.Call):
            f = n.func
            fn = dotted(f)
            tid = ix.resolve_dotted(fn, self.mod) if fn else None
            if tid in ix.entities and ix.entities[tid]["kind"] == "class":
                return {"c": tid, "conf": "exact"}
            if fn and fn.split(".")[-1] == "get_object_or_404" and n.args:
                t = self.infer(n.args[0])
                return {"c": t["c"], "conf": t["conf"]} if t else None
            if tid in ix.methods:
                return self.ret_type(tid)
            if isinstance(f, ast.Attribute):
                rt = self.infer(f.value)
                if rt and ix.entities.get(rt["c"], {}).get("ar") and (rt.get("coll") or rt.get("cls")):
                    if f.attr in QS_CHAIN:
                        return {"c": rt["c"], "conf": rt["conf"], "coll": True}
                    if f.attr in QS_ONE or f.attr in ("create",):
                        return {"c": rt["c"], "conf": rt["conf"]}
                if rt:
                    mid = ix.find_method(rt["c"], f.attr)
                    if mid:
                        return self.ret_type(mid)
            return None
        if isinstance(n, ast.Subscript):
            t = self.infer(n.value)
            return {"c": t["c"], "conf": t["conf"]} if t and t.get("coll") else None
        if isinstance(n, ast.Await):
            return self.infer(n.value)
        return None

    def ret_type(self, mid):
        a = self.ix.ret_ann.get(mid)
        return self.ann_type(a[0], a[1]) if a else None

    def assoc(self, cls, name):
        for c in [cls] + self.ix.ancestors(cls):
            for a in self.ix.entities[c]["rails"]["associations"]:
                if a["name"] == name:
                    return a
        return None

    def column(self, cls, name):
        t = self.ix.entities.get(cls, {}).get("table")
        return t and name in self.ix.tables.get(t, [])

    # ------------------------------------------------------------ ops
    def add(self, **h):
        h["i"] = len(self.ops)
        if self.guards:
            h["guard"] = [list(g) for g in self.guards]
        if self.regions:
            h["ctx"] = [f"{r[0]}:{r[1]}" for r in self.regions]
        h.setdefault("loc", None)
        self.ops.append(h)
        return h["i"]

    def compile(self):
        node = self.node
        a = node.args
        all_params = a.posonlyargs + a.args + ([a.vararg] if a.vararg else []) + a.kwonlyargs + ([a.kwarg] if a.kwarg else [])
        names = {p["name"] for p in self.m["params"]}
        for i, p in enumerate([p for p in all_params if p.arg in names]):
            t = self.ann_type(p.annotation) or self.type_from_name(p.arg)
            if t:
                self.vars[p.arg] = t
            extra = {}
            if p.arg == "request" and self.ix.entities[self.owner]["lane"] == "http":
                extra = {"source": "http"}
            op = self.add(k="INPUT", label=p.arg, loc=loc(p), defs=[p.arg], param=i, type=t and t["c"], type_conf=t and t["conf"], **extra)
            self.var_def[p.arg] = op
        self.walk_stmts(node.body)
        if not self.m["returns"]["kinds"]:
            self.m["returns"]["kinds"] = ["nil"]
        self.m["sig"] = hashlib.sha1("|".join(self.op_sig(o) for o in self.ops).encode()).hexdigest()[:12]
        self.m["effects"] = self.summarize()
        if self.m["id"] in getattr(self.ix, "tasks", set()):
            self.m["task"] = True

    def op_sig(self, o):
        g = ",".join(f"{self.ops[x[0]]['label']}:{x[1]}" for x in o.get("guard", []))
        return "~".join(str(x) for x in [o["k"], o["label"], o.get("target"), o.get("field"), g, ",".join(o.get("ctx", [])),
                                         ",".join(o.get("args", [])), ",".join(o.get("attrs", []) or []), o.get("persist")])

    def summarize(self):
        eff = {}
        def put(k, i):
            eff.setdefault(k, []).append(i)
        for o in self.ops:
            k = o["k"]
            if k == "WRITE" and o.get("state") != "ivar":
                put("writes", o["i"])
            elif k == "READ":
                put("reads", o["i"])
            elif k == "SPAWN":
                put("spawns", o["i"])
            elif k == "EMIT":
                put("emits", o["i"])
            elif k == "THROW":
                put("throws", o["i"])
            elif k == "CALL":
                if o.get("external"):
                    put("external", o["i"])
                if o.get("target"):
                    put("calls", o["i"])
                if o.get("unknown"):
                    put("unknown", o["i"])
            elif k == "DECIDE":
                put("decides", o["i"])
            elif k == "REGION":
                put("regions", o["i"])
        return eff

    # ------------------------------------------------------------ walking
    def walk_stmts(self, stmts):
        for s in stmts:
            self.walk(s)

    def has_call(self, n):
        return any(isinstance(x, (ast.Call, ast.Await)) for x in ast.walk(n))

    def push_guard(self, d, br):
        self.guards.append([d, br])

    def walk(self, n):
        if n is None:
            return None
        A = ast
        if isinstance(n, A.Expr):
            return self.walk(n.value)
        if isinstance(n, (A.FunctionDef, A.AsyncFunctionDef, A.ClassDef, A.Lambda)):
            return None
        if isinstance(n, A.If):
            return self.walk_if(n)
        if isinstance(n, (A.For, A.AsyncFor)):
            self.walk(n.iter)
            names = [x.id for x in ast.walk(n.target) if isinstance(x, A.Name)]
            rt = self.infer(n.iter)
            if rt and rt.get("coll") and len(names) == 1:
                self.vars[names[0]] = {"c": rt["c"], "conf": rt["conf"]}
            d = self.add(k="DECIDE", label=f"for each {', '.join(names)} in {text(n.iter, 40)}", loc=loc(n), loop=True,
                         uses=self.uses_of(n.iter), cond="for", defs=names)
            for nm in names:
                self.var_def[nm] = d
            self.push_guard(d, "loop")
            self.walk_stmts(n.body)
            self.guards.pop()
            self.walk_stmts(n.orelse)
            return d
        if isinstance(n, A.While):
            self.walk(n.test)
            d = self.add(k="DECIDE", label=f"while {text(n.test, 60)}", loc=loc(n), uses=self.uses_of(n.test), loop=True, cond=text(n.test))
            self.push_guard(d, "loop")
            self.walk_stmts(n.body)
            self.guards.pop()
            return d
        if isinstance(n, (A.Try,) + ((A.TryStar,) if hasattr(A, "TryStar") else ())):
            excs = []
            for h in n.handlers:
                excs += self.exc_names(h.type)
            op = None
            if n.handlers:
                op = self.add(k="REGION", label="rescue boundary", region="rescue", loc=loc(n), rescues=excs or ["Exception"])
                self.regions.append(("rescue", op))
            self.walk_stmts(n.body)
            if n.handlers:
                self.regions.pop()
            for h in n.handlers:
                names = self.exc_names(h.type)
                self.push_guard(op, f"rescue {', '.join(names[:3]) or 'Exception'}")
                self.walk_stmts(h.body)
                self.guards.pop()
            self.walk_stmts(n.orelse)
            self.walk_stmts(n.finalbody)
            return op
        if isinstance(n, (A.With, A.AsyncWith)):
            opened = 0
            for it in n.items:
                ce = it.context_expr
                fn = dotted(ce.func) if isinstance(ce, A.Call) else dotted(ce)
                last = (fn or "").split(".")[-1]
                if last in ("atomic", "begin", "begin_nested", "transaction"):
                    op = self.add(k="REGION", label="transaction", region="transaction", loc=loc(n))
                    self.regions.append(("transaction", op))
                    opened += 1
                elif re.search(r"lock", last or "", re.I):
                    op = self.add(k="REGION", label=last, region="lock", loc=loc(n))
                    self.regions.append(("lock", op))
                    opened += 1
                else:
                    op = self.walk(ce)
                    if it.optional_vars is not None and isinstance(it.optional_vars, A.Name):
                        t = self.infer(ce)
                        if t:
                            self.vars[it.optional_vars.id] = t
                        if op is not None:
                            self.ops[op].setdefault("defs", []).append(it.optional_vars.id)
                            self.var_def[it.optional_vars.id] = op
            self.walk_stmts(n.body)
            for _ in range(opened):
                self.regions.pop()
            return None
        if isinstance(n, A.Return):
            before = len(self.ops)
            op = self.walk(n.value) if n.value is not None else None
            return self.add_return(n.value, n, op if op is not None and op >= before else None)
        if isinstance(n, A.Raise):
            if n.exc is not None:
                for a in (n.exc.args if isinstance(n.exc, A.Call) else []):
                    self.walk(a)
            exc = self.exc_names(n.exc.func if isinstance(n.exc, A.Call) else n.exc)
            return self.add(k="THROW", label=exc[0] if exc else "re-raise", exc=exc[0] if exc else "re-raise", loc=loc(n),
                            uses=self.uses_of(n.exc), expr=text(n))
        if isinstance(n, (A.Assign, A.AnnAssign, A.AugAssign)):
            return self.walk_assign(n)
        if isinstance(n, A.Match):
            self.walk(n.subject)
            d = self.add(k="DECIDE", label=f"case {text(n.subject, 60)}", loc=loc(n), uses=self.uses_of(n.subject), cond=text(n.subject))
            for c in n.cases:
                self.push_guard(d, f"when {text(c.pattern, 40)}")
                self.walk_stmts(c.body)
                self.guards.pop()
            return d
        if isinstance(n, A.Call):
            return self.walk_call(n)
        if isinstance(n, A.Await):
            op = self.walk(n.value)
            if op is not None:
                self.ops[op]["await"] = True
            return op
        if isinstance(n, A.BoolOp):
            r = self.walk(n.values[0])
            for i, v in enumerate(n.values[1:], 1):
                if self.has_call(v):
                    d = self.add(k="DECIDE", label=f"{'if' if isinstance(n.op, A.And) else 'unless'} {text(n.values[i - 1], 60)}",
                                 loc=loc(n.values[i - 1]), uses=self.uses_of(n.values[i - 1]), short=True, cond=text(n.values[i - 1]))
                    self.push_guard(d, "then")
                    r = self.walk(v)
                    self.guards.pop()
            return r
        if isinstance(n, A.IfExp):
            self.walk(n.test)
            if not (self.has_call(n.body) or self.has_call(n.orelse)):
                return None
            d = self.add(k="DECIDE", label=f"if {text(n.test, 60)}", loc=loc(n.test), uses=self.uses_of(n.test), cond=text(n.test))
            self.push_guard(d, "then"); self.walk(n.body); self.guards.pop()
            self.push_guard(d, "else"); self.walk(n.orelse); self.guards.pop()
            return d
        if isinstance(n, (A.ListComp, A.SetComp, A.GeneratorExp, A.DictComp)):
            d = None
            for g in n.generators:
                self.walk(g.iter)
                names = [x.id for x in ast.walk(g.target) if isinstance(x, A.Name)]
                rt = self.infer(g.iter)
                if rt and rt.get("coll") and len(names) == 1:
                    self.vars[names[0]] = {"c": rt["c"], "conf": rt["conf"]}
            body = [n.key, n.value] if isinstance(n, A.DictComp) else [n.elt]
            body += [c for g in n.generators for c in g.ifs]
            if any(self.has_call(b) or self.reads_model(b) for b in body):
                g = n.generators[0]
                names = [x.id for x in ast.walk(g.target) if isinstance(x, A.Name)]
                d = self.add(k="DECIDE", label=f"for each {', '.join(names)} in {text(g.iter, 40)}", loc=loc(n), loop=True,
                             uses=self.uses_of(g.iter), cond="for", defs=names)
                self.push_guard(d, "loop")
                for b in body:
                    self.walk(b)
                self.guards.pop()
            return d
        if isinstance(n, A.Attribute):
            return self.walk_attr(n)
        if isinstance(n, A.Subscript):
            self.walk(n.value)
            self.walk(n.slice)
            v = n.value
            if isinstance(v, A.Name) and isinstance(n.slice, A.Constant) and isinstance(n.slice.value, str):
                self.m["field_uses"].append({"var": v.id, "field": n.slice.value, "def_op": self.var_def.get(v.id), "loc": loc(n)})
            return None
        for c in ast.iter_child_nodes(n):
            if isinstance(c, (A.expr, A.stmt)):
                self.walk(c)
        return None

    def reads_model(self, n):
        for x in ast.walk(n):
            if isinstance(x, ast.Attribute):
                t = self.infer(x.value)
                if t and not t.get("cls") and self.ix.entities.get(t["c"], {}).get("ar"):
                    return True
        return False

    def exc_names(self, t):
        if t is None:
            return []
        if isinstance(t, ast.Tuple):
            return [x for e in t.elts for x in self.exc_names(e)]
        d = dotted(t)
        return [d] if d else [text(t, 40)]

    def walk_if(self, n):
        self.walk(n.test)
        neg = isinstance(n.test, ast.UnaryOp) and isinstance(n.test.op, ast.Not)
        d = self.add(k="DECIDE", label=f"if {text(n.test, 70)}", loc=loc(n.test), uses=self.uses_of(n.test), cond=text(n.test), negated=False)
        self.push_guard(d, "then")
        self.walk_stmts(n.body)
        self.guards.pop()
        if n.orelse:
            self.push_guard(d, "else")
            self.walk_stmts(n.orelse)
            self.guards.pop()
        return d

    def walk_assign(self, n):
        A = ast
        value = n.value
        targets = n.targets if isinstance(n, A.Assign) else [n.target]
        if value is None:
            if isinstance(n, A.AnnAssign) and isinstance(n.target, A.Name):
                t = self.ann_type(n.annotation)
                if t:
                    self.vars[n.target.id] = t
            return None
        before = len(self.ops)
        self.walk(value)
        last = None
        for o in reversed(self.ops[before:]):
            if (o["k"] in ("CALL", "READ", "WRITE", "SPAWN") or o.get("constructs")) and o.get("loc") == loc(value):
                last = o
                break
        op = None
        for t in targets:
            if isinstance(t, A.Name):
                ty = (self.ann_type(n.annotation) if isinstance(n, A.AnnAssign) else None) or self.infer(value)
                if ty:
                    self.vars[t.id] = ty
                elif t.id in self.vars and not isinstance(n, A.AugAssign):
                    del self.vars[t.id]
                if last:
                    last.setdefault("defs", []).append(t.id)
                    op = last["i"]
                else:
                    op = self.add(k="TRANSFORM", label=f"{t.id} {'+' if isinstance(n, A.AugAssign) else ''}= {text(value, 50)}", loc=loc(n),
                                  defs=[t.id], uses=self.uses_of(value), expr=text(n))
                    if isinstance(value, A.Dict):
                        self.ops[op]["hash_fields"] = [k.value for k in value.keys if isinstance(k, A.Constant) and isinstance(k.value, str)]
                self.var_def[t.id] = op
            elif isinstance(t, (A.Tuple, A.List)):
                names = [x.id for x in t.elts if isinstance(x, A.Name)]
                ty = self.infer(value)
                if isinstance(value, A.Call) and isinstance(value.func, A.Attribute) and value.func.attr in ("get_or_create", "update_or_create"):
                    rt = self.infer(value.func.value)
                    if rt and names:
                        self.vars[names[0]] = {"c": rt["c"], "conf": rt["conf"]}
                if last:
                    last.setdefault("defs", []).extend(names)
                    op = last["i"]
                else:
                    op = self.add(k="TRANSFORM", label=f"{', '.join(names)} = …", loc=loc(n), defs=names, uses=self.uses_of(value), expr=text(n))
                for nm in names:
                    self.var_def[nm] = op
            elif isinstance(t, A.Attribute):
                rt = self.infer(t.value)
                if isinstance(t.value, A.Name) and t.value.id == "self" and self.is_class and not (rt and self.ix.entities.get(rt["c"], {}).get("ar")):
                    op = self.add(k="WRITE", label=f"self.{t.attr} =", state="ivar", field=f"self.{t.attr}", loc=loc(n),
                                  uses=self.uses_of(value), expr=text(n))
                elif rt and not rt.get("cls") and self.ix.entities.get(rt["c"], {}).get("ar"):
                    e = self.ix.entities[rt["c"]]
                    col = t.attr if self.column(rt["c"], t.attr) else (t.attr + "_id" if self.column(rt["c"], t.attr + "_id") else t.attr)
                    op = self.add(k="WRITE", label=f"{e['name']}#{t.attr}=", model=rt["c"], table=e["table"], attrs=[col],
                                  kv={col: text(value, 80)}, dirty=True, conf=rt["conf"], loc=loc(n), uses=self.uses_of(value) + self.uses_of(t.value),
                                  expr=text(n), recv=text(t.value, 50))
                else:
                    self.walk(t.value)
            else:
                self.walk(t)
        return op

    def walk_attr(self, n):
        v = n.value
        # request.POST / request.GET ... are HTTP inputs
        if isinstance(v, ast.Name) and v.id == "request" and n.attr in HTTP_INPUT_ATTRS:
            lbl = f"request.{n.attr}"
            if lbl not in self.seen_inputs:
                self.seen_inputs.add(lbl)
                return self.add(k="INPUT", label=lbl, source="http", loc=loc(n), expr=text(n))
            return None
        self.walk(v)
        rt = self.infer(v)
        if rt and not rt.get("cls") and not rt.get("coll") and rt["c"] in self.ix.entities:
            e = self.ix.entities[rt["c"]]
            if e.get("ar"):
                a = self.assoc(rt["c"], n.attr)
                if a:
                    return self.add(k="READ", label=f"{e['name']}#{n.attr}", model=a.get("class_name"), assoc=n.attr, assoc_kind=a["kind"],
                                    assoc_owner=rt["c"], table=self.ix.entities.get(a.get("class_name"), {}).get("table"), conf=rt["conf"],
                                    lazy=True, loc=loc(n), uses=self.uses_of(v), expr=text(n), recv=text(v, 50))
                if self.column(rt["c"], n.attr):
                    return self.add(k="READ", label=f"{e['name']}#{n.attr}", model=rt["c"], attr=n.attr, table=e["table"], conf=rt["conf"],
                                    attr_read=True, loc=loc(n), uses=self.uses_of(v), expr=text(n), recv=text(v, 50))
            pm = self.ix.find_method(rt["c"], n.attr)
            if pm and self.ix.methods[pm].get("property"):
                return self.add(k="CALL", label=f"{text(v, 30)}.{n.attr}", target=pm, conf=rt["conf"], loc=loc(n), uses=self.uses_of(v),
                                expr=text(n), recv=text(v, 50), rfields=self.ix.methods[pm]["returns"]["fields"])
        if isinstance(v, ast.Name) and v.id in self.var_def and not rt:
            self.m["field_uses"].append({"var": v.id, "field": n.attr, "def_op": self.var_def.get(v.id), "loc": loc(n)})
        return None

    def uses_of(self, n):
        if n is None:
            return []
        out = []
        for x in ast.walk(n):
            if isinstance(x, ast.Name) and x.id in self.var_def and x.id not in out:
                out.append(x.id)
            elif isinstance(x, ast.Attribute) and isinstance(x.value, ast.Name) and x.value.id == "self":
                k = f"self.{x.attr}"
                if k not in out:
                    out.append(k)
        return out

    def add_return(self, val, n, from_op=None):
        A = ast
        fields, kind = [], "value"
        if val is None or (isinstance(val, A.Constant) and val.value is None):
            kind = "nil"
        elif isinstance(val, A.Constant) and isinstance(val.value, bool):
            kind = "bool"
        elif isinstance(val, A.Dict):
            kind = "hash"
            fields = [k.value for k in val.keys if isinstance(k, A.Constant) and isinstance(k.value, str)]
        elif isinstance(val, A.Name) and val.id == "self":
            kind = "self"
        elif isinstance(val, A.Name) and val.id in self.var_def:
            fields = self.ops[self.var_def[val.id]].get("hash_fields", [])
        http = False
        if isinstance(val, A.Call):
            fn = (dotted(val.func) or "").split(".")[-1]
            if fn in HTTP_RESPONSES:
                http = True
                kind = "http"
                if val.args and isinstance(val.args[0], A.Dict):
                    fields = [k.value for k in val.args[0].keys if isinstance(k, A.Constant) and isinstance(k.value, str)]
            elif fn in ("dict",):
                kind = "hash"
                fields = [k.arg for k in val.keywords if k.arg]
        for f in fields:
            if f not in self.m["returns"]["fields"]:
                self.m["returns"]["fields"].append(f)
        if kind not in self.m["returns"]["kinds"]:
            self.m["returns"]["kinds"].append(kind)
        extra = {"http": True} if http else {}
        if from_op is not None and not http and self.ops[from_op]["k"] in ("CALL", "READ", "WRITE", "SPAWN") and self.ops[from_op].get("loc") == loc(val):
            return self.add(k="RETURN", label=self.ops[from_op]["label"], loc=loc(n), uses=[], rkind="value",
                            fields=self.ops[from_op].get("rfields", []), **{"from": from_op})
        return self.add(k="RETURN", label=text(val, 60) if val is not None else "None", loc=loc(n), uses=self.uses_of(val), fields=fields,
                        explicit=True, rkind=kind, **extra)

    # ------------------------------------------------------------ calls
    def walk_call(self, n):
        f = n.func
        if isinstance(f, ast.Attribute):
            v = f.value
            if not (isinstance(v, ast.Name) and (self.ix.resolve_dotted(v.id, self.mod) or v.id in self.ix.imports.get(self.mod, {}))):
                if not (isinstance(v, ast.Call) and isinstance(v.func, ast.Name) and v.func.id == "super"):
                    self.walk(v) if not isinstance(v, ast.Attribute) or self.infer(v) is None or True else None
        for a in n.args:
            self.walk(a)
        for k in n.keywords:
            self.walk(k.value)
        return self.classify_call(n)

    def classify_call(self, n):
        ix = self.ix
        f = n.func
        args = list(n.args) + [k.value for k in n.keywords]
        uses = []
        for x in ([f.value] if isinstance(f, ast.Attribute) else []) + args:
            for u in self.uses_of(x):
                if u not in uses:
                    uses.append(u)
        base = {"loc": loc(n), "uses": uses, "expr": text(n, 160)}
        if isinstance(f, ast.Attribute):
            base["recv"] = text(f.value, 50)
        if args:
            base["args"] = [text(a, 80) for a in n.args] + [f"{k.arg}={text(k.value, 60)}" if k.arg else text(k.value, 60) for k in n.keywords]
        kw_keys = [k.arg for k in n.keywords if k.arg]
        kv = {k.arg: text(k.value, 80) for k in n.keywords if k.arg}

        if isinstance(f, ast.Name):
            name = f.id
            if name in self.vars:
                return self.add(**base, k="CALL", label=name, unknown=True, name=name)
            if name in HTTP_RESPONSES:
                return None  # value of a RETURN
            if name == "get_object_or_404" and n.args:
                t = self.infer(n.args[0])
                if t:
                    e = ix.entities[t["c"]]
                    return self.add(**base, k="READ", label=f"{e['name']}.get", model=t["c"], table=e.get("table"), query="get", conf=t["conf"])
            tid = ix.resolve_dotted(name, self.mod)
            if tid in ix.entities and ix.entities[tid]["kind"] == "class":
                e = ix.entities[tid]
                init = ix.find_method(tid, "__init__", False)
                if e.get("ar") or not init:
                    return self.add(**base, k="TRANSFORM", label=f"{e['name']}(…)", constructs=tid, model=tid if e.get("ar") else None,
                                    kv=kv or None)
                return self.add(**base, k="CALL", label=f"{e['name']}(…)", target=init, conf="exact", constructs=tid)
            if tid in ix.methods:
                return self.call_target(base, name, tid, "exact")
            ext = ix.ext_root(name, self.mod)
            if ext:
                return self.external(base, ext, name, n)
            if name in BUILTINS:
                return None
            return self.add(**base, k="CALL", label=name, unknown=True, name=name, framework=False)

        if not isinstance(f, ast.Attribute):
            return None
        name = f.attr
        recv = f.value
        # super().m()
        if isinstance(recv, ast.Call) and isinstance(recv.func, ast.Name) and recv.func.id == "super":
            tgt = None
            for a in ix.ancestors(self.owner):
                tgt = ix.methods.get(f"{a}#{name}") and f"{a}#{name}" or ix.methods.get(f"{a}.{name}") and f"{a}.{name}"
                if tgt:
                    break
            e = ix.entities.get(self.owner, {})
            if not tgt and e.get("ar") and name in DJANGO_PERSIST and DJANGO_PERSIST[name]:
                return self.persist_write(base, {"c": self.owner, "conf": "exact"}, name, n, kw_keys)
            return self.add(**base, k="CALL", label=f"super().{name}", super=True, target=tgt)
        # Celery: task.delay(...) / task.apply_async(...)
        if name in ("delay", "apply_async", "send_with_options", "enqueue"):
            tid = ix.resolve_dotted(dotted(recv), self.mod)
            return self.add(**base, k="SPAWN", label=f"{text(recv, 40)}.{name}", target=tid if tid in ix.methods else None,
                            conf="exact" if tid in ix.methods else None, payload=[text(a, 40) for a in args], payload_uses=uses,
                            exec="job", **{"async": name})
        if name == "on_commit":
            tgt = None
            if n.args and isinstance(n.args[0], (ast.Name, ast.Attribute)):
                tgt = ix.resolve_dotted(dotted(n.args[0]), self.mod)
            return self.add(**base, k="SPAWN", label="on_commit", target=tgt if tgt in ix.methods else None, exec="after_commit",
                            payload=[], payload_uses=uses, **{"async": "on_commit"})
        dn = dotted(recv)
        # signals: some_signal.send(...)
        if name in ("send", "send_robust") and dn and re.search(r"signal", dn, re.I):
            return self.add(**base, k="EMIT", label=f"{dn}.{name}", event=dn)
        # modules outside the repository
        if dn:
            ext = ix.ext_root(dn, self.mod)
            if ext:
                return self.external(base, ext, f"{dn}.{name}", n)
            if dn.split(".")[0] in ("logger", "log", "logging", "self.logger", "settings") or dn.startswith("self.stdout") or dn.startswith("self.stderr"):
                return None
        rt = self.infer(recv)
        if rt and rt.get("c") in ix.entities:
            return self.classify_typed(base, name, recv, n, rt, kw_keys, kv)
        if dn and dn.split(".")[0] in self.ix.imports.get(self.mod, {}):
            tid = ix.resolve_dotted(f"{dn}.{name}", self.mod)
            if tid in ix.methods:
                return self.call_target(base, name, tid, "exact")
            if tid in ix.entities:
                e = ix.entities[tid]
                init = ix.find_method(tid, "__init__", False)
                if init and not e.get("ar"):
                    return self.add(**base, k="CALL", label=f"{e['name']}(…)", target=init, conf="exact", constructs=tid)
                return self.add(**base, k="TRANSFORM", label=f"{e['name']}(…)", constructs=tid, model=tid if e.get("ar") else None)
        if name in BENIGN_METHODS:
            return None
        if name in ("save", "delete", "create", "update", "bulk_create", "get_or_create", "update_or_create"):
            return self.add(**base, k="WRITE", label=f"{text(recv, 30)}.{name}", model=None, persist=name, attrs=kw_keys, conf="untyped", unknown=True)
        return self.add(**base, k="CALL", label=f"{text(recv, 30)}.{name}", unknown=True, name=name, framework=False)

    def call_target(self, base, label, tid, conf):
        m = self.ix.methods[tid]
        extra = {}
        if tid in getattr(self.ix, "tasks", set()):
            pass
        return self.add(**base, k="CALL", label=label, target=tid, conf=conf, rfields=m["returns"]["fields"], **extra)

    def external(self, base, ext, label, n):
        root = ext.split(".")[0]
        sysname = EXTERNAL_MODULES.get(root)
        if root in BENIGN_MODULES or root in ("django", "typing") and not sysname:
            last = label.split(".")[-1]
            if root == "django":
                if last in ("send_mail", "send_mass_mail", "mail_admins", "EmailMessage", "EmailMultiAlternatives") or ".mail." in ext:
                    return self.add(**base, k="CALL", label=label, external="Email", mail=True, unknown=False)
                if last in ("render", "redirect", "reverse", "get_template", "render_to_string", "now", "timezone"):
                    return None
                if "signals" in ext and last in ("send", "send_robust"):
                    return self.add(**base, k="EMIT", label=label, event=label)
                if ext.startswith("django.core.cache") or label.startswith("cache."):
                    return self.add(**base, k="CALL", label=label, external="Cache", unknown=False)
                return self.add(**base, k="CALL", label=label, opaque=ext, name=last)
            return None
        if sysname:
            return self.add(**base, k="CALL", label=label, external=sysname, unknown=False)
        return self.add(**base, k="CALL", label=label, opaque=ext, name=label.split(".")[-1])

    def persist_write(self, base, rt, name, n, kw_keys):
        e = self.ix.entities[rt["c"]]
        attrs = []
        for k in n.keywords:
            if k.arg == "update_fields" and isinstance(k.value, (ast.List, ast.Tuple)):
                attrs = [x.value for x in k.value.elts if isinstance(x, ast.Constant)]
        sem = DJANGO_PERSIST[name]
        return self.add(**base, k="WRITE", label=f"{e['name']}#{name}", model=rt["c"], table=e.get("table"), persist=name,
                        sem={"lifecycle": sem["lifecycle"], "callbacks": True, "transaction": True, "validations": False},
                        attrs=attrs, conf=rt["conf"], lifecycle_events=self.lifecycle(sem["lifecycle"]))

    def lifecycle(self, stages):
        """Rails-named lifecycle events (the IR's vocabulary) that a Django operation triggers:
        pre_save/post_save signals map to before_save/after_save, pre_delete/post_delete to *_destroy."""
        ev = []
        if "save" in stages:
            ev += ["before_save", "after_save"]
        if "create" in stages:
            ev += ["before_create", "after_create"]
        if "destroy" in stages:
            ev += ["before_destroy", "after_destroy"]
        return list(dict.fromkeys(ev))

    def classify_typed(self, base, name, recv, n, rt, kw_keys, kv):
        ix = self.ix
        cls = rt["c"]
        e = ix.entities[cls]
        conf = rt["conf"]
        if not rt.get("coll"):
            mid = ix.find_method(cls, name, True if rt.get("cls") else None)
            if mid:
                return self.add(**base, k="CALL", label=f"{text(recv, 30)}.{name}", target=mid, conf=conf, rfields=ix.methods[mid]["returns"]["fields"])
            if e.get("ar") and not rt.get("cls"):
                if name in DJANGO_PERSIST and DJANGO_PERSIST[name]:
                    return self.persist_write(base, rt, name, n, kw_keys)
                if name == "refresh_from_db":
                    return self.add(**base, k="READ", label=f"{e['name']}#refresh_from_db", model=cls, table=e["table"], query="refresh", conf=conf)
        if e.get("ar") and (rt.get("coll") or rt.get("cls")):
            if name in QS_WRITE:
                sem = QS_WRITE[name]
                return self.add(**base, k="WRITE", label=f"{e['name']}.{name}", model=cls, table=e["table"], persist=name,
                                sem={"lifecycle": sem["lifecycle"], "callbacks": sem["callbacks"], "transaction": False,
                                     "validations": False, "bulk": sem.get("bulk", False)},
                                attrs=kw_keys, kv=kv, conf=conf, bulk=bool(sem.get("bulk")), lifecycle_events=self.lifecycle(sem["lifecycle"]))
            if name in QS_CHAIN or name in QS_ONE or name in QS_SCALAR:
                return self.add(**base, k="READ", label=f"{e['name']}.{name}", model=cls, table=e["table"], query=name, conf=conf,
                                lazy=name in QS_CHAIN, lock=name == "select_for_update" or None, attrs=kw_keys or None)
            # custom manager / queryset method defined somewhere in the repo
            return self.add(**base, k="READ", label=f"{e['name']}.{name}", model=cls, table=e["table"], query=name, conf=conf, custom=True)
        if name in BENIGN_METHODS:
            return None
        return self.add(**base, k="CALL", label=f"{text(recv, 30)}.{name}", unknown=True, name=name, recv_type=cls, conf=conf)


def signals_to_callbacks(ix):
    for sender, mod, ev, mid, line, path in getattr(ix, "signals", []):
        tid = ix.resolve_dotted(sender, mod)
        if tid in ix.entities:
            ix.entities[tid]["rails"]["callbacks"].append({"event": ev, "method": mid.split(".")[-1], "target": mid, "line": line,
                                                           "file": path, "on": None, "if": None, "unless": None, "signal": True})


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else "."
    rev = sys.argv[2] if len(sys.argv) > 2 else None
    t0 = time.time()
    ix = Index(Source(root, rev))
    # build() inlined so routes and signals are resolved between passes
    b = ix.build
    ix.build = lambda: None
    orig_resolve = ix.resolve_routes
    def resolve():
        collect_routes(ix)
        signals_to_callbacks(ix)
        orig_resolve()
    ix.resolve_routes = resolve
    b()
    h = ix.to_h()
    h["stats"] = {"files": len(h["files"]), "entities": len(h["entities"]), "methods": len(h["methods"]),
                  "ops": sum(len(m["ops"]) for m in h["methods"]), "ms": round((time.time() - t0) * 1000)}
    for m in h["methods"]:
        m.pop("_node", None)
        for o in m["ops"]:
            for k in [k for k, v in o.items() if v is None and k not in ("loc",)]:
                del o[k]
    sys.stdout.write(json.dumps(h, separators=(",", ":"), default=str))


if __name__ == "__main__":
    main()
