// Spatial Software Explorer — Go indexer.
//
// Compiles Go source (go/parser + go/types: a real parser and type checker)
// into the same language-independent behavioral IR as indexer/index.rb:
//
//	INPUT TRANSFORM DECIDE CALL READ WRITE EMIT SPAWN RETURN THROW REGION
//
// Call targets come from go/types (exact, including methods on embedded types
// and interface calls with a single implementation in the repository). Packages
// outside the module are not loaded: they become opaque or known external
// systems by import path. Dialects: database/sql with SQL text (verbs, tables,
// columns parsed from the string), CREATE TABLE in migrations, GORM, net/http
// routes (mux.HandleFunc("POST /x", h)), goroutines, channels (send = EMIT,
// linked to the functions that receive from a channel of the same type),
// returned errors (a failure exit = THROW), panics.
//
// Usage: spatial-go-indexer REPO_ROOT [REV] > index.json
// Ids follow the Ruby IR: package = internal::storage, type = internal::storage::Storage,
// method = internal::storage::Storage#UpdateFeed, function = internal::storage.NewStorage.
package main

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const irVersion = 3

type M = map[string]any

// ------------------------------------------------------------------ source access
var root, rev string

func listFiles() []string {
	var out []byte
	var err error
	if rev != "" {
		out, err = exec.Command("git", "-C", root, "ls-tree", "-r", "--name-only", rev).Output()
	} else {
		out, err = exec.Command("git", "-C", root, "ls-files", "--cached", "--others", "--exclude-standard").Output()
	}
	if err != nil {
		var fs []string
		filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() {
				r, _ := filepath.Rel(root, p)
				fs = append(fs, filepath.ToSlash(r))
			}
			return nil
		})
		return fs
	}
	return strings.Split(strings.TrimSpace(string(out)), "\n")
}

func readAll(paths []string) map[string][]byte {
	res := map[string][]byte{}
	if rev == "" {
		for _, p := range paths {
			if b, err := os.ReadFile(filepath.Join(root, p)); err == nil {
				res[p] = b
			}
		}
		return res
	}
	cmd := exec.Command("git", "-C", root, "cat-file", "--batch")
	var in bytes.Buffer
	for _, p := range paths {
		fmt.Fprintf(&in, "%s:%s\n", rev, p)
	}
	cmd.Stdin = &in
	out, err := cmd.Output()
	if err != nil {
		return res
	}
	r := bufio.NewReader(bytes.NewReader(out))
	for _, p := range paths {
		header, err := r.ReadString('\n')
		if err != nil {
			break
		}
		if strings.HasSuffix(strings.TrimSpace(header), "missing") {
			continue
		}
		f := strings.Fields(header)
		size, _ := strconv.Atoi(f[2])
		buf := make([]byte, size)
		io.ReadFull(r, buf)
		r.ReadByte()
		res[p] = buf
	}
	return res
}

// ------------------------------------------------------------------ index
type pkg struct {
	dir, name, importPath, id string
	files                     []*ast.File
	paths                     []string
	types                     *types.Package
	info                      *types.Info
	checking                  bool
}

var (
	fset       = token.NewFileSet()
	modPath    string
	pkgs       = map[string]*pkg{} // import path -> pkg
	entities   = map[string]M{}
	entOrder   []string
	methods    = map[string]M{}
	methOrder  []string
	tables     = map[string][]string{}
	filesOut   = map[string]M{}
	funcID     = map[*types.Func]string{}
	typeID     = map[*types.TypeName]string{}
	funcDecl   = map[string]*ast.FuncDecl{}
	funcPkg    = map[string]*pkg{}
	texts      = map[string][]byte{}
	routes     = map[string]M{}
	chanRecv   = map[string][]string{} // channel element type -> methods that receive from it
	tests      []string
	fakePkgs   = map[string]*types.Package{}
	implCache  = map[string][]string{}
	namedTypes []*types.TypeName
)

func id2(s string) string { return strings.ReplaceAll(strings.ReplaceAll(s, "/", "::"), ".", "_") }

func addEntity(id, kind, file string, line, end int) M {
	e, ok := entities[id]
	if !ok {
		parts := strings.Split(id, "::")
		e = M{"id": id, "name": parts[len(parts)-1], "kind": kind, "files": []string{}, "locs": [][]any{}, "superclass": nil,
			"includes": []string{}, "members": []string{}, "rails": M{"associations": []M{}, "callbacks": []M{}, "validations": []M{}, "scopes": []M{}},
			"consts": []string{}, "lang": "go", "include_ids": []string{}, "superclass_id": nil, "ar": false, "table": nil}
		entities[id] = e
		entOrder = append(entOrder, id)
	}
	fs := e["files"].([]string)
	has := false
	for _, f := range fs {
		if f == file {
			has = true
		}
	}
	if !has {
		e["files"] = append(fs, file)
	}
	e["locs"] = append(e["locs"].([][]any), []any{file, line, end})
	return e
}

func loc(n ast.Node) []int {
	s, e := fset.Position(n.Pos()), fset.Position(n.End())
	return []int{s.Line, s.Column, e.Line, e.Column}
}

func src(n ast.Node, max int) string {
	s, e := fset.Position(n.Pos()), fset.Position(n.End())
	b := texts[relFile(s.Filename)]
	if b == nil || s.Offset >= len(b) || e.Offset > len(b) {
		return "…"
	}
	t := strings.Join(strings.Fields(string(b[s.Offset:e.Offset])), " ")
	if len([]rune(t)) > max {
		r := []rune(t)
		return string(r[:max-1]) + "…"
	}
	return t
}

func relFile(f string) string { return strings.TrimPrefix(f, "/") }

// ------------------------------------------------------------------ importer
type srcImporter struct{}

var stdImporter = importer.ForCompiler(fset, "source", nil)

func (srcImporter) Import(p string) (*types.Package, error) { return importFrom(p) }

func importFrom(p string) (*types.Package, error) {
	if k, ok := pkgs[p]; ok {
		if k.types == nil && !k.checking {
			check(k)
		}
		if k.types != nil {
			return k.types, nil
		}
	}
	if fp, ok := fakePkgs[p]; ok {
		return fp, nil
	}
	// the standard library is type-checked from GOROOT source (real types for
	// net/http, database/sql...); third-party modules stay opaque
	if first := strings.SplitN(p, "/", 2)[0]; !strings.Contains(first, ".") && os.Getenv("SPATIAL_GO_NO_STDLIB") == "" {
		if tp, err := stdImporter.Import(p); err == nil {
			return tp, nil
		}
	}
	name := path.Base(p)
	if strings.HasPrefix(name, "v") && len(name) <= 3 { // module major version suffix
		name = path.Base(path.Dir(p))
	}
	name = strings.ReplaceAll(strings.TrimPrefix(name, "go-"), "-", "")
	fp := types.NewPackage(p, name)
	fp.MarkComplete()
	fakePkgs[p] = fp
	return fp, nil
}

func check(k *pkg) {
	k.checking = true
	conf := types.Config{Importer: srcImporter{}, Error: func(error) {}, FakeImportC: true}
	info := &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}
	tp, _ := conf.Check(k.importPath, fset, k.files, info)
	k.types, k.info = tp, info
	k.checking = false
}

