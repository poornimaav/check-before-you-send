// Run: python -m http.server, then open http://localhost:8000/tests/
'use strict';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const bytes = s => Uint8Array.from(s, c => c.charCodeAt(0) & 255);
const sample = async name => { const r = await fetch(`../samples/${name}`); if (!r.ok) throw new Error(`cannot load ${name}`); return checkFile(new Uint8Array(await r.arrayBuffer()), name); };
const equal = (got, want) => { const a = JSON.stringify(got), b = JSON.stringify(want); if (a !== b) throw new Error(`got  ${a}\nwant ${b}`); };
const ids = r => r.findings.map(f => f.id).sort();
const items = (r, id) => (r.findings.find(f => f.id === id) || { items: [] }).items;
const has = (r, id, text) => { if (!items(r, id).some(i => i.includes(text))) throw new Error(`"${id}" does not mention "${text}": ${JSON.stringify(items(r, id))}`); };
const refuses = async (promise, text) => { try { await promise; } catch (e) { if (e instanceof CannotCheck && e.message.includes(text)) return; throw e; } throw new Error('it was not refused'); };

// ---- files made with Microsoft Office

test('Word: finds everything planted', async () => {
  const r = await sample('quote.docx');
  equal(ids(r), ['changes', 'comments', 'crop', 'details', 'hidden-text', 'white-text']);
  has(r, 'changes', 'Sam Example deleted: "5,200"');
  has(r, 'changes', 'Sam Example added: "5,900"');
  has(r, 'comments', 'anything under 6,000');
  has(r, 'hidden-text', 'Our lowest price is 4,100.');
  has(r, 'white-text', 'Do not go below 4,100.');
});
test('Excel: finds everything planted', async () => {
  const r = await sample('prices.xlsx');
  equal(ids(r), ['comments', 'details', 'far-cells', 'hidden-cells', 'hidden-sheets', 'invisible-cells', 'pivot']);
  has(r, 'hidden-sheets', '"Salaries"');
  has(r, 'hidden-sheets', '"Notes" (hidden so');
  has(r, 'hidden-cells', 'column C–D: 10 filled cells');
  has(r, 'hidden-cells', 'row 5: 4 filled cells');
  has(r, 'far-cells', 'AZ3: Password');
  has(r, 'invisible-cells', 'A8: Walk-away price 110; A9: secret');
  has(r, 'comments', 'Can drop to 110');
  has(r, 'pivot', '5 source rows from "Raw", with the columns Client, Paid');
  has(r, 'details', 'Folder it was saved in: C:\\Users\\sam');
});
test('PowerPoint: finds everything planted', async () => {
  const r = await sample('pitch.pptx');
  equal(ids(r), ['comments', 'crop', 'details', 'hidden-slides', 'notes', 'off-slide', 'shapes']);
  has(r, 'notes', 'Slide 1: "Do not mention the delay');
  has(r, 'hidden-slides', 'Slide 2: Backup: real costs');
  equal(items(r, 'off-slide'), ['Slide 1: Old price: 9,000']);
  has(r, 'comments', 'Is this number right?');
  has(r, 'shapes', 'Slide 3: Hidden box text');
});
test('PowerPoint: looks inside an embedded workbook', async () => {
  const r = await sample('embedded.pptx');
  equal(ids(r), ['embedded']);
  has(r, 'embedded', '4 sheets: Prices, Salaries, Notes, Summary');
  has(r, 'embedded', 'Hidden sheets: "Salaries"');
});
test('PDF from Word: finds text under a box and black highlighting', async () => {
  const r = await sample('redacted.pdf');
  equal(ids(r), ['covered', 'same-colour']);
  has(r, 'covered', 'Jordan Example, 12 Sample Street');
  has(r, 'same-colour', 'The payment was 48,000 in cash.');
});
for (const f of ['clean.docx', 'clean.xlsx', 'clean.pptx', 'clean.pdf', 'clean-slides.pdf', 'clean.csv']) {
  test(`No false alarms: ${f}`, async () => { const r = await sample(f); equal(r.findings, []); equal(r.notes, []); });
}

