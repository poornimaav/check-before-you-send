// Reads .docx, .xlsx and .pptx files and lists what a recipient could find in them.
// These files are zip archives full of XML, so this file has a small unzipper and
// one checker per format. Nothing here touches the network.
'use strict';

const MAX_PART = 300 * 1024 * 1024; // refuse absurdly large parts (zip bombs)

class CannotCheck extends Error {}

// ---------------------------------------------------------------- unzip

function huffman(lengths) {
  let max = 0;
  for (const l of lengths) if (l > max) max = l;
  if (!max) return { table: new Uint16Array(1), max: 0 };
  const count = new Uint16Array(17), next = new Uint16Array(17);
  for (const l of lengths) if (l) count[l]++;
  for (let i = 1, code = 0; i <= max; i++) next[i] = code = (code + count[i - 1]) << 1;
  const table = new Uint16Array(1 << max);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (!len) continue;
    let code = next[len]++, rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | (code & 1); code >>= 1; }
    for (let i = rev; i < table.length; i += 1 << len) table[i] = (s << 4) | len;
  }
  return { table, max };
}

const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CODE_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
let fixedTables;

// Raw DEFLATE (RFC 1951). Throws on damaged data.
function inflate(src, sizeHint) {
  let out = new Uint8Array(Math.min(sizeHint || src.length * 4 + 1024, MAX_PART)), o = 0;
  let p = 0, buf = 0, cnt = 0;
  const fill = n => {
    while (cnt < n) {
      if (p > src.length + 4) throw new Error('compressed data ends early');
      buf |= (src[p++] || 0) << cnt; cnt += 8;
    }
  };
  const bits = n => { if (!n) return 0; fill(n); const v = buf & ((1 << n) - 1); buf >>>= n; cnt -= n; return v; };
  const sym = h => {
    fill(h.max);
    const e = h.table[buf & ((1 << h.max) - 1)], len = e & 15;
    if (!len) throw new Error('bad compressed data');
    buf >>>= len; cnt -= len;
    return e >> 4;
  };
  const room = n => {
    if (o + n <= out.length) return;
    if (o + n > MAX_PART) throw new CannotCheck('This file unpacks to more data than this page can handle.');
    const bigger = new Uint8Array(Math.min(MAX_PART, Math.max(out.length * 2, o + n)));
    bigger.set(out); out = bigger;
  };
  let last;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      p -= cnt >> 3; buf = cnt = 0;
      const n = src[p] | (src[p + 1] << 8); p += 4;
      if (p + n > src.length) throw new Error('compressed data ends early');
      room(n); out.set(src.subarray(p, p + n), o); o += n; p += n;
      continue;
    }
    if (type === 3) throw new Error('bad compressed data');
    let lit, dist;
    if (type === 1) {
      if (!fixedTables) {
        const l = new Uint8Array(288).fill(8); l.fill(9, 144, 256); l.fill(7, 256, 280);
        fixedTables = [huffman(l), huffman(new Uint8Array(30).fill(5))];
      }
      [lit, dist] = fixedTables;
    } else {
      const nl = bits(5) + 257, nd = bits(5) + 1, nc = bits(4) + 4;
      const cl = new Uint8Array(19);
      for (let i = 0; i < nc; i++) cl[CODE_ORDER[i]] = bits(3);
      const ch = huffman(cl), lens = new Uint8Array(nl + nd);
      for (let i = 0; i < nl + nd;) {
        const s = sym(ch);
        if (s < 16) { lens[i++] = s; continue; }
        const prev = s === 16 ? lens[i - 1] : 0;
        let n = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7);
        while (n-- && i < nl + nd) lens[i++] = prev;
      }
      lit = huffman(lens.subarray(0, nl)); dist = huffman(lens.subarray(nl));
    }
    for (;;) {
      let s = sym(lit);
      if (s < 256) { if (o === out.length) room(1); out[o++] = s; continue; }
      if (s === 256) break;
      s -= 257;
      const len = LEN_BASE[s] + bits(LEN_EXTRA[s]);
      const d = sym(dist), back = DIST_BASE[d] + bits(DIST_EXTRA[d]);
      if (back > o) throw new Error('bad compressed data');
      room(len);
      for (let i = 0; i < len; i++, o++) out[o] = out[o - back];
    }
  } while (!last);
  return out.subarray(0, o);
}

function openZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  const stop = Math.max(0, e - 65536);
  while (e >= stop && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < stop || e < 0) throw new CannotCheck('This file is damaged or incomplete, so it could not be opened.');
  const entries = new Map();
  let p = v.getUint32(e + 16, true);
  for (let n = v.getUint16(e + 10, true); n > 0; n--) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new CannotCheck('This file is damaged, so it could not be opened.');
    const nameLen = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen)).replace(/^\//, '');
    entries.set(name, { method: v.getUint16(p + 10, true), size: v.getUint32(p + 20, true), full: v.getUint32(p + 24, true), at: v.getUint32(p + 42, true) });
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  const read = name => {
    const f = entries.get(name);
    if (!f) return null;
    if (f.full > MAX_PART) throw new CannotCheck('This file unpacks to more data than this page can handle.');
    const start = f.at + 30 + v.getUint16(f.at + 26, true) + v.getUint16(f.at + 28, true);
    const raw = bytes.subarray(start, start + f.size);
    if (f.method === 0) return raw;
    if (f.method === 8) return inflate(raw, f.full);
    throw new CannotCheck('This file uses a compression method this page cannot read.');
  };
  return { names: [...entries.keys()], read };
}

// ---------------------------------------------------------------- XML helpers

const all = (node, name) => node ? [...node.getElementsByTagNameNS('*', name)] : [];
const first = (node, name) => node ? node.getElementsByTagNameNS('*', name)[0] || null : null;
const kid = (node, name) => { for (const c of node ? node.children : []) if (c.localName === name) return c; return null; };
const at = (el, name) => { for (const a of el ? el.attributes : []) if (a.localName === name) return a.value; return null; };
// Relationship ids sit in their own namespace; slides also have a plain "id".
const relId = el => { for (const a of el.attributes) if (a.localName === 'id' && a.namespaceURI) return a.value; return null; };
const on = el => !!el && !/^(0|false|off)$/i.test(at(el, 'val') || '');
const isTrue = v => v === '1' || v === 'true';
const inside = (el, ...names) => { for (let p = el.parentElement; p; p = p.parentElement) if (names.includes(p.localName)) return p; return null; };
const textOf = (node, tag = 't') => all(node, tag).map(t => t.textContent).join('');
const clip = (s, n = 140) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

function parseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new CannotCheck('Part of this file is damaged, so it could not be checked.');
  return doc;
}

class Package {
  constructor(bytes) { this.zip = openZip(bytes); this.cache = new Map(); }
  has(name) { return this.zip.names.includes(name); }
  match(re) { return this.zip.names.filter(n => re.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })); }
  text(name) {
    const bytes = this.zip.read(name);
    if (!bytes) return null;
    const enc = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    return new TextDecoder(enc).decode(bytes);
  }
  xml(name) {
    if (!this.cache.has(name)) { const t = this.text(name); this.cache.set(name, t === null ? null : parseXml(t)); }
    return this.cache.get(name);
  }
  // Relationships of a part: id -> { type, target, external }
  rels(part) {
    const cut = part.lastIndexOf('/') + 1, dir = part.slice(0, cut), map = new Map();
    for (const r of all(this.xml(`${dir}_rels/${part.slice(cut)}.rels`), 'Relationship')) {
      const external = r.getAttribute('TargetMode') === 'External';
      let target = r.getAttribute('Target') || '';
      if (!external) {
        const path = [];
        for (const s of (target[0] === '/' ? target.slice(1) : dir + target).split('/')) s === '..' ? path.pop() : s !== '.' && path.push(s);
        target = path.join('/');
      }
      map.set(r.getAttribute('Id'), { type: (r.getAttribute('Type') || '').split('/').pop(), target, external });
    }
    return map;
  }
  related(part, type) { return [...this.rels(part).values()].filter(r => r.type === type); }
}

// ---------------------------------------------------------------- checks shared by all three formats

const INSPECT = 'File > Info > Check for Issues > Inspect Document';

