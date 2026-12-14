/* Фабрика опросников — прототип. Без сборки, без ключей. Источники: ru.wikipedia.org и commons.wikimedia.org */
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get: (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};
const rnd = n => Math.floor(Math.random() * n);
const shuffle = a => a.map(x => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map(x => x[1]);

/* ---------- Состояние и параметры адаптации ---------- */
const DEF = { difficultyWeight: 1, mediaWeight: 1, balance: { choice: 1, image: 1, tf: 1 } };
const S = {
  mode: 'player', topics: null, topic: LS.get('fq.topic', null), loading: null, error: null,
  banks: LS.get('fq.banks', {}), adapt: LS.get('fq.adapt', { params: structuredClone(DEF), log: [] }),
  simFail: false, drafts: true, game: null, result: null, editId: null,
};
const P = () => S.adapt.params;
const B = () => S.banks[S.topic];
const saveBanks = () => LS.set('fq.banks', S.banks);
const saveAdapt = () => LS.set('fq.adapt', S.adapt);
const TYPE = { choice: 'Выбор ответа', image: 'По картинке', tf: 'Правда/ложь' };
const STATUS = { draft: 'Черновик', verified: 'Проверено', ready: 'Готово к публикации' };
const prot = q => q.status !== 'draft' || q.edited; // эти вопросы перегенерация не трогает

function adj(o, k, d, lo, hi, label) {
  const old = o[k]; o[k] = +Math.min(hi, Math.max(lo, old + d)).toFixed(2);
  return o[k] !== old ? `${label}: ${old.toFixed(2)} → ${o[k].toFixed(2)}` : null;
}
function logAdapt(signal, changes) {
  const entry = { t: new Date().toLocaleString('ru'), signal, changes: changes.filter(Boolean) };
  S.adapt.log.unshift(entry); S.adapt.log = S.adapt.log.slice(0, 40); saveAdapt(); return entry;
}

/* ---------- Сеть ---------- */
async function api(url) {
  if (S.simFail && Math.random() < 0.5) throw new Error('Имитация сбоя сети');
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function loadTopics() {
  for (let back = 2; back <= 6; back++) {
    const d = new Date(Date.now() - back * 864e5);
    const p = [d.getUTCFullYear(), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')];
    try {
      const j = await api(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/ru.wikipedia/all-access/${p.join('/')}`);
      const items = j.items[0].articles.filter(a => !a.article.includes(':') && a.article !== 'Заглавная_страница').slice(0, 12);
      if (items.length) return { date: p.join('-'), items };
    } catch (e) { if (!/404/.test(e.message)) throw e; }
  }
  throw new Error('Нет данных о просмотрах за последние дни');
}
const clean = s => s.replace(/\[[^\]]*\]/g, '').replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
async function loadArticle(title) {
  const j = await api(`https://ru.wikipedia.org/w/api.php?action=query&format=json&origin=*&prop=extracts|info&explaintext=1&exsectionformat=plain&inprop=url&redirects=1&titles=${encodeURIComponent(title)}`);
  const pg = Object.values(j.query.pages)[0];
  if (!pg.extract) throw new Error('Статья пуста или не найдена');
  const paras = pg.extract.split('\n').map(clean).filter(p => p.length > 90 && p.length < 500 && !p.startsWith('=='));
  if (paras.length < 3) throw new Error('В статье слишком мало текста для вопросов');
  return { title: pg.title, url: pg.fullurl, paras };
}
async function loadImages(title) {
  const j = await api(`https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch=${encodeURIComponent(title + ' filetype:bitmap')}&prop=imageinfo&iiprop=url|mime|extmetadata&iiurlwidth=640`);
  return Object.values(j.query?.pages || {}).filter(p => p.imageinfo && /jpeg|png|webp/.test(p.imageinfo[0].mime)).slice(0, 4).map(p => {
    const i = p.imageinfo[0], m = i.extmetadata || {};
    return { file: p.title, src: i.thumburl || i.url, page: i.descriptionurl, license: m.LicenseShortName?.value || 'см. страницу файла', author: (m.Artist?.value || '').replace(/<[^>]+>/g, '').slice(0, 60) };
  });
}

/* ---------- Генерация вопросов из реальных фактов ---------- */
const caps = t => [...t.matchAll(/(?<=[а-яёa-z,;:] )[А-ЯЁA-Z][а-яёa-z]{3,}/g)].map(m => m[0]);
const nums = t => [...t.matchAll(/\b\d{2,4}\b/g)].map(m => m[0]);
function numDistract(n) {
  const v = +n, s = new Set([n]); let g = 0;
  while (s.size < 4 && g++ < 60) { const x = v + (rnd(2) ? 1 : -1) * (1 + rnd(Math.max(3, Math.round(v * 0.15)))); if (x > 0) s.add(String(x)); }
  return [...s].slice(1);
}
const mk = (type, difficulty, text, options, correct, source, extra = {}) =>
  ({ id: crypto.randomUUID(), type, difficulty, text, options, correct, source, status: 'draft', ...extra });
function genText(a) {
  const qs = [], pool = [...new Set(a.paras.flatMap(caps))];
  a.paras.slice(0, 14).forEach((p, i) => {
    const src = { title: a.title, url: a.url, para: i + 1, text: p }, n = nums(p), c = caps(p);
    let ans, opts, diff;
    if (n.length && Math.random() < 0.5) { ans = n[rnd(n.length)]; opts = numDistract(ans); diff = 3; }
    else if (c.length) { ans = c[rnd(c.length)]; opts = shuffle(pool.filter(w => w !== ans && !p.includes(w))).slice(0, 3); diff = 2; }
    if (ans && opts.length === 3) {
      const all = shuffle([ans, ...opts]);
      qs.push(mk('choice', diff, `Вставьте пропущенное слово: «${p.replace(ans, '_____')}»`, all, all.indexOf(ans), src, { key: 'c' + i }));
    }
    const sent = p.split(/(?<=[.!?])\s/)[0];
    if (sent.length > 40 && sent.length < 260) {
      let truth = Math.random() < 0.5, txt = sent;
      if (!truth) {
        const sn = nums(sent), sc = caps(sent);
        const alt = sn.length ? numDistract(sn[0])[0] : sc.length ? shuffle(pool.filter(w => w !== sc[0]))[0] : null;
        if (alt) txt = sent.replace(sn.length ? sn[0] : sc[0], alt); else truth = true;
      }
      qs.push(mk('tf', 1, `Правда или ложь: «${txt}»`, ['Правда', 'Ложь'], truth ? 0 : 1, src, { key: 't' + i }));
    }
  });
  return qs;
}
function genImages(title, url, imgs) {
  const others = (S.topics?.items || []).map(x => x.article.replace(/_/g, ' ')).filter(x => x !== title);
  if (others.length < 3) return [];
  return imgs.map((im, i) => {
    const all = shuffle([title, ...shuffle(others).slice(0, 3)]);
    return mk('image', 2, 'Какой теме посвящено это изображение?', all, all.indexOf(title),
      { title, url, para: null, text: `Изображение найдено на Wikimedia Commons по запросу «${title}».` }, { key: 'i' + i, image: im });
  });
}

/* ---------- Сборка банка вопросов (с защитой проверенных) ---------- */
async function buildBank(item) {
  S.loading = 'bank'; S.error = null; render();
  try {
    const a = await loadArticle(item.article);
    let imgs = [], mediaFailed = false;
    try { imgs = await loadImages(a.title); } catch { mediaFailed = true; }
    const gen = [...genText(a), ...genImages(a.title, a.url, imgs)];
    const old = S.banks[item.article];
    const kept = old ? old.questions.filter(prot) : [];
    const keys = new Set(kept.map(q => q.key));
    const fresh = gen.filter(q => !keys.has(q.key));
    S.banks[item.article] = { title: a.title, url: a.url, views: item.views, date: S.topics?.date || old?.date, paras: a.paras, questions: [...kept, ...fresh], mediaFailed };
    if (old) logAdapt('Перегенерация вопросов', [`Не тронуто (проверено / готово / правлено): ${kept.length}; заменено черновиков: ${old.questions.length - kept.length}`]);
    saveBanks();
  } catch (e) { S.error = { msg: e.message, retry: 'retryBank' }; }
  S.loading = null; render();
}
async function initTopics() {
  S.loading = 'topics'; S.error = null; render();
  try { S.topics = await loadTopics(); } catch (e) { S.error = { msg: e.message, retry: 'retryTopics' }; }
  S.loading = null; render();
}

/* ---------- Адаптация ---------- */
const target = () => Math.min(3, Math.max(1, 1 + P().difficultyWeight));
const wt = (q, tg) => (1 / (1 + Math.abs(q.difficulty - tg))) * P().balance[q.type] * (q.type === 'image' ? P().mediaWeight : 1);
function sample(pool, n, tg) {
  const r = [], p = [...pool];
  while (r.length < n && p.length) {
    const ws = p.map(q => wt(q, tg)); let x = Math.random() * ws.reduce((a, b) => a + b, 0), i = 0;
    while (x > ws[i] && i < p.length - 1) { x -= ws[i]; i++; }
    r.push(p.splice(i, 1)[0]);
  }
  return r;
}
function playerSignals(ans, name) {
  const acc = a => a.length ? a.filter(x => x.ok).length / a.length : null, p = P(), ch = [];
  const total = acc(ans), pct = Math.round(total * 100);
  if (ans.length < 3) return logAdapt(`Игра «${name}»: ответов мало (${ans.length}) — веса не менялись`, []);
  if (total >= 0.8) ch.push(adj(p, 'difficultyWeight', 0.1, 0.2, 2, `Сложность (точность ${pct}% ≥ 80%)`));
  else if (total <= 0.4) ch.push(adj(p, 'difficultyWeight', -0.1, 0.2, 2, `Сложность (точность ${pct}% ≤ 40%)`));
  const im = ans.filter(x => x.q.type === 'image'), tx = ans.filter(x => x.q.type !== 'image');
  if (im.length >= 2 && tx.length >= 2) {
    const d = acc(im) - acc(tx);
    if (d >= 0.2) ch.push(adj(p, 'mediaWeight', 0.1, 0.3, 2, 'Приоритет картинок (по картинкам отвечаете лучше)'));
    if (d <= -0.2) ch.push(adj(p, 'mediaWeight', -0.1, 0.3, 2, 'Приоритет картинок (по картинкам отвечаете хуже)'));
  }
  for (const t of Object.keys(TYPE)) {
    const a = ans.filter(x => x.q.type === t);
    if (a.length < 2) continue;
    if (acc(a) < 0.4) ch.push(adj(p.balance, t, 0.1, 0.3, 2, `Баланс «${TYPE[t]}» (слабое место)`));
    if (acc(a) > 0.9) ch.push(adj(p.balance, t, -0.05, 0.3, 2, `Баланс «${TYPE[t]}» (освоено)`));
  }
  return logAdapt(`Игра «${name}»: верно ${ans.filter(x => x.ok).length} из ${ans.length} (${pct}%)`, ch.length ? ch : ['Точность в норме — веса не менялись']);
}
function editorSignal(kind, q) {
  const p = P(), name = TYPE[q.type], ch = [];
  const d = { edit: -0.05, verify: 0.05, del: -0.1 }[kind];
  ch.push(adj(p.balance, q.type, d, 0.3, 2, `Баланс «${name}»`));
  if (q.type === 'image') ch.push(adj(p, 'mediaWeight', { edit: -0.03, verify: 0.05, del: -0.05 }[kind], 0.3, 2, 'Приоритет картинок'));
  logAdapt({ edit: 'Редактор исправил вопрос', verify: 'Редактор пометил вопрос проверенным', del: 'Редактор удалил вопрос' }[kind] + ` (${name})`, ch);
}

/* ---------- Игра ---------- */
const QUIZZES = [
  { id: 'choice', name: 'Выбери верный ответ', icon: '🎯', desc: '4 варианта, пропущенное слово из реального абзаца', types: ['choice'], n: 6 },
  { id: 'image', name: 'Угадай по картинке', icon: '🖼️', desc: 'Иллюстрации из Wikimedia Commons', types: ['image'], n: 5 },
  { id: 'tf', name: 'Правда или ложь', icon: '⚖️', desc: 'Утверждения из статьи — верные и искажённые', types: ['tf'], n: 8 },
  { id: 'blitz', name: 'Блиц на скорость', icon: '⚡', desc: '10 вопросов по 8 секунд, бонус за скорость', types: ['choice', 'tf'], n: 10, time: 8 },
  { id: 'expert', name: 'Адаптивный эксперт', icon: '🧠', desc: 'Сложность растёт и падает после каждого ответа', types: ['choice', 'tf', 'image'], n: 8, adaptive: true },
];
const poolFor = (quiz, b) => b.questions.filter(q => quiz.types.includes(q.type) && (S.drafts || q.status !== 'draft') && !(q.type === 'image' && !q.image));
function startQuiz(id) {
  const quiz = QUIZZES.find(q => q.id === id), pool = poolFor(quiz, B());
  if (!pool.length) return;
  const tg = target(), n = Math.min(quiz.n, pool.length);
  S.game = { quiz, pool, n, qs: quiz.adaptive ? [] : sample(pool, n, tg), i: 0, answers: [], score: 0, level: tg };
  S.result = null; nextQ();
}
function nextQ() {
  const g = S.game; clearInterval(g.tm);
  if (g.i >= g.n) return finish();
  if (g.quiz.adaptive) g.qs.push(sample(g.pool.filter(q => !g.qs.includes(q)), 1, g.level)[0]);
  g.cur = g.qs[g.i]; g.picked = null;
  if (g.quiz.time) { g.deadline = Date.now() + g.quiz.time * 1000; g.tm = setInterval(tick, 100); }
  render();
}
function tick() {
  const g = S.game; if (!g) return;
  const left = (g.deadline - Date.now()) / 1000, e = $('#tbar');
  if (e) e.style.width = Math.max(0, left / g.quiz.time * 100) + '%';
  if (left <= 0) answer(-1);
}
function answer(i) {
  const g = S.game; if (!g || g.picked != null) return; clearInterval(g.tm);
  const q = g.cur, ok = i === q.correct, left = g.quiz.time ? Math.max(0, (g.deadline - Date.now()) / 1000) : 0;
  const pts = ok ? 10 * q.difficulty + Math.ceil(left) : 0;
  g.score += pts; g.picked = i; g.answers.push({ q, ok, picked: i, pts });
  if (g.quiz.adaptive) g.level = Math.min(3, Math.max(1, g.level + (ok ? 0.5 : -0.5)));
  render();
  if (g.quiz.time) setTimeout(() => { if (S.game === g && g.picked === i) { g.i++; nextQ(); } }, 900);
}
function finish() {
  const g = S.game, entry = playerSignals(g.answers, g.quiz.name);
  S.result = { quiz: g.quiz, score: g.score, answers: g.answers, entry }; S.game = null; render();
}

/* ---------- Представление ---------- */
const skel = n => `<div class="grid g3">${Array.from({ length: n }, () => '<div class="skel"></div>').join('')}</div>`;
const errCard = (e, extra = '') => `<div class="card err" role="alert"><h3>Не получилось</h3><p>${esc(e.msg)}</p><div class="row"><button class="btn" data-act="${e.retry}">Повторить</button>${extra}</div></div>`;
const imgTag = im => `<img class="pic" alt="Иллюстрация к вопросу" data-src="${esc(im.src)}" src="${S.simFail && Math.random() < 0.4 ? 'https://invalid.invalid/x.jpg' : esc(im.src)}">`;
const credit = im => `<div class="src">Источник: <a href="${esc(im.page)}" target="_blank" rel="noopener">${esc(im.file)}</a> · Wikimedia Commons · ${esc(im.license)}${im.author ? ' · ' + esc(im.author) : ''}</div>`;

function header() {
  return `<div class="top"><div class="brand"><span>?!</span>Фабрика опросников</div>
  <div class="seg" role="tablist"><button data-act="mode" data-id="player" class="${S.mode === 'player' ? 'on' : ''}">Игрок</button><button data-act="mode" data-id="editor" class="${S.mode === 'editor' ? 'on' : ''}">Редактор</button></div>
  <div class="row pill"><label><input type="checkbox" data-act="sim" ${S.simFail ? 'checked' : ''}> имитировать сбои сети</label>
  <label><input type="checkbox" data-act="drafts" ${S.drafts ? 'checked' : ''}> включать черновики в игру</label></div></div>`;
}
function topicsView() {
  if (S.loading === 'topics') return `<h2>Ищем популярные темы…</h2>${skel(6)}`;
  if (S.error?.retry === 'retryTopics') return errCard(S.error);
  if (!S.topics) return '';
  return `<h2>Выберите тему</h2><p class="mut">Самые читаемые статьи ru.wikipedia.org за ${esc(S.topics.date)} (Pageviews API).</p>
  <div class="grid g3">${S.topics.items.map(t => `<button class="card qz" data-act="topic" data-id="${esc(t.article)}"><h3>${esc(t.article.replace(/_/g, ' '))}</h3><span class="mut">${t.views.toLocaleString('ru')} просмотров${S.banks[t.article] ? ' · есть банк вопросов' : ''}</span></button>`).join('')}</div>`;
}
function topicBar(b) {
  return `<div class="card row sp"><div><h2>${esc(b.title)}</h2><span class="mut">${b.views ? b.views.toLocaleString('ru') + ' просмотров · ' : ''}<a href="${esc(b.url)}" target="_blank" rel="noopener">статья в Википедии</a> · вопросов: ${b.questions.length}</span></div><button class="btn alt sm" data-act="changeTopic">Другая тема</button></div>`;
}
function playerView(b) {
  return `<h2>Выберите опросник</h2><div class="grid g3">${QUIZZES.map(q => {
    const n = poolFor(q, b).length;
    return `<button class="card qz" data-act="quiz" data-id="${q.id}" ${n ? '' : 'disabled'}><div class="ico">${q.icon}</div><h3>${q.name}</h3><p class="mut">${q.desc}</p><span class="tag">${n ? 'вопросов в банке: ' + n : 'нет подходящих вопросов'}</span></button>`;
  }).join('')}</div>${b.questions.length ? '' : `<div class="empty"><h3>В банке нет вопросов</h3><p>Откройте режим «Редактор» и перегенерируйте вопросы.</p></div>`}`;
}
function gameView() {
  const g = S.game, q = g.cur, done = g.picked != null;
  return `<div class="card q"><div class="row sp"><b>${g.quiz.icon} ${g.quiz.name}</b><span>Вопрос ${g.i + 1} из ${g.n} · очки: <b>${g.score}</b></span></div>
  <div class="bar" style="margin:10px 0"><i style="width:${g.i / g.n * 100}%"></i></div>
  ${g.quiz.time ? `<div class="bar t" style="margin-bottom:10px"><i id="tbar" style="width:100%"></i></div>` : ''}
  ${g.quiz.adaptive ? `<p class="mut">Текущий уровень сложности: ${g.level.toFixed(1)} из 3</p>` : ''}
  <h3>${esc(q.text)}</h3>${q.image ? imgTag(q.image) + credit(q.image) : ''}
  ${q.options.map((o, i) => `<button class="opt ${done ? (i === q.correct ? 'ok' : i === g.picked ? 'no' : '') : ''}" data-act="pick" data-id="${i}" ${done ? 'disabled' : ''}>${esc(o)}</button>`).join('')}
  ${done ? `<div class="src">${g.picked === q.correct ? 'Верно!' : g.picked === -1 ? 'Время вышло.' : 'Неверно.'} Источник: <a href="${esc(q.source.url)}" target="_blank" rel="noopener">${esc(q.source.title)}</a>${q.source.para ? ', абзац ' + q.source.para : ''}</div>
  ${g.quiz.time ? '' : `<button class="btn" data-act="next">${g.i + 1 >= g.n ? 'Показать результат' : 'Дальше'}</button>`}` : ''}
  <p><button class="btn alt sm" data-act="quit">Выйти</button></p></div>`;
}
function resultView() {
  const r = S.result, ok = r.answers.filter(a => a.ok).length, pct = r.answers.length ? Math.round(ok / r.answers.length * 100) : 0;
  return `<div class="card q"><h2>${r.quiz.icon} ${r.quiz.name}: результат</h2><div class="big">${r.score} очков</div><p>Верных ответов: ${ok} из ${r.answers.length} (${pct}%)</p>
  <div class="src"><b>Что изменила эта игра:</b> ${esc(r.entry.signal)}<ul>${r.entry.changes.map(c => `<li>${esc(c)}</li>`).join('')}</ul>Изменения применятся к следующему запуску.</div>
  ${r.answers.map(a => `<div class="card" style="margin:8px 0"><span class="tag ${a.ok ? 's-verified' : 's-draft'}">${a.ok ? 'верно' : 'неверно'} · +${a.pts}</span> ${esc(a.q.text)}<br><span class="mut">Правильный ответ: <b>${esc(a.q.options[a.q.correct])}</b> · <a href="${esc(a.q.source.url)}" target="_blank" rel="noopener">источник</a></span></div>`).join('')}
  <div class="row"><button class="btn" data-act="quiz" data-id="${r.quiz.id}">Сыграть ещё раз</button><button class="btn alt" data-act="home">К списку опросников</button></div></div>`;
}
function srcChain(q) {
  return q.image ? `${imgTag(q.image)}${credit(q.image)}` : '';
}
function editorView(b) {
  const cnt = s => b.questions.filter(q => q.status === s).length;
  return `<div class="card"><div class="row sp"><div><h3>Исходные материалы</h3><span class="mut">Абзацев в выборке: ${b.paras.length} · <a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.url)}</a></span></div>
  <button class="btn gold" data-act="regen">Перегенерировать черновики</button></div>
  <details><summary>Показать абзацы-источники</summary>${b.paras.map((p, i) => `<div class="src"><b>Абзац ${i + 1}.</b> ${esc(p)}</div>`).join('')}</details>
  <p class="mut">Черновиков: ${cnt('draft')} · Проверено: ${cnt('verified')} · Готово к публикации: ${cnt('ready')}. Перегенерация не меняет вопросы со статусом «Проверено», «Готово к публикации» и вопросы, которые вы правили.</p>
  ${b.mediaFailed ? `<div class="card err"><p>Изображения Commons не загрузились.</p><button class="btn sm" data-act="retryMedia">Повторить загрузку изображений</button></div>` : ''}</div>
  ${b.questions.length ? b.questions.map(q => qCard(q)).join('') : `<div class="empty"><h3>Вопросов пока нет</h3><p>Нажмите «Перегенерировать черновики».</p></div>`}`;
}
function qCard(q) {
  if (S.editId === q.id) {
    return `<div class="card q"><h3>Правка вопроса</h3><textarea id="e-text" rows="3">${esc(q.text)}</textarea>
    ${q.options.map((o, i) => `<div class="row" style="margin:6px 0"><input type="radio" name="e-ok" value="${i}" ${i === q.correct ? 'checked' : ''} aria-label="Верный вариант"><input type="text" class="e-opt" value="${esc(o)}"></div>`).join('')}
    <p class="mut">Отметьте переключателем верный вариант.</p><div class="row"><button class="btn sm" data-act="save" data-id="${q.id}">Сохранить</button><button class="btn alt sm" data-act="cancel">Отмена</button></div></div>`;
  }
  return `<div class="card" style="margin:10px 0"><div class="row sp"><div><span class="tag">${TYPE[q.type]}</span><span class="tag">сложность ${q.difficulty}</span>${q.edited ? '<span class="tag">правлен</span>' : ''}</div>
  <select data-act="status" data-id="${q.id}" aria-label="Статус" style="width:auto">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${q.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
  <h3 style="margin-top:8px">${esc(q.text)}</h3>${q.image ? imgTag(q.image) : ''}
  <ol type="A">${q.options.map((o, i) => `<li ${i === q.correct ? 'style="font-weight:800;color:var(--ok)"' : ''}>${esc(o)}${i === q.correct ? ' ✓' : ''}</li>`).join('')}</ol>
  <div class="src"><b>Цепочка источника:</b> ${q.image ? '' : `абзац ${q.source.para} статьи <a href="${esc(q.source.url)}" target="_blank" rel="noopener">${esc(q.source.title)}</a> — «${esc(q.source.text.slice(0, 220))}${q.source.text.length > 220 ? '…' : ''}»`}${q.image ? `статья <a href="${esc(q.source.url)}" target="_blank" rel="noopener">${esc(q.source.title)}</a>; файл Commons ниже` : ''}</div>${q.image ? credit(q.image) : ''}
  <div class="row"><button class="btn alt sm" data-act="edit" data-id="${q.id}">Редактировать</button><button class="btn alt sm" data-act="del" data-id="${q.id}">Удалить</button></div></div>`;
}
function adaptHTML() {
  const p = P(), b = B(), bar = (v, max = 2) => `<div class="bar"><i style="width:${v / max * 100}%"></i></div>`;
  let prev = '';
  if (b) {
    const pool = b.questions.filter(q => (S.drafts || q.status !== 'draft') && !(q.type === 'image' && !q.image)), tg = target();
    const ws = pool.map(q => wt(q, tg)), tot = ws.reduce((a, c) => a + c, 0);
    const share = t => tot ? Math.round(pool.reduce((a, q, i) => a + (q.type === t ? ws[i] : 0), 0) / tot * 100) : 0;
    prev = `<p><b>Что изменится в следующем запуске:</b> целевая сложность вопросов ${tg.toFixed(2)} из 3; ожидаемая доля в выборке — выбор ответа ${share('choice')}%, картинки ${share('image')}%, правда/ложь ${share('tf')}%.</p>`;
  }
  return `<div class="card" style="margin-top:16px"><div class="row sp"><h2>Журнал адаптации</h2><button class="btn alt sm" data-act="resetAdapt">Сбросить адаптацию</button></div>
  <div class="grid g2"><div>
  <div class="kv"><span>difficultyWeight</span>${bar(p.difficultyWeight)}<b>${p.difficultyWeight.toFixed(2)}</b></div>
  <div class="kv"><span>mediaWeight</span>${bar(p.mediaWeight)}<b>${p.mediaWeight.toFixed(2)}</b></div>
  ${Object.keys(TYPE).map(t => `<div class="kv"><span>баланс: ${TYPE[t]}</span>${bar(p.balance[t])}<b>${p.balance[t].toFixed(2)}</b></div>`).join('')}
  ${prev}<p class="mut">Сигналы: точность игрока (≥80% — сложнее, ≤40% — проще), разница точности по картинкам и тексту, слабые механики, а также правки редактора (правка, «Проверено», удаление).</p></div>
  <div>${S.adapt.log.length ? `<ul class="log">${S.adapt.log.map(l => `<li><b>${esc(l.signal)}</b> <span class="mut">${esc(l.t)}</span>${l.changes.length ? `<br>${l.changes.map(esc).join('<br>')}` : ''}</li>`).join('')}</ul>` : `<div class="empty">Журнал пуст. Сыграйте в опросник или отредактируйте вопрос — здесь появятся сигналы и изменения весов.</div>`}</div></div></div>`;
}
function body() {
  const b = B();
  if (S.topic && b) return topicBar(b) + (S.mode === 'editor' ? editorView(b) : playerView(b)) + adaptHTML();
  if (S.topic && S.loading === 'bank') return `<h2>Собираем вопросы из статьи и Commons…</h2>${skel(6)}`;
  if (S.topic && S.error) return errCard(S.error, `<button class="btn alt" data-act="changeTopic">Другая тема</button>`);
  return topicsView() + (S.topics ? adaptHTML() : '');
}
function render() {
  $('#app').innerHTML = `<div class="wrap">${header()}${S.game ? gameView() : S.result ? resultView() : body()}</div>`;
}

/* ---------- События ---------- */
const itemFor = () => S.topics?.items.find(x => x.article === S.topic) || { article: S.topic, views: B()?.views };
const A = {
  mode: id => { S.mode = id; S.editId = null; clearInterval(S.game?.tm); S.game = null; S.result = null; render(); },
  topic: id => { S.topic = id; LS.set('fq.topic', id); if (S.banks[id]) render(); else buildBank(S.topics.items.find(x => x.article === id)); },
  changeTopic: () => { S.topic = null; S.error = null; LS.set('fq.topic', null); if (!S.topics) initTopics(); else render(); },
  retryTopics: initTopics,
  retryBank: () => buildBank(itemFor()),
  regen: () => buildBank(itemFor()),
  retryMedia: async () => {
    const b = B();
    try {
      const imgs = await loadImages(b.title), have = new Set(b.questions.filter(q => q.image).map(q => q.image.file));
      b.questions.push(...genImages(b.title, b.url, imgs.filter(i => !have.has(i.file))));
      b.mediaFailed = false; saveBanks();
    } catch (e) { alert('Снова не вышло: ' + e.message); }
    render();
  },
  quiz: id => startQuiz(id),
  pick: id => answer(+id),
  next: () => { S.game.i++; nextQ(); },
  quit: () => { clearInterval(S.game?.tm); S.game = null; render(); },
  home: () => { S.result = null; render(); },
  edit: id => { S.editId = id; render(); },
  cancel: () => { S.editId = null; render(); },
  save: id => {
    const q = B().questions.find(x => x.id === id), opts = [...document.querySelectorAll('.e-opt')].map(v => v.value.trim());
    const text = $('#e-text').value.trim(), ok = +(document.querySelector('input[name=e-ok]:checked')?.value ?? q.correct);
    if (!text || opts.some(o => !o)) return alert('Текст вопроса и все варианты должны быть заполнены');
    Object.assign(q, { text, options: opts, correct: ok, edited: true });
    S.editId = null; saveBanks(); editorSignal('edit', q); render();
  },
  del: id => {
    const b = B(), q = b.questions.find(x => x.id === id);
    if (!confirm('Удалить вопрос?')) return;
    b.questions = b.questions.filter(x => x.id !== id); saveBanks(); editorSignal('del', q); render();
  },
  resetAdapt: () => { if (confirm('Сбросить веса и журнал адаптации?')) { S.adapt = { params: structuredClone(DEF), log: [] }; saveAdapt(); render(); } },
  imgretry: (id, t) => { t.closest('.imgerr').outerHTML = imgTag({ src: t.dataset.src }); },
};
document.addEventListener('click', e => {
  const t = e.target.closest('[data-act]');
  if (t && !['SELECT', 'INPUT'].includes(t.tagName)) A[t.dataset.act]?.(t.dataset.id, t);
});
document.addEventListener('change', e => {
  const t = e.target, a = t.dataset.act;
  if (a === 'sim') S.simFail = t.checked;
  if (a === 'drafts') { S.drafts = t.checked; render(); }
  if (a === 'status') {
    const q = B().questions.find(x => x.id === t.dataset.id), was = q.status; q.status = t.value; saveBanks();
    if (was === 'draft' && q.status !== 'draft') editorSignal('verify', q);
    render();
  }
});
document.addEventListener('error', e => {
  const t = e.target;
  if (t.tagName === 'IMG' && t.dataset.src) t.outerHTML = `<div class="imgerr"><p>Не удалось загрузить изображение</p><button class="btn sm" data-act="imgretry" data-src="${esc(t.dataset.src)}">Повторить</button></div>`;
}, true);

render(); initTopics();