// ---- CSV

test('CSV: private and contact columns', async () => {
  const r = await sample('people.csv');
  equal(items(r, 'private-columns').map(i => i.split(':')[0]), ['Column "Salary"', 'Column "Card"']);
  equal(items(r, 'personal-columns').map(i => i.split(':')[0]), ['Column "Email"', 'Column "Phone"']);
});
const csv = text => checkFile(new TextEncoder().encode(text), 'x.csv');
test('CSV: names in any style, and keys without a header', async () => {
  has(await csv('id,passwordHash,bank_account\n1,x,y\n'), 'private-columns', 'passwordHash');
  has(await csv('id,passwordHash,bank_account\n1,x,y\n'), 'private-columns', 'bank_account');
  has(await csv('1,ghp_abcdefghijklmnop\n2,ghp_qrstuvwxyz\n'), 'private-columns', 'Column 2: 2 values');
});
test('CSV: quotes, line breaks and empty private columns', async () => {
  equal(parseCsv('a,"b ""x"", c\nd"\r\ne,f', ','), [['a', 'b "x", c\nd'], ['e', 'f']]);
  equal((await csv('id,salary\n1,\n2,\n')).findings, []);
});
test('CSV: dates, decimals and order numbers are not phone or card numbers', async () => {
  equal((await csv('a,b,c,d\n2024-01-05,12345.6789,4111111111111112,05/01/2024\n2024-01-06,99999.1234,4111111111111113,06/01/2024\n')).findings, []);
});

// ---- hand-written PDFs

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
function pdf(content, { page = '', root = '', extra = [], res = '', trailer = '', after = '' } = {}) {
  const objs = [`<< /Type /Catalog /Pages 2 0 R ${root} >>`, '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 600 800] >>',
    `<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F 5 0 R >> /ExtGState << /M << /BM /Multiply >> /T << /ca 0.3 >> >> ${res} >> ${page} >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, FONT, ...extra];
  return checkFile(bytes(`%PDF-1.7\n${objs.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj\n`).join('')}trailer\n<< /Root 1 0 R ${trailer} >>\nstartxref\n0\n%%EOF\n${after}`), 'x.pdf');
}
const TEXT = 'BT /F 12 Tf 100 700 Td (Secret name) Tj ET\n', BOX = '95 695 120 20 re f\n';