function checkDetails(pkg, add) {
  const found = [], core = pkg.xml('docProps/core.xml'), app = pkg.xml('docProps/app.xml');
  const note = (label, el) => { const v = el && el.textContent.trim(); if (v && v !== 'generated by python-docx') found.push(`${label}: ${clip(v)}`); };
  note('Author', first(core, 'creator'));
  note('Last saved by', first(core, 'lastModifiedBy'));
  note('Title', first(core, 'title'));
  note('Subject', first(core, 'subject'));
  note('Keywords', first(core, 'keywords'));
  note('Comments', first(core, 'description'));
  note('Company', first(app, 'Company'));
  note('Manager', first(app, 'Manager'));
  for (const p of all(pkg.xml('docProps/custom.xml'), 'property')) note(p.getAttribute('name'), p);
  const path = at(first(pkg.xml('xl/workbook.xml'), 'absPath'), 'url');
  if (path) found.push(`Folder it was saved in: ${path}`);
  for (const r of pkg.related('word/settings.xml', 'attachedTemplate')) if (/[\\/]/.test(r.target)) found.push(`Template: ${r.target}`);
  if (found.length) add('low', 'details', 'Names and details stored in the file', found, `${INSPECT}, then remove Document Properties and Personal Information.`);
}

function checkPictures(pkg, parts, add) {
  const found = [];
  for (const [part, label] of parts) {
    let n = 0;
    for (const r of all(pkg.xml(part), 'srcRect')) {
      if (inside(r, 'Fallback')) continue;
      const cut = ['l', 't', 'r', 'b'].some(k => { const v = r.getAttribute(k) || '0'; return (v.endsWith('%') ? parseFloat(v) * 1000 : +v) > 1000; });
      if (cut) n++;
    }
    if (n) found.push(`${label}: ${plural(n, 'cropped picture')}`);
  }
  if (found.length) add('high', 'crop', 'Cropped pictures may still contain the part you cut off', found, 'Select the picture, then Picture Format > Compress Pictures, and tick "Delete cropped areas of pictures".');
}

function checkEmbedded(pkg, add) {
  for (const name of pkg.match(/\/embeddings\/[^/]+$/)) {
    const short = name.split('/').pop();
    if (/\.xls[xm]$/i.test(name)) {
      let sheets = [], nested = [];
      try {
        const inner = new Package(pkg.zip.read(name));
        sheets = all(inner.xml('xl/workbook.xml'), 'sheet').map(s => s.getAttribute('name'));
        checkExcel(inner, (level, id, title, items) => { if (level === 'high') nested.push(`${title}: ${items[0]}`); });
      } catch (e) { nested.push('This page could not look inside it.'); }
      add(sheets.length > 1 || nested.length ? 'high' : 'low', 'embedded', 'A full Excel file is stored behind a chart or object',
        [`${short}, with ${plural(sheets.length, 'sheet')}: ${clip(sheets.join(', '))}`, ...nested],
        'Paste the chart or table as a picture instead, or break its link to the data.');
    } else {
      add('high', 'embedded', 'Another file is stored inside this one', [short], 'Open the embedded object and check it, or delete it.');
    }
  }
}

function checkHiddenShapes(pkg, parts, add) {
  const found = [];
  for (const [part, label] of parts) {
    for (const el of all(pkg.xml(part), 'cNvPr').concat(all(pkg.xml(part), 'docPr'))) {
      if (!isTrue(el.getAttribute('hidden')) || inside(el, 'Fallback')) continue;
      const box = el.localName === 'docPr' ? el.parentElement : el.parentElement.parentElement;
      found.push(`${label}: ${clip(textOf(box) || el.getAttribute('name') || 'unnamed object')}`);
    }
  }
  if (found.length) add('high', 'shapes', 'Hidden objects', found, 'Open Home > Select > Selection Pane to show or delete them.');
}

// ---------------------------------------------------------------- Word

