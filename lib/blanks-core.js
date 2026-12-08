/* ==========================================================================
   Вёрстка бланков участников — одна на сервер и на игру без интернета.

   На сервере её вызывает lib/blanks-pdf.js (PDF по сохранённой игре), в
   браузере — страница /offline: там та же вёрстка рисуется браузерной
   сборкой pdfkit. Поэтому бланки без интернета выглядят точно так же, как
   онлайн, а для той же игры и того же числа участников получаются те же
   самые листы. Сюда передаётся уже созданный документ pdfkit со шрифтами из
   FONTS и библиотека QR-кодов.

   Бланк двусторонний: на лицевой стороне игровое поле, на обороте правила и
   crazy-меню (платные услуги, MENU). Оборот у всех листов одинаковый.

   Как это устроено по смыслу игры:
     - в игре три блока (раунда), в каждом свой набор треков;
     - каждый участник получает по одному бланку на каждый блок, то есть за
       игру у него на руках оказывается три листа;
     - все бланки одного блока собраны из треков ровно этого блока, но у
       каждого участника треки стоят в своём случайном порядке — иначе
       выигрывали бы все одновременно.

   Порядок страниц — по блокам: сначала все бланки первого блока, потом
   второго, потом третьего (удобно раздавать пачкой перед каждым блоком).

   На каждом листе напечатан номер бланка. По номеру программа знает состав
   листа (buildCards) и сама следит за игрой: какая песня где зачёркнута, кто
   собрал линию и кто победил (cardStats, linePlaces, goalWinners). Состав № 13
   зависит только от игры, раунда и набора песен в нём — не от того, сколько
   бланков напечатали и на каких числах стоят песни. Поэтому допечатать ещё
   двадцать бланков можно, не испортив уже розданные.
   ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MBBlanks = factory();
}(typeof self !== 'undefined' ? self : this, function () {

  const COLS = 5;
  const ROWS = 5;
  const CELLS = COLS * ROWS;          // 25 клеток на бланке, всегда
  const MAX_PLAYERS = 300;

  const PAGE_MARGIN = 34;             // ~12 мм
  const CELL_PAD = 6;
  const DOC_OPTIONS = { size: 'A4', margin: PAGE_MARGIN, autoFirstPage: false };

  // Имя шрифта в документе → адрес, по которому его отдаёт сервер. DejaVu —
  // запасной: в нём есть редкие буквы, которых нет в основном шрифте.
  const FONTS = {
    regular: '/fonts/SofiaSansCondensed-400.ttf',
    medium: '/fonts/SofiaSansCondensed-500.ttf',
    bold: '/fonts/SofiaSansCondensed-700.ttf',
    'spare-regular': '/fonts/DejaVuSans.ttf',
    'spare-bold': '/fonts/DejaVuSans-Bold.ttf',
  };

  /* ---------- Crazy-меню ----------
     Платные услуги. Отсюда их берут и оборот бланка, и экран диджея, поэтому
     напечатанное не расходится с тем, что считает программа. Цены ведущий
     меняет в оформлении бланка. */
  const ORDER_MAX = 4;                // заказов песни за раунд на один бланк
  const SPIN_MAX = 5;                 // прокруток барабана за раунд на один бланк
  const money = n => String(n).replace(/\B(?=(\d{3})+$)/g, '\u00a0');
  // Каждая следующая песня вдвое дороже; done — сколько бланк уже заказал.
  const orderPrice = (price, done) => price * Math.pow(2, done);
  const MENU = [
    { id: 'number', name: 'Открыть цифру', price: 300,
      rule: () => 'Назовите любое число, которое ещё не открыто на экране. Диджей откроет его следующим.' },
    { id: 'order', name: 'Заказать клетку', price: 500,
      rule: p => `Выберите песню в своём бланке, она прозвучит следующей. Первая за раунд стоит ${money(p)}, вторая ${money(orderPrice(p, 1))}, третья ${money(orderPrice(p, 2))}, четвёртая ${money(orderPrice(p, 3))}. Больше четырёх за раунд нельзя. Последнюю клетку до победы заказать нельзя.` },
    { id: 'drum', name: 'Барабан', price: 100,
      rule: () => 'Барабан на экране покажет клетку, например Б4. Зачеркните её в своём бланке, даже если песня ещё не звучала. Если она уже зачёркнута, не повезло. До пяти прокруток за раунд.' },
    { id: 'auction', name: 'Аукцион', price: 1000, from: true,
      rule: () => 'Один раз за раунд, после первой линии в зале. Кто предложит больше всех, выбирает следующую песню из своего бланка, кроме последней до победы.' },
    { id: 'extra', name: 'Ещё один бланк', price: 500,
      rule: () => 'Играйте двумя бланками сразу. Песни, которые уже прозвучали в этом раунде, в новом бланке тоже считаются.' },
    { id: 'sing', name: 'Спеть самому', price: 300,
      rule: () => 'Выходите к микрофону и пойте песню, которая звучит. Слова будут на экране.' },
  ];
  // { id услуги: цена } — из оформления, а чего там нет, то обычная.
  function menuPrices(saved) {
    const prices = {};
    MENU.forEach(m => {
      const n = parseInt((saved || {})[m.id], 10);
      prices[m.id] = n > 0 ? n : m.price;
    });
    return prices;
  }

  // Подпись клетки, как в морском бою: столбец буквой, строка цифрой. Просто
  // числа от 1 до 25 путались бы с числами на экране.
  const cellName = i => 'АБВГД'[i % COLS] + (Math.floor(i / COLS) + 1);

  const mulberry32 = seed => () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Фишер–Йейтс на детерминированном ГПСЧ. Детерминированность важна: повторное
  // скачивание того же PDF по той же ссылке даёт те же бланки, а значит
  // перепечатать потерянный лист можно, не пересобирая весь комплект.
  function shuffle(arr, rnd) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /* Собирает раскладки бланков для одного блока: players штук по 25 клеток.
     Если треков в блоке больше 25 — каждому участнику достаются свои случайные
     25 из общего пула (это и есть основная лотерейная механика). Если меньше —
     лишние клетки останутся пустыми. */
  function buildCardsForRound(poolIds, players, rnd) {
    const cards = [];
    const seen = new Set();
    for (let i = 0; i < players; i++) {
      let card = null;
      // До 60 попыток подобрать раскладку, которой ещё ни у кого нет. Полного
      // совпадения бланков при большом пуле практически не бывает, но при
      // маленьком (скажем, ровно 25 треков и 100 участников) повторы неизбежны
      // математически — тогда после попыток просто берём что вышло.
      for (let attempt = 0; attempt < 60; attempt++) {
        const candidate = shuffle(poolIds, rnd).slice(0, CELLS);
        const sig = candidate.join('|');
        if (!seen.has(sig)) { seen.add(sig); card = candidate; break; }
        card = candidate;
      }
      cards.push(card);
    }
    return cards;
  }

  // Набор песен раунда. Порядок — по id, а не по числам: если песни
  // поменяли местами на поле, бланки остаются теми же.
  const roundPool = r => [...new Set(Object.values((r && r.map) || {}).filter(Boolean))].sort();
  const clampCount = n => Math.max(1, Math.min(MAX_PLAYERS, parseInt(n, 10) || 1));

  /* Бланки одного раунда: cards[0] — это лист № 1, в нём 25 id песен по
     строкам. У каждого раунда свой сид от id игры, поэтому комплект
     воспроизводим — и при печати, и в игре, и онлайн, и без интернета. */
  function buildCards(gameId, round, roundIdx, players) {
    const pool = roundPool(round);
    if (!pool.length) return [];
    let seed = 0;
    for (const ch of gameId + ':' + roundIdx) seed = (seed * 31 + ch.charCodeAt(0)) | 0;
    return buildCardsForRound(pool, clampCount(players), mulberry32(seed));
  }

  /* ---------- Слежение за игрой ---------- */
  // Линия — пять клеток подряд в любую сторону: строка, столбец или одна из
  // двух диагоналей.
  const LINES = [];
  const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
  for (let r = 0; r < ROWS; r++) LINES.push(range(COLS, c => r * COLS + c));
  for (let c = 0; c < COLS; c++) LINES.push(range(ROWS, r => r * COLS + c));
  LINES.push(range(ROWS, i => i * COLS + i), range(ROWS, i => i * COLS + COLS - 1 - i));

  /* Победа — две линии, которые пересеклись (есть общая клетка) или
     соприкоснулись (две соседние строки или два соседних столбца). Не
     подходят только параллельные линии, между которыми есть просвет. */
  const sameKind = (a, b) => (a < ROWS && b < ROWS) || (a >= ROWS && b >= ROWS && a < ROWS + COLS && b < ROWS + COLS);
  const PAIRS = [];
  for (let a = 0; a < LINES.length; a++) {
    for (let b = a + 1; b < LINES.length; b++) {
      if (sameKind(a, b) && b - a > 1) continue;
      PAIRS.push([a, b, [...new Set([...LINES[a], ...LINES[b]])]]);
    }
  }

  // Победил ли бланк, если зачёркнуты клетки, для которых has(клетка) — да.
  const isWin = (ids, has) => PAIRS.some(([a, b, cells]) =>
    LINES[a].some(c => ids[c]) && LINES[b].some(c => ids[c]) && cells.every(c => !ids[c] || has(c)));

  /* Что происходит с каждым бланком. playedIds — песни в том порядке, в
     каком они звучали. spins — клетки, которые зачеркнул барабан: { no, cell,
     t }, где t стоит между песнями (16.001 — первая прокрутка после 16-й
     песни). Такая клетка засчитана только этому бланку. Пустые клетки (когда
     песен в раунде меньше 25) в счёт не идут, а линия из одних пустых клеток —
     не линия.
       marked / total      — сколько клеток зачёркнуто и сколько всего
       lines               — сколько линий собрано
       lineLeft, goalLeft  — сколько песен осталось до линии и до победы
       lineAt, goalAt      — на какой по счёту песне это случилось (0 — ещё нет)
       goalCells           — клетки двух линий, которые принесли победу */
  function cardStats(cards, playedIds, spins) {
    const pos = new Map();
    playedIds.forEach((id, i) => { if (!pos.has(id)) pos.set(id, i + 1); });
    const at = t => (t === Infinity ? 0 : t);
    const bySpin = {};
    (spins || []).forEach(x => {
      const own = bySpin[x.no] || (bySpin[x.no] = {});
      own[x.cell] = Math.min(own[x.cell] || Infinity, x.t);
    });

    return cards.map((ids, i) => {
      const own = bySpin[i + 1] || {};
      // Когда зачеркнули клетку: песней или барабаном, что раньше.
      const when = ids.map((id, c) => (id ? Math.min(pos.get(id) || Infinity, own[c] || Infinity) : 0));
      const leftIn = cells => cells.filter(c => ids[c] && when[c] === Infinity).length;
      // Когда собрана каждая линия: на песне, закрывшей её последнюю клетку.
      const times = LINES.map(l => {
        const cells = l.filter(c => ids[c]);
        return cells.length ? Math.max(...cells.map(c => when[c])) : null;
      });
      const pairs = PAIRS.filter(([a, b]) => times[a] !== null && times[b] !== null);
      const real = LINES.filter((l, k) => times[k] !== null);
      const goalAt = at(Math.min(...pairs.map(([a, b]) => Math.max(times[a], times[b]))));
      const won = goalAt && pairs.find(([a, b]) => Math.max(times[a], times[b]) === goalAt);
      return {
        no: i + 1, marked: ids.filter((id, c) => id && when[c] !== Infinity).length, total: ids.filter(Boolean).length,
        lines: times.filter(t => t !== null && t !== Infinity).length,
        lineLeft: Math.min(...real.map(leftIn)),
        goalLeft: Math.min(...pairs.map(p => leftIn(p[2]))),
        lineAt: at(Math.min(...times.filter(t => t !== null))),
        goalAt, goalCells: won ? won[2] : null,
      };
    });
  }

  /* Победители среди бланков, которые сейчас в игре (out — те, что не в
     игре). Если на одной песне успели несколько — вернутся все. Считается
     каждый раз заново по порядку песен, поэтому когда бланк убирают из игры,
     сразу виден следующий настоящий победитель, даже если с тех пор
     прозвучало ещё несколько песен. */
  function goalWinners(stats, out) {
    const done = stats.filter(s => s.goalAt && !out[s.no]);
    if (!done.length) return null;
    const at = Math.min(...done.map(s => s.goalAt));
    return { at, nos: done.filter(s => s.goalAt === at).map(s => s.no) };
  }

  /* Линии: первая и ещё две после неё. Дальше не показываем — к середине
     раунда по одной линии есть почти у всех. given — места, за которые приз
     уже выдан, они не пересчитываются. until — песня, на которой уже
     победили: линии после победы никому не нужны. */
  const LINE_PLACES = 3;
  function linePlaces(stats, out, given, until) {
    const taken = new Set(given.flatMap(g => g.nos));
    const rest = stats.filter(s => s.lineAt && !out[s.no] && !taken.has(s.no) && !(until && s.lineAt > until));
    const songs = [...new Set(rest.map(s => s.lineAt))].sort((a, b) => a - b).slice(0, Math.max(0, LINE_PLACES - given.length));
    return [
      ...given.map(g => ({ at: g.at, nos: g.nos, given: true })),
      ...songs.map(at => ({ at, nos: rest.filter(s => s.lineAt === at).map(s => s.no) })),
    ].sort((a, b) => a.at - b.at).map((g, i) => Object.assign(g, { place: i + 1 }));
  }

  /* QR-код строим сами, а не берём картинкой у внешнего сервиса: без
     интернета его взять неоткуда, а онлайн так не приходится отправлять
     ссылку постороннему сайту. Слишком длинная ссылка в QR не влезет —
     тогда бланки просто печатаются без него. */
  function qrMatrix(qrcode, text) {
    if (!qrcode || !text) return null;
    try {
      if (qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs['UTF-8']) {
        qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
      }
      const q = qrcode(0, 'M');
      q.addData(text);
      q.make();
      const n = q.getModuleCount();
      const rows = [];
      for (let r = 0; r < n; r++) {
        const row = [];
        for (let c = 0; c < n; c++) row.push(q.isDark(r, c));
        rows.push(row);
      }
      return rows;
    } catch (e) {
      return null;
    }
  }
  // Соседние тёмные модули одной строки рисуем одним прямоугольником, с
  // крошечным нахлёстом — иначе при печати между ними просвечивают волоски.
  function drawQr(doc, m, x, y, size) {
    const n = m.length;
    const s = size / n;
    doc.save();
    for (let r = 0; r < n; r++) {
      let c = 0;
      while (c < n) {
        if (!m[r][c]) { c++; continue; }
        let e = c;
        while (e < n && m[r][e]) e++;
        doc.rect(x + c * s, y + r * s, (e - c) * s + 0.1, s + 0.1);
        c = e;
      }
    }
    doc.fillColor('#000').fill();
    doc.restore();
  }

  // Есть ли в шрифте все буквы строки. Если нет (казахская «ң», иероглифы) —
  // пишем её запасным шрифтом, иначе в PDF выйдут пустые прямоугольники.
  function useFont(doc, kind, text) {
    doc.font(kind);
    const f = doc._font && doc._font.font;
    if (!f || !f.hasGlyphForCodePoint) return;
    // В Sofia Sans кириллица по умолчанию болгарская: «лото» выходит похожим на
    // «ʌomo». Набор ss01 включает русские буквы. Включаем его самому шрифту, а
    // не опцией в каждом вызове: с опцией pdfkit не запоминает слова, и пачка
    // на 300 гостей собиралась бы в разы дольше.
    if (!f.ruLetters) {
      const layout = f.layout.bind(f);
      f.layout = (str, features, ...rest) => layout(str, features || ['ss01'], ...rest);
      f.ruLetters = true;
    }
    if ([...String(text)].some(ch => ch > ' ' && !f.hasGlyphForCodePoint(ch.codePointAt(0)))) {
      doc.font(kind === 'bold' ? 'spare-bold' : 'spare-regular');
    }
  }
  // Высота текста: меряем тем же шрифтом и кеглем, каким будем писать.
  function measure(doc, kind, size, text, width, align) {
    useFont(doc, kind, text);
    doc.fontSize(size);
    return doc.heightOfString(text, { width, align: align || 'left' });
  }
  function write(doc, kind, size, text, x, y, width, align) {
    useFont(doc, kind, text);
    doc.fontSize(size).text(text, x, y, { width, align: align || 'left' });
  }
  // Одна строка целиком, без переноса и без обрезки по ширине.
  function writeLine(doc, kind, size, text, x, y) {
    useFont(doc, kind, text);
    doc.fontSize(size).text(text, x, y, { lineBreak: false });
  }
  const widthOf = (doc, kind, size, text) => { useFont(doc, kind, text); return doc.fontSize(size).widthOfString(text); };

  /* Подбирает самый крупный кегль, при котором название и исполнитель ещё
     влезают в клетку, а слова не рвутся посередине. Названия песен по длине
     отличаются в разы («Ты» против «Пачка сигарет на двоих в холодном
     ноябре»), фиксированный размер либо мельчит все клетки, либо обрезает
     длинные. */
  function fitCell(doc, title, artist, w, h) {
    // Сначала по самому длинному слову, отдельно название и исполнитель.
    const byWords = (kind, size, text) => {
      const widest = Math.max(...text.split(/\s+/).map(word => widthOf(doc, kind, size, word)));
      return widest > w ? Math.floor(size * w / widest * 4) / 4 : size;
    };
    const f = { size: byWords('bold', 17.5, title), small: artist ? byWords('regular', 13.5, artist) : 0 };
    // Потом вместе — по высоте клетки.
    for (;;) {
      f.th = measure(doc, 'bold', f.size, title, w, 'center');
      f.ah = artist ? measure(doc, 'regular', f.small, artist, w, 'center') : 0;
      if (f.th + f.ah <= h || f.size < 6) return f;
      f.size *= 0.95; f.small *= 0.95;
    }
  }

  // Три примера победы маленькими полями 5×5.
  const SAMPLES = [
    { name: 'пересеклись', cells: PAIRS.find(p => p[0] === 2 && p[1] === ROWS + 1)[2] },
    { name: 'рядом', cells: PAIRS.find(p => p[0] === 1 && p[1] === 2)[2] },
    { name: 'диагональ', cells: PAIRS.find(p => p[0] === 3 && p[1] === ROWS + COLS)[2] },
  ];
  function drawSample(doc, cells, x, y, size) {
    const step = size / COLS;
    const box = step * 0.86;
    for (let i = 0; i < CELLS; i++) {
      const cx = x + (i % COLS) * step, cy = y + Math.floor(i / COLS) * step;
      if (cells.includes(i)) doc.rect(cx, cy, box, box).fillColor('#000').fill();
      else doc.lineWidth(0.5).strokeColor('#888').rect(cx, cy, box, box).stroke();
    }
  }

  /* ---- Лицевая сторона: игровое поле ---- */
  function drawCard(doc, opts) {
    const { cardIds, cardNo, tracks, roundNo, design, qr } = opts;
    const left = PAGE_MARGIN;
    const right = doc.page.width - PAGE_MARGIN;
    const bottom = doc.page.height - PAGE_MARGIN;
    const innerW = right - left;
    const top = PAGE_MARGIN;

    // Номер бланка — крупно, в кольце, как на бочонке лото: по нему ведущий
    // находит победителя в зале.
    const R = 33, cx = right - R, cy = top + R;
    doc.strokeColor('#000').lineWidth(2).circle(cx, cy, R - 1).stroke();
    doc.lineWidth(0.9).circle(cx, cy, R - 6.5).stroke();
    const no = String(cardNo), noSize = no.length > 2 ? 25 : 31;
    doc.fillColor('#000');
    writeLine(doc, 'bold', noSize, no, cx - widthOf(doc, 'bold', noSize, no) / 2, cy - doc.currentLineHeight() / 2);
    const labelW = widthOf(doc, 'medium', 13, 'Бланк №');
    writeLine(doc, 'medium', 13, 'Бланк №', right - R * 2 - 9 - labelW, cy - doc.currentLineHeight() / 2);

    // Заголовок ведущий может вписать свой, любой длины, поэтому кегль подбираем.
    const titleW = innerW - R * 2 - labelW - 24;
    let titleSize = 40;
    while (titleSize > 16 && widthOf(doc, 'bold', titleSize, design.title) > titleW) titleSize -= 1;
    const titleH = measure(doc, 'bold', titleSize, design.title, titleW);
    const roundText = `Раунд ${roundNo}`;
    const roundH = measure(doc, 'medium', 16, roundText, titleW);
    const headY = top + Math.max(0, (R * 2 - titleH - roundH) / 2);
    write(doc, 'bold', titleSize, design.title, left, headY, titleW);
    write(doc, 'medium', 16, roundText, left, headY + titleH, titleW);
    let y = top + Math.max(R * 2, titleH + roundH) + 10;

    // Правило победы и три примера.
    const sample = 36, gap = 10;
    const samplesW = SAMPLES.length * (sample + gap);
    const ruleText = 'Победа: две линии, которые пересеклись или соприкоснулись, по горизонтали, вертикали или диагонали';
    const ruleW = innerW - samplesW - 10;
    write(doc, 'medium', 14, ruleText, left, y + Math.max(0, (sample - measure(doc, 'medium', 14, ruleText, ruleW)) / 2), ruleW);
    SAMPLES.forEach((m, i) => drawSample(doc, m.cells, right - samplesW + gap + i * (sample + gap), y, sample));
    y += sample + 10;

    /* Подвал считаем ДО сетки и от низа листа: меряем реальную высоту каждой
       строки при её реальной ширине, а сетке отдаём ровно остаток. Иначе
       длинная подпись переносится и уезжает за край страницы. */
    const qrSize = qr ? 78 : 0;
    const footerW = qr ? innerW - qrSize - 14 : innerW;
    const footer = [
      { text: 'Crazy-меню и правила на обороте', font: 'bold', size: 17 },
      design.nomination && { text: `Номинация: ${design.nomination}`, font: 'regular', size: 13.5 },
      design.tagline && { text: design.tagline, font: 'regular', size: 13.5 },
    ].filter(Boolean);
    footer.forEach(l => { l.h = measure(doc, l.font, l.size, l.text, footerW) + 2; });
    const footerTextH = footer.reduce((n, l) => n + l.h, 0);
    const footerH = Math.max(footerTextH, qrSize);

    // ---- Сетка 5×5 ----
    const cellW = innerW / COLS;
    const cellH = (bottom - footerH - 12 - y) / ROWS;
    const tw = cellW - CELL_PAD * 2;
    const nameH = 14;                 // место под подпись клетки — сверху и, для симметрии, снизу
    doc.strokeColor('#000').lineWidth(0.8);
    for (let i = 1; i < COLS; i++) doc.moveTo(left + i * cellW, y).lineTo(left + i * cellW, y + cellH * ROWS).stroke();
    for (let i = 1; i < ROWS; i++) doc.moveTo(left, y + i * cellH).lineTo(right, y + i * cellH).stroke();
    doc.lineWidth(1.8).rect(left, y, innerW, cellH * ROWS).stroke();
    for (let i = 0; i < CELLS; i++) {
      const x = left + (i % COLS) * cellW;
      const top0 = y + Math.floor(i / COLS) * cellH;
      const t = cardIds[i] ? tracks[cardIds[i]] : null;
      doc.fillColor('#555');
      writeLine(doc, 'medium', 11, cellName(i), x + CELL_PAD, top0 + 4);
      if (!t) {
        doc.fillColor('#aaa');
        write(doc, 'regular', 14, '—', x + CELL_PAD, top0 + cellH / 2 - 8, tw, 'center');
        continue;
      }
      const title = (t.title || '').trim() || 'Без названия';
      const artist = (t.artist || '').trim();
      const f = fitCell(doc, title, artist, tw, cellH - nameH * 2);
      const ty = top0 + (cellH - f.th - f.ah) / 2;
      doc.fillColor('#000');
      write(doc, 'bold', f.size, title, x + CELL_PAD, ty, tw, 'center');
      if (artist) { doc.fillColor('#222'); write(doc, 'regular', f.small, artist, x + CELL_PAD, ty + f.th, tw, 'center'); }
    }

    // ---- Подвал ----
    let fy = bottom - footerH + (footerH - footerTextH) / 2;
    doc.fillColor('#000');
    footer.forEach(l => { write(doc, l.font, l.size, l.text, left, fy, footerW); fy += l.h; });
    if (qr) drawQr(doc, qr, right - qrSize, bottom - qrSize, qrSize);
  }

  /* ---- Оборот: правила и crazy-меню. Один на все листы ---- */
  const HOW_TO = [
    'Диджей открывает число, под ним спрятана песня. Есть она в вашем бланке — зачеркните клетку.',
    'Линия: пять зачёркнутых клеток подряд по горизонтали, вертикали или диагонали.',
    'Победа: две линии, которые пересеклись или соприкоснулись.',
  ];
  function drawBack(doc, prices) {
    const left = PAGE_MARGIN;
    const right = doc.page.width - PAGE_MARGIN;
    const bottom = doc.page.height - PAGE_MARGIN;
    const innerW = right - left;
    let y = PAGE_MARGIN;
    doc.fillColor('#000');

    write(doc, 'bold', 33, 'Как играть', left, y, innerW);
    y = doc.y + 4;
    const sample = 54, gap = 12;
    const samplesW = SAMPLES.length * (sample + gap);
    const howW = innerW - samplesW - 10;
    const howY = y;
    HOW_TO.forEach(text => { write(doc, 'regular', 15.5, text, left, y, howW); y = doc.y + 4; });
    const sy = howY + Math.max(0, (y - howY - sample - 16) / 2);
    SAMPLES.forEach((m, i) => {
      const x = right - samplesW + gap + i * (sample + gap);
      drawSample(doc, m.cells, x, sy, sample);
      doc.fillColor('#000');
      writeLine(doc, 'medium', 11.5, m.name, x, sy + sample + 2);
    });
    y = Math.max(y, sy + sample + 18) + 10;

    write(doc, 'bold', 33, 'Crazy-меню', left, y, innerW);
    y = doc.y;
    write(doc, 'medium', 15.5, 'Подойдите к диджею, назовите номер бланка и номер услуги.', left, y, innerW);
    y = doc.y + 8;

    // Высоту строк меряем, а остаток листа раздаём между услугами поровну.
    const indent = 27, ruleW = innerW - indent;
    const rows = MENU.map(m => {
      const text = m.rule(prices[m.id]);
      return { m, text, h1: measure(doc, 'bold', 24, m.name, ruleW), h2: measure(doc, 'regular', 16, text, ruleW) };
    });
    const free = bottom - y - rows.reduce((n, l) => n + l.h1 + l.h2, 0);
    const pad = Math.max(2, free / rows.length / 2);
    rows.forEach((l, i) => {
      doc.strokeColor('#000').lineWidth(0.8).moveTo(left, y).lineTo(right, y).stroke();
      y += pad;
      const price = (l.m.from ? 'от ' : '') + money(prices[l.m.id]);
      doc.fillColor('#000');
      writeLine(doc, 'bold', 24, String(i + 1), left, y);
      writeLine(doc, 'bold', 24, l.m.name, left + indent, y);
      writeLine(doc, 'bold', 24, price, right - widthOf(doc, 'bold', 24, price), y);
      write(doc, 'regular', 16, l.text, left + indent, y + l.h1, ruleW);
      y += l.h1 + l.h2 + pad;
    });
  }

  // Раньше заголовок по умолчанию был прописными и в таком виде сохранился у
  // ведущих в оформлении.
  const TITLE = 'Музыкальное лото';
  const cleanTitle = t => { const s = String(t || '').trim(); return !s || s === TITLE.toUpperCase() ? TITLE : s; };

  /* Рисует все бланки игры в переданный документ и закрывает его.
     game: { id, name, rounds, tracks } — rounds с раскладкой map, tracks —
     словарь id → { title, artist }.
     design.sides — что печатать: 'both' (за каждым бланком его оборот, сразу
     под двустороннюю печать), 'front' (только лицевые: обороты напечатаны
     пачкой заранее) или 'back' (один лист оборота). */
  function render(doc, game, players, designOverrides, qrcode) {
    const rounds = game.rounds || [];
    const tracks = game.tracks || {};
    const design = Object.assign({ nomination: '', tagline: 'Давайте общаться!', qrUrl: '', sides: 'both' }, designOverrides || {});
    design.title = cleanTitle(design.title);
    const prices = menuPrices(design.prices);
    // Один QR на весь документ: ссылка у всех бланков одна.
    const qr = qrMatrix(qrcode, design.qrUrl);

    doc.info.Title = `Бланки — ${game.name || ''}`;
    if (design.sides === 'back') {
      drawBack(doc.addPage(), prices);
      doc.end();
      return;
    }

    let pages = 0;
    rounds.forEach((r, ri) => {
      const cards = buildCards(game.id, r, ri, players);   // у пустого блока бланков нет
      cards.forEach((cardIds, ci) => {
        doc.addPage();
        pages++;
        drawCard(doc, { cardIds, cardNo: ci + 1, tracks, roundNo: ri + 1, design, qr });
        if (design.sides !== 'front') drawBack(doc.addPage(), prices);
      });
    });

    // Ни одного непустого блока — отдать пустой PDF нельзя, pdfkit упадёт на
    // документе без страниц. Печатаем страницу-заглушку вместо загадочной ошибки.
    if (!pages) {
      doc.addPage().font('bold').fontSize(16)
        .text('В этой игре нет ни одного расставленного трека — бланки собрать не из чего.',
          PAGE_MARGIN, 200, { width: doc.page.width - PAGE_MARGIN * 2, align: 'center' });
    }

    doc.end();
  }

  return {
    render, buildCards, roundPool, cardStats, goalWinners, linePlaces, isWin, cellName, cleanTitle,
    MENU, menuPrices, money, orderPrice, ORDER_MAX, SPIN_MAX, TITLE,
    LINE_PLACES, LINES, FONTS, DOC_OPTIONS, MAX_PLAYERS, CELLS, COLS,
  };
}));