// ------------------------------------------------------------------ main
func main() {
	t0 := time.Now()
	if len(os.Args) > 1 {
		root = os.Args[1]
	} else {
		root = "."
	}
	root, _ = filepath.Abs(root)
	if len(os.Args) > 2 {
		rev = os.Args[2]
	}
	all := listFiles()
	skip := regexp.MustCompile(`(^|/)(vendor|testdata|node_modules|third_party|examples?)/`)
	var code []string
	var gomod string
	for _, p := range all {
		if p == "go.mod" {
			gomod = p
		}
		if !strings.HasSuffix(p, ".go") || skip.MatchString(p) {
			continue
		}
		if strings.HasSuffix(p, "_test.go") {
			tests = append(tests, p)
			continue
		}
		code = append(code, p)
	}
	rd := readAll(append(code, gomod))
	if b, ok := rd["go.mod"]; ok {
		if m := regexp.MustCompile(`(?m)^module\s+(\S+)`).FindSubmatch(b); m != nil {
			modPath = string(m[1])
		}
	}
	// parse and group into packages by directory
	for _, p := range code {
		b := rd[p]
		if b == nil || len(b) > 800_000 {
			continue
		}
		f, err := parser.ParseFile(fset, "/"+p, b, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil && f == nil {
			continue
		}
		if f.Name.Name == "documentation" || hasBuildIgnore(f) {
			continue
		}
		texts[p] = b
		h := sha1.Sum(b)
		filesOut[p] = M{"lines": bytes.Count(b, []byte("\n")) + 1, "digest": hex.EncodeToString(h[:])[:12]}
		dir := path.Dir(p)
		ip := modPath
		if dir != "." {
			ip = modPath + "/" + dir
		}
		if modPath == "" {
			ip = dir
		}
		k := pkgs[ip]
		if k == nil {
			pid := id2(dir)
			if dir == "." {
				pid = "(root)"
			}
			k = &pkg{dir: dir, name: f.Name.Name, importPath: ip, id: pid}
			pkgs[ip] = k
		}
		if f.Name.Name != k.name && strings.HasSuffix(f.Name.Name, "_test") {
			continue
		}
		k.files = append(k.files, f)
		k.paths = append(k.paths, p)
	}
	ips := make([]string, 0, len(pkgs))
	for ip := range pkgs {
		ips = append(ips, ip)
	}
	sort.Strings(ips)
	for _, ip := range ips {
		if pkgs[ip].types == nil {
			check(pkgs[ip])
		}
	}
	// skeleton: packages, named types, functions, methods
	for _, ip := range ips {
		skeleton(pkgs[ip])
	}
	collectSchema()
	finalizeEntities()
	for _, ip := range ips {
		collectRoutes(pkgs[ip])
	}
	for _, mid := range methOrder {
		compile(mid)
	}
	// channels: link sends to receivers of the same element type
	for _, mid := range methOrder {
		for _, o := range methods[mid]["ops"].([]M) {
			if ch, ok := o["channel"].(string); ok {
				if subs := chanRecv[ch]; len(subs) > 0 {
					o["subscribers"] = subs
				}
			}
		}
	}
	for mid, r := range routes {
		if m, ok := methods[mid]; ok {
			m["route"] = r
		}
	}
	ents := make([]M, 0, len(entOrder))
	for _, id := range entOrder {
		ents = append(ents, entities[id])
	}
	meths := make([]M, 0, len(methOrder))
	nops := 0
	for _, id := range methOrder {
		meths = append(meths, methods[id])
		nops += len(methods[id]["ops"].([]M))
	}
	if tests == nil {
		tests = []string{}
	}
	out := M{"ir_version": irVersion, "lang": "go", "root": root, "rev": nilIfEmpty(rev), "entities": ents, "methods": meths,
		"tables": tables, "files": filesOut, "tests": tests,
		"stats": M{"files": len(filesOut), "entities": len(ents), "methods": len(meths), "ops": nops, "ms": time.Since(t0).Milliseconds()}}
	w := bufio.NewWriterSize(os.Stdout, 1<<20)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.Encode(out)
	w.Flush()
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func hasBuildIgnore(f *ast.File) bool {
	for _, cg := range f.Comments {
		if cg.Pos() > f.Package {
			break
		}
		for _, c := range cg.List {
			if strings.HasPrefix(c.Text, "//go:build ignore") {
				return true
			}
		}
	}
	return false
}

// ------------------------------------------------------------------ skeleton
func skeleton(k *pkg) {
	for i, f := range k.files {
		file := k.paths[i]
		for _, d := range f.Decls {
			switch d := d.(type) {
			case *ast.GenDecl:
				if d.Tok != token.TYPE {
					continue
				}
				for _, s := range d.Specs {
					ts := s.(*ast.TypeSpec)
					obj, _ := k.info.Defs[ts.Name].(*types.TypeName)
					eid := k.id + "::" + ts.Name.Name
					kind := "class"
					if _, ok := ts.Type.(*ast.InterfaceType); ok {
						kind = "interface"
					}
					e := addEntity(eid, kind, file, fset.Position(ts.Pos()).Line, fset.Position(ts.End()).Line)
					e["_pkg"] = k.importPath
					if st, ok := ts.Type.(*ast.StructType); ok {
						fields := []string{}
						for _, fl := range st.Fields.List {
							if len(fl.Names) == 0 { // embedded
								e["includes"] = append(e["includes"].([]string), exprStr(fl.Type))
							}
							for _, n := range fl.Names {
								fields = append(fields, n.Name)
								if fl.Tag != nil {
									if m := regexp.MustCompile(`(?:db|gorm:"column):"?([a-z_0-9]+)`).FindStringSubmatch(fl.Tag.Value); m != nil {
										e["_dbcols"] = append(asStrings(e["_dbcols"]), m[1])
									}
								}
							}
						}
						e["attrs"] = fields
					}
					if obj != nil {
						typeID[obj] = eid
						namedTypes = append(namedTypes, obj)
					}
				}
			case *ast.FuncDecl:
				if d.Body == nil {
					continue
				}
				obj, _ := k.info.Defs[d.Name].(*types.Func)
				owner := k.id
				single := true
				if d.Recv != nil && len(d.Recv.List) > 0 {
					rt := d.Recv.List[0].Type
					if st, ok := rt.(*ast.StarExpr); ok {
						rt = st.X
					}
					if ix, ok := rt.(*ast.IndexExpr); ok {
						rt = ix.X
					}
					if ix, ok := rt.(*ast.IndexListExpr); ok {
						rt = ix.X
					}
					if id, ok := rt.(*ast.Ident); ok {
						owner = k.id + "::" + id.Name
						single = false
						if _, ok := entities[owner]; !ok {
							addEntity(owner, "class", file, fset.Position(d.Pos()).Line, fset.Position(d.Pos()).Line)
						}
					}
				} else {
					addEntity(k.id, "module", file, 1, 1)["_pkg"] = k.importPath
				}
				sep := "."
				if !single {
					sep = "#"
				}
				mid := owner + sep + d.Name.Name
				if _, dup := methods[mid]; dup { // init() and friends
					mid = fmt.Sprintf("%s%s%s_%d", owner, sep, d.Name.Name, fset.Position(d.Pos()).Line)
				}
				params := []M{}
				for _, fl := range d.Type.Params.List {
					kind := "req"
					if _, ok := fl.Type.(*ast.Ellipsis); ok {
						kind = "rest"
					}
					if len(fl.Names) == 0 {
						params = append(params, M{"name": "_", "kind": kind})
					}
					for _, n := range fl.Names {
						params = append(params, M{"name": n.Name, "kind": kind})
					}
				}
				vis := "private"
				if ast.IsExported(d.Name.Name) {
					vis = "public"
				}
				l := loc(d)
				methods[mid] = M{"id": mid, "owner": owner, "name": d.Name.Name, "singleton": single, "visibility": vis, "file": file, "loc": l,
					"params": params, "ops": []M{}, "returns": M{"fields": []string{}, "kinds": []string{}}, "field_uses": []M{}, "sig": nil,
					"lines": l[2] - l[0] + 1}
				methOrder = append(methOrder, mid)
				e := entities[owner]
				e["members"] = append(e["members"].([]string), mid)
				funcDecl[mid] = d
				funcPkg[mid] = k
				if obj != nil {
					funcID[obj] = mid
				}
			}
		}
	}
}

func asStrings(v any) []string {
	if v == nil {
		return []string{}
	}
	return v.([]string)
}

func exprStr(e ast.Expr) string {
	switch e := e.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		return exprStr(e.X) + "." + e.Sel.Name
	case *ast.StarExpr:
		return exprStr(e.X)
	case *ast.IndexExpr:
		return exprStr(e.X)
	}
	return "?"
}

// ------------------------------------------------------------------ SQL
var (
	reCreate = regexp.MustCompile(`(?is)create\s+table\s+(?:if\s+not\s+exists\s+)?"?([a-z_][a-z_0-9.]*)"?\s*\((.*?)\)\s*;?\s*$`)
	reCreate2 = regexp.MustCompile(`(?is)create\s+table\s+(?:if\s+not\s+exists\s+)?"?([a-z_][a-z_0-9.]*)"?\s*\(`)
	reAlter  = regexp.MustCompile(`(?is)alter\s+table\s+"?([a-z_][a-z_0-9.]*)"?\s+add\s+column\s+(?:if\s+not\s+exists\s+)?"?([a-z_][a-z_0-9]*)`)
	reVerb   = regexp.MustCompile(`(?is)^\s*(?:with\b.*?\)\s*)?(select|insert|update|delete|upsert|replace)\b`)
	reFrom   = regexp.MustCompile(`(?is)\bfrom\s+"?([a-z_][a-z_0-9.]*)"?`)
	reInto   = regexp.MustCompile(`(?is)\binto\s+"?([a-z_][a-z_0-9.]*)"?`)
	reUpd    = regexp.MustCompile(`(?is)^\s*(?:with\b.*?\)\s*)?update\s+"?([a-z_][a-z_0-9.]*)"?`)
	reJoin   = regexp.MustCompile(`(?is)\bjoin\s+"?([a-z_][a-z_0-9.]*)"?`)
	reSet    = regexp.MustCompile(`(?is)\bset\s+(.*?)(\bwhere\b|\breturning\b|$)`)
	reSetCol = regexp.MustCompile(`"?([a-z_][a-z_0-9]*)"?\s*=`)
	reInsCol = regexp.MustCompile(`(?is)into\s+\S+\s*\(([^)]*)\)`)
)

func collectSchema() {
	for _, ip := range sortedPkgs() {
		k := pkgs[ip]
		for _, f := range k.files {
			ast.Inspect(f, func(n ast.Node) bool {
				bl, ok := n.(*ast.BasicLit)
				if !ok || bl.Kind != token.STRING {
					return true
				}
				s, err := strconv.Unquote(bl.Value)
				if err != nil {
					return true
				}
				for _, m := range reCreate2.FindAllStringSubmatchIndex(s, -1) {
					name := lastDot(s[m[2]:m[3]])
					body := s[m[1]:]
					depth, end := 1, len(body)
					for i, c := range body {
						if c == '(' {
							depth++
						} else if c == ')' {
							depth--
							if depth == 0 {
								end = i
								break
							}
						}
					}
					cols := []string{}
					for _, line := range splitTop(body[:end]) {
						w := strings.Fields(strings.TrimSpace(line))
						if len(w) == 0 {
							continue
						}
						c := strings.Trim(strings.ToLower(w[0]), `"`)
						if c == "primary" || c == "unique" || c == "foreign" || c == "constraint" || c == "check" || c == "exclude" {
							continue
						}
						cols = append(cols, c)
					}
					tables[name] = uniq(append(tables[name], cols...))
				}
				for _, m := range reAlter.FindAllStringSubmatch(s, -1) {
					t := lastDot(m[1])
					tables[t] = uniq(append(tables[t], m[2]))
				}
				return true
			})
		}
	}
}

func splitTop(s string) []string {
	var out []string
	depth, start := 0, 0
	for i, c := range s {
		switch c {
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				out = append(out, s[start:i])
				start = i + 1
			}
		}
	}
	return append(out, s[start:])
}