test('PDF: box after text is found, box before text is a normal background', async () => {
  equal(items(await pdf(TEXT + '0 g ' + BOX), 'covered'), ['Page 1, under a dark box or line: "Secret name"']);
  equal(items(await pdf(TEXT + '1 g ' + BOX), 'covered'), ['Page 1, under a box: "Secret name"']);
  equal((await pdf('0.9 g ' + BOX + '0 g ' + TEXT)).findings, []);
  equal((await pdf('0 0 0.6 rg ' + BOX + '1 g ' + TEXT)).findings, []);
});
test('PDF: only the covered words are listed', async () => {
  equal(items(await pdf('BT /F 12 Tf 100 700 Td (Name: ) Tj (Jordan) Tj ( lives here) Tj ET 0 g 134 695 36 20 re f'), 'covered'), ['Page 1, under a dark box or line: "Jordan"']);
});
test('PDF: yellow highlighter and see-through boxes do not hide text', async () => {
  equal((await pdf(TEXT + '/M gs 1 1 0 rg ' + BOX)).findings, []);
  equal((await pdf(TEXT + '/T gs 0 g ' + BOX)).findings, []);
});
test('PDF: thick black line, and box inside a reusable drawing', async () => {
  has(await pdf(TEXT + '16 w 95 704 m 215 704 l S'), 'covered', 'Secret name');
  has(await pdf(TEXT + 'q 1 0 0 1 95 695 cm /X Do Q', { res: '/XObject << /X 6 0 R >>', extra: ['<< /Type /XObject /Subtype /Form /BBox [0 0 120 20] /Length 21 >>\nstream\n0 g 0 0 120 20 re f  \nendstream'] }), 'covered', 'Secret name');
});
test('PDF: a box cut down by a clipping area does not count', async () => {
  equal((await pdf(TEXT + 'q 300 300 50 50 re W n 0 g 0 0 600 800 re f Q')).findings, []);
});
test('PDF: white text on the page', async () => {
  equal(items(await pdf('1 g ' + TEXT), 'same-colour'), ['Page 1: "Secret name"']);
});
test('PDF: invisible scanned text is normal, unless a dark box is over it', async () => {
  equal((await pdf('BT 3 Tr /F 12 Tf 100 700 Td (Secret name) Tj ET')).findings, []);
  has(await pdf('0 g ' + BOX + 'BT 3 Tr /F 12 Tf 100 700 Td (Secret name) Tj ET'), 'covered', 'Secret name');
});
test('PDF: boxes and notes added in a PDF reader', async () => {
  const r = await pdf(TEXT, { page: '/Annots [<< /Subtype /Square /Rect [95 695 215 715] /IC [0 0 0] >> << /Subtype /Text /Rect [0 0 9 9] /T (Alex) /Contents (Check \\(this\\)) >>]' });
  has(r, 'covered', 'Secret name');
  equal(items(r, 'comments'), ['Page 1, Alex: "Check (this)"']);
  has(await pdf(TEXT, { page: '/Annots [<< /Subtype /Redact /Rect [95 695 215 715] >>]' }), 'unapplied', 'Secret name');
});
const drawing = (type, content, extra = '') => ({
  page: `/Annots [<< /Subtype /${type} /Rect [90 690 220 720] /AP << /N 6 0 R >> ${extra} >>]`,
  extra: [`<< /Type /XObject /Subtype /Form /BBox [90 690 220 720] /Resources << /ExtGState << /M << /BM /Multiply >> >> >> /Length ${content.length} >>\nstream\n${content}\nendstream`],
});
test('PDF: blacked out with a pen, a slanted marker, a stamp or a text box', async () => {
  has(await pdf(TEXT, drawing('Ink', '0 G 18 w 95 704 m 130 706 180 702 215 704 c S')), 'covered', 'Secret name');
  has(await pdf(TEXT, drawing('Ink', '0 G 18 w 95 701 m 215 707 l S')), 'covered', 'Secret name');
  has(await pdf(TEXT, drawing('Stamp', '0 g 95 695 120 20 re f')), 'covered', 'Secret name');
  has(await pdf(TEXT, drawing('FreeText', '1 g 95 695 120 20 re f')), 'covered', 'Secret name');
});
test('PDF: rounded box', async () => {
  has(await pdf(TEXT + '0 g 100 692 m 210 692 l 215 692 218 695 218 700 c 218 710 l 218 715 215 718 210 718 c 100 718 l 95 718 92 715 92 710 c 92 700 l 92 695 95 692 100 692 c f'), 'covered', 'Secret name');
});
test('PDF: struck-through, underlined, highlighted and framed text is still visible', async () => {
  equal((await pdf(TEXT + '0 g 98 703 80 1 re f')).findings, []);
  equal((await pdf(TEXT + '0 G 4 w 98 703 m 180 703 l S')).findings, []);
  equal((await pdf(TEXT + '0 g 90 690 140 30 re 92 692 136 26 re f*')).findings, []);
  equal((await pdf(TEXT, drawing('Highlight', '/M gs 1 1 0 rg 95 695 120 20 re f'))).findings, []);
  equal((await pdf(TEXT, drawing('Ink', '0 G 1.5 w 95 704 m 130 720 180 690 215 704 c S'))).findings, []);
  equal((await pdf(TEXT, drawing('Text', '1 1 0 rg 95 695 120 20 re f'))).findings, []);
});
test('PDF: links alone are not comments', async () => {
  equal((await pdf(TEXT, { page: '/Annots [<< /Subtype /Link /Rect [0 0 9 9] /Contents (site) >>]' })).findings, []);
});
test('PDF: cropped-out text, hidden field, hidden layer, attachment, author', async () => {
  has(await pdf(TEXT, { page: '/CropBox [0 0 600 600]' }), 'outside', 'Secret name');
  has(await pdf(TEXT, { page: '/Annots [<< /Subtype /Widget /FT /Tx /F 2 /T (score) /V (Rejected) /Rect [0 0 9 9] >>]' }), 'fields', '"score": Rejected');
  has(await pdf(TEXT, { root: '/OCProperties << /D << /OFF [6 0 R] >> >>', extra: ['<< /Type /OCG /Name (Draft prices) >>'] }), 'layers', 'Draft prices');
  has(await pdf(TEXT, { root: '/Names << /EmbeddedFiles << /Names [(a) 6 0 R] >> >>', extra: ['<< /Type /Filespec /F (costs.xlsx) /EF << /F 4 0 R >> >>'] }), 'attached', 'costs.xlsx');
  has(await pdf(TEXT, { extra: ['<< /Author <FEFF005A00FC> >>'], trailer: '/Info 6 0 R' }), 'details', 'Author: Zü');
});
test('PDF: an edit saved on top is noticed, and the newest version is checked', async () => {
  const r = await pdf('0 g ' + TEXT, { after: '4 0 obj\n<< /Length 30 >>\nstream\nBT /F 12 Tf 9 9 Td (New) Tj ET\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF' });
  equal(ids(r), ['versions']);
});