function checkWord(pkg, add) {
  const main = pkg.match(/^word\/document\d*\.xml$/)[0];
  if (!main) throw new CannotCheck('This does not look like a complete Word document.');
  const label = p => /header/.test(p) ? 'Header' : /footer/.test(p) ? 'Footer' : /footnotes/.test(p) ? 'Footnotes' : /endnotes/.test(p) ? 'Endnotes' : 'Document';
  const parts = [main, ...pkg.match(/^word\/(header|footer|footnotes|endnotes)\d*\.xml$/)].map(p => [p, label(p)]);

  const changes = [];
  let formatting = 0;
  for (const [part] of parts) {
    const doc = pkg.xml(part);
    for (const [tag, verb] of [['del', 'deleted'], ['ins', 'added'], ['moveFrom', 'moved']]) {
      for (const el of all(doc, tag)) {
        if (inside(el, 'Fallback')) continue;
        const text = textOf(el, 'delText') || textOf(el);
        const who = at(el, 'author') || 'Someone';
        if (text.trim()) changes.push(`${who} ${verb}: "${clip(text)}"`);
        else formatting++;
      }
    }
    for (const tag of ['rPrChange', 'pPrChange', 'sectPrChange', 'tblPrChange', 'trPrChange', 'tcPrChange']) formatting += all(doc, tag).length;
  }
  if (changes.length || formatting) {
    if (formatting) changes.push(`${plural(formatting, 'other change')} to formatting, paragraphs or layout`);
    add('high', 'changes', 'Tracked changes, including deleted text', changes, 'Review > Accept > Accept All Changes and Stop Tracking. Choosing "No Markup" only hides them.');
  }

  const comments = all(pkg.xml('word/comments.xml'), 'comment').map(c => `${at(c, 'author') || 'Someone'}: "${clip(textOf(c))}"`);
  if (comments.length) add('high', 'comments', 'Comments', comments, 'Review > Delete > Delete All Comments in Document. Resolved comments are still in the file.');

  // Hidden text can be set on the text itself or come from a style.
  const styles = new Map();
  for (const s of all(pkg.xml('word/styles.xml'), 'style')) styles.set(at(s, 'styleId'), s);
  const styleHides = (id, depth = 0) => {
    const s = styles.get(id);
    if (!s || depth > 20) return false;
    const v = kid(kid(s, 'rPr'), 'vanish');
    return v ? on(v) : styleHides(at(kid(s, 'basedOn'), 'val'), depth + 1);
  };
  const hidden = [], white = [];
  for (const [part, where] of parts) {
    const doc = pkg.xml(part), hasBackground = !!first(doc, 'background');
    let lastP = null, lastList = null;
    for (const run of all(doc, 'r')) {
      const text = [...run.children].filter(c => c.localName === 't').map(c => c.textContent).join('');
      if (!text.trim() || inside(run, 'Fallback')) continue;
      const pr = kid(run, 'rPr'), own = kid(pr, 'vanish'), para = inside(run, 'p');
      const isHidden = own ? on(own) : styleHides(at(kid(pr, 'rStyle'), 'val')) || styleHides(at(kid(kid(para, 'pPr'), 'pStyle'), 'val'));
      let list = null;
      if (isHidden) list = hidden;
      else {
        const c = kid(pr, 'color');
        const isWhite = c && (/^ffffff$/i.test(at(c, 'val') || '') && !at(c, 'themeColor') || at(c, 'themeColor') === 'background1' && !at(c, 'themeShade'));
        if (isWhite && !hasBackground && !kid(pr, 'shd') && !kid(pr, 'highlight') && !kid(kid(para, 'pPr'), 'shd') && !inside(run, 'tbl', 'txbxContent')) list = white;
      }
      if (list) {
        // Word splits sentences into many runs, so join neighbours.
        if (para === lastP && list === lastList) list[list.length - 1] += text; else list.push(`${where}: ${text}`);
      }
      lastP = para; lastList = list;
    }
  }
  if (hidden.length) add('high', 'hidden-text', 'Hidden text', hidden.map(t => clip(t)), 'Press Ctrl+A, then Ctrl+D, and clear the Hidden box to see it. Then delete what you do not want to send.');
  if (white.length) add('high', 'white-text', 'White text that may be invisible on the page', white.map(t => clip(t)), 'Press Ctrl+A and set the font colour to Automatic to see it.');

  checkHiddenShapes(pkg, parts, add);
  checkPictures(pkg, parts, add);
  checkEmbedded(pkg, add);
  checkDetails(pkg, add);
}

// ---------------------------------------------------------------- Excel

const colNumber = ref => { let n = 0; for (let i = 0; i < ref.length; i++) { const c = ref.charCodeAt(i); if (c < 65) break; n = n * 26 + c - 64; } return n; };
const colName = n => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
const ranges = (nums, name) => {
  const out = [];
  for (const n of [...nums].sort((a, b) => a - b)) {
    const r = out[out.length - 1];
    if (r && r[1] === n - 1) r[1] = n; else out.push([n, n]);
  }
  return clip(out.map(([a, b]) => a === b ? name(a) : `${name(a)}–${name(b)}`).join(', '), 80);
};

