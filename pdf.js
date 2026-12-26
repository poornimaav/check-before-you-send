// Reads a PDF and lists what a recipient could find in it.
// It follows the drawing instructions on each page and remembers the order in which
// text and boxes are painted, so it can tell when text sits underneath a box.
'use strict';

const latin1 = new TextDecoder('windows-1252');
const DELIM = /[ \t\n\f\r\0()<>[\]{}/%]/; // not \s, which also matches bytes that PDF treats as letters

class PdfStream { constructor(dict, start, end) { this.dict = dict; this.start = start; this.end = end; } }
class PdfRef { constructor(n) { this.n = n; } }
class PdfString { constructor(s) { this.s = s; } }
class PdfWord { constructor(w) { this.w = w; } } // an operator or keyword

// Turns bytes (held as a string, one character per byte) into PDF values.
class Lexer {
  constructor(s, pos = 0) { this.s = s; this.p = pos; }
  space() {
    const s = this.s;
    for (;;) {
      const c = s.charCodeAt(this.p);
      if (c === 32 || c === 10 || c === 13 || c === 9 || c === 0 || c === 12) this.p++;
      else if (c === 37) { while (this.p < s.length && s[this.p] !== '\n' && s[this.p] !== '\r') this.p++; }
      else return;
    }
  }
  // refs: whether "12 0 R" can appear (yes in objects, no in page content)
  next(refs = true, depth = 0) {
    this.space();
    const s = this.s, c = s[this.p];
    if (c === undefined) return undefined;
    if (depth > 100) throw new Error('nested too deeply');
    if (c === '/') {
      let e = this.p + 1;
      while (e < s.length && !DELIM.test(s[e]) && s[e] !== '\0') e++;
      const name = s.slice(this.p, e).replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
      this.p = e;
      return name;
    }
    if (c === '(') return this.literal();
    if (c === '<') {
      if (s[this.p + 1] === '<') {
        this.p += 2;
        const d = Object.create(null);
        for (;;) {
          this.space();
          if (this.p >= s.length) return d;
          if (s.startsWith('>>', this.p)) { this.p += 2; return d; }
          const k = this.next(refs, depth + 1);
          this.space();
          if (s.startsWith('>>', this.p)) { this.p += 2; return d; }
          const v = this.next(refs, depth + 1);
          if (typeof k === 'string') d[k.slice(1)] = v;
        }
      }
      const e = s.indexOf('>', this.p);
      const end = e < 0 ? s.length : e;
      let hex = s.slice(this.p + 1, end).replace(/[^0-9a-f]/gi, '');
      if (hex.length % 2) hex += '0';
      this.p = end + 1;
      return new PdfString(hex.replace(/../g, h => String.fromCharCode(parseInt(h, 16))));
    }
    if (c === '[') {
      this.p++;
      const a = [];
      for (;;) {
        this.space();
        if (this.p >= s.length) return a;
        if (s[this.p] === ']') { this.p++; return a; }
        a.push(this.next(refs, depth + 1));
      }
    }
    if (c === ')' || c === '>' || c === ']' || c === '{' || c === '}') { this.p++; return new PdfWord(c); }
    let e = this.p;
    while (e < s.length && !DELIM.test(s[e]) && s[e] !== '\0') e++;
    const w = s.slice(this.p, e);
    this.p = e;
    if (/^[-+.\d]/.test(w)) {
      if (refs && /^\d+$/.test(w)) {
        const m = /^\s+\d+\s+R(?![\w])/.exec(s.slice(e, e + 24));
        if (m) { this.p = e + m[0].length; return new PdfRef(+w); }
      }
      const n = parseFloat(w.replace(/^--/, '-'));
      return isNaN(n) ? 0 : n;
    }
    return w === 'true' ? true : w === 'false' ? false : w === 'null' ? null : new PdfWord(w);
  }
  literal() {
    const s = this.s;
    let out = '', depth = 1;
    for (this.p++; this.p < s.length; this.p++) {
      let c = s[this.p];
      if (c === '\\') {
        c = s[++this.p];
        const oct = /^[0-7]{1,3}/.exec(s.slice(this.p, this.p + 3));
        if (oct) { out += String.fromCharCode(parseInt(oct[0], 8) & 255); this.p += oct[0].length - 1; }
        else if (c === '\r') { if (s[this.p + 1] === '\n') this.p++; }
        else if (c !== '\n') out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] || c;
      } else if (c === '(') { depth++; out += c; }
      else if (c === ')') { if (!--depth) { this.p++; break; } out += c; }
      else out += c;
    }
    return new PdfString(out);
  }
}

const toBinary = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768)); return s; };
const toBytes = s => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
const utf16 = s => { let o = ''; for (let i = 0; i + 1 < s.length; i += 2) o += String.fromCharCode(s.charCodeAt(i) << 8 | s.charCodeAt(i + 1)); return o; };

function humanText(v) {
  const s = v instanceof PdfString ? v.s : typeof v === 'string' ? v : '';
  if (s.startsWith('\xFE\xFF')) return utf16(s.slice(2));
  if (s.startsWith('\xFF\xFE')) return new TextDecoder('utf-16le').decode(toBytes(s.slice(2)));
  if (s.startsWith('\xEF\xBB\xBF')) return new TextDecoder().decode(toBytes(s.slice(3)));
  return latin1.decode(toBytes(s));
}

