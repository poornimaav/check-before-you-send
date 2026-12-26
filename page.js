// Connects the page to the checkers. File contents are only ever added as plain text.
'use strict';

const drop = document.getElementById('drop'), pick = document.getElementById('pick'), results = document.getElementById('results');

const LOOKED_FOR = {
  Word: 'tracked changes, comments, hidden or white text, hidden objects, cropped pictures, embedded files, and names stored in the file',
  Excel: 'hidden sheets, rows and columns, data far off to the side, invisible values, comments, pivot table data, links, cropped pictures, embedded files, and names stored in the file',
  PowerPoint: 'speaker notes, hidden slides, objects outside the slide, comments, cropped pictures, embedded files, and names stored in the file',
  PDF: 'text under boxes or pictures, text that matches its background, cropped-out text, comments, attachments, hidden layers and form fields, earlier versions, and names stored in the file',
  CSV: 'columns with contact details, ID, card or bank numbers, pay, passwords and keys',
};

const make = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};

function drawFinding(f) {
  const box = make('div', '', 'finding'), list = make('ul');
  const line = t => { const li = make('li'); li.append(make('mark', t)); return li; };
  box.append(make('h4', f.title), list);
  list.append(...f.items.slice(0, 5).map(line));
  if (f.items.length > 5) {
    const more = make('button', `Show ${f.items.length - 5} more`);
    more.type = 'button';
    more.onclick = () => { list.append(...f.items.slice(5).map(line)); more.remove(); };
    box.append(more);
  }
  const fix = make('p', '', 'fix');
  fix.append(make('b', 'What to do: '), f.fix);
  box.append(fix);
  return box;
}

async function check(file) {
  const out = make('article', '', 'file'), title = make('h2', 'Checking…');
  out.append(make('p', file.name, 'name'), title);
  results.append(out);
  await new Promise(r => setTimeout(r, 30)); // let "Checking…" appear
  try {
    const { kind, findings, notes } = await checkFile(new Uint8Array(await file.arrayBuffer()), file.name);
    const high = findings.filter(f => f.level === 'high'), low = findings.filter(f => f.level === 'low');
    if (high.length) title.textContent = high.length === 1 ? 'Look at this before you send it' : `Look at these ${high.length} things before you send it`;
    else if (notes.length) title.textContent = 'Nothing hidden found, but the check was limited';
    else { title.textContent = low.length ? 'Nothing hidden found, just some details' : 'Nothing hidden found'; out.classList.add('clear'); }
    for (const n of notes) out.append(make('p', n, 'note'));
    out.append(...high.map(drawFinding));
    if (low.length) out.append(make('h3', 'Also worth knowing'), ...low.map(drawFinding));
    out.append(make('p', `Looked for: ${LOOKED_FOR[kind]}.`, 'private'));
  } catch (e) {
    title.textContent = 'This file was not checked';
    out.append(make('p', e instanceof CannotCheck ? e.message : 'Something in this file could not be read. It may be damaged, or it may use a feature this page does not know.', 'note'));
    if (!(e instanceof CannotCheck)) console.error(e);
  }
}

let latest = 0;
async function checkAll(files) {
  if (!files.length) return;
  const mine = ++latest;
  results.replaceChildren();
  for (const f of files) { if (mine !== latest) return; await check(f); }
}

pick.addEventListener('change', async () => { await checkAll([...pick.files]); pick.value = ''; });
addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) drop.classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); checkAll([...e.dataTransfer.files]); });
