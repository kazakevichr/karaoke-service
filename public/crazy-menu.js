/* ==========================================================================
   Crazy-меню — платные услуги, которые гости заказывают у диджея.

   Список услуг, цены и пределы — в /blanks-core.js (MENU), откуда их берёт и
   оборот бланка. Здесь — экран диджея: панель «Crazy-меню», барабан, аукцион и
   счёт проданного. Один код на онлайн-игру и игру без интернета.

   Где что лежит:
     round.blanks.sales — услуги, проданные в этом раунде: { id, s — услуга,
       no — бланк, sum, song — заказанная песня, cell и at — клетка и время
       прокрутки барабана, was — бланк до продажи был не в игре }. По ним
       считаются пределы и цена следующего заказа, очередь заказанных песен и
       клетки от барабана. Раунд начали заново — список пустой.
     ledger — все продажи за вечер, только для суммы. Раунды её не сбрасывают,
       через 18 часов это уже другой вечер.

   Барабан крутит сама программа, поэтому знает, какую клетку какому бланку
   засчитать, и сразу видит линию или победу.
   ========================================================================== */
const MBCrazy = (function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const EVENING = 18 * 3600 * 1000;
  const SPIN_MS = 4600;                 // чуть дольше, чем крутится колесо в game.css
  // Случайность — из криптографического генератора: выпадают деньги гостей.
  function random(n) {
    const max = Math.floor(0x100000000 / n) * n, a = new Uint32Array(1);
    do crypto.getRandomValues(a); while (a[0] >= max);
    return a[0] % n;
  }

  /* o — связь со страницей:
       watch                — слежение за бланками (MBWatch.create)
       round(), rounds()    — текущий раунд и все раунды
       roundNo()            — номер текущего раунда
       track(id)            — песня { title, artist }
       prices()             — цены { услуга: число }
       ledger(), setLedger(list) — продажи за вечер
       save()               — сохранить раунд и продажи
       toGrid(текст)        — вернуться к числам и показать сообщение */
  function create(o) {
    const B = MBBlanks, { watch } = o, money = B.money;
    const layer = cls => document.body.appendChild(Object.assign(document.createElement('div'), { className: cls }));
    const panel = layer('crazy'), drum = layer('drum'), auc = layer('auc');
    let blank = 0, form = '', error = '', showSum = false;

    /* ---------- Продажи ---------- */
    const sales = () => watch.peek().sales;
    const ledger = () => (o.ledger() || []).filter(x => Date.now() - x.t < EVENING);
    function sell(x) {
      x.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      watch.marks().sales.push(x);
      o.setLedger([...ledger(), { id: x.id, t: Date.now(), s: x.s, no: x.no || 0, sum: x.sum, r: o.roundNo() }]);
      o.save(); watch.update();
    }
    function cancel(id) {
      o.rounds().forEach(r => {
        const x = r.blanks && (r.blanks.sales || []).find(y => y.id === id);
        if (!x) return;
        r.blanks.sales = r.blanks.sales.filter(y => y !== x);
        if (x.was) (r.blanks.out = r.blanks.out || {})[x.no] = 1;   // лист вернули диджею
      });
      o.setLedger(ledger().filter(x => x.id !== id));
      o.save(); o.toGrid('');                                       // отменённый заказ больше не подсвечен
    }

    /* Заказанные песни, которые ещё не прозвучали, — числами, по порядку. */
    function queue() {
      const r = o.round(), map = r.map || {}, played = r.played || {};
      const nums = Object.keys(map).filter(n => map[n]);
      const done = new Set(nums.filter(n => played[n]).map(n => map[n]));
      const songs = [...new Set(sales().map(x => x.song).filter(id => id && !done.has(id)))];
      return songs.map(id => +nums.find(n => map[n] === id)).filter(Boolean);
    }
    const queuedSongs = () => { const map = o.round().map || {}; return new Set(queue().map(n => map[n])); };
    const spinsOf = no => sales().filter(x => x.s === 'drum' && x.no === no);
    const ordersOf = no => sales().filter(x => x.s === 'order' && x.no === no).length;

    /* ---------- Выбор песни в бланке ----------
       Последнюю клетку до победы купить нельзя. Песни, которые уже заказаны и
       ждут очереди, считаем прозвучавшими: иначе две последние клетки можно
       было бы купить подряд. */
    function pickSong(no, title, note, s, sum) {
      const c = watch.compute(), ids = c.deck.cards[no - 1], waiting = queuedSongs();
      const here = new Set(Object.values(o.round().map || {}));
      const has = i => c.isMarked(no, i) || waiting.has(ids[i]);
      watch.pick(no, {
        title, note,
        why: i => (waiting.has(ids[i]) ? 'уже заказана' : !here.has(ids[i]) ? 'нет в раунде'
          : B.isWin(ids, k => k === i || has(k)) ? 'последняя до победы' : ''),
        done: i => {
          sell({ s, no, sum, song: ids[i] });
          const t = o.track(ids[i]) || {}, q = queue();
          close();
          o.toGrid(q.length > 1 ? `«${esc(t.title)}» в очереди, заказов перед ней: ${q.length - 1}` : `Следующей звучит «${esc(t.title)}»`);
        },
      });
    }

    /* ---------- Панель ---------- */
    panel.innerHTML = `<div class="sheet"><header><h3>Crazy-меню</h3><button class="gh" data-close>Закрыть</button></header>
      <div class="who-no"><label for="crazyNo">Бланк №</label><input id="crazyNo" type="text" inputmode="numeric" maxlength="3" autocomplete="off"><span></span></div>
      <div class="list"></div><div class="sum"></div></div>`;
    const noInput = panel.querySelector('#crazyNo'), info = panel.querySelector('.who-no span');
    const list = panel.querySelector('.list'), sum = panel.querySelector('.sum');

    // Что сейчас можно продать этому бланку: { price, text, off — почему нельзя, act — надпись на кнопке }.
    function offers(c) {
      const p = o.prices(), st = c && c.stats[blank - 1];
      const need = !c ? 'Сначала напечатайте бланки этой игры' : !blank ? 'Введите номер бланка' : !st ? 'Такого бланка нет'
        : c.out[blank] ? 'Бланк не в игре' : !st.goalLeft ? 'Бланк уже победил' : '';
      const orders = ordersOf(blank), spins = spinsOf(blank).length;
      return {
        number: { price: p.number, act: 'Открыть', text: 'Гость называет число, его откроют следующим' },
        order: { price: B.orderPrice(p.order, Math.min(orders, B.ORDER_MAX - 1)), act: 'Выбрать',
          off: need || (orders >= B.ORDER_MAX ? `Заказано ${B.ORDER_MAX} из ${B.ORDER_MAX} за раунд` : ''),
          text: orders ? `Заказ ${orders + 1} из ${B.ORDER_MAX} за раунд` : 'Песня из его бланка прозвучит следующей' },
        drum: { price: p.drum, act: 'Крутить',
          off: need || (spins >= B.SPIN_MAX ? `Прокруток ${B.SPIN_MAX} из ${B.SPIN_MAX} за раунд` : ''),
          text: `Прокруток за раунд: ${spins} из ${B.SPIN_MAX}` },
        auction: { price: p.auction, act: 'Начать',
          off: !c ? need : sales().some(x => x.s === 'auction') ? 'Уже был в этом раунде' : !c.lines.length ? 'После первой линии в зале' : '',
          text: 'Кто даст больше, выберет следующую песню' },
        extra: { price: p.extra, act: 'Выдать', off: c ? '' : need, text: 'Гость играет двумя бланками' },
        sing: { price: p.sing, act: 'Продать', text: 'Микрофон гостю, слова на экране' },
      };
    }
    function formHtml(id, c) {
      if (form !== id) return '';
      if (id === 'number') return `<form data-form="number"><input name="n" type="text" inputmode="numeric" maxlength="3" autocomplete="off" aria-label="Число"><span class="${error ? 'err' : ''}">${error || 'Какое число назвал гость'}</span><button>Открыть</button></form>`;
      // Выдать можно лист, на котором ещё нет линии, иначе гость сразу получит приз.
      const fit = c.stats.filter(s => c.out[s.no] && !s.lines).slice(0, 4).map(s => s.no);
      return `<form data-form="extra"><input name="n" type="text" inputmode="numeric" maxlength="3" autocomplete="off" aria-label="Номер нового бланка"><span class="${error ? 'err' : ''}">${error || `Номер листа, который отдаёте${fit.length ? `. Подойдут ${fit.join(', ')}` : ''}`}</span><button>Выдать</button></form>`;
    }
    function render() {
      if (!panel.classList.contains('on')) return;
      const c = watch.compute(), st = c && c.stats[blank - 1], offer = offers(c);
      info.innerHTML = !blank || !c ? '' : !st ? `всего бланков ${c.stats.length}`
        : c.out[blank] ? 'не в игре <button class="sec" data-in>Вернуть в игру</button>'
          : `зачёркнуто ${st.marked}, ${st.lines ? 'линия есть' : `до линии ${st.lineLeft}`}, ${st.goalLeft ? `до победы ${st.goalLeft}` : 'победа'}`;
      list.innerHTML = B.MENU.map((m, i) => {
        const x = offer[m.id];
        return `<div class="sv${x.off ? ' off' : ''}"><b>${i + 1}</b><div><strong>${m.name}</strong><small>${x.off || x.text}</small></div>
          <em>${m.from ? 'от ' : ''}${money(x.price)}</em>${x.off || form === m.id ? '<span></span>' : `<button class="sec" data-sell="${m.id}">${x.act}</button>`}${formHtml(m.id, c)}</div>`;
      }).join('');
      // Сумму зал видеть не должен: экран диджея выведен на проектор.
      const all = ledger(), name = id => (B.MENU.find(m => m.id === id) || {}).name || id;
      sum.innerHTML = showSum
        ? `<div><span>Продано за вечер: ${all.length}</span><b>${money(all.reduce((n, x) => n + x.sum, 0))}</b><button class="gh" data-sum>Скрыть</button></div>
           <ul>${[...all].reverse().map(x => `<li><span>${name(x.s)}${x.no ? `, бланк ${x.no}` : ''}, раунд ${x.r}</span>${money(x.sum)}<button class="gh" data-cancel="${x.id}">Отменить</button></li>`).join('')}</ul>`
        : '<div><span>Продажи за вечер скрыты от зала</span><button class="gh" data-sum>Показать</button></div>';
    }
    function open() { form = ''; error = ''; showSum = false; blank = 0; noInput.value = ''; panel.classList.add('on'); render(); noInput.focus(); }
    function close() { panel.classList.remove('on'); auc.classList.remove('on'); }

    noInput.addEventListener('input', () => {
      noInput.value = noInput.value.replace(/\D/g, '');
      blank = +noInput.value; form = ''; error = '';
      render();
    });
    function start(id) {
      const offer = offers(watch.compute())[id];
      if (offer.off) return render();
      if (id === 'number' || id === 'extra') {
        form = id; error = ''; render();
        list.querySelector('form input').focus();
      } else if (id === 'order') {
        pickSong(blank, `Бланк № ${blank}: какая песня звучит следующей`, `Заказ ${ordersOf(blank) + 1} из ${B.ORDER_MAX}, цена ${money(offer.price)}. Нажмите на клетку, которую назвал гость.`, 'order', offer.price);
      } else if (id === 'drum') { panel.classList.remove('on'); openDrum(blank); }
      else if (id === 'auction') { panel.classList.remove('on'); openAuction(); }
      else { sell({ s: 'sing', no: blank, sum: offer.price }); close(); o.toGrid('Продано «Спеть самому»'); }
    }
    list.addEventListener('submit', e => {
      e.preventDefault();
      const n = +e.target.elements.n.value.trim(), p = o.prices(), id = e.target.dataset.form;
      const fail = text => { error = text; render(); list.querySelector('form input').focus(); };
      if (id === 'number') {
        const r = o.round(), song = (r.map || {})[n];
        if (!song) return fail('Такого числа на экране нет');
        if ((r.played || {})[n]) return fail(`Число ${n} уже открыто`);
        if (queue().includes(n)) return fail(`Число ${n} уже в очереди`);
        sell({ s: 'number', no: blank, sum: p.number, song });
        close();
        o.toGrid(queue().length > 1 ? `Число ${n} в очереди` : `Следующим откроется число ${n}`);
      } else {
        const c = watch.compute(), st = c.stats[n - 1];
        if (!st) return fail(`Такого бланка нет, всего их ${c.stats.length}`);
        if (n === blank) return fail('Это бланк самого гостя');
        if (st.lines) return fail(`В бланке ${n} уже есть линия, возьмите другой лист`);
        const was = !!c.out[n];
        if (was) watch.setOut([n], false);
        sell({ s: 'extra', no: n, sum: p.extra, was });
        close();
        o.toGrid(`Бланк № ${n} в игре`);
      }
    });
    panel.addEventListener('click', e => {
      if (e.target === panel) return close();
      const b = e.target.closest('button');
      if (!b) return;
      const d = b.dataset;
      if ('close' in d) close();
      else if ('sum' in d) { showSum = !showSum; render(); }
      else if ('in' in d) watch.setOut([blank], false);
      else if (d.cancel) cancel(d.cancel);
      else if (d.sell) start(d.sell);
    });

    /* ---------- Барабан ---------- */
    let spin = null;                    // { no, cells, turn, busy, last }
    function openDrum(no) {
      const ids = watch.compute().deck.cards[no - 1];
      const cells = ids.map((id, i) => i).filter(i => ids[i]);   // пустых клеток на барабане нет
      const step = 360 / cells.length;
      const pt = (a, q) => { a = (a - 90) * Math.PI / 180; return (100 + q * Math.cos(a)).toFixed(2) + ' ' + (100 + q * Math.sin(a)).toFixed(2); };
      const tone = k => (k % 2 ? '#e6bd88' : k === cells.length - 1 ? '#d9ab72' : '#f4dcb8');   // последний сектор соседствует с первым
      drum.innerHTML = `<div class="wheel"><svg viewBox="0 0 200 200"><g class="rot"><circle cx="100" cy="100" r="99" fill="#a8713a"/>
        ${cells.map((i, k) => `<path d="M100 100L${pt((k - .5) * step, 95)}A95 95 0 0 1 ${pt((k + .5) * step, 95)}Z" fill="${tone(k)}"/><text transform="rotate(${k * step} 100 100)" x="100" y="20" text-anchor="middle" font-size="12" font-weight="700" fill="#3a1a12" font-family="Sofia Sans Condensed,Arial Narrow,Arial">${B.cellName(i)}</text>`).join('')}</g>
        <g transform="translate(66 66) scale(.68)">${MBWatch.barrel(no).replace(/<\/?svg[^>]*>/g, '')}</g></svg></div>
        <div class="res"><p></p><h3></h3><div class="sg"></div><div class="bl"></div>
          <div class="acts"><button data-again></button><button class="gh" data-undo>Отменить прокрутку</button><button class="gh" data-back>К числам</button></div></div>`;
      spin = { no, cells, step, turn: 0, busy: false, last: null };
      drum.classList.add('on');
      drum.querySelector('.rot').getBoundingClientRect();        // иначе первая прокрутка пройдёт без движения
      turnDrum();
    }
    function drawDrum(name, text, hit) {
      const q = s => drum.querySelector(s), c = watch.compute(), n = spinsOf(spin.no).length;
      q('p').textContent = `Бланк № ${spin.no}, прокрутка ${spin.busy ? n + 1 : n} из ${B.SPIN_MAX}`;
      q('h3').textContent = name;
      q('.sg').innerHTML = text;
      q('.bl').innerHTML = c.deck.cards[spin.no - 1].map((id, i) => `<u class="${i === hit ? 'h' : id && c.isMarked(spin.no, i) ? 'f' : ''}">${id ? B.cellName(i) : ''}</u>`).join('');
      const again = q('[data-again]'), over = n >= B.SPIN_MAX || !c.stats[spin.no - 1].goalLeft;
      again.textContent = over ? 'Прокрутки закончились' : `Крутить ещё, ${money(o.prices().drum)}`;
      again.hidden = over && n < B.SPIN_MAX;                     // победил — крутить больше незачем
      again.disabled = spin.busy || over;
      q('[data-undo]').disabled = spin.busy || !spin.last;
      q('[data-back]').disabled = spin.busy;
    }
    function turnDrum() {
      if (spin.busy || spinsOf(spin.no).length >= B.SPIN_MAX) return;
      const k = random(spin.cells.length), cell = spin.cells[k];
      spin.busy = true; spin.last = null;
      spin.turn = Math.ceil(spin.turn / 360) * 360 + 1800 - k * spin.step;
      drum.querySelector('.rot').style.transform = `rotate(${spin.turn}deg)`;
      drawDrum('', 'Крутится');
      // Записываем, когда колесо встало: раньше времени полоса победителя выдала бы результат.
      setTimeout(() => {
        const c = watch.compute(), was = c.isMarked(spin.no, cell), songs = c.order.length;
        const before = c.spins.filter(x => Math.floor(x.t) === songs).map(x => Math.round((x.t - songs) * 1000));
        const at = +(songs + (Math.max(0, ...before) + 1) / 1000).toFixed(3);
        const x = { s: 'drum', no: spin.no, sum: o.prices().drum, cell, at };
        sell(x);
        spin.busy = false; spin.last = x.id;
        const now = watch.compute(), t = o.track(now.deck.cards[spin.no - 1][cell]) || {};
        const place = now.lines.find(g => g.at === at);
        const good = now.goal && now.goal.at === at ? 'Победа' : place ? `${place.place}-я линия в зале` : '';
        drawDrum(B.cellName(cell), `${esc(t.title)}<small>${was ? 'Уже зачёркнута, не повезло' : esc(t.artist)}</small>${good ? `<small class="good">${good}</small>` : ''}`, cell);
      }, SPIN_MS);
    }
    const closeDrum = () => { if (spin && !spin.busy) { drum.classList.remove('on'); o.toGrid(''); } };
    drum.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if ('again' in b.dataset) turnDrum();
      else if ('back' in b.dataset) closeDrum();
      else if ('undo' in b.dataset) { const id = spin.last; spin.last = null; cancel(id); drawDrum('', 'Прокрутка отменена'); }
    });

    /* ---------- Аукцион ---------- */
    let bid = 0;
    function openAuction() {
      bid = o.prices().auction;
      auc.innerHTML = `<h3>Аукцион</h3><p>Кто даст больше, выберет следующую песню из своего бланка</p><div class="bid"></div>
        <div class="acts">${[-100, 100, 500, 1000].map(n => `<button class="sec" data-add="${n}">${n < 0 ? '−' : '+'}${money(Math.abs(n))}</button>`).join('')}</div>
        <form><label for="aucNo">Победил бланк №</label><input id="aucNo" type="text" inputmode="numeric" maxlength="3" autocomplete="off"><button>Продано</button><button type="button" class="gh" data-back>Отменить</button></form><div class="err"></div>`;
      auc.classList.add('on');
      addBid(0);
    }
    function addBid(n) { bid = Math.max(o.prices().auction, bid + n); auc.querySelector('.bid').textContent = money(bid); }
    auc.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.add) addBid(+b.dataset.add);
      else if ('back' in b.dataset) auc.classList.remove('on');
    });
    auc.addEventListener('submit', e => {
      e.preventDefault();
      const no = +auc.querySelector('input').value.trim(), c = watch.compute(), st = c.stats[no - 1];
      const bad = !st ? 'Введите номер бланка, который победил' : c.out[no] ? `Бланк № ${no} не в игре` : !st.goalLeft ? `Бланк № ${no} уже победил` : '';
      auc.querySelector('.err').textContent = bad;
      if (!bad) pickSong(no, `Бланк № ${no}: какая песня звучит следующей`, `Аукцион, цена ${money(bid)}. Нажмите на клетку, которую назвал гость.`, 'auction', bid);
    });

    // Escape закрывает верхнее окно — и не доходит до плеера.
    document.addEventListener('keydown', e => {
      if (e.code !== 'Escape') return;
      const top = [drum, auc, panel].find(el => el.classList.contains('on'));
      if (!top) return;
      e.stopImmediatePropagation();
      if (top === drum) closeDrum(); else top.classList.remove('on');
    }, true);

    return { open, render, queue };
  }

  /* ---------- Цены в оформлении бланка ---------- */
  const pricesHtml = prices => MBBlanks.MENU.map(m =>
    `<div class="fld"><label class="f">${m.name}</label><input type="number" min="1" step="50" data-price="${m.id}" value="${prices[m.id]}"></div>`).join('');
  const readPrices = el => MBBlanks.menuPrices(Object.fromEntries([...el.querySelectorAll('[data-price]')].map(i => [i.dataset.price, i.value])));

  return { create, pricesHtml, readPrices };
})();