function lzw(src, early) {
  const out = [];
  let dict = [], width = 9, buf = 0, cnt = 0, prev = null;
  const reset = () => { dict = []; for (let i = 0; i < 256; i++) dict.push([i]); dict.push(null, null); width = 9; prev = null; };
  reset();
  for (const b of src) {
    buf = (buf << 8 | b) & 0xffffff; cnt += 8;
    if (cnt < width) continue;
    const code = buf >> (cnt - width) & ((1 << width) - 1);
    cnt -= width;
    if (code === 256) { reset(); continue; }
    if (code === 257) break;
    const entry = dict[code] || (prev && [...prev, prev[0]]);
    if (!entry) throw new Error('bad LZW data');
    for (const x of entry) out.push(x);
    if (prev) dict.push([...prev, entry[0]]);
    prev = entry;
    const n = dict.length + early;
    width = n >= 2048 ? 12 : n >= 1024 ? 11 : n >= 512 ? 10 : 9;
  }
  return Uint8Array.from(out);
}

function ascii85(s) {
  const out = [];
  let group = [];
  for (const c of s.replace(/^\s*<~/, '')) {
    if (c === '~') break;
    if (c === 'z' && !group.length) { out.push(0, 0, 0, 0); continue; }
    if (c < '!' || c > 'u') continue;
    group.push(c.charCodeAt(0) - 33);
    if (group.length === 5) { const n = group.reduce((a, d) => a * 85 + d, 0); out.push(n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255); group = []; }
  }
  if (group.length > 1) {
    const k = group.length - 1;
    while (group.length < 5) group.push(84);
    const n = group.reduce((a, d) => a * 85 + d, 0);
    out.push(...[n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255].slice(0, k), ...(k > 3 ? [n & 255] : []));
  }
  return Uint8Array.from(out);
}

function undoPredictor(data, parms) {
  const kind = parms.Predictor || 1;
  if (kind === 1) return data;
  if (kind < 10) throw new Error('unsupported predictor');
  const bpp = Math.max(1, (parms.Colors || 1) * (parms.BitsPerComponent || 8) >> 3);
  const row = ((parms.Colors || 1) * (parms.BitsPerComponent || 8) * (parms.Columns || 1) + 7) >> 3;
  const rows = Math.floor(data.length / (row + 1)), out = new Uint8Array(rows * row);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (row + 1)], from = r * (row + 1) + 1, to = r * row;
    for (let i = 0; i < row; i++) {
      const a = i >= bpp ? out[to + i - bpp] : 0, b = r ? out[to + i - row] : 0, c = r && i >= bpp ? out[to + i - row - bpp] : 0;
      let add = 0;
      if (type === 1) add = a; else if (type === 2) add = b; else if (type === 3) add = a + b >> 1;
      else if (type === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[to + i] = data[from + i] + add;
    }
  }
  return out;
}

class Pdf {
  constructor(bytes) {
    this.bytes = bytes;
    this.s = toBinary(bytes);
    this.objects = new Map();
    this.trailer = Object.create(null);
    this.unread = 0;
    this.replaced = 0;
    this.scan();
  }

  // Reads every object in file order, so a later saved version replaces an earlier one.
  // This also copes with damaged files whose index is wrong.
  scan() {
    const s = this.s, re = /(\d+)\s+\d+\s+obj\b|\btrailer\b/g;
    const packed = [];
    let m;
    while ((m = re.exec(s))) {
      const lex = new Lexer(s, re.lastIndex);
      let v;
      try { v = lex.next(); } catch { continue; }
      if (!m[1]) { if (v && v.Root) Object.assign(this.trailer, v); continue; }
      lex.space();
      if (s.startsWith('stream', lex.p) && v && typeof v === 'object') {
        let start = lex.p + 6;
        if (s[start] === '\r') start++;
        if (s[start] === '\n') start++;
        let end = typeof v.Length === 'number' ? start + v.Length : -1;
        if (end < 0 || !/^\s*endstream/.test(s.slice(end, end + 14))) {
          end = s.indexOf('endstream', start);
          if (end < 0) end = s.length;
        }
        v = new PdfStream(v, start, end);
        re.lastIndex = end;
        if (v.dict.Type === '/ObjStm') packed.push(v);
        if (v.dict.Type === '/XRef' && v.dict.Root) Object.assign(this.trailer, v.dict);
      } else re.lastIndex = Math.max(lex.p, re.lastIndex);
      if (this.objects.has(+m[1])) this.replaced++;
      this.objects.set(+m[1], { v, at: m.index });
    }
    if (this.trailer.Encrypt) return;
    for (const box of packed) {
      let text;
      try { text = toBinary(this.data(box)); } catch { this.unread++; continue; }
      const head = new Lexer(text), base = this.get(box.dict.First) || 0, list = [];
      for (let i = 0; i < (this.get(box.dict.N) || 0); i++) { const n = head.next(false), at = head.next(false); if (at === undefined) break; list.push([n, at]); }
      for (const [n, offset] of list) {
        const old = this.objects.get(n);
        if (old && old.at > box.start) continue;
        try { this.objects.set(n, { v: new Lexer(text, base + offset).next(), at: box.start }); } catch { /* skip a broken object */ }
      }
    }
    if (!this.trailer.Root) for (const [n, o] of this.objects) if (o.v && o.v.Type === '/Catalog') this.trailer.Root = new PdfRef(n);
  }

