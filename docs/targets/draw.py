"""Tiny SVG vocabulary for hand-drawn *reference* diagrams.

These are design targets, not product output: each sheet shows how one real
service should look at four zoom levels (source, behavior, contract, system).
The renderer must learn to produce these from the IR.

Visual grammar (meant to be readable without a legend):
  region      rounded box with its name at top-left; regions nest
  loop        region drawn as a stack of cards ("for each ...")
  txn         heavy outline, named "one transaction"
  later       dashed outline, named "later, in a worker": work that runs asynchronously
  lock        dotted outline, named "under lock ..."
  calc        white box holding the computation itself (formula-like)
  step        white box holding a plain step name
  effect      "verb  Noun" box: what changes in the world (writes, deletes, enqueues, publishes)
  store       where state lives (Postgres table, Redis)
  arrows carry the *value names* that flow; branch arrows carry the condition
"""
import html

FONT = "Inter, Helvetica, Arial, sans-serif"
MONO = "'DejaVu Sans Mono', Menlo, monospace"
INK, INK2, INK3, LINE = "#1b1b1f", "#52525b", "#8b8b93", "#cfcfc9"
FILL, FILL2 = "#f4f4f1", "#ebebe7"
ASYNC, WRITE, EXT = "#c2410c", "#4338ca", "#a16207"

e = html.escape


class Sheet:
    def __init__(self, w, h, title, subtitle):
        self.w, self.h = w, h
        self.out = []
        self.text(32, 44, title, 22, INK, weight=700)
        self.text(32, 70, subtitle, 13.5, INK3)

    # --- primitives -----------------------------------------------------
    def text(self, x, y, s, size=12, fill=INK, weight=400, anchor="start", mono=False, italic=False):
        fam = MONO if mono else FONT
        st = ' font-style="italic"' if italic else ""
        self.out.append(f'<text x="{x}" y="{y}" font-family="{fam}" font-size="{size}" fill="{fill}" font-weight="{weight}" text-anchor="{anchor}"{st} xml:space="preserve">{e(s)}</text>')

    def rect(self, x, y, w, h, fill="#fff", stroke=LINE, sw=1.2, r=8, dash=None):
        d = f' stroke-dasharray="{dash}"' if dash else ""
        self.out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}"{d}/>')

    # --- panels -----------------------------------------------------------
    def panel(self, x, y, w, h, n, name, zoom):
        self.rect(x, y, w, h, fill="#fbfbf9", stroke="#e4e4e0", r=14)
        self.text(x + 20, y + 30, f"{n}  {name}", 15, INK, weight=700)
        self.text(x + w - 20, y + 30, zoom, 12, INK3, anchor="end")

    # --- vocabulary -------------------------------------------------------
    def region(self, x, y, w, h, name, kind="region", note=None):
        if kind == "loop":
            for k in (8, 4):
                self.rect(x + k, y + k, w, h, fill=FILL2, stroke=LINE, r=10)
            self.rect(x, y, w, h, fill=FILL, stroke=LINE, r=10)
        elif kind == "txn":
            self.rect(x, y, w, h, fill="#fff", stroke=INK2, sw=2.2, r=10)
        elif kind == "later":
            self.rect(x, y, w, h, fill="#fff7f2", stroke=ASYNC, sw=1.5, r=10, dash="6 4")
        elif kind == "lock":
            self.rect(x, y, w, h, fill="#fff", stroke=INK3, sw=1.5, r=10, dash="2 3")
        elif kind == "plain":
            self.rect(x, y, w, h, fill="#fff", stroke=LINE, r=10)
        else:
            self.rect(x, y, w, h, fill=FILL, stroke=LINE, r=10)
        col = {"txn": INK, "later": ASYNC, "lock": INK2}.get(kind, INK2)
        if name:
            self.text(x + 12, y + 19, name, 11.5, col, weight=600)
        if note:
            self.text(x + w - 12, y + 19, note, 11, INK3, anchor="end")

    def calc(self, x, y, w, h, lines, title=None):
        self.rect(x, y, w, h, fill="#fff", stroke=LINE, r=7)
        yy = y + 18
        if title:
            self.text(x + 10, yy, title, 11, INK3, weight=600)
            yy += 17
        for ln in lines:
            self.text(x + 10, yy, ln, 12, INK, mono=True)
            yy += 17

    def step(self, x, y, w, h, s, sub=None, bold=False):
        self.rect(x, y, w, h, fill="#fff", stroke=LINE, r=7)
        cy = y + h / 2 + (-2 if sub else 4)
        self.text(x + w / 2, cy, s, 12.5, INK, weight=600 if bold else 500, anchor="middle")
        if sub:
            self.text(x + w / 2, cy + 15, sub, 10.5, INK3, anchor="middle")

    def effect(self, x, y, w, verb, noun, kind="write", h=30):
        col = {"write": WRITE, "async": ASYNC, "ext": EXT, "pub": INK2}[kind]
        dash = "5 3" if kind == "async" else None
        self.rect(x, y, w, h, fill="#fff", stroke=col, sw=1.5, r=7, dash=dash)
        self.out.append(
            f'<text x="{x + 10}" y="{y + h / 2 + 4}" font-family="{FONT}" font-size="12.5">'
            f'<tspan fill="{INK3}">{e(verb)} </tspan><tspan fill="{INK}" font-weight="600">{e(noun)}</tspan></text>')

    def store(self, x, y, w, h, name, sub=None):
        self.rect(x, y, w, h, fill=FILL2, stroke=INK3, sw=1.2, r=6)
        self.out.append(f'<line x1="{x}" y1="{y + 7}" x2="{x + w}" y2="{y + 7}" stroke="{INK3}" stroke-width="1"/>')
        self.text(x + w / 2, y + h / 2 + 7 if not sub else y + h / 2 + 2, name, 12, INK, weight=600, anchor="middle")
        if sub:
            self.text(x + w / 2, y + h / 2 + 17, sub, 10.5, INK3, anchor="middle")

    def arrow(self, pts, label=None, at=0.5, color=INK3, dash=None, lx=0, ly=-6, lcol=None, anchor="middle", sw=1.4):
        d = "M" + " L".join(f"{x},{y}" for x, y in pts)
        da = f' stroke-dasharray="{dash}"' if dash else ""
        mid = "a" + str(abs(hash(color)) % 1000)
        self.out.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{sw}"{da} marker-end="url(#{mid})"/>')
        self.markers.add((mid, color))
        if label:
            # label at the middle of the longest segment
            segs = list(zip(pts, pts[1:]))
            (x1, y1), (x2, y2) = max(segs, key=lambda s: abs(s[1][0] - s[0][0]) + abs(s[1][1] - s[0][1]))
            self.text(x1 + (x2 - x1) * at + lx, y1 + (y2 - y1) * at + ly, label, 11, lcol or INK2, anchor=anchor, italic=True)

    markers = set()

    def code(self, x, y, lines, size=11.2, lh=15.5, hl=()):
        for i, ln in enumerate(lines):
            if i in hl:
                self.rect(x - 6, y + i * lh - 11.5, 680, lh, fill="#fff4d6", stroke="none", r=2)
            self.text(x, y + i * lh, ln, size, INK if i in hl or not ln.strip().startswith("#") else INK3, mono=True)

    def svg(self):
        defs = "".join(
            f'<marker id="{m}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            f'<path d="M0,0 L10,5 L0,10 z" fill="{c}"/></marker>' for m, c in self.markers)
        return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" viewBox="0 0 {self.w} {self.h}">'
                f'<defs>{defs}</defs><rect width="100%" height="100%" fill="#ffffff"/>' + "".join(self.out) + "</svg>")