func lastDot(s string) string {
	if i := strings.LastIndex(s, "."); i >= 0 {
		return strings.ToLower(s[i+1:])
	}
	return strings.ToLower(s)
}

func uniq(xs []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, x := range xs {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

type sqlq struct {
	verb, table string
	write       bool
	cols, joins []string
}

func parseSQL(s string) *sqlq {
	m := reVerb.FindStringSubmatch(s)
	if m == nil {
		return nil
	}
	q := &sqlq{verb: strings.ToUpper(m[1])}
	var tm []string
	switch q.verb {
	case "SELECT", "DELETE":
		tm = reFrom.FindStringSubmatch(s)
	case "UPDATE":
		tm = reUpd.FindStringSubmatch(s)
	default:
		tm = reInto.FindStringSubmatch(s)
	}
	if tm != nil {
		q.table = lastDot(tm[1])
	}
	q.write = q.verb != "SELECT"
	for _, j := range reJoin.FindAllStringSubmatch(s, -1) {
		q.joins = append(q.joins, lastDot(j[1]))
	}
	if q.verb == "UPDATE" {
		if sm := reSet.FindStringSubmatch(s); sm != nil {
			for _, c := range reSetCol.FindAllStringSubmatch(sm[1], -1) {
				q.cols = append(q.cols, c[1])
			}
		}
	}
	if q.verb == "INSERT" {
		if im := reInsCol.FindStringSubmatch(s); im != nil {
			for _, c := range strings.Split(im[1], ",") {
				q.cols = append(q.cols, strings.Trim(strings.TrimSpace(c), `"`))
			}
		}
	}
	return q
}

// ------------------------------------------------------------------ finalize
func snake(s string) string {
	var b strings.Builder
	for i, r := range s {
		if i > 0 && r >= 'A' && r <= 'Z' && (s[i-1] < 'A' || s[i-1] > 'Z') {
			b.WriteByte('_')
		}
		b.WriteRune(r)
	}
	return strings.ToLower(b.String())
}

func plural(s string) string {
	switch {
	case strings.HasSuffix(s, "s") || strings.HasSuffix(s, "x") || strings.HasSuffix(s, "ch") || strings.HasSuffix(s, "sh"):
		return s + "es"
	case strings.HasSuffix(s, "y") && len(s) > 1 && !strings.ContainsAny(s[len(s)-2:len(s)-1], "aeiou"):
		return s[:len(s)-1] + "ies"
	}
	return s + "s"
}

var tableOwner = map[string]string{} // table -> entity

func finalizeEntities() {
	for _, id := range entOrder {
		e := entities[id]
		if e["kind"] != "class" {
			continue
		}
		t := plural(snake(e["name"].(string)))
		if _, ok := tables[t]; ok {
			if prev, taken := tableOwner[t]; !taken || strings.Contains(id, "model") && !strings.Contains(prev, "model") {
				tableOwner[t] = id
			}
		}
	}
	for t, id := range tableOwner {
		entities[id]["ar"] = true
		entities[id]["table"] = t
		// foreign keys -> belongs_to associations
		for _, c := range tables[t] {
			if strings.HasSuffix(c, "_id") {
				base := strings.TrimSuffix(c, "_id")
				if oid, ok := tableOwner[plural(base)]; ok {
					e := entities[id]
					r := e["rails"].(M)
					r["associations"] = append(r["associations"].([]M), M{"kind": "belongs_to", "name": base, "class_name": oid, "foreign_key": c,
						"file": e["files"].([]string)[0], "line": 0, "through": nil, "dependent": nil, "polymorphic": false})
					o := entities[oid]
					ro := o["rails"].(M)
					ro["associations"] = append(ro["associations"].([]M), M{"kind": "has_many", "name": t, "class_name": id, "foreign_key": c,
						"file": o["files"].([]string)[0], "line": 0, "through": nil, "dependent": nil, "polymorphic": false, "reverse": true})
				}
			}
		}
	}
	// embedded structs act as superclass/mixins
	for _, id := range entOrder {
		e := entities[id]
		pk := pkgs[asString(e["_pkg"])]
		inc := []string{}
		for _, n := range asStrings(e["includes"]) {
			cand := ""
			if pk != nil && !strings.Contains(n, ".") {
				cand = pk.id + "::" + n
			}
			if _, ok := entities[cand]; ok {
				inc = append(inc, cand)
			}
		}
		e["include_ids"] = inc
		e["lane"] = lane(e)
		e["role"] = e["lane"]
		delete(e, "_pkg")
		delete(e, "_dbcols")
	}
}

func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

var (
	reHTTP    = regexp.MustCompile(`(^|/)(api|handlers?|controllers?|routes?|ui|web|server|http/handler|fever|googlereader|endpoints?)(/|$)`)
	reJob     = regexp.MustCompile(`(^|/)(workers?|jobs?|cron|scheduler|queue|tasks?|consumers?)(/|$)`)
	reModel   = regexp.MustCompile(`(^|/)(models?|entities|domain)(/|$)`)
	reStore   = regexp.MustCompile(`(^|/)(storage|store|repository|repo|db|database|dao|persistence)(/|$)`)
	reService = regexp.MustCompile(`(^|/)(services?|integration|reader|usecases?|core|app)(/|$)`)
	reView    = regexp.MustCompile(`(^|/)(template|templates|views?|presenters?|ui/static|locale)(/|$)`)
	reConfig  = regexp.MustCompile(`(^|/)(config|cmd|cli|settings)(/|$)`)
	reMail    = regexp.MustCompile(`(^|/)(mail|mailer|email|smtp)(/|$)`)
)

func lane(e M) string {
	f := e["files"].([]string)[0]
	d := path.Dir(f)
	switch {
	case e["ar"] == true || reModel.MatchString(d):
		return "model"
	case reJob.MatchString(d):
		return "job"
	case reMail.MatchString(d):
		return "mail"
	case reView.MatchString(d):
		return "view"
	case reHTTP.MatchString(d):
		return "http"
	case reStore.MatchString(d):
		return "service"
	case reService.MatchString(d):
		return "service"
	case reConfig.MatchString(d):
		return "config"
	case strings.Contains(d, "lib") || strings.Contains(d, "util") || strings.HasPrefix(d, "pkg"):
		return "lib"
	}
	return "app"
}

// ------------------------------------------------------------------ routes
var reRouteVerb = regexp.MustCompile(`^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+`)

func collectRoutes(k *pkg) {
	for _, f := range k.files {
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || len(call.Args) < 2 {
				return true
			}
			name := sel.Sel.Name
			if !regexp.MustCompile(`^(HandleFunc|Handle|Get|Post|Put|Patch|Delete|GET|POST|PUT|PATCH|DELETE|Any|Group)$`).MatchString(name) {
				return true
			}
			lit, ok := call.Args[0].(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			p, _ := strconv.Unquote(lit.Value)
			verb := ""
			if strings.ToUpper(name) == name || regexp.MustCompile(`^(Get|Post|Put|Patch|Delete)$`).MatchString(name) {
				verb = strings.ToUpper(name) + " "
			}
			// gorilla: .HandleFunc("/x", h).Methods("GET")
			if parent, ok := outerMethods(f, call); ok {
				verb = parent + " "
			}
			h := call.Args[len(call.Args)-1]
			for {
				if c, ok := h.(*ast.CallExpr); ok && len(c.Args) > 0 { // middleware(h)
					h = c.Args[len(c.Args)-1]
					continue
				}
				break
			}
			var obj types.Object
			switch h := h.(type) {
			case *ast.Ident:
				obj = k.info.Uses[h]
			case *ast.SelectorExpr:
				obj = k.info.Uses[h.Sel]
			}
			if fn, ok := obj.(*types.Func); ok {
				if mid, ok := funcID[fn]; ok {
					if !reRouteVerb.MatchString(p) {
						p = verb + p
					}
					routes[mid] = M{"kind": "http", "text": strings.TrimSpace(p)}
				}
			}
			return true
		})
	}
}

func outerMethods(f *ast.File, inner *ast.CallExpr) (string, bool) {
	found := ""
	ast.Inspect(f, func(n ast.Node) bool {
		c, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := c.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Methods" && sel.X == inner && len(c.Args) > 0 {
			if l, ok := c.Args[0].(*ast.BasicLit); ok {
				found, _ = strconv.Unquote(l.Value)
			}
		}
		return found == ""
	})
	return found, found != ""
}

