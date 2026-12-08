/* ==========================================================================
   «Кто выигрывает» — программа сама следит за бланками гостей.

   Один код на онлайн-игру (game.html) и игру без интернета (offline.html):
     - полоса «1-я линия: бланк № 5», «Победа: бланк № 13» — над числами и в
       плеере. Линий показываем три, дальше ждём только победу;
     - победа на весь экран. Сама она открывается, только когда диджей вернулся
       к числам: пока песня звучит, зал должен узнать её раньше программы;
     - список лидеров справа от чисел;
     - окно со всеми бланками раунда: сколько зачёркнуто, сколько осталось,
       и сам бланк с зачёркнутыми песнями — сверить с листом гостя.

   Правила (что такое линия и победа) — в /blanks-core.js, оформление — в
   /game.css, платные услуги — в /crazy-menu.js, здесь только экран. На удачу
   это не влияет: число по-прежнему выпадает случайно или его называет гость, а
   программа лишь отмечает песню во всех бланках, где она есть.

   Бланков печатают больше, чем приходит гостей, и раздают как попало, поэтому
   заранее неизвестно, какие номера на руках. Считаем, что в игре все
   напечатанные, а лишние ведущий убирает кнопкой «Не в игре»: пачкой до игры
   (номера, которые остались у него) или по одному, когда победил бланк,
   которого ни у кого нет. Тогда программа сразу называет следующего.

   Отметки лежат прямо в раунде, в поле blanks:
     out    — { номер: 1 } — бланки не в игре;
     prizes — { lines: [{ nos, at }], goal: { nos, at } } — приз уже выдан.
              Выданный приз не пересчитывается, даже если потом бланк
              вернули в игру;
     sales  — проданные в этом раунде услуги crazy-меню. Из них берутся
              клетки, которые бланку зачеркнул барабан.
   ========================================================================== */
