/* ==========================================================================
   PDF с бланками участников по СОХРАНЁННОЙ игре — серверная обёртка.

   Сама вёрстка живёт в lib/blanks-core.js: её же рисует браузер на странице
   игры без интернета, поэтому бланки онлайн и офлайн одинаковые. Здесь
   только документ pdfkit, шрифты и поток ответа.

   Раскладка в снимке игры уже зафиксирована, значит бланки гарантированно
   совпадают с тем, что реально прозвучит.
   ========================================================================== */

const PDFDocument = require('pdfkit');
const qrcode = require('qrcode-generator');
const { render, FONTS, DOC_OPTIONS, MAX_PLAYERS, CELLS } = require('./blanks-core');

// Кириллица: встроенные шрифты pdfkit (Helvetica и компания) её не содержат
// вообще — без подключения TTF русский текст в PDF превращается в пустые
// прямоугольники. Шрифты берём npm-пакетами, а не файлами в репозитории, чтобы
// в git не лежали мегабайты бинарников. Те же файлы сервер отдаёт страницам
// игры (см. /fonts/* в server.js): адрес → файл.
const sofia = (pkg, file) => require.resolve(`@expo-google-fonts/${pkg}/${file}.ttf`);
const FONT_FILES = {
  '/fonts/SofiaSans-400.ttf': sofia('sofia-sans', '400Regular/SofiaSans_400Regular'),
  '/fonts/SofiaSans-500.ttf': sofia('sofia-sans', '500Medium/SofiaSans_500Medium'),
  '/fonts/SofiaSans-600.ttf': sofia('sofia-sans', '600SemiBold/SofiaSans_600SemiBold'),
  '/fonts/SofiaSansCondensed-400.ttf': sofia('sofia-sans-condensed', '400Regular/SofiaSansCondensed_400Regular'),
  '/fonts/SofiaSansCondensed-500.ttf': sofia('sofia-sans-condensed', '500Medium/SofiaSansCondensed_500Medium'),
  '/fonts/SofiaSansCondensed-600.ttf': sofia('sofia-sans-condensed', '600SemiBold/SofiaSansCondensed_600SemiBold'),
  '/fonts/SofiaSansCondensed-700.ttf': sofia('sofia-sans-condensed', '700Bold/SofiaSansCondensed_700Bold'),
  '/fonts/DejaVuSans.ttf': require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'),
  '/fonts/DejaVuSans-Bold.ttf': require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'),
};

/* Пишет готовый PDF в переданный поток (res).
   game — строка из saved_games, players — сколько участников. */
async function streamBlanksPdf(stream, game, players, design) {
  const data = typeof game.data === 'string' ? JSON.parse(game.data) : game.data;
  const doc = new PDFDocument(DOC_OPTIONS);
  Object.entries(FONTS).forEach(([name, url]) => doc.registerFont(name, FONT_FILES[url]));
  doc.pipe(stream);
  render(doc, { id: game.id, name: game.name, rounds: data.rounds, tracks: data.tracks }, players, design, qrcode);
}

module.exports = { streamBlanksPdf, MAX_PLAYERS, CELLS, FONT_FILES };