func sortedPkgs() []string {
	ips := make([]string, 0, len(pkgs))
	for ip := range pkgs {
		ips = append(ips, ip)
	}
	sort.Strings(ips)
	return ips
}

// ------------------------------------------------------------------ compile
type ty struct {
	c    string
	coll bool
	conf string
}

type compiler struct {
	m       M
	k       *pkg
	ops     []M
	guards  [][]any
	regions [][]any
	varDef  map[string]int
	sqlVars map[string]string
	errVars map[string]bool
	owner   string
}

func compile(mid string) {
	d := funcDecl[mid]
	c := &compiler{m: methods[mid], k: funcPkg[mid], ops: []M{}, varDef: map[string]int{}, sqlVars: map[string]string{}, errVars: map[string]bool{}, owner: methods[mid]["owner"].(string)}
	pi := 0
	if d.Recv != nil {
		for _, fl := range d.Recv.List {
			for _, n := range fl.Names {
				c.varDef[n.Name] = -1
			}
		}
	}
	for _, fl := range d.Type.Params.List {
		for _, n := range fl.Names {
			t := c.typeOf(n)
			o := M{"k": "INPUT", "label": n.Name, "loc": loc(n), "defs": []string{n.Name}, "param": pi}
			if t != nil {
				o["type"] = t.c
				o["type_conf"] = "exact"
			}
			if isHTTPRequest(c.k.info.TypeOf(n)) {
				o["source"] = "http"
			}
			c.varDef[n.Name] = c.add(o)
			pi++
		}
		if len(fl.Names) == 0 {
			pi++
		}
	}
	c.walkStmts(d.Body.List)
	r := c.m["returns"].(M)
	if len(r["kinds"].([]string)) == 0 {
		r["kinds"] = []string{"nil"}
	}
	c.m["ops"] = c.ops
	var sig strings.Builder
	for _, o := range c.ops {
		fmt.Fprintf(&sig, "%v~%v~%v~%v~%v|", o["k"], o["label"], o["target"], o["guard"], o["ctx"])
	}
	h := sha1.Sum([]byte(sig.String()))
	c.m["sig"] = hex.EncodeToString(h[:])[:12]
	c.m["effects"] = c.summarize()
}

func isHTTPRequest(t types.Type) bool {
	if t == nil {
		return false
	}
	s := t.String()
	return strings.HasSuffix(s, "net/http.Request") || strings.HasSuffix(s, "http.ResponseWriter")
}

func (c *compiler) add(o M) int {
	i := len(c.ops)
	o["i"] = i
	if len(c.guards) > 0 {
		g := make([][]any, len(c.guards))
		copy(g, c.guards)
		o["guard"] = g
	}
	if len(c.regions) > 0 {
		ctx := []string{}
		for _, r := range c.regions {
			ctx = append(ctx, fmt.Sprintf("%v:%v", r[0], r[1]))
		}
		o["ctx"] = ctx
	}
	if _, ok := o["loc"]; !ok {
		o["loc"] = nil
	}
	c.ops = append(c.ops, o)
	return i
}

func (c *compiler) summarize() M {
	eff := M{}
	put := func(k string, i any) {
		l, _ := eff[k].([]any)
		eff[k] = append(l, i)
	}
	for _, o := range c.ops {
		switch o["k"] {
		case "WRITE":
			if o["state"] != "ivar" {
				put("writes", o["i"])
			}
		case "READ":
			put("reads", o["i"])
		case "SPAWN":
			put("spawns", o["i"])
		case "EMIT":
			put("emits", o["i"])
		case "THROW":
			put("throws", o["i"])
		case "CALL":
			if o["external"] != nil {
				put("external", o["i"])
			}
			if o["target"] != nil {
				put("calls", o["i"])
			}
			if o["unknown"] == true {
				put("unknown", o["i"])
			}
		case "DECIDE":
			put("decides", o["i"])
		case "REGION":
			put("regions", o["i"])
		}
	}
	return eff
}

// type of an expression as an entity in the repo (deref pointers, slices -> coll)
func (c *compiler) typeOf(e ast.Expr) *ty {
	if c.k.info == nil {
		return nil
	}
	t := c.k.info.TypeOf(e)
	return entType(t, 0)
}

func entType(t types.Type, depth int) *ty {
	if t == nil || depth > 4 {
		return nil
	}
	switch x := t.(type) {
	case *types.Pointer:
		return entType(x.Elem(), depth+1)
	case *types.Slice:
		if r := entType(x.Elem(), depth+1); r != nil {
			return &ty{c: r.c, coll: true, conf: "exact"}
		}
	case *types.Array:
		if r := entType(x.Elem(), depth+1); r != nil {
			return &ty{c: r.c, coll: true, conf: "exact"}
		}
	case *types.Named:
		if id, ok := typeID[x.Obj()]; ok {
			return &ty{c: id, conf: "exact"}
		}
		if id, ok := typeID[x.Origin().Obj()]; ok {
			return &ty{c: id, conf: "exact"}
		}
		// named slice types: type JobList []Job
		if s, ok := x.Underlying().(*types.Slice); ok {
			if r := entType(s.Elem(), depth+1); r != nil {
				return &ty{c: r.c, coll: true, conf: "exact"}
			}
		}
	}
	return nil
}

func (c *compiler) uses(n ast.Node) []string {
	out := []string{}
	if n == nil {
		return out
	}
	seen := map[string]bool{}
	ast.Inspect(n, func(x ast.Node) bool {
		if _, ok := x.(*ast.FuncLit); ok {
			return false
		}
		if id, ok := x.(*ast.Ident); ok {
			if _, ok := c.varDef[id.Name]; ok && !seen[id.Name] {
				seen[id.Name] = true
				out = append(out, id.Name)
			}
		}
		return true
	})
	return out
}

