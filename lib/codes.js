// Извлекает промокоды из текста, скопированного в Telegram (или откуда угодно).

// Убираем ссылки, почту и «доменные» куски, чтобы случайные ID из URL
// (например, youtube.com/shorts/<id>?si=<id>) не принимались за промокоды.
function stripLinks(text) {
  return String(text)
    .replace(/(?:https?:\/\/|tg:\/\/|www\.)\S+/gi, ' ')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, ' ')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?/gi, ' ');
}

// В постах коды нередко маскируют звёздочкой: «9P*J67QVM» (а также «9P * J67QVM»,
// «9P**J67QVM»). Убираем звёздочки только между буквами/цифрами, чтобы не
// склеивать соседние слова вокруг одиночной «*».
const MASK_RE = /([A-Za-z0-9])[ \t]*(?:[*✱∗])+[ \t]*(?=[A-Za-z0-9])/g;
function unmaskCodes(text) {
  let s = String(text);
  // Но «*» — ещё и знак умножения в заданиях-примерах: «(2*3)T(1+1)9CE3».
  // Прячем арифметику в скобках, чтобы не съесть там умножение.
  const math = [];
  s = s.replace(/\([0-9+\-*/().:\s]+\)/g, (m) => {
    math.push(m);
    return String.fromCharCode(0xe000 + math.length - 1);
  });
  s = s.replace(MASK_RE, '$1');
  return s.replace(/[\ue000-\uf8ff]/g, (m) => math[m.charCodeAt(0) - 0xe000] ?? m);
}

function evalArithmetic(expr) {
  const s = expr
    .replace(/[×х]/gi, '*')
    .replace(/[÷:]/g, '/')
    .replace(/[−–]/g, '-')
    .replace(/\s+/g, '');
  if (!s || !/^[0-9+\-*/()]+$/.test(s)) return null;
  try {
    const v = Function('"use strict";return (' + s + ')')();
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) return null;
    return String(v);
  } catch {
    return null;
  }
}

// Приводим запись примера к виду без пробелов: «(30 + 63) T (1 + 1) 9CE3»
// → «(30+63)T(1+1)9CE3».
function normalizeFormula(text) {
  let s = String(text)
    .replace(/[×х]/gi, '*')
    .replace(/[÷]/g, '/')
    .replace(/(\d)\s*:\s*(?=\d)/g, '$1/')
    .replace(/[−–]/g, '-');
  s = s.replace(/\(\s*([0-9+\-*/().:\s]+?)\s*\)/g, (m, e) => '(' + e.replace(/\s+/g, '') + ')');
  s = s.replace(/\)\s+(?=[A-Za-z0-9(])/g, ')');
  s = s.replace(/([A-Za-z0-9])\s+\(/g, '$1(');
  s = s.replace(/\s*([+\-*/])\s*/g, '$1');
  return s;
}

function solveFormula(candidate) {
  let s = candidate;
  let guard = 0;
  while (s.includes('(')) {
    const next = s.replace(/\(([0-9+\-*/]+)\)/g, (m, expr) => {
      const v = evalArithmetic(expr);
      return v === null ? m : v;
    });
    if (next === s) return null; // не смогли вычислить — не наш случай
    s = next;
    if (++guard > 20) return null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  return s.toUpperCase();
}

/**
 * Решает «задания» вида (30+63)T(1+1)9CE3 → 93T29CE3.
 * Арифметика в скобках вычисляется, буквы и остальные символы остаются как есть.
 */
function solveTasks(text) {
  const out = new Set();
  const clean = unmaskCodes(stripLinks(text));
  for (const rawLine of clean.split(/[\r\n]+/)) {
    const line = normalizeFormula(rawLine);
    const re = /[A-Za-z0-9(][A-Za-z0-9()+\-*/]*/g;
    let m;
    while ((m = re.exec(line))) {
      const cand = m[0];
      if (!cand.includes('(')) continue;
      if (!/[0-9]/.test(cand)) continue;
      const solved = solveFormula(cand);
      if (!solved) continue;
      if (solved.length < 5 || solved.length > 32) continue;
      if (!/[A-Za-z]/.test(solved)) continue;
      if (!/[0-9]/.test(solved)) continue;
      out.add(solved);
    }
  }
  return [...out];
}

function extractCodes(text) {
  const found = new Set();
  const matches = unmaskCodes(stripLinks(text)).matchAll(/[A-Za-z0-9][A-Za-z0-9_-]{3,31}/g);
  for (const m of matches) {
    let t = m[0].replace(/[-_]+$/, '');
    if (t.length < 5) continue;
    if (!/[A-Za-z]/.test(t)) continue; // только цифры — не код
    if (!/\d/.test(t)) continue;       // без цифр — скорее слово, не код
    if (/^[0-9a-f]{32}$/i.test(t)) continue; // api_hash / хеш, не промокод
    found.add(t.toUpperCase());
  }
  for (const solved of solveTasks(text)) {
    for (const t of [...found]) {
      if (t !== solved && solved.includes(t)) found.delete(t);
    }
    found.add(solved);
  }
  return [...found];
}

function normalizeManual(code) {
  const t = String(code || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[*✱∗]/g, '');
  return t ? t.toUpperCase() : '';
}

module.exports = { extractCodes, solveTasks, normalizeManual, unmaskCodes };
