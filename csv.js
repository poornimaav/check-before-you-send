// A CSV has no hidden sheets or comments. The risk is a column you forgot was there,
// so this looks for columns that hold private details.
'use strict';

function parseCsv(text, delimiter) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(v => v.trim()));
}

function guessDelimiter(text) {
  const line = text.slice(0, 20000).split(/\r?\n/).find(l => l.trim()) || '';
  const bare = line.replace(/"[^"]*"/g, '');
  return [',', ';', '\t', '|'].map(d => [bare.split(d).length, d]).sort((a, b) => b[0] - a[0])[0][1];
}

function passesLuhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = +digits[digits.length - 1 - i];
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

const isCard = v => /^[3-6]\d{3}([ -]?)\d{4}\1\d{4}\1\d{4}$/.test(v) && passesLuhn(v.replace(/\D/g, ''));
const isSecret = v => /^(sk-|sk_live_|rk_live_|ghp_|github_pat_|xox[abprs]-|AKIA[0-9A-Z]{16}|AIza[\w-]{30}|eyJ[\w-]+\.eyJ)/.test(v) || v.includes('PRIVATE KEY-----');
const isEmail = v => /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i.test(v);
const isPhone = v => /^\+?[\d\s().-]{8,20}$/.test(v) && /^\+|[\s().-]/.test(v) && /^\d{8,15}$/.test(v.replace(/\D/g, ''))
  && !/^\d{1,4}([-./])\d{1,2}\1\d{1,4}/.test(v) && !/^\d+\.\d+$/.test(v);

// Whole words in a column name, so "password_hash" matches but "compass" does not.
const PRIVATE_NAMES = [
  ['high', /\b(password|passwd|pwd|passcode|secret|api key|apikey|access token|auth token|private key)\b/, 'passwords or keys'],
  ['high', /\b(ssn|social security|aadhaar|aadhar|passport|national id|national insurance|pan number|pan no|tax id|driving licen[cs]e)\b/, 'ID numbers'],
  ['high', /\b(card number|card no|cvv|iban|account number|account no|bank account)\b/, 'bank or card details'],
  ['high', /\b(salary|ctc|compensation|payslip)\b/, 'pay'],
  ['high', /\b(diagnosis|medical|disability|religion|ethnicity|caste)\b/, 'sensitive personal details'],
  ['low', /\b(dob|date of birth|birth date|birthdate|birthday)\b/, 'dates of birth'],
  ['low', /\b(home address|street address|postal address|address|postcode|zip code)\b/, 'addresses'],
  ['low', /\b(phone|mobile|telephone)\b/, 'phone numbers'],
  ['low', /\b(notes?|comments?|remarks?|internal)\b/, 'free-text notes, so read them before sending'],
];
const words = name => name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-.\s]+/g, ' ').trim().toLowerCase();

function checkCsv(bytes, add) {
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
  else try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('windows-1252').decode(bytes); }
  if (text.includes('\0')) throw new CannotCheck('This file is named like a CSV but is not plain text.');
  const rows = parseCsv(text, guessDelimiter(text));
  if (!rows.length) return;

  const looksLikeData = v => /^[-+]?[\d.,]+$/.test(v) || isEmail(v) || isCard(v) || isSecret(v) || isPhone(v);
  const hasHeader = rows.length > 1 && !rows[0].some(v => looksLikeData(v.trim()));
  const data = hasHeader ? rows.slice(1) : rows;
  const found = { high: [], low: [] };
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);

  for (let c = 0; c < width; c++) {
    const name = (hasHeader && rows[0][c] || '').trim(), label = name ? `Column "${clip(name, 40)}"` : `Column ${c + 1}`;
    const n = { card: 0, secret: 0, email: 0, phone: 0 };
    let filled = 0;
    for (const r of data) {
      const v = (r[c] || '').trim();
      if (!v) continue;
      filled++;
      if (isCard(v)) n.card++; else if (isSecret(v)) n.secret++; else if (isEmail(v)) n.email++; else if (isPhone(v)) n.phone++;
    }
    if (!filled) continue;
    // One number in ten passes the card check by chance, so ask for most of the column.
    if (n.card > filled / 2) { found.high.push(`${label}: ${plural(n.card, 'value')} that look like card numbers`); continue; }
    if (n.secret) { found.high.push(`${label}: ${plural(n.secret, 'value')} that look like passwords or keys`); continue; }
    const named = PRIVATE_NAMES.find(([, re]) => re.test(words(name)));
    if (n.email) found.low.push(`${label}: ${plural(n.email, 'email address', 'email addresses')}`);
    else if (named) found[named[0]].push(`${label}: may hold ${named[2]} (${plural(filled, 'filled row')})`);
    else if (n.phone > filled / 2) found.low.push(`${label}: ${plural(n.phone, 'value')} that look like phone numbers`);
  }
  const fix = 'Delete the columns this person does not need, then save a new copy.';
  if (found.high.length) add('high', 'private-columns', 'Columns that look private', found.high, fix);
  if (found.low.length) add('low', 'personal-columns', 'Columns with contact or personal details', found.low, fix);
}