func hasCall(n ast.Node) bool {
	f := false
	ast.Inspect(n, func(x ast.Node) bool {
		if f {
			return false
		}
		switch x.(type) {
		case *ast.CallExpr, *ast.SendStmt:
			f = true
		case *ast.FuncLit:
			return false
		}
		return true
	})
	return f
}

func (c *compiler) walkStmts(l []ast.Stmt) {
	for _, s := range l {
		c.walk(s)
	}
}

func (c *compiler) pushGuard(d int, br string) { c.guards = append(c.guards, []any{d, br}) }
func (c *compiler) popGuard()                  { c.guards = c.guards[:len(c.guards)-1] }

func (c *compiler) walk(n ast.Node) int {
	switch n := n.(type) {
	case nil:
		return -1
	case *ast.BlockStmt:
		c.walkStmts(n.List)
	case *ast.ExprStmt:
		return c.walk(n.X)
	case *ast.ParenExpr:
		return c.walk(n.X)
	case *ast.DeclStmt:
		if g, ok := n.Decl.(*ast.GenDecl); ok {
			for _, s := range g.Specs {
				if vs, ok := s.(*ast.ValueSpec); ok {
					names := []string{}
					for _, nm := range vs.Names {
						names = append(names, nm.Name)
					}
					for i, v := range vs.Values {
						if i < len(vs.Names) {
							c.assign([]ast.Expr{vs.Names[i]}, []ast.Expr{v}, n, token.DEFINE)
						}
					}
					if len(vs.Values) == 0 {
						for _, nm := range names {
							c.varDef[nm] = -1
						}
					}
				}
			}
		}
	case *ast.AssignStmt:
		return c.assign(n.Lhs, n.Rhs, n, n.Tok)
	case *ast.IncDecStmt:
		return c.assign([]ast.Expr{n.X}, nil, n, n.Tok)
	case *ast.IfStmt:
		if n.Init != nil {
			c.walk(n.Init)
		}
		c.walk(n.Cond)
		cond := src(n.Cond, 70)
		o := M{"k": "DECIDE", "label": "if " + cond, "loc": loc(n.Cond), "uses": c.uses(n.Cond), "cond": cond, "negated": false}
		if regexp.MustCompile(`^err\w*\s*!=\s*nil$`).MatchString(cond) {
			o["err_check"] = true
		}
		d := c.add(o)
		c.pushGuard(d, "then")
		c.walk(n.Body)
		c.popGuard()
		if n.Else != nil {
			c.pushGuard(d, "else")
			c.walk(n.Else)
			c.popGuard()
		}
		return d
	case *ast.ForStmt:
		if n.Init != nil {
			c.walk(n.Init)
		}
		cond := "ever"
		if n.Cond != nil {
			c.walk(n.Cond)
			cond = src(n.Cond, 60)
		}
		d := c.add(M{"k": "DECIDE", "label": "for " + cond, "loc": loc(n), "loop": true, "uses": c.uses(n.Cond), "cond": cond})
		c.pushGuard(d, "loop")
		c.walk(n.Body)
		if n.Post != nil {
			c.walk(n.Post)
		}
		c.popGuard()
		return d
	case *ast.RangeStmt:
		c.walk(n.X)
		names := []string{}
		for _, x := range []ast.Expr{n.Key, n.Value} {
			if id, ok := x.(*ast.Ident); ok && id.Name != "_" {
				names = append(names, id.Name)
			}
		}
		o := M{"k": "DECIDE", "label": fmt.Sprintf("for each %s in %s", strings.Join(names, ", "), src(n.X, 40)), "loc": loc(n), "loop": true,
			"uses": c.uses(n.X), "cond": "range", "defs": names}
		if ch := c.chanElem(n.X); ch != "" {
			o["receives"] = ch
			c.recv(ch)
		}
		d := c.add(o)
		for _, nm := range names {
			c.varDef[nm] = d
		}
		c.pushGuard(d, "loop")
		c.walk(n.Body)
		c.popGuard()
		return d
	case *ast.SwitchStmt:
		if n.Init != nil {
			c.walk(n.Init)
		}
		tag := ""
		if n.Tag != nil {
			c.walk(n.Tag)
			tag = src(n.Tag, 60)
		}
		d := c.add(M{"k": "DECIDE", "label": strings.TrimSpace("case " + tag), "loc": loc(n), "uses": c.uses(n.Tag), "cond": tag})
		for _, cc := range n.Body.List {
			cl := cc.(*ast.CaseClause)
			br := "else"
			if cl.List != nil {
				parts := []string{}
				for _, e := range cl.List {
					parts = append(parts, src(e, 30))
				}
				br = "when " + strings.Join(parts, ", ")
			}
			c.pushGuard(d, br)
			c.walkStmts(cl.Body)
			c.popGuard()
		}
		return d
	case *ast.TypeSwitchStmt:
		if n.Init != nil {
			c.walk(n.Init)
		}
		d := c.add(M{"k": "DECIDE", "label": "case type of " + src(n.Assign, 50), "loc": loc(n), "uses": c.uses(n.Assign), "cond": src(n.Assign, 60)})
		for _, cc := range n.Body.List {
			cl := cc.(*ast.CaseClause)
			br := "else"
			if cl.List != nil {
				br = "when " + src(cl.List[0], 30)
			}
			c.pushGuard(d, br)
			c.walkStmts(cl.Body)
			c.popGuard()
		}
		return d
	case *ast.SelectStmt:
		d := c.add(M{"k": "DECIDE", "label": "select", "loc": loc(n), "cond": "select"})
		for _, cc := range n.Body.List {
			cl := cc.(*ast.CommClause)
			br := "else"
			if cl.Comm != nil {
				br = "when " + src(cl.Comm, 40)
				c.pushGuard(d, br)
				c.walk(cl.Comm)
				c.popGuard()
			}
			c.pushGuard(d, br)
			c.walkStmts(cl.Body)
			c.popGuard()
		}
		return d
	case *ast.ReturnStmt:
		return c.ret(n)
	case *ast.GoStmt:
		return c.spawn(n.Call, n, "goroutine")
	case *ast.DeferStmt:
		before := len(c.ops)
		r := c.walk(n.Call)
		for i := before; i < len(c.ops); i++ {
			c.ops[i]["deferred"] = true
		}
		return r
	case *ast.SendStmt:
		c.walk(n.Value)
		ch := c.chanElem(n.Chan)
		o := M{"k": "EMIT", "label": src(n.Chan, 30) + " <- " + src(n.Value, 30), "loc": loc(n), "uses": c.uses(n), "event": src(n.Chan, 40), "expr": src(n, 120)}
		if ch != "" {
			o["channel"] = ch
		}
		return c.add(o)
	case *ast.LabeledStmt:
		return c.walk(n.Stmt)
	case *ast.CallExpr:
		return c.call(n)
	case *ast.UnaryExpr:
		if n.Op == token.ARROW {
			if ch := c.chanElem(n.X); ch != "" {
				c.recv(ch)
			}
		}
		return c.walk(n.X)
	case *ast.BinaryExpr:
		c.walk(n.X)
		if (n.Op == token.LAND || n.Op == token.LOR) && hasCall(n.Y) {
			kw := "if"
			if n.Op == token.LOR {
				kw = "unless"
			}
			d := c.add(M{"k": "DECIDE", "label": kw + " " + src(n.X, 60), "loc": loc(n.X), "uses": c.uses(n.X), "short": true, "cond": src(n.X, 120)})
			c.pushGuard(d, "then")
			r := c.walk(n.Y)
			c.popGuard()
			return r
		}
		c.walk(n.Y)
	case *ast.SelectorExpr:
		return c.selector(n)
	case *ast.FuncLit:
		return -1
	case *ast.CompositeLit:
		for _, e := range n.Elts {
			if kv, ok := e.(*ast.KeyValueExpr); ok {
				c.walk(kv.Value)
			} else {
				c.walk(e)
			}
		}
	case *ast.KeyValueExpr:
		c.walk(n.Value)
	case *ast.IndexExpr:
		c.walk(n.X)
		c.walk(n.Index)
	case *ast.StarExpr:
		return c.walk(n.X)
	case *ast.TypeAssertExpr:
		return c.walk(n.X)
	case *ast.SliceExpr:
		c.walk(n.X)
	case *ast.BranchStmt, *ast.EmptyStmt, *ast.Ident, *ast.BasicLit:
	default:
		ast.Inspect(n, func(x ast.Node) bool {
			if x == n {
				return true
			}
			if e, ok := x.(ast.Expr); ok {
				c.walk(e)
				return false
			}
			return true
		})
	}
	return -1
}