// ---- files that cannot be checked

test('Refuses clearly instead of saying a file is fine', async () => {
  await refuses(pdf(TEXT, { trailer: '/Encrypt << /Filter /Standard >>' }), 'protected');
  await refuses(checkFile(bytes('\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1'), 'a.doc'), 'password-protected');
  await refuses(checkFile(bytes('hello'), 'a.txt'), 'something else');
  await refuses(checkFile(bytes('PK\x03\x04 cut off'), 'a.docx'), 'damaged');
  await refuses(checkFile(bytes('%PDF-1.7 cut off'), 'a.pdf'), 'damaged');
  await refuses(checkFile(new Uint8Array(0), 'a.docx'), 'is empty');
});
test('PDF: odd bytes and drawings that contain themselves do not freeze the page', async () => {
  has(await pdf('\xA0 \x0B ' + TEXT + '0 g ' + BOX), 'covered', 'Secret name');
  const loop = '/X Do '.repeat(12);
  has(await pdf(TEXT + '0 g ' + BOX + loop, { res: '/XObject << /X 6 0 R >>', extra: [`<< /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /X 6 0 R >> >> /Length ${loop.length} >>\nstream\n${loop}\nendstream`] }), 'covered', 'Secret name');
});
test('Says so when a PDF is only pictures or partly unreadable', async () => {
  equal((await pdf('0 g ' + BOX)).notes.length, 1);
  const r = await pdf(TEXT, { page: '/Contents [4 0 R 6 0 R]', extra: ['<< /Filter /Unknown /Length 1 >>\nstream\nx\nendstream'] });
  if (!r.notes[0].includes('could not be read')) throw new Error('no warning');
});

(async () => {
  let failed = 0;
  const list = document.getElementById('list');
  for (const [name, fn] of tests) {
    const li = document.createElement('li');
    try { await fn(); li.textContent = `ok: ${name}`; }
    catch (e) { failed++; li.className = 'bad'; li.textContent = `FAILED: ${name}\n${e.message}`; }
    list.append(li);
  }
  document.getElementById('sum').textContent = failed ? `${failed} of ${tests.length} tests failed` : `All ${tests.length} tests passed`;
})();