const unescapeXml = s => s.includes('&') ? s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
  hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name] || all) : s;

// A sheet can hold millions of cells, and a full XML parser takes most of a minute on those.
// So the cells are read directly from the text, and only the rest goes through the parser.
function readSheet(xml, strings) {
  const cells = [], hiddenRows = new Set();
  const open = /<(?:\w+:)?sheetData\s*>/.exec(xml), close = open ? xml.search(/<\/(?:\w+:)?sheetData\s*>/) : -1;
  if (close < 0) return { doc: parseXml(xml), cells, hiddenRows };
  const start = open.index + open[0].length;
  const tag = /<(\w+:)?(row|c)(\s[^>]*?)?(\/)?>/g, attr = (s, re) => { const m = s && re.exec(s); return m ? m[1] : null; };
  let row = 0, col = 0, m;
  tag.lastIndex = start;
  while ((m = tag.exec(xml)) && m.index < close) {
    const a = m[3];
    if (m[2] === 'row') {
      row = +attr(a, /\sr="(\d+)"/) || row + 1; col = 0;
      if (/\shidden="(1|true)"|\sht="0"/.test(a || '')) hiddenRows.add(row);
      continue;
    }
    const ref = attr(a, /\sr="([A-Z]+)/);
    col = ref ? colNumber(ref) : col + 1;
    if (m[4]) continue;
    const end = xml.indexOf(`</${m[1] || ''}c>`, tag.lastIndex), inner = xml.slice(tag.lastIndex, end < 0 ? close : end);
    tag.lastIndex += inner.length;
    const type = attr(a, /\st="(\w+)"/);
    let value;
    if (type === 'inlineStr') value = unescapeXml([...inner.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([^<]*)</g)].map(t => t[1]).join(''));
    else {
      const v = /<(?:\w+:)?v(?:\s[^>]*)?>([^<]*)</.exec(inner);
      value = v && (type === 's' ? strings[+v[1]] : unescapeXml(v[1]));
    }
    if (value && value.trim()) cells.push({ row, col, value, style: +(attr(a, /\ss="(\d+)"/) || 0) });
  }
  return { doc: parseXml(xml.slice(0, start) + xml.slice(close)), cells, hiddenRows };
}

const FAR_COLUMNS = 10, FAR_ROWS = 40; // an empty gap this big usually pushes data off the screen