func (c *compiler) recv(ch string) {
	mid := c.m["id"].(string)
	for _, x := range chanRecv[ch] {
		if x == mid {
			return
		}
	}
	chanRecv[ch] = append(chanRecv[ch], mid)
}

func (c *compiler) chanElem(e ast.Expr) string {
	t := c.k.info.TypeOf(e)
	if t == nil {
		return ""
	}
	if ch, ok := t.Underlying().(*types.Chan); ok {
		return ch.Elem().String()
	}
	return ""
}

// Struct fields are plain memory in Go (no lazy loading), so field access is
// not a READ; persistence only happens through SQL / ORM calls.
func (c *compiler) selector(n *ast.SelectorExpr) int {
	c.walk(n.X)
	if os.Getenv("SPATIAL_GO_FIELD_READS") == "" {
		return -1
	}
	rt := c.typeOf(n.X)
	if rt == nil || rt.coll {
		return -1
	}
	e := entities[rt.c]
	if e["ar"] == true {
		col := snake(n.Sel.Name)
		for _, cc := range tables[e["table"].(string)] {
			if cc == col {
				return c.add(M{"k": "READ", "label": e["name"].(string) + "#" + n.Sel.Name, "model": rt.c, "attr": col, "table": e["table"], "conf": "exact",
					"attr_read": true, "loc": loc(n), "uses": c.uses(n.X), "expr": src(n, 80), "recv": src(n.X, 50)})
			}
		}
	}
	return -1
}

func (c *compiler) assign(lhs, rhs []ast.Expr, n ast.Node, tok token.Token) int {
	before := len(c.ops)
	for _, r := range rhs {
		c.walk(r)
	}
	names := []string{}
	for _, l := range lhs {
		if id, ok := l.(*ast.Ident); ok && id.Name != "_" {
			names = append(names, id.Name)
		}
	}
	// SQL text held in a variable: query := `UPDATE feeds SET ...`
	if len(lhs) == 1 && len(rhs) == 1 {
		if id, ok := lhs[0].(*ast.Ident); ok {
			if s := c.strVal(rhs[0]); s != "" && reVerb.MatchString(s) {
				c.sqlVars[id.Name] = s
			}
		}
	}
	var last M
	for i := len(c.ops) - 1; i >= before; i-- {
		o := c.ops[i]
		if k := o["k"]; (k == "CALL" || k == "READ" || k == "WRITE" || k == "SPAWN" || o["constructs"] != nil) && len(rhs) == 1 && sameLoc(o["loc"], loc(rhs[0])) {
			last = o
			break
		}
	}
	// field writes: feed.Title = x (model) / s.counter = x (receiver state)
	for _, l := range lhs {
		sel, ok := l.(*ast.SelectorExpr)
		if !ok {
			continue
		}
		rt := c.typeOf(sel.X)
		val := ""
		if len(rhs) > 0 {
			val = src(rhs[0], 80)
		}
		if rt != nil && !rt.coll && entities[rt.c]["ar"] == true {
			e := entities[rt.c]
			col := snake(sel.Sel.Name)
			return c.add(M{"k": "WRITE", "label": fmt.Sprintf("%s#%s=", e["name"], sel.Sel.Name), "model": rt.c, "table": e["table"], "attrs": []string{col},
				"kv": M{col: val}, "dirty": true, "conf": "exact", "loc": loc(n), "uses": c.uses(n), "expr": src(n, 120), "recv": src(sel.X, 50)})
		}
		if id, ok := sel.X.(*ast.Ident); ok && c.varDef[id.Name] == -1 && c.isRecv(id.Name) {
			return c.add(M{"k": "WRITE", "label": src(sel, 40) + " =", "state": "ivar", "field": src(sel, 40), "loc": loc(n), "uses": c.uses(n), "expr": src(n, 120)})
		}
	}
	if last != nil && len(names) > 0 {
		defs, _ := last["defs"].([]string)
		last["defs"] = append(defs, names...)
		for _, nm := range names {
			c.varDef[nm] = last["i"].(int)
		}
		return last["i"].(int)
	}
	if len(names) == 0 {
		return -1
	}
	label := strings.Join(names, ", ") + " " + tok.String() + " "
	if len(rhs) > 0 {
		label += src(rhs[0], 50)
	}
	o := M{"k": "TRANSFORM", "label": label, "loc": loc(n), "defs": names, "uses": c.uses(n), "expr": src(n, 120)}
	if len(rhs) == 1 {
		if cl, ok := rhs[0].(*ast.CompositeLit); ok {
			fs := []string{}
			for _, e := range cl.Elts {
				if kv, ok := e.(*ast.KeyValueExpr); ok {
					fs = append(fs, src(kv.Key, 30))
				}
			}
			o["hash_fields"] = fs
			if t := c.typeOf(cl); t != nil {
				o["constructs"] = t.c
				if entities[t.c]["ar"] == true {
					o["model"] = t.c
				}
			}
		}
	}
	i := c.add(o)
	for _, nm := range names {
		c.varDef[nm] = i
	}
	return i
}

func (c *compiler) isRecv(name string) bool {
	d := funcDecl[c.m["id"].(string)]
	if d.Recv == nil {
		return false
	}
	for _, fl := range d.Recv.List {
		for _, n := range fl.Names {
			if n.Name == name {
				return true
			}
		}
	}
	return false
}

func sameLoc(a any, b []int) bool {
	x, ok := a.([]int)
	if !ok || len(x) != 4 {
		return false
	}
	return x[0] == b[0] && x[1] == b[1] && x[2] == b[2] && x[3] == b[3]
}

func (c *compiler) strVal(e ast.Expr) string {
	switch e := e.(type) {
	case *ast.BasicLit:
		if e.Kind == token.STRING {
			s, _ := strconv.Unquote(e.Value)
			return s
		}
	case *ast.Ident:
		if s, ok := c.sqlVars[e.Name]; ok {
			return s
		}
		if tv, ok := c.k.info.Types[e]; ok && tv.Value != nil {
			s, _ := strconv.Unquote(tv.Value.ExactString())
			return s
		}
	case *ast.BinaryExpr:
		if e.Op == token.ADD {
			return c.strVal(e.X) + c.strVal(e.Y)
		}
	case *ast.CallExpr: // fmt.Sprintf(`SELECT ... %s`, x)
		if sel, ok := e.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Sprintf" && len(e.Args) > 0 {
			return c.strVal(e.Args[0])
		}
	}
	return ""
}