  get(v) {
    for (let i = 0; v instanceof PdfRef && i < 20; i++) v = this.objects.has(v.n) ? this.objects.get(v.n).v : null;
    return v;
  }
  dict(v) { v = this.get(v); return v instanceof PdfStream ? v.dict : v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof PdfString) && !(v instanceof PdfWord) ? v : Object.create(null); }
  list(v) { v = this.get(v); return Array.isArray(v) ? v.map(x => this.get(x)) : []; }

  data(stream) {
    const d = stream.dict;
    let data = this.bytes.subarray(stream.start, stream.end);
    const f = this.get(d.Filter || d.F), filters = Array.isArray(f) ? f.map(x => this.get(x)) : f ? [f] : [];
    const p = this.get(d.DecodeParms || d.DP), parms = Array.isArray(p) ? p : [p];
    filters.forEach((name, i) => {
      const parm = {};
      for (const [k, v] of Object.entries(this.dict(parms[i]))) parm[k] = this.get(v);
      if (name === '/FlateDecode' || name === '/Fl') data = undoPredictor(inflate(data.subarray(2)), parm);
      else if (name === '/LZWDecode' || name === '/LZW') data = undoPredictor(lzw(data, parm.EarlyChange === 0 ? 0 : 1), parm);
      else if (name === '/ASCII85Decode' || name === '/A85') data = ascii85(toBinary(data));
      else if (name === '/ASCIIHexDecode' || name === '/AHx') data = toBytes(new Lexer('<' + toBinary(data).split('>')[0] + '>').next().s);
      else throw new Error('unsupported filter ' + name);
    });
    return data;
  }

  pages() {
    const out = [], seen = new Set();
    const walk = (ref, up) => {
      const node = this.get(ref);
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      const own = { ...up };
      for (const k of ['Resources', 'MediaBox', 'CropBox']) if (node[k] !== undefined) own[k] = node[k];
      const kids = this.get(node.Kids);
      if (Array.isArray(kids)) for (const k of kids) walk(k, own);
      else out.push({ ...own, node });
    };
    walk(this.dict(this.trailer.Root).Pages, {});
    return out;
  }
}

// ---------------------------------------------------------------- fonts

const GLYPHS = { space: ' ', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', hyphen: '-', minus: '-', endash: '–', emdash: '—', period: '.', comma: ',', colon: ':', semicolon: ';', slash: '/', at: '@', underscore: '_', parenleft: '(', parenright: ')', bracketleft: '[', bracketright: ']', quoteright: '’', quoteleft: '‘', quotedblleft: '“', quotedblright: '”', quotesingle: "'", quotedbl: '"', plus: '+', equal: '=', percent: '%', ampersand: '&', numbersign: '#', dollar: '$', sterling: '£', Euro: '€', exclam: '!', question: '?', asterisk: '*', bar: '|', bullet: '•', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const glyphText = g => GLYPHS[g] || (/^[A-Za-z]$/.test(g) ? g : /^uni[0-9A-F]{4}/i.test(g) ? String.fromCharCode(parseInt(g.slice(3, 7), 16)) : '\uFFFD');

function readCMap(text) {
  const map = new Map(), lex = new Lexer(text);
  const num = s => { let n = 0; for (const c of s) n = n * 256 + c.charCodeAt(0); return n; };
  let args = [], v;
  while ((v = lex.next(false)) !== undefined) {
    if (!(v instanceof PdfWord)) { args.push(v); continue; }
    if (v.w === 'endbfchar') for (let i = 0; i + 1 < args.length; i += 2) { if (args[i] instanceof PdfString && args[i + 1] instanceof PdfString) map.set(num(args[i].s), utf16(args[i + 1].s)); }
    if (v.w === 'endbfrange') for (let i = 0; i + 2 < args.length; i += 3) {
      if (!(args[i] instanceof PdfString) || !(args[i + 1] instanceof PdfString)) continue;
      const a = num(args[i].s), b = Math.min(num(args[i + 1].s), a + 65535), to = args[i + 2];
      for (let k = a; k <= b; k++) {
        if (Array.isArray(to)) { if (to[k - a]) map.set(k, utf16(to[k - a].s)); }
        else if (to instanceof PdfString) { const t = utf16(to.s); map.set(k, t.slice(0, -1) + String.fromCharCode(t.charCodeAt(t.length - 1) + k - a)); }
      }
    }
    args = [];
  }
  return map;
}

function loadFont(pdf, ref) {
  const f = pdf.dict(ref), font = { wide: f.Subtype === '/Type0', scale: 0.001, widths: new Map(), missing: 500, map: new Map(), names: new Map(), encoding: latin1 };
  const uni = pdf.get(f.ToUnicode);
  if (uni instanceof PdfStream) try { font.map = readCMap(toBinary(pdf.data(uni))); } catch { /* fall back to the encoding */ }
  if (font.wide) {
    const d = pdf.dict(pdf.list(f.DescendantFonts)[0]), w = pdf.list(d.W);
    font.missing = pdf.get(d.DW) ?? 1000;
    for (let i = 0; i < w.length;) {
      if (Array.isArray(w[i + 1])) { w[i + 1].forEach((x, k) => font.widths.set(w[i] + k, pdf.get(x))); i += 2; }
      else { for (let k = w[i]; k <= Math.min(w[i + 1], w[i] + 65535); k++) font.widths.set(k, w[i + 2]); i += 3; }
    }
    return font;
  }
  const start = pdf.get(f.FirstChar) || 0;
  pdf.list(f.Widths).forEach((x, k) => font.widths.set(start + k, x));
  font.missing = pdf.get(pdf.dict(f.FontDescriptor).MissingWidth) || 500;
  if (f.Subtype === '/Type3') font.scale = Math.abs(pdf.list(f.FontMatrix)[0]) || 0.001;
  const enc = pdf.get(f.Encoding), base = typeof enc === 'string' ? enc : pdf.get(pdf.dict(enc).BaseEncoding);
  if (base === '/MacRomanEncoding') font.encoding = new TextDecoder('macintosh');
  let code = 0;
  for (const x of pdf.list(pdf.dict(enc).Differences)) typeof x === 'number' ? code = x : font.names.set(code++, String(x).slice(1));
  return font;
}

// ---------------------------------------------------------------- drawing

const IDENTITY = [1, 0, 0, 1, 0, 0];
const times = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const move = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boxOf = pts => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const [x, y] of pts) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; } return [a, b, c, d]; };
const overlap = (a, b) => b ? [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])] : a;
const holds = (b, x, y) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
const area = b => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const boxCorners = ([a, b, c, d]) => [[a, b], [c, b], [c, d], [a, d]];
const isDark = c => !!c && 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2] < 0.35;
const isNear = (a, b) => !!a && !!b && Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 0.06;
const rgb = v => v.length === 1 ? [v[0], v[0], v[0]] : v.length === 3 ? v : v.length === 4 ? [0, 1, 2].map(i => (1 - Math.min(1, v[i])) * (1 - Math.min(1, v[3]))) : null;