const MBWatch = (function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const HIDE_KEY = 'mb_watch_side_hidden';

  /* Бочонок лото с номером — так программа показывает и число, и бланк. */
  const barrel = n => `<svg class="barrel" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="49" fill="#a8713a"/><circle cx="50" cy="49" r="46.5" fill="#e6bd88"/>
    <path d="M9 34q40-13 82 0M5 52q44-9 90 2M9 68q42 11 81 2M22 83q28 6 55 0M24 16q26-7 53 1" fill="none" stroke="#cf9f65" stroke-width=".8"/>
    <circle cx="50" cy="49" r="37" fill="#f1d3a8" stroke="#b5243a" stroke-width="3"/>
    <text x="50" y="${n > 99 ? 62.5 : 64.5}" text-anchor="middle" font-size="${n > 99 ? 38 : 45}" font-weight="700" fill="#3a1a12" font-family="Sofia Sans Condensed,Arial Narrow,Arial">${n}</text></svg>`;
  // На какой песне это случилось. Дробное число — между песнями, от барабана.
  const onSong = at => (Number.isInteger(at) ? `на ${at}-й песне` : 'на барабане');

  // Какие бланки не в игре в следующем раунде: те же, что в этом, и ещё те, что
  // продали услугой «Ещё один бланк» — она только на один раунд.
  function outAfter(round) {
    const b = (round || {}).blanks;
    if (!b) return null;
    const out = Object.assign({}, b.out);
    (b.sales || []).forEach(x => { if (x.s === 'extra' && x.was) out[x.no] = 1; });
    return out;
  }
  // «101-200, 57» → [57, 101, …, 200]
  function parseNumbers(text, max) {
    const nos = new Set();
    for (const part of String(text).replace(/\s*[-–—]\s*/g, '-').split(/[,;\s]+/)) {
      if (!part) continue;
      const m = part.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) return null;
      const a = +m[1], b = m[2] ? +m[2] : a;
      for (let n = Math.min(a, b); n <= Math.min(max, Math.max(a, b)); n++) if (n > 0) nos.add(n);
    }
    return [...nos];
  }
  // [1,2,3,7] → «1–3, 7»
  function formatNumbers(nos) {
    const s = [...nos].sort((a, b) => a - b), out = [];
    for (let i = 0; i < s.length; i++) {
      let j = i;
      while (s[j + 1] === s[j] + 1) j++;
      out.push(i === j ? s[i] : s[i] + (j - i > 1 ? '–' : ', ') + s[j]);
      i = j;
    }
    return out.join(', ');
  }

  /* o — связь со страницей:
       round(), roundNo()     — текущий раунд и его номер
       prevOut()              — отметки «не в игре» прошлого раунда (или null)
       deck()                 — бланки раунда { gameId, gameName, count, cards, lost, choices } или null;
                                lost — сколько песен из бланков в раунде больше нет
       setCount(n), choose(id) — сколько бланков напечатано; от какой игры бланки
       track(id)              — песня { title, artist }
       save()                 — сохранить раунд
       emptyNote              — что сказать, когда бланков для раунда нет
       strips                 — куда рисовать полосу победителя
       side                   — куда рисовать лидеров */
  function create(o) {
    const full = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'bw-full' }));
    const card = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'bw-card' }));
    const stage = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'stagewin' }));
    let cardNo = 0, message = '', lastStrip = '', picking = null, seenGoal = '';

    const marks = () => { const r = o.round(); return (r.blanks = Object.assign({ out: {}, prizes: {}, sales: [] }, r.blanks)); };
    const peek = () => Object.assign({ out: {}, prizes: {}, sales: [] }, o.round().blanks);

    function compute() {
      const deck = o.deck();
      if (!deck || !deck.cards.length) return null;
      const r = o.round(), map = r.map || {}, played = r.played || {};
      const order = (r.history || []).filter(n => played[n] && map[n]).map(n => map[n]);
      const m = peek();
      // Песню отменили («Сбросить последнюю») — приз, выданный на ней, снимаем.
      // То же, если отменили прокрутку барабана, которая его принесла.
      const spins = m.sales.filter(x => x.s === 'drum').map(x => ({ no: x.no, cell: x.cell, t: x.at }));
      const valid = g => Math.floor(g.at) <= order.length && (Number.isInteger(g.at) || spins.some(x => x.t === g.at));
      const prizes = { lines: (m.prizes.lines || []).filter(valid) };
      if (m.prizes.goal && valid(m.prizes.goal)) prizes.goal = m.prizes.goal;
      if (r.blanks) r.blanks.prizes = prizes;

      const stats = MBBlanks.cardStats(deck.cards, order, spins);
      const goal = prizes.goal || MBBlanks.goalWinners(stats, m.out);
      const lines = MBBlanks.linePlaces(stats, m.out, prizes.lines, goal && goal.at);
      const placeOf = {};
      lines.forEach(g => g.nos.forEach(no => { placeOf[no] = g.place; }));
      const inPlay = stats.filter(s => !m.out[s.no]);
      const key = lines.length ? 'goalLeft' : 'lineLeft';
      const leaders = [...inPlay].sort((a, b) => a[key] - b[key] || a.goalLeft - b.goalLeft || b.marked - a.marked || a.no - b.no);
      return {
        deck, stats, out: m.out, goal, goalGiven: !!prizes.goal, lines, openLines: lines.filter(g => !g.given), placeOf,
        // Ждём ли ещё линий: места остались и победы пока нет.
        linesWanted: lines.length < MBBlanks.LINE_PLACES && !goal,
        inPlay, leaders, key, order, spins,
        // Зачёркнута ли клетка: песня прозвучала или её дал барабан.
        isMarked: (no, cell) => order.includes(deck.cards[no - 1][cell]) || spins.some(x => x.no === no && x.cell === cell),
      };
    }

    /* ---------- Действия ---------- */
    function setOut(nos, isOut) {
      const m = marks();
      m.out = m.out || {}; m.prizes = m.prizes || {};
      nos.forEach(no => { if (isOut) m.out[no] = 1; else delete m.out[no]; });
      // Убрали из игры бланк, которому уже записали приз, — приз снова ничей.
      if (isOut) {
        const still = g => ({ at: g.at, nos: g.nos.filter(no => !m.out[no]) });
        m.prizes.lines = (m.prizes.lines || []).map(still).filter(g => g.nos.length);
        if (m.prizes.goal) m.prizes.goal = still(m.prizes.goal);
        if (m.prizes.goal && !m.prizes.goal.nos.length) delete m.prizes.goal;
      }
      o.save(); update();
    }
    function givePrize(k) {
      const c = compute();
      if (!c) return;
      const m = marks();
      m.prizes = Object.assign({}, m.prizes);
      if (k === 'goal') m.prizes.goal = c.goal;
      else m.prizes.lines = c.lines.map(({ at, nos }) => ({ at, nos }));
      o.save(); update();
    }

    /* ---------- Полоса победителя ---------- */
    function stripHtml(c) {
      if (!c) return '';
      const group = (title, w) => {
        const shown = w.nos.slice(0, 8);
        return `<span class="bw-g"><span class="bw-t">${title}</span>
          ${shown.map(no => `<span class="bw-n"><button data-card="${no}" title="Показать песни этого бланка">№ ${no}</button><button data-out="${no}" title="Этого бланка нет у гостей — назвать следующего">Не в игре</button></span>`).join('')}
          ${w.nos.length > shown.length ? `<small>и ещё ${w.nos.length - shown.length}</small>` : ''}
          <small>${onSong(w.at)}</small></span>`;
      };
      const strip = (k, html, many) => `<div class="bw-win bw-${k}">${html}<span class="sp"></span>
        ${k === 'goal' ? '<button class="q" data-stage>На весь экран</button>' : ''}
        <button class="w" data-prize="${k}">${many ? 'Призы выданы' : 'Приз выдан'}</button></div>`;
      return (c.goal && !c.goalGiven ? strip('goal', group(c.goal.nos.length > 1 ? 'Победа: бланки' : 'Победа: бланк', c.goal), c.goal.nos.length > 1) : '')
        + (c.openLines.length ? strip('line', c.openLines.map(g => group(`${g.place}-я линия: ${c.openLines.length > 1 ? '' : g.nos.length > 1 ? 'бланки' : 'бланк'}`, g)).join(''), c.openLines.flatMap(g => g.nos).length > 1) : '');
    }

    /* ---------- Победа на весь экран ---------- */
    const goalSign = c => (c && c.goal && !c.goalGiven ? o.roundNo() + ':' + c.goal.at + ':' + c.goal.nos.join() : '');
    function renderStage(c) {
      if (!stage.classList.contains('on')) return;
      if (!goalSign(c)) { stage.classList.remove('on'); return; }
      const { nos, at } = c.goal;
      const acts = `<button class="w" data-prize="goal">${nos.length > 1 ? 'Призы выданы' : 'Приз выдан'}</button>`;
      if (nos.length === 1) {
        const cells = c.stats[nos[0] - 1].goalCells || [];
        stage.innerHTML = `${barrel(nos[0])}<div><h3>Победа</h3><p>Бланк № ${nos[0]}, ${onSong(at)}</p>
          <div class="pat">${Array.from({ length: MBBlanks.CELLS }, (_, i) => `<u class="${cells.includes(i) ? 'f' : ''}"></u>`).join('')}</div>
          <div class="acts">${acts}<button class="q" data-card="${nos[0]}">Показать песни</button><button class="q" data-out="${nos[0]}">Не в игре</button><button class="q" data-stage-close>К числам</button></div></div>`;
      } else {
        const shown = nos.slice(0, 6);
        stage.innerHTML = `<div class="many">${shown.map(no => `<div>${barrel(no)}<button class="q" data-out="${no}">Не в игре</button></div>`).join('')}</div>
          <div><h3>Победа</h3><p>Бланков сразу: ${nos.length}, ${onSong(at)}${nos.length > shown.length ? `<br>ещё № ${nos.slice(6).join(', № ')}` : ''}</p>
          <div class="acts">${acts}<button class="q" data-stage-close>К числам</button></div></div>`;
      }
    }
    function openStage() { stage.classList.add('on'); seenGoal = goalSign(compute()); update(); }
    // Диджей вернулся к числам: если есть победитель, которого ещё не показали, — показываем.
    function celebrate() { const sign = goalSign(compute()); if (sign && sign !== seenGoal) openStage(); }

    /* ---------- Лидеры рядом с числами ---------- */
    const lostText = n => `После печати бланков в раунде поменяли песни: ${n} из бланков уже не прозвучит. Перепечатайте бланки.`;
    function sideHidden() { try { return !!localStorage.getItem(HIDE_KEY); } catch (e) { return false; } }
    function renderSide(c) {
      const on = !!c && !sideHidden();
      o.side.classList.toggle('on', on);
      if (!on) { o.side.innerHTML = ''; return; }
      const won = [...c.lines.filter(g => g.given).map(g => [`${g.place}-я линия`, g]), ...(c.goalGiven ? [['Победа', c.goal]] : [])]
        .map(([title, g]) => `${title}: <b>№ ${g.nos.join(', № ')}</b>`).join('<br>');
      // Квадратики — клетки линии (5) или двух линий с общей клеткой (9).
      const size = c.key === 'lineLeft' ? 5 : 9;
      const pips = s => Array.from({ length: size }, (_, i) => `<u class="${i < size - s[c.key] ? 'f' : ''}"></u>`).join('');
      const word = c.key === 'lineLeft' ? 'линия' : 'победа';
      o.side.innerHTML = `<h4>${c.key === 'lineLeft' ? 'Ближе всех к линии' : 'Ближе всех к победе'}</h4>
        <p>В игре ${c.inPlay.length} из ${c.stats.length} бланков</p>
        ${c.deck.lost ? `<div class="warn">${lostText(c.deck.lost)}</div>` : ''}
        ${won ? `<div class="bw-won">${won}</div>` : ''}
        <div class="bw-top">${c.leaders.slice(0, 14).map(s =>
          `<div class="bw-lead" data-card="${s.no}"><b>${s.no}</b><div class="bw-pips">${pips(s)}</div><i>${s[c.key] ? `ещё ${s[c.key]}` : word}</i></div>`).join('')}</div>`;
    }

    /* ---------- Все бланки раунда ---------- */
    function tile(s, c) {
      const isOut = !!c.out[s.no], place = c.placeOf[s.no];
      const cls = isOut ? ' bw-out' : c.goal && c.goal.nos.includes(s.no) ? ' bw-goal' : place ? ' bw-line' : '';
      const text = [
        place ? `${place}-я линия` : c.linesWanted && s.lineLeft ? `до линии ${s.lineLeft}` : '',
        s.goalLeft ? `до победы ${s.goalLeft}` : `победа ${onSong(s.goalAt)}`,
      ].filter(Boolean).join('<br>');
      return `<div class="bw-tile${cls}" data-card="${s.no}">
        <div class="h"><b>№ ${s.no}</b><span>${s.marked} из ${s.total}</span></div>
        <p>${text}</p></div>`;
    }
    function renderBoard(c) {
      if (!full.classList.contains('on')) return;
      const scroll = (full.querySelector('.bw-list') || {}).scrollTop || 0;
      const close = '<button class="gh" data-close>Закрыть</button>';
      if (!c) {
        full.innerHTML = `<div class="bw-head"><h3>Все бланки, раунд ${o.roundNo()}</h3><div class="sp"></div>${close}</div>
          <div class="bw-note">${o.emptyNote}</div>`;
        return;
      }
      const outNos = c.stats.filter(s => c.out[s.no]).map(s => s.no);
      const prev = o.prevOut(), prevNos = prev ? Object.keys(prev).map(Number) : [];
      const choices = c.deck.choices || [];
      full.innerHTML = `<div class="bw-head">
          <h3>Все бланки, раунд ${o.roundNo()}</h3>
          ${choices.length > 1
            ? `<div class="fld"><label class="f">Бланки от игры</label><select data-choose>${choices.map(g => `<option value="${esc(g.id)}"${g.id === c.deck.gameId ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}</select></div>`
            : ''}
          <div class="fld"><label class="f">Напечатано бланков</label><input type="number" data-count min="1" max="${MBBlanks.MAX_PLAYERS}" value="${c.deck.count}"></div>
          <div class="fld"><label class="f">Остались у вас, не розданы</label><div style="display:flex;gap:6px">
            <input type="text" data-range placeholder="например 101-200, 57" style="width:200px"><button class="sec" data-range-go>Убрать из игры</button></div></div>
          <div class="fld"><label class="f">Проверить бланк №</label><input type="number" data-find min="1" max="${c.stats.length}" placeholder="и Enter" style="width:110px"></div>
          <div class="sp"></div>
          <label class="bw-check"><input type="checkbox" data-side${sideHidden() ? '' : ' checked'}>Лидеры рядом с числами</label>
          ${close}
        </div>
        <div class="bw-note">Игра «${esc(c.deck.gameName)}». Прозвучало песен: ${c.order.length}, в игре ${c.inPlay.length} из ${c.stats.length} бланков. Победа — две линии, которые пересеклись или соприкоснулись. Нажмите на бланк, чтобы увидеть его песни.
          ${prevNos.length && !outNos.length ? `<button class="sec sm" data-prev>Убрать те же бланки, что в прошлом раунде (${prevNos.length})</button>` : ''}</div>
        ${c.deck.lost ? `<div class="bw-note warn">${lostText(c.deck.lost)}</div>` : ''}
        ${message ? `<div class="bw-note warn">${esc(message)}</div>` : ''}
        <div class="bw-list"><div class="bw-tiles">${c.leaders.map(s => tile(s, c)).join('')}</div>
          ${outNos.length ? `<h4>Не в игре: ${outNos.length} (№ ${formatNumbers(outNos)}) <button class="sec sm" data-all-in>Вернуть все в игру</button></h4>
            <div class="bw-tiles">${c.stats.filter(s => c.out[s.no]).map(s => tile(s, c)).join('')}</div>` : ''}
        </div>`;
      full.querySelector('.bw-list').scrollTop = scroll;
      message = '';
    }

    /* ---------- Один бланк ----------
       Посмотреть песни или выбрать одну из них (picking) — для услуг «Заказать
       клетку» и «Аукцион». picking: { title, note, why(клетка) — почему нельзя,
       done(клетка) }. */
    function renderCard(c) {
      const s = c && c.stats[cardNo - 1];
      card.classList.toggle('on', !!s);
      if (!s) { cardNo = 0; picking = null; return; }
      const ids = c.deck.cards[cardNo - 1], isOut = !!c.out[cardNo];
      const marked = ids.map((id, i) => !!id && c.isMarked(cardNo, i));
      const inLine = new Set();
      MBBlanks.LINES.forEach(l => {
        const cells = l.filter(i => ids[i]);
        if (cells.length && cells.every(i => marked[i])) cells.forEach(i => inLine.add(i));
      });
      let cells = '';
      for (let i = 0; i < MBBlanks.CELLS; i++) {
        const t = ids[i] ? o.track(ids[i]) || { title: 'песня удалена' } : null;
        const bySpin = t && marked[i] && !c.order.includes(ids[i]);
        const why = picking && t && !marked[i] ? picking.why(i) : '';
        const cls = `bw-cell${marked[i] ? ' x' : ''}${inLine.has(i) ? ' l' : ''}`;
        const html = `<i>${MBBlanks.cellName(i)}</i>${t ? `<b>${esc(t.title)}</b><small>${esc(t.artist)}</small>` : '—'}${bySpin ? '<em>барабан</em>' : ''}${why ? `<em>${why}</em>` : ''}`;
        cells += picking
          ? `<button class="${cls}" data-pick="${i}"${!t || marked[i] || why ? ' disabled' : ''}>${html}</button>`
          : `<div class="${cls}">${html}</div>`;
      }
      const note = picking ? picking.note
        : `Зачёркнуто ${s.marked} из ${s.total}, ${s.lines ? `линий ${s.lines}, первая ${onSong(s.lineAt)}` : `до линии ${s.lineLeft}`}, ${s.goalLeft ? `до победы ${s.goalLeft}` : `победа ${onSong(s.goalAt)}`}${isOut ? '. Не в игре' : ''}`;
      card.innerHTML = `<div class="bw-box">
        <div class="bw-head"><h3>${picking ? picking.title : `Бланк № ${cardNo}, раунд ${o.roundNo()}`}</h3><div class="sp"></div><button class="gh" data-close-card>${picking ? 'Отмена' : 'Закрыть'}</button></div>
        <div class="bw-note">${note}</div>
        <div class="bw-cells">${cells}</div>
        <div class="bw-head" style="align-items:center"><div class="bw-keys"><span>зачёркнуто</span><span class="k2">линия</span></div><div class="sp"></div>
          ${picking ? '' : isOut ? `<button class="sec" data-in="${cardNo}">Вернуть в игру</button>` : `<button class="sec" data-out="${cardNo}">Не в игре</button>`}</div>
      </div>`;
    }
    function pick(no, how) { cardNo = no; picking = how; update(); }

    /* ---------- Общее ---------- */
    function update() {
      const c = compute();
      const html = stripHtml(c);
      if (html !== lastStrip) {
        lastStrip = html;
        o.strips.forEach(el => { el.innerHTML = html; });
        // Полоса сдвигает экран — плееру надо заново выставить строку текста.
        window.dispatchEvent(new Event('resize'));
      }
      renderSide(c); renderBoard(c); renderCard(c); renderStage(c);
      if (o.onUpdate) o.onUpdate(c);
    }
    function openBoard() { full.classList.add('on'); update(); }
    function applyRange() {
      const c = compute(), input = full.querySelector('[data-range]');
      const nos = parseNumbers(input.value, c.stats.length);
      if (!nos || !nos.length) {
        message = `Не понял номера «${input.value}». Напишите, например: 101-200, 57. Всего бланков ${c.stats.length}.`;
        return update();
      }
      setOut(nos, true);
    }

    const onClick = e => {
      const b = e.target.closest('button, [data-card]');
      if (!b) { if (e.target === card) { cardNo = 0; update(); } return; }
      const d = b.dataset;
      if (d.pick) { const how = picking; cardNo = 0; update(); how.done(+d.pick); }
      else if ('stage' in d) openStage();
      else if ('stageClose' in d) stage.classList.remove('on');
      else if (d.out) setOut([+d.out], true);
      else if (d.in) setOut([+d.in], false);
      else if (d.prize) givePrize(d.prize);
      else if (d.card) { picking = null; cardNo = +d.card; update(); }
      else if ('board' in d) openBoard();
      else if ('close' in d) full.classList.remove('on');
      else if ('closeCard' in d) { cardNo = 0; update(); }
      else if ('rangeGo' in d) applyRange();
      else if ('allIn' in d) setOut(Object.keys(peek().out), false);
      else if ('prev' in d) setOut(Object.keys(o.prevOut() || {}).map(Number), true);
    };
    [...o.strips, o.side, full, card, stage].forEach(el => el.addEventListener('click', onClick));
    full.addEventListener('change', async e => {
      const d = e.target.dataset;
      if ('count' in d) {
        const n = Math.max(1, Math.min(MBBlanks.MAX_PLAYERS, +e.target.value || 1));
        try { await o.setCount(n); } catch (err) { message = err.message; }
        update();
      } else if ('choose' in d) { o.choose(e.target.value); update(); }
      else if ('side' in d) {
        try { if (e.target.checked) localStorage.removeItem(HIDE_KEY); else localStorage.setItem(HIDE_KEY, '1'); } catch (err) {}
        update();
      }
    });
    full.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      if ('range' in e.target.dataset) applyRange();
      if ('find' in e.target.dataset) {
        const no = +e.target.value, c = compute();
        if (c.stats[no - 1]) { picking = null; cardNo = no; } else message = `Бланка № ${e.target.value} нет: всего их ${c.stats.length}.`;
        update();
      }
    });
    // Escape закрывает верхнее окно — и не доходит до плеера.
    document.addEventListener('keydown', e => {
      if (e.code !== 'Escape') return;
      const top = cardNo ? card : [full, stage].find(el => el.classList.contains('on'));
      if (!top) return;
      e.stopImmediatePropagation();
      if (top === card) { cardNo = 0; update(); } else top.classList.remove('on');
    }, true);

    /* «Начать раунд заново»: призы и проданные услуги снимаются (деньги за
       вечер остаются в общем счёте, см. crazy-menu.js), а про бланки не в игре
       спрашиваем. Начинают новый вечер — старые отметки молча выкинули бы из
       игры бланк живого гостя. */
    function afterReset() {
      const nos = Object.keys(peek().out);
      if (nos.length && confirm(`Бланков «не в игре» отмечено: ${nos.length} (№ ${formatNumbers(nos.map(Number))}). Вернуть их в игру?\n\nОК — вернуть, бланки раздаются заново.\nОтмена — оставить как есть, бланки уже у гостей.`)) marks().out = {};
      if (o.round().blanks) Object.assign(o.round().blanks, { prizes: {}, sales: [] });
      seenGoal = '';
    }
    return { update, openBoard, afterReset, celebrate, compute, marks, peek, setOut, pick };
  }

  return { create, parseNumbers, formatNumbers, outAfter, barrel, onSong };
})();