function checkExcel(pkg, add) {
  const book = pkg.xml('xl/workbook.xml');
  if (!book) throw new CannotCheck(pkg.has('xl/workbook.bin') ? 'This is an .xlsb file. Save it as .xlsx and check that instead.' : 'This does not look like a complete Excel workbook.');
  const rels = pkg.rels('xl/workbook.xml');
  const sharedPart = [...rels.values()].find(r => r.type === 'sharedStrings');
  const strings = all(sharedPart && pkg.xml(sharedPart.target), 'si').map(si => all(si, 't').filter(t => !inside(t, 'rPh')).map(t => t.textContent).join(''));

  // Which cell styles make a value invisible?
  const styles = pkg.xml('xl/styles.xml'), blankFormats = new Set();
  for (const f of all(styles, 'numFmt')) if (/^;;;+$/.test((f.getAttribute('formatCode') || '').replace(/\s/g, ''))) blankFormats.add(f.getAttribute('numFmtId'));
  const fonts = [...(kid(styles && styles.documentElement, 'fonts') || { children: [] }).children].map(f => {
    const c = kid(f, 'color');
    return !!c && (/^(ff|00)?ffffff$/i.test(c.getAttribute('rgb') || '') || c.getAttribute('theme') === '0' && !+(c.getAttribute('tint') || 0));
  });
  const fills = [...(kid(styles && styles.documentElement, 'fills') || { children: [] }).children].map(f => {
    const type = kid(f, 'patternFill') && (kid(f, 'patternFill').getAttribute('patternType') || 'none');
    return type === 'none' || type === 'solid' && /^(ff|00)?ffffff$/i.test((first(f, 'fgColor') && first(f, 'fgColor').getAttribute('rgb')) || '');
  });
  const invisible = [...(kid(styles && styles.documentElement, 'cellXfs') || { children: [] }).children].map(x =>
    blankFormats.has(x.getAttribute('numFmtId')) || !!fonts[+x.getAttribute('fontId')] && !!fills[+(x.getAttribute('fillId') || 0)]);

  const hiddenSheets = [], hiddenCells = [], farCells = [], invisibleCells = [], comments = [], drawings = [], visible = new Set();
  const people = new Map(all(pkg.xml(pkg.match(/^xl\/persons\/.*\.xml$/)[0] || ''), 'person').map(p => [p.getAttribute('id'), p.getAttribute('displayName')]));

  for (const s of all(book, 'sheet')) {
    const name = s.getAttribute('name'), rel = rels.get(relId(s)), state = s.getAttribute('state');
    if (!state || state === 'visible') visible.add(name);
    if (!rel) continue;
    const { doc, cells, hiddenRows } = readSheet(pkg.text(rel.target) || '<none/>', strings);
    const hiddenCols = [];
    for (const c of all(first(doc, 'cols'), 'col')) if (isTrue(c.getAttribute('hidden')) || c.getAttribute('width') === '0') hiddenCols.push([+c.getAttribute('min'), +c.getAttribute('max')]);
    const show = c => `${colName(c.col)}${c.row}: ${clip(c.value, 60)}`;

    if (state === 'hidden' || state === 'veryHidden') {
      const extra = state === 'veryHidden' ? ' (hidden so that Excel\'s Unhide menu does not list it)' : '';
      hiddenSheets.push(`"${name}"${extra}: ${cells.length ? `${plural(cells.length, 'filled cell')}, starting with ${cells.slice(0, 3).map(show).join('; ')}` : 'empty'}`);
    } else {
      const colHidden = n => hiddenCols.some(([a, b]) => n >= a && n <= b);
      const inCols = cells.filter(c => colHidden(c.col)), inRows = cells.filter(c => hiddenRows.has(c.row));
      if (inCols.length) hiddenCells.push(`"${name}", column ${ranges(new Set(inCols.map(c => c.col)), colName)}: ${plural(inCols.length, 'filled cell')}, starting with ${inCols.slice(0, 3).map(show).join('; ')}`);
      if (inRows.length) {
        const filtered = !!first(first(doc, 'autoFilter'), 'filterColumn') || pkg.related(rel.target, 'table').some(t => !!first(pkg.xml(t.target), 'filterColumn'));
        hiddenCells.push(`"${name}", row ${ranges(new Set(inRows.map(c => c.row)), String)}${filtered ? ' (a filter is on)' : ''}: ${plural(inRows.length, 'filled cell')}, starting with ${inRows.slice(0, 3).map(show).join('; ')}`);
      }
      const shown = cells.filter(c => !colHidden(c.col) && !hiddenRows.has(c.row));
      const startOfGap = (nums, gap) => { const s = [...new Set(nums)].sort((a, b) => a - b); for (let i = 1; i < s.length; i++) if (s[i] - s[i - 1] > gap) return s[i]; return Infinity; };
      const farCol = startOfGap(shown.map(c => c.col), FAR_COLUMNS), farRow = startOfGap(shown.map(c => c.row), FAR_ROWS);
      const far = shown.filter(c => c.col >= farCol || c.row >= farRow);
      if (far.length) farCells.push(`"${name}": ${plural(far.length, 'filled cell')} after a large empty gap, starting with ${far.slice(0, 3).map(show).join('; ')}`);
      const unseen = shown.filter(c => invisible[c.style]);
      if (unseen.length) invisibleCells.push(`"${name}": ${plural(unseen.length, 'cell')}, starting with ${unseen.slice(0, 3).map(show).join('; ')}`);
    }

    const threads = pkg.related(rel.target, 'threadedComment');
    for (const t of threads) for (const c of all(pkg.xml(t.target), 'threadedComment')) comments.push(`"${name}" ${c.getAttribute('ref')}, ${people.get(c.getAttribute('personId')) || 'someone'}: "${clip(textOf(c, 'text'))}"`);
    for (const r of pkg.related(rel.target, 'comments')) {
      const doc = pkg.xml(r.target), authors = all(doc, 'author').map(a => a.textContent);
      for (const c of all(doc, 'comment')) {
        const text = textOf(c), author = authors[+c.getAttribute('authorId')] || 'someone';
        if (/^tc=/.test(author) && threads.length) continue; // copy of a threaded comment kept for old versions
        comments.push(`"${name}" ${c.getAttribute('ref')}, ${author}: "${clip(text)}"`);
      }
    }
    for (const d of pkg.related(rel.target, 'drawing')) drawings.push([d.target, `Sheet "${name}"`]);
  }

  if (hiddenSheets.length) add('high', 'hidden-sheets', 'Hidden sheets', hiddenSheets, 'Right-click any sheet tab > Unhide, then delete the sheet if you do not want to send it. If a sheet is not listed there, use Inspect Document.');
  if (hiddenCells.length) add('high', 'hidden-cells', 'Hidden rows or columns with data in them', hiddenCells, 'Press Ctrl+A, right-click the row or column headings > Unhide, and clear any filters. Then delete what you do not want to send.');
  if (farCells.length) add('high', 'far-cells', 'Data far away from the rest of the sheet', farCells, 'Press Ctrl+End to jump to the last used cell and look around it. Microsoft\'s Document Inspector does not catch this.');
  if (invisibleCells.length) add('high', 'invisible-cells', 'Cells formatted so their value may not be visible', invisibleCells, 'Click a listed cell and read the formula bar. Delete the value if you do not want to send it.');
  if (comments.length) add('high', 'comments', 'Comments and notes', comments, `${INSPECT}, then remove Comments.`);

  // A pivot table keeps its own copy of the source rows.
  const pivots = [];
  for (const part of pkg.match(/^xl\/pivotCache\/pivotCacheDefinition\d*\.xml$/)) {
    const def = pkg.xml(part), records = pkg.related(part, 'pivotCacheRecords')[0];
    const count = records ? all(pkg.xml(records.target), 'r').length : 0;
    const source = first(def, 'worksheetSource'), sheet = source && source.getAttribute('sheet');
    if (!count || sheet && !relId(source) && visible.has(sheet) || source && !sheet && source.getAttribute('name') && !relId(source)) continue;
    pivots.push(`${plural(count, 'source row')}${sheet ? ` from "${sheet}"` : ''}, with the columns ${clip(all(def, 'cacheField').map(f => f.getAttribute('name')).join(', '))}`);
  }
  if (pivots.length) add('high', 'pivot', 'A pivot table holds a copy of data that is not on a visible sheet', pivots, 'Double-clicking a total can bring the rows back. Paste the pivot table as values into a new workbook instead.');

  const links = [];
  for (const part of pkg.match(/^xl\/externalLinks\/externalLink\d+\.xml$/)) {
    const target = [...pkg.rels(part).values()].map(r => r.target)[0] || 'unknown file', cached = all(pkg.xml(part), 'cell').length;
    links.push(`${target}${cached ? `, with ${plural(cached, 'stored value')}` : ''}`);
  }
  for (const c of all(pkg.xml('xl/connections.xml'), 'connection')) links.push(`Data connection "${c.getAttribute('name')}"`);
  if (links.length) add('low', 'links', 'Links to other files or data sources', links, 'Data > Edit Links (or Workbook Links) > Break Link, and Data > Queries & Connections.');

  checkHiddenShapes(pkg, drawings, add);
  checkPictures(pkg, drawings, add);
  checkEmbedded(pkg, add);
  checkDetails(pkg, add);
}

