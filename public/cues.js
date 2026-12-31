/* С какого места включать песню: припев, слова, распевка, начало.
   Общий для игры, банка и страницы без интернета (в кэше сервис-воркера).

   Распевка — строки, которые подводят к припеву. Она и «слова» находятся по
   разметке караоке сами. Ошиблись или слов нет — место отмечают руками в
   банке, оно хранится в track.cues и главнее найденного. */
(function(root){
  const HEARD_OK=55;                                                // хуже — разметке верить нельзя, как SYNC_OK в банке
  const STEP=.4;                                                    // секунд на слово, когда настоящее время неизвестно
  const VOCAL=/^(?:а+|о+|у+|э+|е+|ы+|и+|м+|х?м+|[лнтдпрбхвшйуэ]+[аоуэеия]+|[аоуэеы]+[хйуо]+|[пбтд]+[ау]+[мп]+|тр[ау]+м?|a+h*|o+h*|u+h*|e+h*|m+|h+m+|(?:[lndptrbhywj]|wh|sh)+[aoue]+h*|ye+a+h*|ya+h*|he+y+|a+y+|whoa+h*|wo+a*h*|doo+|dum|dam|bam|pam)$/i;
  const LABEL=/^[\[{][^\]}]*[\]}]$|^producers?\b|^(?:куплет|припев|verse|chorus|intro)\s*\d*:?$/i;   // «[Verse 1]», «Припев:» — не поётся
  const plain=s=>String(s||'').toLowerCase().replace(/[^a-zа-яё]+/gi,' ').trim();
  const lineText=l=>l.text||(l.words||[]).map(w=>w.w).join(' ');

  /* Подводка к припеву: ближайшая строка перед ним, с которой до припева хотя бы
     6 секунд. Дальше 20 — это уже проигрыш, а не подводка. */
  const LEAD_MIN=6, LEAD_MAX=20;
  function leadIn(L, hook){
    if(!(hook>0)) return null;
    let i=L.findIndex(l=>l.start>=hook-1); if(i<0) i=L.length;
    let best=null;
    for(i--;i>=0;i--){ const d=hook-L[i].start; if(d>LEAD_MAX) break; best=L[i]; if(d>=LEAD_MIN) break; }
    return best;
  }

  /* Строка из одних распевов: «на-на-на», «oh oh oh». Одинокое «а» или «да» —
     ещё слово, поэтому нужно хотя бы три слога. */
  function isVocalLine(l){
    const w=plain(lineText(l)).split(' ').filter(Boolean);
    const long=w.some(x=>/^(.)\1{4,}$/.test(x));                    // «ооооо» одним словом
    return (w.length>=3 || long) && w.every(x=>VOCAL.test(x));
  }

  const median=a=>a.length ? [...a].sort((x,y)=>x-y)[a.length>>1] : 0;
  /* Нераспознанные слова from..to между моментами a и b. Растягивать их на
     весь проигрыш нельзя: конец прошлой строки держим у неё, начало новой —
     у новой, и только целые строки посередине делим поровну. */
  function spread(W, from, to, a, b){
    const n=to-from+1;
    if((b-a)/n<=1){ for(let k=0;k<n;k++){ W[from+k].start=a+(b-a)*k/n; W[from+k].end=a+(b-a)*(k+1)/n; } return; }
    let i=from, j=to;
    while(i<=to && from>0 && W[i].li===W[from-1].li){ W[i].start=a; a+=STEP; W[i].end=a; i++; }
    while(j>=i && to<W.length-1 && W[j].li===W[to+1].li){ W[j].end=b; b-=STEP; W[j].start=b; j--; }
    for(let k=i, m=j-i+1;k<=j;k++){ W[k].start=a+(b-a)*(k-i)/m; W[k].end=W[k].start+Math.min(STEP,(b-a)/m); }
  }
  // Слова до первого распознанного (S — его начало): вплотную к нему, а не с нулевой секунды.
  function lead(W, count, S){
    const step=Math.min(STEP, S/(count+1));
    for(let k=0;k<count;k++){ W[k].start=S-(count-k)*step; W[k].end=W[k].start+step; }
  }
  /* Пауза перед фразой у распознавания входит в её первое слово: оно «звучит»
     весь проигрыш. Оставляем от слова конец. */
  function squeeze(W){
    for(let i=0;i<W.length;i++){
      const w=W[i], d=w.end-w.start;
      if(d<=2.5) continue;
      const line=W.filter(x=>x.li===w.li && x!==w), pos=line.filter(x=>W.indexOf(x)<i).length;
      if(!line.length ? i>0 : (d<4*Math.max(median(line.map(x=>x.end-x.start)),.1) || pos>2 || pos===line.length)) continue;
      w.start=w.end-.6;
      for(let k=i-1;k>=i-pos;k--){ W[k].end=W[k+1].start; W[k].start=W[k].end-STEP; }
    }
  }
  /* Разметка руками или из Яндекса: отмечены строки, а слова внутри поделены по
     длине. Начала строк там верные, трогать их нельзя. */
  function byHand(L){
    const long=L.filter(l=>l.words.length>2), even=long.filter(l=>{
      const r=l.words.map(w=>(w.end-w.start)/(String(w.w).length+1)), max=Math.max(...r);
      return max>0 && Math.min(...r)>max*.97;
    });
    return long.length>0 && even.length>=long.length*.8;
  }
  /* Разметка, сделанная до этих правил: те же ошибки видны по самим числам.
     Исходный массив не трогаем. */
  const done=new WeakMap();
  function tidyLines(lines){
    if(!lines || !lines.length) return lines||[];
    if(done.has(lines)) return done.get(lines);
    const L=lines.map(l=>({ ...l, words:(l.words||[]).map(w=>({ ...w })) }));
    const W=[]; L.forEach((l,li)=>l.words.forEach(w=>{ Object.defineProperty(w,'li',{ value:li, enumerable:false }); W.push(w); }));
    const hand=byHand(L);
    if(W.length && !hand){
      // Начало: слова по 0,3 с, размазанные от нуля до первого распознанного.
      let K=0; while(K<W.length && Math.abs(W[K].end-W[K].start-.3)<.002) K++;
      let smeared=K>0 && K<W.length && Math.abs(W[0].start-W[K].start/(K+1))<.05;
      // Одно-два слова «услышаны» на проигрыше, а за ними слова раз в 1,2 с и
      // реже — на самом деле песня начинается после них.
      for(let i=0;i<4 && i+3<W.length;i++){
        const d=W[i].end-W[i].start; let j=i;
        while(j+1<W.length && Math.abs(W[j+1].end-W[j+1].start-d)<.002 && Math.abs(W[j+1].start-W[j].end)<.002) j++;
        if(d>1.2 && j-i>=2 && j<W.length-1){ K=j+1; smeared=true; break; }
      }
      // Середина: одинаково растянутые слова подряд.
      for(let i=1;i<W.length-1;i++){
        const d=W[i].end-W[i].start; let j=i;
        while(j+1<W.length-1 && Math.abs(W[j+1].end-W[j+1].start-d)<.002 && Math.abs(W[j+1].start-W[j].end)<.002) j++;
        if(j>i && d>1 && i>K) spread(W, i, j, W[i].start, W[j].end);
        i=j;
      }
      if(smeared && W[K].end-W[K].start>1.5) W[K].start=W[K].end-.6;
      squeeze(W);
      if(smeared) lead(W, K, W[K].start);
      L.forEach(l=>{ if(l.words.length){ l.start=l.words[0].start; l.end=Math.max(l.end>=l.start?Math.min(l.end,l.words[l.words.length-1].end):0, l.words[l.words.length-1].end); } });
    }
    if(hand){
      // Первую строку не отметили — она тянется с нуля до второй.
      const first=L[0], usual=median(L.slice(1).map(l=>l.end-l.start));
      if(L.length>3 && first.start<.05 && usual>0 && first.end-first.start>Math.max(6, usual*2.2)){
        const k=usual/(first.end-first.start), end=first.end;
        first.words.forEach(w=>{ w.start=end-(end-w.start)*k; w.end=end-(end-w.end)*k; });
        first.start=end-usual;
      }
    }
    done.set(lines, L); done.set(L, L);
    return L;
  }

  // Места в песне, секунды. null — такого места нет или оно неизвестно.
  function trackCues(t){
    const own=t.cues||{}, trust=t.syncPct==null || t.syncPct>=HEARD_OK;
    const L=trust ? tidyLines(t.lines).filter(l=>plain(lineText(l)) && (l.start>0||l.end>0) && !LABEL.test(lineText(l).trim())) : [];
    const at=l=>l ? Math.max(0, Math.round((l.start-.5)*10)/10) : null;
    return {
      hook:+t.hook>0 ? +t.hook : null,
      words:+own.words>0 ? +own.words : at(L.find(l=>!isVocalLine(l))),
      vocal:+own.vocal>0 ? +own.vocal : at(leadIn(L, +t.hook)),
      start:0,
    };
  }
  /* Нужного места в песне нет — берём ближайшее по смыслу. */
  const INSTEAD={ hook:['hook'], words:['words'], vocal:['vocal','hook'], start:[] };
  function startAt(cues, from){
    const k=(INSTEAD[from]||INSTEAD.hook).find(k=>cues[k]!=null);
    return k ? cues[k] : 0;
  }

  /* Кнопки плеера и выбор «Включать песни» в игре: одинаковы на сайте и без
     интернета. */
  const CUES=[['btnHook','hook','Припев','R'],['btnWords','words','Со слов','W'],['btnVocal','vocal','С распевки','V'],['btnStart','start','С начала','S']];
  const saved=()=>{ try{ return localStorage.getItem('mbStartFrom')||'hook'; }catch(e){ return 'hook'; } };
  function cueButtons(audio, selectId){
    const $=id=>document.getElementById(id); let cues={};
    const jump=k=>{ if(cues[k]==null) return; audio.currentTime=cues[k]; const p=audio.play(); if(p) p.catch(()=>{}); };
    CUES.forEach(([id,k])=>$(id).onclick=()=>jump(k));
    document.addEventListener('keydown', e=>{
      if(!$('vPlay').classList.contains('on') || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      const c=CUES.find(c=>e.code==='Key'+c[3]); if(c) jump(c[1]);
    });
    const sel=selectId && $(selectId);
    if(sel){ sel.value=saved(); sel.onchange=()=>{ try{ localStorage.setItem('mbStartFrom', sel.value); }catch(e){ /* запомнится до закрытия */ } }; }
    return {
      set(t){
        cues=trackCues(t);
        CUES.forEach(([id,k,name,key])=>{
          const b=$(id), no=cues[k]==null, m=cues[k]||0;
          b.disabled=no;
          b.title=no ? 'В этой песне место не отмечено — отметьте в банке треков'
            : `${Math.floor(m/60)}:${String(Math.floor(m%60)).padStart(2,'0')}, клавиша ${key}`;
        });
        return cues;
      },
      first:()=>startAt(cues, sel ? sel.value : 'hook'),
    };
  }

  /* То же для свежего распознавания: known — номера распознанных слов. Возвращает
     их без случайных совпадений на проигрыше. */
  function dropStray(times, known){
    for(let i=0;i<3 && i+1<known.length;i++){
      const a=known[i], b=known[i+1], n=b-a-1;
      if(n>=2 && (times[b].start-times[a].end)/n>(n>2 ? 1.2 : 3)) return known.slice(i+1);
    }
    return known;
  }

  const api={ leadIn, tidyLines, dropStray, trackCues, startAt, isVocalLine, spread, lead, squeeze, cueButtons };
  if(typeof module!=='undefined' && module.exports) module.exports=api; else root.Cues=api;
})(typeof window!=='undefined'?window:this);