func (c *compiler) ret(n *ast.ReturnStmt) int {
	before := len(c.ops)
	for _, r := range n.Results {
		c.walk(r)
	}
	r := c.m["returns"].(M)
	kind := "value"
	fields := []string{}
	if len(n.Results) == 0 {
		kind = "nil"
	}
	// last result is a non-nil error: this exit fails
	if len(n.Results) > 0 {
		lastR := n.Results[len(n.Results)-1]
		t := c.k.info.TypeOf(lastR)
		isErr := t != nil && types.Identical(t, types.Universe.Lookup("error").Type())
		if id, ok := lastR.(*ast.Ident); ok && id.Name == "nil" {
			isErr = false
		}
		if t == nil {
			if call, ok := lastR.(*ast.CallExpr); ok {
				fn := src(call.Fun, 30)
				isErr = fn == "fmt.Errorf" || fn == "errors.New"
			}
		}
		if isErr && t != nil {
			if _, ok := lastR.(*ast.Ident); ok {
				isErr = true
			}
		}
		if isErr {
			exc := src(lastR, 60)
			if call, ok := lastR.(*ast.CallExpr); ok && len(call.Args) > 0 {
				if s := c.strVal(call.Args[0]); s != "" {
					exc = s
				}
			}
			if !contains(r["kinds"].([]string), "error") {
				r["kinds"] = append(r["kinds"].([]string), "error")
			}
			return c.add(M{"k": "THROW", "label": trunc(exc, 60), "exc": "error", "error_value": true, "loc": loc(n), "uses": c.uses(n), "expr": src(n, 120)})
		}
		if cl, ok := n.Results[0].(*ast.UnaryExpr); ok {
			if lit, ok := cl.X.(*ast.CompositeLit); ok {
				for _, e := range lit.Elts {
					if kv, ok := e.(*ast.KeyValueExpr); ok {
						fields = append(fields, src(kv.Key, 30))
					}
				}
			}
		}
		if lit, ok := n.Results[0].(*ast.CompositeLit); ok {
			for _, e := range lit.Elts {
				if kv, ok := e.(*ast.KeyValueExpr); ok {
					fields = append(fields, src(kv.Key, 30))
				}
			}
		}
		if id, ok := n.Results[0].(*ast.Ident); ok && (id.Name == "true" || id.Name == "false") {
			kind = "bool"
		}
		if id, ok := n.Results[0].(*ast.Ident); ok && id.Name == "nil" && len(n.Results) == 1 {
			kind = "nil"
		}
	}
	if !contains(r["kinds"].([]string), kind) {
		r["kinds"] = append(r["kinds"].([]string), kind)
	}
	for _, f := range fields {
		if !contains(r["fields"].([]string), f) {
			r["fields"] = append(r["fields"].([]string), f)
		}
	}
	if len(n.Results) == 1 && len(c.ops) > before {
		lo := c.ops[len(c.ops)-1]
		if sameLoc(lo["loc"], loc(n.Results[0])) {
			return c.add(M{"k": "RETURN", "label": lo["label"], "loc": loc(n), "uses": []string{}, "from": lo["i"], "rkind": "value", "fields": []string{}})
		}
	}
	label := "return"
	if len(n.Results) > 0 {
		label = src(n.Results[0], 60)
	}
	return c.add(M{"k": "RETURN", "label": label, "loc": loc(n), "uses": c.uses(n), "fields": fields, "explicit": true, "rkind": kind})
}