// ---------------------------------------------------------------- PowerPoint

function checkPowerPoint(pkg, add) {
  const show = pkg.xml('ppt/presentation.xml');
  if (!show) throw new CannotCheck('This does not look like a complete PowerPoint file.');
  const rels = pkg.rels('ppt/presentation.xml'), size = first(show, 'sldSz');
  const width = +(size && size.getAttribute('cx')) || Infinity, height = +(size && size.getAttribute('cy')) || Infinity;
  const slides = all(first(show, 'sldIdLst'), 'sldId').map(s => rels.get(relId(s))).filter(Boolean).map((r, i) => [r.target, `Slide ${i + 1}`]);

  const authors = new Map();
  for (const a of all(pkg.xml('ppt/commentAuthors.xml'), 'cmAuthor').concat(all(pkg.xml('ppt/authors.xml'), 'author'))) authors.set(a.getAttribute('id'), a.getAttribute('name'));
  const hidden = [], notes = [], off = [], comments = [];

  for (const [part, label] of slides) {
    const doc = pkg.xml(part), text = all(doc, 'p').map(p => textOf(p)).filter(t => t.trim()).join(' / ');
    if (/^(0|false)$/.test(doc.documentElement.getAttribute('show') || '')) hidden.push(`${label}: ${clip(text) || 'no text'}`);

    for (const r of pkg.related(part, 'notesSlide')) {
      for (const sp of all(pkg.xml(r.target), 'sp')) {
        if (at(first(sp, 'ph'), 'type') !== 'body') continue;
        const t = all(sp, 'p').map(p => textOf(p)).filter(Boolean).join(' ');
        if (t.trim()) notes.push(`${label}: "${clip(t)}"`);
      }
    }

    for (const shape of first(doc, 'spTree') ? first(doc, 'spTree').children : []) {
      if (shape.localName === 'grpSpPr') continue; // describes the slide itself
      const box = kid(shape, 'xfrm') || kid(kid(shape, 'spPr') || kid(shape, 'grpSpPr'), 'xfrm');
      const o = kid(box, 'off'), e = kid(box, 'ext');
      if (!o || !e) continue;
      const x = +o.getAttribute('x'), y = +o.getAttribute('y');
      if (x >= width || y >= height || x + +e.getAttribute('cx') <= 0 || y + +e.getAttribute('cy') <= 0) {
        off.push(`${label}: ${clip(textOf(shape) || at(first(shape, 'cNvPr'), 'name') || 'an object')}`);
      }
    }

    for (const r of pkg.related(part, 'comments').concat(pkg.related(part, 'comment'))) {
      for (const c of all(pkg.xml(r.target), 'cm').concat(all(pkg.xml(r.target), 'reply'))) {
        const body = kid(c, 'txBody') || kid(c, 'text');
        const t = body && (body.localName === 'text' ? body.textContent : textOf(body));
        if (t) comments.push(`${label}, ${authors.get(c.getAttribute('authorId')) || 'someone'}: "${clip(t)}"`);
      }
    }
  }

  if (notes.length) add('high', 'notes', 'Speaker notes', notes, `${INSPECT}, then remove Presentation Notes.`);
  if (hidden.length) add('high', 'hidden-slides', 'Hidden slides', hidden, 'They are skipped when presenting, but anyone with the file can open them. Delete them from the slide list.');
  if (off.length) add('high', 'off-slide', 'Objects placed outside the slide', off, 'Zoom out until you can see around the slide, then delete them.');
  if (comments.length) add('high', 'comments', 'Comments', comments, 'Review > Delete > Delete All Comments in This Presentation.');
  checkHiddenShapes(pkg, slides, add);
  checkPictures(pkg, slides, add);
  checkEmbedded(pkg, add);
  checkDetails(pkg, add);
}