// Is a point inside a filled outline? Holes count as outside.
function insideLoops(loops, x, y, evenOdd) {
  let wind = 0;
  for (const p of loops) for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[j], [bx, by] = p[i];
    if (ay > y !== by > y && x < ax + (y - ay) / (by - ay) * (bx - ax)) wind += evenOdd || by > ay ? 1 : -1;
  }
  return evenOdd ? wind % 2 === 1 : wind !== 0;
}
function nearLines(lines, x, y, reach) {
  for (const p of lines) for (let i = 1; i < p.length; i++) {
    const [ax, ay] = p[i - 1], dx = p[i][0] - ax, dy = p[i][1] - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
    if (Math.hypot(x - ax - t * dx, y - ay - t * dy) <= reach) return true;
  }
  return false;
}
const covers = (s, x, y) => holds(s.box, x, y) && (!s.hit || s.hit(x, y));
// Straight pieces that follow a Bezier curve from a to d.
const curve = (a, b, c, d) => [1, 2, 3, 4, 5, 6, 7, 8].map(i => { const t = i / 8, u = 1 - t; return [0, 1].map(k => u * u * u * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t * t * t * d[k]); });

// Paints one page, then anything added on top in a PDF reader. Returns the letters and the boxes, each numbered in painting order.
function paint(pdf, page, added) {
  const letters = [], shapes = []; // shape.kind: 'fill', 'picture' or 'other' (colour unknown)
  let order = 0;
  const fonts = new Map(), open = new Set(); // drawings being painted, so one cannot contain itself

  const run = (code, resources, start, depth) => {
    const res = pdf.dict(resources), lex = new Lexer(code), stack = [];
    let g = { ...start }, args = [], tm = IDENTITY, line = IDENTITY;
    let subpaths = [], clipNext = false;
    const lookup = (kind, name) => typeof name === 'string' ? pdf.dict(res[kind])[name.slice(1)] : null;
    const device = pts => pts.map(([x, y]) => move(g.ctm, x, y));

    const colour = (space, v) => {
      let cs = pdf.get(lookup('ColorSpace', space)) || space;
      let kind = Array.isArray(cs) ? pdf.get(cs[0]) : cs;
      if (kind === '/Separation') { const name = pdf.get(cs[1]); return name === '/Black' || name === '/All' ? rgb([1 - v[0]]) : null; }
      if (kind === '/Indexed' || kind === '/Pattern' || kind === '/DeviceN' || kind === '/Lab') return null;
      return rgb(v);
    };
    const addShape = (box, hit, color, alpha) => shapes.push({
      kind: color ? 'fill' : 'other', box: overlap(box, g.clip), hit, color, alpha, blend: g.blend, order: ++order });
    const fillShape = evenOdd => {
      const loops = subpaths.filter(s => s.pts.length > 2).map(s => device(s.pts));
      if (loops.length) addShape(boxOf(loops.flat()), (x, y) => insideLoops(loops, x, y, evenOdd), g.fill, g.alpha);
    };
    const strokeShape = () => { // a thick pen or marker line hides text just like a box
      const half = g.width * Math.sqrt(Math.abs(g.ctm[0] * g.ctm[3] - g.ctm[1] * g.ctm[2])) / 2;
      const lines = subpaths.filter(s => s.pts.length > 1).map(s => device(s.pts));
      if (half < 1.5 || !lines.length) return;
      const b = boxOf(lines.flat());
      addShape([b[0] - half, b[1] - half, b[2] + half, b[3] + half], (x, y) => nearLines(lines, x, y, half), g.stroke, g.strokeAlpha);
    };
    const endPath = () => {
      if (clipNext && subpaths.length) g.clip = overlap(boxOf(device(subpaths.flatMap(s => s.pts))), g.clip);
      clipNext = false; subpaths = [];
    };
    const showText = str => {
      const f = g.font;
      if (!f || !(str instanceof PdfString)) return;
      const step = f.wide ? 2 : 1;
      for (let i = 0; i + step <= str.s.length; i += step) {
        const code = f.wide ? str.s.charCodeAt(i) << 8 | str.s.charCodeAt(i + 1) : str.s.charCodeAt(i);
        let text = f.map.get(code);
        if (text === undefined) text = f.wide ? '\uFFFD' : f.names.has(code) ? glyphText(f.names.get(code)) : f.encoding.decode(Uint8Array.of(code));
        const w = (f.widths.get(code) ?? f.missing) * f.scale * g.size;
        const m = times(tm, g.ctm), a = move(m, 0, g.rise), b = move(m, w * g.stretch, g.rise), mid = move(m, w * g.stretch / 2, g.rise + g.size * 0.3);
        const size = Math.hypot(m[2], m[3]) * Math.abs(g.size);
        const inClip = !g.clip || holds(g.clip, mid[0], mid[1]);
        letters.push({ text, x: mid[0], y: mid[1], from: a, to: b, size, color: g.mode === 1 ? g.stroke : g.fill, ghost: g.mode === 3 || g.mode === 7, inClip, low: move(m, w * g.stretch / 2, g.rise + g.size * 0.08), high: move(m, w * g.stretch / 2, g.rise + g.size * 0.42), order: ++order });
        const advance = (w + g.charSpace + (step === 1 && code === 32 ? g.wordSpace : 0)) * g.stretch;
        tm = times([1, 0, 0, 1, advance, 0], tm);
      }
    };
    const nextLine = (x, y) => { line = times([1, 0, 0, 1, x, y], line); tm = line; };

    let v;
    while ((v = lex.next(false)) !== undefined) {
      if (!(v instanceof PdfWord)) { args.push(v); continue; }
      const a = args, last = subpaths[subpaths.length - 1];
      args = [];
      switch (v.w) {
        case 'q': stack.push({ ...g }); break;
        case 'Q': if (stack.length) g = stack.pop(); break;
        case 'cm': if (a.length === 6) g.ctm = times(a, g.ctm); break;
        case 'w': g.width = a[0]; break;
        case 'gs': {
          const e = pdf.dict(lookup('ExtGState', a[0]));
          if (e.ca !== undefined) g.alpha = pdf.get(e.ca);
          if (e.CA !== undefined) g.strokeAlpha = pdf.get(e.CA);
          if (e.BM !== undefined) { const b = pdf.get(e.BM); g.blend = Array.isArray(b) ? pdf.get(b[0]) : b; }
          if (e.Font) { const [ref, size] = pdf.get(e.Font); g.font = loadFont(pdf, ref); g.size = size; }
          break;
        }
        case 'm': subpaths.push({ pts: [a] }); break;
        case 'l': if (last) last.pts.push(a); break;
        case 'c': if (last) { last.pts.push(...curve(last.pts[last.pts.length - 1], a.slice(0, 2), a.slice(2, 4), a.slice(4, 6))); } break;
        case 'v': case 'y': if (last) { const from = last.pts[last.pts.length - 1], to = a.slice(2, 4); last.pts.push(...curve(from, v.w === 'v' ? from : a.slice(0, 2), v.w === 'v' ? a.slice(2, 4) : to, to)); } break;
        case 'h': if (last) last.pts.push(last.pts[0]); break;
        case 're': { const [x, y, w, h] = a; subpaths.push({ pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]] }); break; }
        case 'f': case 'F': case 'f*': fillShape(v.w === 'f*'); endPath(); break;
        case 'B': case 'B*': case 'b': case 'b*': fillShape(v.w[1] === '*'); strokeShape(); endPath(); break;
        case 'S': case 's': strokeShape(); endPath(); break;
        case 'n': endPath(); break;
        case 'W': case 'W*': clipNext = true; break;
        case 'sh': shapes.push({ kind: 'other', box: g.clip || page.box, order: ++order }); break;
        case 'g': case 'rg': case 'k': g.space = '/Device'; g.fill = rgb(a); break;
        case 'G': case 'RG': case 'K': g.strokeSpace = '/Device'; g.stroke = rgb(a); break;
        case 'cs': g.space = a[0]; g.fill = colour(a[0], [0]) && [0, 0, 0]; break;
        case 'CS': g.strokeSpace = a[0]; g.stroke = [0, 0, 0]; break;
        case 'sc': case 'scn': g.fill = colour(g.space, a); break;
        case 'SC': case 'SCN': g.stroke = colour(g.strokeSpace, a); break;
        case 'BT': tm = line = IDENTITY; break;
        case 'Tf': {
          const ref = lookup('Font', a[0]), key = ref instanceof PdfRef ? ref.n : ref;
          if (!fonts.has(key)) fonts.set(key, loadFont(pdf, ref));
          g.font = fonts.get(key); g.size = a[1]; break;
        }
        case 'Tc': g.charSpace = a[0]; break;
        case 'Tw': g.wordSpace = a[0]; break;
        case 'Tz': g.stretch = a[0] / 100; break;
        case 'TL': g.leading = a[0]; break;
        case 'Ts': g.rise = a[0]; break;
        case 'Tr': g.mode = a[0]; break;
        case 'Td': nextLine(a[0], a[1]); break;
        case 'TD': g.leading = -a[1]; nextLine(a[0], a[1]); break;
        case 'Tm': if (a.length === 6) tm = line = a; break;
        case 'T*': nextLine(0, -g.leading); break;
        case 'Tj': showText(a[0]); break;
        case "'": nextLine(0, -g.leading); showText(a[0]); break;
        case '"': g.wordSpace = a[0]; g.charSpace = a[1]; nextLine(0, -g.leading); showText(a[2]); break;
        case 'TJ': for (const x of a[0] || []) typeof x === 'number' ? tm = times([1, 0, 0, 1, -x / 1000 * g.size * g.stretch, 0], tm) : showText(x); break;
        case 'BI': { // skip an inline picture
          const rest = /\sEI(?=\s|$)/g;
          const id = code.indexOf('ID', lex.p);
          rest.lastIndex = id < 0 ? lex.p : id + 2;
          const m = rest.exec(code);
          lex.p = m ? m.index + 3 : code.length;
          break;
        }
        case 'Do': {
          const x = pdf.get(lookup('XObject', a[0]));
          if (!(x instanceof PdfStream)) break;
          if (x.dict.Subtype === '/Image') {
            const clear = x.dict.SMask || x.dict.Mask || pdf.get(x.dict.ImageMask);
            shapes.push({ kind: clear ? 'other' : 'picture', box: overlap(boxOf(boxCorners([0, 0, 1, 1]).map(([p, q]) => move(g.ctm, p, q))), g.clip), alpha: g.alpha, order: ++order });
          } else if (x.dict.Subtype === '/Form' && depth < 12 && !open.has(x)) {
            const m = pdf.list(x.dict.Matrix), ctm = m.length === 6 ? times(m, g.ctm) : g.ctm, bbox = pdf.list(x.dict.BBox);
            const clipBox = bbox.length === 4 ? overlap(boxOf(boxCorners(bbox).map(([p, q]) => move(ctm, p, q))), g.clip) : g.clip;
            let inner;
            try { inner = toBinary(pdf.data(x)); } catch { pdf.unread++; break; }
            open.add(x);
            run(inner, x.dict.Resources || resources, { ...g, ctm, clip: clipBox }, depth + 1);
            open.delete(x);
          }
          break;
        }
      }
    }
  };

  const contents = pdf.get(page.node.Contents), streams = (Array.isArray(contents) ? contents : [contents]).map(c => pdf.get(c)).filter(c => c instanceof PdfStream);
  let code = '';
  for (const s of streams) try { code += toBinary(pdf.data(s)) + '\n'; } catch { pdf.unread++; }
  const start = { ctm: IDENTITY, clip: null, fill: [0, 0, 0], stroke: [0, 0, 0], space: '/DeviceGray', strokeSpace: '/DeviceGray', alpha: 1, strokeAlpha: 1, blend: '/Normal', width: 1, font: null, size: 1, charSpace: 0, wordSpace: 0, stretch: 1, leading: 0, rise: 0, mode: 0 };
  run(code, page.Resources, start, 0);
  const pageLetters = letters.length;
  for (const { look, rect, type } of added) {
    const box = pdf.list(look.dict.BBox), m = pdf.list(look.dict.Matrix), own = m.length === 6 ? m : IDENTITY;
    if (box.length !== 4) continue;
    const from = boxOf(boxCorners(box).map(([x, y]) => move(own, x, y))), sx = (rect[2] - rect[0]) / (from[2] - from[0] || 1), sy = (rect[3] - rect[1]) / (from[3] - from[1] || 1);
    const before = shapes.length;
    try { run(toBinary(pdf.data(look)), look.dict.Resources, { ...start, clip: rect, ctm: times(own, [sx, 0, 0, sy, rect[0] - from[0] * sx, rect[1] - from[1] * sy]) }, 1); } catch { pdf.unread++; }
    if (type === '/Highlight') for (const s of shapes.slice(before)) s.blend = '/Multiply';
  }
  letters.length = pageLetters; // the text of notes is listed separately
  return { letters, shapes };
}