func contains(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

func trunc(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}

func (c *compiler) spawn(call *ast.CallExpr, n ast.Node, exec string) int {
	for _, a := range call.Args {
		c.walk(a)
	}
	o := M{"k": "SPAWN", "label": "go " + src(call.Fun, 40), "loc": loc(n), "uses": c.uses(call), "expr": src(n, 120), "exec": exec, "async": "go",
		"payload": argStrs(call.Args), "payload_uses": c.uses(call)}
	if fl, ok := call.Fun.(*ast.FuncLit); ok {
		o["label"] = "go func"
		i := c.add(o)
		c.regions = append(c.regions, []any{"goroutine", i})
		c.walk(fl.Body)
		c.regions = c.regions[:len(c.regions)-1]
		return i
	}
	if t := c.target(call.Fun); t != "" {
		o["target"] = t
		o["conf"] = "exact"
	}
	return c.add(o)
}

func argStrs(args []ast.Expr) []string {
	out := []string{}
	for _, a := range args {
		out = append(out, src(a, 40))
	}
	return out
}

// the repo function a call expression resolves to
func (c *compiler) target(fun ast.Expr) string {
	var obj types.Object
	switch f := fun.(type) {
	case *ast.Ident:
		obj = c.k.info.Uses[f]
	case *ast.SelectorExpr:
		if sel, ok := c.k.info.Selections[f]; ok {
			obj = sel.Obj()
		} else {
			obj = c.k.info.Uses[f.Sel]
		}
	case *ast.IndexExpr:
		return c.target(f.X)
	case *ast.IndexListExpr:
		return c.target(f.X)
	}
	fn, ok := obj.(*types.Func)
	if !ok {
		return ""
	}
	if id, ok := funcID[fn]; ok {
		return id
	}
	if o := fn.Origin(); o != nil {
		if id, ok := funcID[o]; ok {
			return id
		}
	}
	return ""
}

// implementations in the repository of an interface method
func (c *compiler) impls(fun *ast.SelectorExpr) []string {
	sel, ok := c.k.info.Selections[fun]
	if !ok {
		return nil
	}
	recv := sel.Recv()
	iface, ok := recv.Underlying().(*types.Interface)
	if !ok {
		return nil
	}
	key := recv.String() + "." + fun.Sel.Name
	if v, ok := implCache[key]; ok {
		return v
	}
	out := []string{}
	for _, tn := range namedTypes {
		T := tn.Type()
		if _, isI := T.Underlying().(*types.Interface); isI {
			continue
		}
		for _, cand := range []types.Type{T, types.NewPointer(T)} {
			if types.Implements(cand, iface) {
				ms := types.NewMethodSet(cand)
				if s := ms.Lookup(tn.Pkg(), fun.Sel.Name); s != nil {
					if f, ok := s.Obj().(*types.Func); ok {
						if id, ok := funcID[f]; ok && !contains(out, id) {
							out = append(out, id)
						}
					}
				}
				break
			}
		}
	}
	implCache[key] = out
	return out
}

var (
	benignPkgs = regexp.MustCompile(`^(fmt|strings|strconv|bytes|errors|sort|slices|maps|math(/.*)?|time|unicode(/.*)?|regexp|encoding/.*|context|sync(/atomic)?|log|log/slog|path|path/filepath|hash/.*|crypto/.*|html|html/template|text/template|net/url|mime(/.*)?|io|bufio|reflect|runtime|iter|cmp|container/.*|embed|unsafe|golang.org/x/text/.*|golang.org/x/exp/.*)$`)
	externalPkg = []struct {
		re  *regexp.Regexp
		sys string
	}{
		{regexp.MustCompile(`^net/http$`), "HTTP"}, {regexp.MustCompile(`^net/smtp$`), "SMTP"}, {regexp.MustCompile(`^os/exec$`), "Process"},
		{regexp.MustCompile(`^os$`), "Filesystem"}, {regexp.MustCompile(`^net$`), "Network"}, {regexp.MustCompile(`^database/sql$`), "Database"},
		{regexp.MustCompile(`redis`), "Redis"}, {regexp.MustCompile(`aws-sdk`), "AWS"}, {regexp.MustCompile(`(^|/)(pgx|lib/pq|go-sql-driver|sqlite)`), "Database"},
		{regexp.MustCompile(`gorm\.io`), "Database"}, {regexp.MustCompile(`stripe`), "Stripe"}, {regexp.MustCompile(`(nats|kafka|amqp|rabbitmq)`), "Queue"},
		{regexp.MustCompile(`grpc`), "RPC"}, {regexp.MustCompile(`(^|/)(oauth2|go-oidc)`), "OAuth"},
	}
	sqlMethods  = regexp.MustCompile(`^(Exec|ExecContext|Query|QueryContext|QueryRow|QueryRowContext|Prepare|PrepareContext|Get|Select|NamedExec|MustExec)$`)
	gormWrite   = regexp.MustCompile(`^(Create|Save|Updates|Update|UpdateColumn|UpdateColumns|Delete)$`)
	gormRead    = regexp.MustCompile(`^(First|Find|Take|Last|Count|Pluck|Scan|FirstOrCreate|FirstOrInit)$`)
	httpReturns = regexp.MustCompile(`^(Write|WriteHeader|Error|Redirect|ServeContent|ServeFile|NotFound)$`)
	benignNames = regexp.MustCompile(`^(append|len|cap|make|new|copy|delete|close|min|max|clear|print|println|string|int|int64|float64|byte|rune|bool|uint|uint64|int32|any|error)$`)
)

func (c *compiler) importPathOf(x ast.Expr) string {
	id, ok := x.(*ast.Ident)
	if !ok {
		return ""
	}
	if pn, ok := c.k.info.Uses[id].(*types.PkgName); ok {
		return pn.Imported().Path()
	}
	return ""
}

func (c *compiler) call(n *ast.CallExpr) int {
	// closures passed as arguments run as blocks of this call
	var lits []*ast.FuncLit
	if sel, ok := n.Fun.(*ast.SelectorExpr); ok {
		if c.importPathOf(sel.X) == "" {
			c.walk(sel.X)
		}
	} else if fl, ok := n.Fun.(*ast.FuncLit); ok { // immediately-invoked closure
		c.walk(fl.Body)
		return -1
	}
	for _, a := range n.Args {
		if fl, ok := a.(*ast.FuncLit); ok {
			lits = append(lits, fl)
			continue
		}
		c.walk(a)
	}
	op := c.classify(n)
	for _, fl := range lits {
		if op >= 0 {
			c.pushGuard(op, "block")
		}
		c.walk(fl.Body)
		if op >= 0 {
			c.popGuard()
		}
	}
	return op
}

func (c *compiler) classify(n *ast.CallExpr) int {
	base := M{"loc": loc(n), "uses": c.uses(n), "expr": src(n, 160)}
	if len(n.Args) > 0 {
		base["args"] = argStrs(n.Args)
	}
	with := func(extra M) M {
		o := M{}
		for k, v := range base {
			o[k] = v
		}
		for k, v := range extra {
			o[k] = v
		}
		return o
	}
	// conversions: Foo(x) where Foo is a type
	if tv, ok := c.k.info.Types[n.Fun]; ok && tv.IsType() {
		return -1
	}
	name := ""
	var recv ast.Expr
	switch f := n.Fun.(type) {
	case *ast.Ident:
		name = f.Name
	case *ast.SelectorExpr:
		name = f.Sel.Name
		recv = f.X
	case *ast.IndexExpr:
		if id, ok := f.X.(*ast.Ident); ok {
			name = id.Name
		}
	}
	label := src(n.Fun, 50)
	if recv == nil && name == "panic" {
		exc := "panic"
		if len(n.Args) > 0 {
			exc = src(n.Args[0], 50)
		}
		return c.add(with(M{"k": "THROW", "label": "panic " + exc, "exc": "panic"}))
	}
	if recv == nil && benignNames.MatchString(name) {
		return -1
	}
	// SQL: db.Exec(query, ...) with the statement text known
	if recv != nil && sqlMethods.MatchString(name) && len(n.Args) > 0 {
		sqlArg := n.Args[0]
		if strings.HasSuffix(name, "Context") && len(n.Args) > 1 {
			sqlArg = n.Args[1]
		}
		if s := c.strVal(sqlArg); s != "" {
			if q := parseSQL(s); q != nil {
				var model any
				if id, ok := tableOwner[q.table]; ok {
					model = id
				}
				short := strings.Join(strings.Fields(s), " ")
				if len(short) > 300 {
					short = short[:300]
				}
				if q.write {
					return c.add(with(M{"k": "WRITE", "label": q.verb + " " + q.table, "model": model, "table": q.table, "persist": strings.ToLower(q.verb),
						"attrs": q.cols, "bulk": true, "sql": short, "conf": "sql", "recv": src(recv, 50)}))
				}
				o := with(M{"k": "READ", "label": q.verb + " " + q.table, "model": model, "table": q.table, "query": "sql", "sql": short, "conf": "sql", "recv": src(recv, 50)})
				if len(q.joins) > 0 {
					o["joins"] = q.joins
				}
				return c.add(o)
			}
		}
	}
	// resolved to a function/method in the repository
	if t := c.target(n.Fun); t != "" {
		return c.add(with(M{"k": "CALL", "label": label, "target": t, "conf": "exact", "rfields": methods[t]["returns"].(M)["fields"]}))
	}
	// interface method: implementations in the repository
	if sel, ok := n.Fun.(*ast.SelectorExpr); ok {
		if impls := c.impls(sel); len(impls) > 0 {
			o := with(M{"k": "CALL", "label": label, "interface": true, "impls": impls})
			if len(impls) == 1 {
				o["target"] = impls[0]
				o["conf"] = "default"
			}
			return c.add(o)
		}
	}
	// packages outside the repository
	if recv != nil {
		if ip := c.importPathOf(recv); ip != "" {
			for _, x := range externalPkg {
				if x.re.MatchString(ip) {
					if ip == "os" && !regexp.MustCompile(`^(Open|OpenFile|Create|ReadFile|WriteFile|Remove|RemoveAll|Mkdir|MkdirAll|Rename|ReadDir)$`).MatchString(name) {
						return -1
					}
					if ip == "net/http" && !regexp.MustCompile(`^(Get|Post|PostForm|Head|NewRequest|NewRequestWithContext)$`).MatchString(name) {
						if name == "Error" || name == "Redirect" {
							return c.add(with(M{"k": "RETURN", "label": label, "http": true, "rkind": "http", "fields": []string{}}))
						}
						return -1
					}
					return c.add(with(M{"k": "CALL", "label": label, "external": x.sys, "unknown": false}))
				}
			}
			if benignPkgs.MatchString(ip) {
				return -1
			}
			return c.add(with(M{"k": "CALL", "label": label, "opaque": ip, "name": name}))
		}
		// methods on values of external types
		t := c.k.info.TypeOf(recv)
		ts := ""
		if t != nil {
			ts = t.String()
		}
		if strings.Contains(ts, "net/http.Request") && regexp.MustCompile(`^(FormValue|PostFormValue|FormFile|ParseForm|ParseMultipartForm|Cookie|PathValue|BasicAuth|UserAgent|Referer)$`).MatchString(name) {
			return c.input("request." + name, n)
		}
		if strings.Contains(ts, "database/sql.") && regexp.MustCompile(`^(Begin|BeginTx)$`).MatchString(name) {
			return c.add(with(M{"k": "CALL", "label": label, "external": "Database", "unknown": false, "tx": "begin"}))
		}
		if strings.Contains(ts, "database/sql.Tx") && regexp.MustCompile(`^(Commit|Rollback)$`).MatchString(name) {
			return c.add(with(M{"k": "CALL", "label": label, "external": "Database", "unknown": false, "tx": strings.ToLower(name)}))
		}
		if strings.Contains(ts, "net/http.ResponseWriter") && httpReturns.MatchString(name) {
			return c.add(with(M{"k": "RETURN", "label": label, "http": true, "rkind": "http", "fields": []string{}}))
		}
		if strings.Contains(ts, "net/http.Client") && regexp.MustCompile(`^(Do|Get|Post|PostForm|Head)$`).MatchString(name) {
			return c.add(with(M{"k": "CALL", "label": label, "external": "HTTP", "unknown": false}))
		}
		if strings.Contains(ts, "gorm.io") || regexp.MustCompile(`(?i)\b(db|tx|gorm)\b`).MatchString(src(recv, 30)) {
			if gormWrite.MatchString(name) || gormRead.MatchString(name) {
				var model any
				tbl := ""
				if len(n.Args) > 0 {
					if mt := c.typeOf(n.Args[0]); mt != nil {
						model = mt.c
						if tb, ok := entities[mt.c]["table"].(string); ok {
							tbl = tb
						} else {
							tbl = plural(snake(entities[mt.c]["name"].(string)))
						}
					}
				}
				if gormWrite.MatchString(name) {
					return c.add(with(M{"k": "WRITE", "label": label, "model": model, "table": tbl, "persist": strings.ToLower(name), "conf": "convention"}))
				}
				return c.add(with(M{"k": "READ", "label": label, "model": model, "table": tbl, "query": name, "conf": "convention"}))
			}
		}
		if rt := c.typeOf(recv); rt != nil {
			return c.add(with(M{"k": "CALL", "label": label, "unknown": true, "name": name, "recv_type": rt.c, "conf": "exact"}))
		}
		if t != nil && !strings.Contains(ts, "invalid") && stdType(t) {
			return -1 // other standard-library values: in-memory work
		}
		if t != nil && !strings.Contains(ts, "invalid") {
			if _, isBasic := t.Underlying().(*types.Basic); isBasic {
				return -1
			}
			if regexp.MustCompile(`^(Lock|Unlock|RLock|RUnlock|Add|Done|Wait|Load|Store|String|Error|Close|Err|Value|Deadline|Format|Unix|Before|After|Sub|Equal|IsZero|Len|Reset|Set|Get|Del|Has|Next|Scan)$`).MatchString(name) {
				return -1
			}
		}
	}
	return c.add(with(M{"k": "CALL", "label": label, "unknown": true, "name": name}))
}

func stdType(t types.Type) bool {
	for {
		p, ok := t.(*types.Pointer)
		if !ok {
			break
		}
		t = p.Elem()
	}
	if n, ok := t.(*types.Named); ok && n.Obj().Pkg() != nil {
		first := strings.SplitN(n.Obj().Pkg().Path(), "/", 2)[0]
		return !strings.Contains(first, ".") && pkgs[n.Obj().Pkg().Path()] == nil
	}
	return false
}

func (c *compiler) input(label string, n ast.Node) int {
	for _, o := range c.ops {
		if o["k"] == "INPUT" && o["label"] == label {
			return -1
		}
	}
	return c.add(M{"k": "INPUT", "label": label, "source": "http", "loc": loc(n), "expr": src(n, 80)})
}