// ---------------------------------------------------------------- entry point

// The name is only used to recognise CSV files, which have no signature of their own.
// Returns { kind, findings: [{ level, id, title, items, fix }], notes: [] }
async function checkFile(bytes, name = '') {
  const findings = [], notes = [];
  const add = (level, id, title, items, fix) => findings.push({ level, id, title, items, fix });
  if (!bytes.length) throw new CannotCheck('This file is empty.');
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  let kind;
  if (head.includes('%PDF-')) {
    kind = 'PDF';
    await checkPdf(bytes, add, notes);
  } else if (head.startsWith('\xD0\xCF\x11\xE0')) {
    throw new CannotCheck('This file is either password-protected or in the older .doc, .xls or .ppt format. Remove the password, or save it as .docx, .xlsx or .pptx, and check that copy.');
  } else if (head.startsWith('PK')) {
    const pkg = new Package(bytes);
    if (pkg.match(/^word\//).length) { kind = 'Word'; checkWord(pkg, add); }
    else if (pkg.match(/^xl\//).length) { kind = 'Excel'; checkExcel(pkg, add); }
    else if (pkg.match(/^ppt\//).length) { kind = 'PowerPoint'; checkPowerPoint(pkg, add); }
  } else if (/\.(csv|tsv)$/i.test(name)) {
    kind = 'CSV';
    checkCsv(bytes, add);
  }
  if (!kind) throw new CannotCheck('This page checks Word, Excel, PowerPoint, PDF and CSV files. This file is something else.');
  findings.sort((a, b) => (a.level === 'high' ? 0 : 1) - (b.level === 'high' ? 0 : 1));
  return { kind, findings, notes };
}
