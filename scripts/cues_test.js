/* Проверка мест в песне (public/cues.js): node scripts/cues_test.js */
const assert = require('assert');
const C = require('../public/cues.js');
const near = (a, b, d = 0.3) => assert.ok(Math.abs(a - b) <= d, `${a} вместо ${b}`);
const line = (text, times) => { const w = text.split(' ').map((x, i) => ({ w: x, start: times[i][0], end: times[i][1] })); return { text, words: w, start: w[0].start, end: w[w.length - 1].end }; };
const even = (text, from, to) => { const n = text.split(' ').length, d = (to - from) / n; return line(text, Array.from({ length: n }, (_, i) => [from + d * i, from + d * (i + 1)])); };

// Строка без слов: «на-на-на».
['на-на-на-на', 'О-о-о', 'ооооооо', 'La la la la', 'Ra-ra, ah-ah-ah', 'Эй-эй-эй'].forEach(s => assert.ok(C.isVocalLine({ text: s }), s));
['Да', 'Кто она такая', 'Я и ты', 'ты да я да мы', 'Do you know', 'Come on come on'].forEach(s => assert.ok(!C.isVocalLine({ text: s }), s));

// Первые слова не распознались и размазаны от нуля: ставим вплотную к распознанному.
{
  const S = 20, K = 3, t = k => [S * (k + 1) / (K + 1), S * (k + 1) / (K + 1) + 0.3];
  const L = [line('раз два три четыре пять', [t(0), t(1), t(2), [20, 20.4], [20.4, 20.8]]), even('вторая строка песни', 22, 24)];
  const N = C.tidyLines(L);
  near(N[0].start, 18.8); near(N[0].end, 20.8);
  near(L[0].start, 5, 0.01);                                        // исходная разметка цела
  near(C.trackCues({ lines: L, syncPct: 80 }).words, 18.3);
}
// Случайное слово на проигрыше: песня начинается после растянутых слов.
{
  const L = [line('раз два три четыре', [[1, 1.4], [1.4, 7.4], [7.4, 13.4], [13.4, 19.4]]), even('вторая строка песни', 19.4, 21), even('третья строка песни', 22, 24)];
  near(C.tidyLines(L)[0].start, 17.8);
  assert.deepStrictEqual(C.dropStray({ 0: { start: 1, end: 1.4 }, 4: { start: 19.4, end: 20 } }, [0, 4, 5]), [4, 5]);
}
// Проигрыш достался первому слову строки.
near(C.tidyLines([even('первая строка песни', 5, 7), line('вот она вторая строка', [[7, 30], [30, 30.4], [30.4, 30.8], [30.8, 31.2]])])[1].start, 29.4);
// Долгая последняя нота — не проигрыш.
near(C.tidyLines([even('первая строка песни', 5, 7), line('и тебя люблю', [[8, 8.4], [8.4, 8.8], [8.8, 14]])])[1].start, 8, 0.01);
// Ручная разметка: строки перед проигрышем длинные, но их начала верные.
{
  const byLen = (text, from, to) => { const ws = text.split(' '), n = ws.reduce((s, w) => s + w.length + 1, 0); let t = from; return line(text, ws.map(w => { const a = t; t += (to - from) * (w.length + 1) / n; return [a, t]; })); };
  const L = [byLen('первая длинная строка', 5, 8), byLen('а вот перед проигрышем', 8, 40), byLen('и ещё одна строка', 40, 43), byLen('последняя строка этой песни', 43, 46)];
  assert.deepStrictEqual(C.tidyLines(L).map(l => l.start), [5, 8, 40, 43]);
  const M = [byLen('первая длинная строка', 0, 20), ...L.slice(2)].concat(byLen('конец', 46, 49));   // первую не отметили
  near(C.tidyLines(M)[0].start, 17);
}
// Ровная разметка не меняется.
{ const L = [even('раз два три', 3, 6), even('ещё одна строка', 6, 9)]; assert.deepStrictEqual(C.tidyLines(L).map(l => [l.start, l.end]), [[3, 6], [6, 9]]); }

// Места: слова — после «на-на-на», ручная отметка главнее, плохой разметке не верим.
{
  const lines = [even('на на на на', 4, 7), even('первые слова песни', 12, 14)];
  const c = C.trackCues({ lines, syncPct: 100, hook: 40 });
  assert.deepStrictEqual(c, { hook: 40, words: 11.5, vocal: null, start: 0 });
  assert.strictEqual(C.trackCues({ lines, syncPct: 100, cues: { words: 9 } }).words, 9);
  assert.strictEqual(C.trackCues({ lines, syncPct: 10 }).words, null);
  assert.strictEqual(C.startAt({ ...c, vocal: 33 }, 'vocal'), 33);
  assert.strictEqual(C.startAt(c, 'vocal'), 40);
  assert.strictEqual(C.startAt({ ...c, hook: null }, 'hook'), 0);
}
// Распевка: строки перед припевом, не ближе 6 секунд и не через проигрыш.
{
  const lines = [even('куплет первая строка', 10, 13), even('куплет вторая строка', 20, 23), even('подводка первая строка', 32, 35), even('подводка вторая строка', 36, 39), even('это уже припев', 40, 43)];
  const v = (hook, L = lines) => C.trackCues({ lines: L, syncPct: 100, hook }).vocal;
  assert.strictEqual(v(39.7), 31.5);
  assert.strictEqual(v(10), null);                                  // песня начинается с припева
  assert.strictEqual(v(70, lines.slice(0, 2)), null);               // до припева длинный проигрыш
  assert.strictEqual(v(39.7, [lines[1], lines[3], lines[4]]), 19.5);
  assert.strictEqual(C.trackCues({ lines, syncPct: 100, hook: 39.7, cues: { vocal: 20 } }).vocal, 20);
}
// Пропуск между строками: каждое слово у своей строки.
{
  const W = [{ li: 0, start: 1, end: 1.4 }, { li: 0 }, { li: 1 }, { li: 1, start: 30, end: 30.4 }];
  C.spread(W, 1, 2, 1.4, 30);
  near(W[1].start, 1.4, 0.01); near(W[2].end, 30, 0.01); near(W[2].start, 29.6, 0.01);
}
console.log('Места в песне: всё верно');