// Joins letters back into readable text.
function join(letters) {
  let out = '', prev = null;
  for (const l of letters) {
    if (prev) {
      const gap = Math.hypot(l.from[0] - prev.to[0], l.from[1] - prev.to[1]);
      if (gap > Math.max(1, prev.size) * 0.2 && !/\s$/.test(out) && !/^\s/.test(l.text)) out += ' ';
    }
    out += l.text; prev = l;
  }
  return out.trim();
}
const readable = t => (t.match(/[\p{L}\p{N}]/gu) || []).length;

// ---------------------------------------------------------------- the checks

async function checkPdf(bytes, add, notes) {
  const pdf = new Pdf(bytes);
  if (pdf.trailer.Encrypt) throw new CannotCheck('This PDF is protected, so its contents could not be checked. Check a copy saved without a password or restrictions.');
  const pages = pdf.pages();
  if (!pages.length) throw new CannotCheck('This PDF is damaged or incomplete, so it could not be checked.');

  const covered = [], sameColour = [], outside = [], comments = [], marks = [], fields = [], attached = new Set();
  const attach = spec => { const d = pdf.dict(spec); if (d.EF) attached.add(clip(humanText(pdf.get(d.UF)) || humanText(pdf.get(d.F)) || 'unnamed file')); };
  let letterCount = 0, garbled = 0, ghosts = 0;

  for (let i = 0; i < pages.length; i++) {
    if (i % 10 === 9) await new Promise(r => setTimeout(r)); // keep the page responsive
    const page = pages[i], label = `Page ${i + 1}`;
    const norm = v => { const b = pdf.list(v); return b.length === 4 ? [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])] : null; };
    page.box = norm(page.CropBox) || norm(page.MediaBox) || [0, 0, 612, 792];
    // Pen strokes, boxes, stamps and highlights added in a PDF reader sit on top of the page.
    const added = [], plain = [], redact = [];
    for (const a of pdf.list(page.node.Annots).map(x => pdf.dict(x))) {
      const type = pdf.get(a.Subtype), rect = norm(a.Rect), text = clip(humanText(pdf.get(a.Contents)));
      const hidden = !!((pdf.get(a.F) || 0) & 2);
      if (type === '/FileAttachment') attach(a.FS);
      if (type === '/Widget') {
        const parent = pdf.dict(a.Parent), value = clip(humanText(pdf.get(a.V)) || humanText(pdf.get(parent.V)));
        if (hidden && value && pdf.get(a.FT ?? parent.FT) === '/Tx') fields.push(`${label}, "${clip(humanText(pdf.get(a.T)) || humanText(pdf.get(parent.T)) || 'field', 40)}": ${value}`);
        continue;
      }
      if (type === '/Link' || type === '/Popup') continue;
      if (text) comments.push(`${label}, ${clip(humanText(pdf.get(a.T))) || 'someone'}: "${text}"`);
      if (!rect || hidden) continue;
      if (type === '/Redact') { redact.push(rect); continue; }
      if (type === '/Text' || type === '/FileAttachment' || type === '/Sound') continue; // small icons
      let look = pdf.get(pdf.dict(a.AP).N);
      if (look && !(look instanceof PdfStream)) look = pdf.get(pdf.dict(look)[String(pdf.get(a.AS)).slice(1)]);
      if (look instanceof PdfStream) { added.push({ look, rect, type }); continue; }
      const alpha = pdf.get(a.CA) ?? 1;
      if (type === '/Square' && a.IC) { const c = rgb(pdf.list(a.IC)); if (c) plain.push({ kind: 'fill', box: rect, color: c, alpha, order: Infinity }); }
      if (type === '/Highlight') { const c = rgb(pdf.list(a.C)); if (isDark(c)) plain.push({ kind: 'fill', box: rect, color: c, alpha, order: Infinity }); }
    }

    let letters, shapes;
    try { ({ letters, shapes } = paint(pdf, page, added)); } catch (e) { if (e instanceof CannotCheck) throw e; pdf.unread++; continue; }
    shapes.push(...plain);
    for (const rect of redact) marks.push([label, rect, letters]);
    letterCount += letters.length;
    const pageArea = area(page.box), media = norm(page.MediaBox) || page.box;
    const solid = shapes.filter(s => area(s.box) > 4 && (s.alpha ?? 1) > 0.9 &&
      (s.kind === 'fill' && (isDark(s.color) || !s.blend || s.blend === '/Normal') || s.kind === 'picture' && area(s.box) < pageArea * 0.8));
    const under = new Map(), matched = [], off = [];
    for (const l of letters) {
      if (l.text === '\uFFFD') garbled++;
      if (l.ghost) ghosts++;
      if (!holds(page.box, l.x, l.y)) { if (holds([media[0] - 5000, media[1] - 5000, media[2] + 5000, media[3] + 5000], l.x, l.y)) off.push(l); continue; }
      if (!l.inClip) continue;
      // Scanned pages carry an invisible copy of their text, so for those the order does not matter.
      // A line through or under a word leaves it readable, so check near the top and bottom too.
      const over = ([x, y]) => solid.find(s => (l.ghost ? s.kind === 'fill' && isDark(s.color) : s.order > l.order) && covers(s, x, y));
      const box = over([l.x, l.y]);
      if (box && over(l.low) && over(l.high)) { if (!under.has(box)) under.set(box, []); under.get(box).push(l); continue; }
      if (l.ghost || !l.color) continue;
      let behind = null;
      for (const s of shapes) if (s.order < l.order && covers(s, l.x, l.y) && (!behind || s.order > behind.order)) behind = s;
      const paper = behind ? behind.kind === 'fill' && (behind.alpha ?? 1) > 0.9 ? behind.color : null : [1, 1, 1];
      if (isNear(l.color, paper)) matched.push(l);
    }
    for (const [box, list] of under) {
      const t = join(list);
      if (readable(t) || t.includes('\uFFFD')) covered.push(`${label}, under a ${box.kind === 'picture' ? 'picture' : isDark(box.color) ? 'dark box or line' : 'box'}: "${clip(t.replace(/\uFFFD+/g, '…'))}"`);
    }
    if (readable(join(matched)) > 1) sameColour.push(`${label}: "${clip(join(matched))}"`);
    if (readable(join(off)) > 1) outside.push(`${label}: "${clip(join(off))}"`);
  }

  const marked = marks.map(([label, r, letters]) => { const t = join(letters.filter(l => holds(r, l.x, l.y))); return `${label}: ${t ? `"${clip(t)}"` : 'an area is marked'}`; });
  const redo = 'Use a real redaction tool that deletes the text (such as Redact in Acrobat Pro), or remove it in the original document and export again.';
  if (covered.length) add('high', 'covered', 'Covered text that can still be read', covered, `Anyone can select and copy it. ${redo}`);
  if (marked.length) add('high', 'unapplied', 'Marked for redaction, but never applied', marked, 'In Acrobat, choose Redact > Apply, then save.');
  if (sameColour.length) add('high', 'same-colour', 'Text in the same colour as its background', sameColour, 'It looks blank but can be selected and copied. Remove it in the original document and export again.');
  if (outside.length) add('high', 'outside', 'Text outside the visible page', outside, 'Cropping a PDF only hides the edges. Print the page to a new PDF, then check that copy.');
  if (comments.length) add('high', 'comments', 'Comments and markups', comments, 'Delete the comments in your PDF reader, then save a new copy.');
  if (fields.length) add('high', 'fields', 'Hidden form fields with something in them', fields, 'Print the form to a new PDF, then check that copy.');

  const root = pdf.dict(pdf.trailer.Root);
  for (const o of pdf.objects.values()) if (o.v && o.v.Type === '/Filespec') attach(o.v);
  const tree = (node, depth = 0) => { const d = pdf.dict(node), n = pdf.list(d.Names); for (let i = 1; i < n.length; i += 2) attach(n[i]); if (depth < 20) for (const k of pdf.list(d.Kids)) tree(k, depth + 1); };
  tree(pdf.dict(root.Names).EmbeddedFiles);
  if (attached.size) add('high', 'attached', 'Files attached inside the PDF', [...attached], 'Open the Attachments panel in your PDF reader and delete them.');

  const layers = pdf.dict(pdf.dict(root.OCProperties).D), offLayers = pdf.list(layers.OFF).map(l => clip(humanText(pdf.get(pdf.dict(l).Name)) || 'unnamed layer'));
  if (offLayers.length) add('high', 'layers', 'Hidden layers', offLayers, 'Open the Layers panel to see them. Print to a new PDF to leave them out.');

  // An edit saved "on top" adds a second copy of an object and leaves the first one in place.
  if (pdf.replaced) add('low', 'versions', 'Parts of an earlier version are still inside', ['This PDF was changed after it was made, and the parts that were replaced are still in the file. Text that was removed might be recoverable.'], 'Print to a new PDF, then check that copy.');

  const details = [], info = pdf.dict(pdf.trailer.Info);
  for (const [key, name] of [['Author', 'Author'], ['Title', 'Title'], ['Subject', 'Subject'], ['Keywords', 'Keywords']]) { const v = humanText(pdf.get(info[key])).trim(); if (v && !/^\(?(unspecified|anonymous|untitled)\)?$/i.test(v)) details.push(`${name}: ${clip(v)}`); }
  const meta = pdf.get(root.Metadata);
  if (meta instanceof PdfStream && !info.Author) try {
    const xmp = new DOMParser().parseFromString(new TextDecoder().decode(pdf.data(meta)), 'application/xml');
    const who = textOf(first(xmp, 'creator'), 'li').trim();
    if (who) details.push(`Author: ${clip(who)}`);
  } catch { /* details are optional */ }
  if (details.length) add('low', 'details', 'Names and details stored in the file', details, 'In Acrobat, use File > Properties. In Word, clear the author before exporting to PDF.');

  if (pdf.unread) notes.push('Some of this PDF could not be read, so the result may be incomplete.');
  if (!letterCount) notes.push('This PDF has no text in it, only pictures or drawings. This page cannot see inside pictures.');
  else if (garbled > letterCount * 0.3) notes.push('Much of the text in this PDF is stored in a form this page cannot turn into letters. It can still tell where text is covered, but not always what it says.');
}
