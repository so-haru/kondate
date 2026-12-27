'use strict';

const SECTIONS = ['野菜・果物', '肉・魚', '卵・乳製品・豆腐', '乾物・缶詰・麺', '調味料', 'その他'];
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
const FREE_UNITS = ['少々', '適量'];
const CHECK_KEY = 'kondate-checks-v1';
const RELOAD_AFTER_MS = 10 * 60 * 1000;
const RESTART_KEY = 'kondate-restart-v1';
const AMOUNT_IN_TEXT = /((?:大さじ|小さじ)\d+(?:と\d\/\d|\/\d)?|\d+(?:ml|g)|少々)/;

const view = document.getElementById('view');
const scrollPositions = {};
let days = [];                  // 一覧（日付、料理名、種類、時間だけ）
let details = new Map();        // 日付ごとの詳しい献立。必要になった日だけ読み込む
const loading = new Map();
const failed = new Set();
let grams = {};                 // 野菜1単位あたりの重さの目安（g）
let occurrences = new Map();    // 料理名 → 登場した日の一覧（日付順）
let loadedAt = 0;
let currentHash = null;
let pastOpen = false;
const skippedDates = new Set(); // 買い物リストで選択を外した日。新しく増えた日は選択済みになる
let undoChecks = null;          // 「全部外す」の直前の状態
let historySort = 'recent';
let historyKind = 'すべて';

// ---------- 日付 ----------
function toDate(text) {
  const [y, m, d] = text.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function toText(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function addDays(text, count) {
  const date = toDate(text);
  date.setDate(date.getDate() + count);
  return toText(date);
}
function today() { return toText(new Date()); }
function yearLabel(date) {
  return date.getFullYear() === toDate(today()).getFullYear() ? '' : `${date.getFullYear()}年`;
}
function dateLabel(text) {
  const date = toDate(text);
  return `${yearLabel(date)}${date.getMonth() + 1}月${date.getDate()}日（${WEEKDAYS[date.getDay()]}）`;
}
function shortDate(text) {
  const date = toDate(text);
  return `${date.getMonth() + 1}/${date.getDate()}(${WEEKDAYS[date.getDay()]})`;
}

function monthDay(text) {
  const date = toDate(text);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

// ---------- 分量 ----------
function numberLabel(value) {
  const rounded = Math.round(value * 100) / 100;
  const whole = Math.floor(rounded);
  const fraction = { 0.25: '1/4', 0.5: '1/2', 0.75: '3/4' }[Math.round((rounded - whole) * 100) / 100];
  if (!fraction) return String(rounded);
  return whole ? `${whole}と${fraction}` : fraction;
}
function amountLabel(amount, unit) {
  if (amount === null || FREE_UNITS.includes(unit)) return unit;
  if (unit === '大さじ' || unit === '小さじ') return unit + numberLabel(amount);
  if (unit === 'g' || unit === 'ml') return String(Math.round(amount * 100) / 100) + unit;
  return numberLabel(amount) + unit;
}

// 個数や束で書いた野菜に添える重さの目安。目安がない食材には何も付けない
function gramsNode(name, amount, unit) {
  const each = grams[name]?.[unit];
  return each && amount !== null ? el('span', { class: 'grams' }, `約${Math.round(each * amount)}g`) : null;
}
const GRAMS_NOTE = '野菜の「約○g」は、皮や芯なども含めた目安です。';

// ---------- 画面の部品 ----------
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else if (value !== false && value !== null) node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((child) => child !== null));
  return node;
}
// 手順の文の中の分量を太字にする
function withAmounts(text) {
  return el('p', {}, text.split(AMOUNT_IN_TEXT).map((part, i) => (i % 2 ? el('b', {}, part) : part)));
}
function choiceButton(label, pressed, onclick) {
  return el('button', { type: 'button', class: 'btn', 'aria-pressed': String(pressed), onclick }, label);
}

// ---------- 読み込み ----------
async function getJson(path) {
  const response = await fetch(path, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
}
function setDays(list) {
  days = [...list].sort((a, b) => a.date.localeCompare(b.date));
  occurrences = new Map();
  days.forEach((day) => day.meals.forEach((meal, m) => meal.dishes.forEach((dish, d) => {
    if (!occurrences.has(dish.name)) occurrences.set(dish.name, []);
    occurrences.get(dish.name).push({ date: day.date, m, d, kind: dish.kind });
  })));
  loadedAt = Date.now();
}
function fetchDay(date) {
  if (!loading.has(date)) {
    loading.set(date, getJson(`data/${date}.json`)
      .then((day) => { details.set(date, day); })
      .catch(() => { failed.add(date); })
      .finally(() => loading.delete(date)));
  }
  return loading.get(date);
}
// 必要な日がそろっていれば true。なければ読み込み、終わったら描き直す
function ready(dates) {
  const missing = dates.filter((date) => !details.has(date) && !failed.has(date));
  if (!missing.length) return true;
  const hash = location.hash;
  Promise.all(missing.map(fetchDay)).then(() => { if (location.hash === hash) render(); });
  return false;
}
function failedNotice(dates) {
  const missing = dates.filter((date) => failed.has(date));
  return missing.length ? el('div', { class: 'notice' },
    el('p', {}, `${missing.map(shortDate).join('、')}の献立を読み込めませんでした。`),
    el('button', { type: 'button', class: 'btn', onclick: () => { failed.clear(); render(); } }, 'もう一度読み込む')) : null;
}

// ---------- 履歴の計算 ----------
function dishPath(date, m, d) { return `#/dish/${date}/${m}/${d}`; }
function timesOf(name, date, m, d) {
  return occurrences.get(name).findIndex((o) => o.date === date && o.m === m && o.d === d) + 1;
}

// ---------- 画面A：献立一覧 ----------
function dayRow(day, label) {
  const date = toDate(day.date);
  const weekday = { 0: ' sun', 6: ' sat' }[date.getDay()] || '';
  return el('section', { class: `day${label ? ' next' : ''}${weekday}`, 'aria-label': dateLabel(day.date) },
    label ? el('p', { class: 'next-label' }, label) : null,
    el('h2', { class: 'date' },
      el('span', { class: 'date-month' }, `${date.getMonth() + 1}月`),
      el('span', { class: 'date-day' }, String(date.getDate())),
      el('span', { class: 'date-week' }, `${WEEKDAYS[date.getDay()]}曜`)),
    el('div', {}, day.meals.map((meal, m) => el('div', { class: 'meal' },
      el('p', { class: 'meal-name' }, `${yearLabel(date)}${yearLabel(date) ? '　' : ''}${meal.meal}`),
      el('ul', { class: 'dish-list' }, meal.dishes.map((dish, d) => {
        const times = timesOf(dish.name, day.date, m, d);
        return el('li', {}, el('a', { class: 'dish-link', href: dishPath(day.date, m, d) },
          el('span', { class: 'dish-body' },
            el('span', { class: 'dish-name' }, dish.name),
            el('span', { class: 'dish-meta' }, `${dish.kind}・約${dish.minutes}分`,
              el('span', { class: times === 1 ? 'times first' : 'times' }, times === 1 ? '初めて' : `${times}回目`))),
          el('span', { class: 'arrow', 'aria-hidden': 'true' }, '›')));
      }))))));
}
function listScreen() {
  const now = today();
  const upcoming = days.filter((day) => day.date >= now);
  const past = days.filter((day) => day.date < now).reverse();
  return [
    ...(upcoming.length
      ? upcoming.map((day, i) => dayRow(day, i ? null : (day.date === now ? '今日の献立' : '次の献立')))
      : [el('p', { class: 'empty' }, 'これからの献立は、まだありません。')]),
    past.length ? el('details', { class: 'past', open: pastOpen, ontoggle: (event) => { pastOpen = event.target.open; } },
      el('summary', {}, `過去の献立（${past.length}日分）`), past.map((day) => dayRow(day, null))) : null,
  ];
}

// ---------- 画面B：料理の詳細 ----------
function dishHistory(name, date, m, d) {
  const all = occurrences.get(name);
  const times = timesOf(name, date, m, d);
  const others = all.filter((_, i) => i !== times - 1).reverse();
  const previous = all[times - 2];
  return el('div', { class: 'dish-history' },
    el('p', {}, el('strong', {}, times === 1 ? '初めて作る料理です' : `${times}回目`),
      previous ? `　前回は${dateLabel(previous.date)}` : null),
    others.length ? el('details', {},
      el('summary', {}, `ほかの日を見る（${others.length}件）`),
      el('ul', {}, others.map((o) => el('li', {}, el('a', { href: dishPath(o.date, o.m, o.d) },
        `${dateLabel(o.date)}${o.date > today() ? '　予定' : ''}`))))) : null);
}
// 同じ日の料理を行き来するボタン。同じ種類が2品あれば番号を付ける
function dishSwitch(day, m, d) {
  const all = day.meals.flatMap((meal, mi) => meal.dishes.map((dish, di) => ({ meal: meal.meal, name: dish.name, kind: dish.kind, mi, di })));
  if (all.length < 2) return null;
  return el('nav', { class: 'dish-switch', 'aria-label': '同じ日の料理' }, all.map((dish) => {
    const same = all.filter((other) => other.mi === dish.mi && other.kind === dish.kind);
    const label = `${day.meals.length > 1 ? `${dish.meal} ` : ''}${dish.kind}${same.length > 1 ? same.indexOf(dish) + 1 : ''}`;
    return el('a', {
      href: dishPath(day.date, dish.mi, dish.di),
      'aria-label': `${label} ${dish.name}`,
      'aria-current': dish.mi === m && dish.di === d ? 'page' : null,
    }, label);
  }));
}
function dishScreen(date, m, d) {
  const back = el('a', { class: 'back', href: '#/' }, '‹ 献立にもどる');
  if (!days.some((day) => day.date === date)) return [back, el('p', { class: 'empty' }, 'この料理は見つかりませんでした。')];
  if (!ready([date])) return [back, el('p', { class: 'empty' }, '読み込んでいます…')];
  if (failed.has(date)) return [back, failedNotice([date])];
  const meal = details.get(date).meals[m];
  const dish = meal?.dishes[d];
  if (!dish || !occurrences.get(dish.name)?.some((o) => o.date === date && o.m === m && o.d === d)) {
    return [back, el('p', { class: 'empty' }, 'この料理は見つかりませんでした。')];
  }
  const ingredients = el('section', { class: 'block' },
    el('h2', {}, '材料 ', el('span', { class: 'servings' }, '大人2人と子ども2人の合計')),
    el('ul', { class: 'ingredients' }, dish.ingredients.map((item) => el('li', {},
      el('span', {}, item.name),
      el('span', { class: 'amount' }, amountLabel(item.amount, item.unit), gramsNode(item.name, item.amount, item.unit))))),
    dish.ingredients.some((item) => gramsNode(item.name, item.amount, item.unit)) ? el('p', { class: 'grams-note' }, GRAMS_NOTE) : null);
  const steps = el('section', { class: 'block' },
    el('h2', {}, '作り方'),
    el('ol', { class: 'steps' }, dish.steps.map((step, i) => {
      const isSplit = dish.split.step === i + 1;
      return el('li', { class: isSplit ? 'split-step' : '' },
        el('span', { class: 'step-no' }, String(i + 1)),
        el('div', {}, isSplit ? el('span', { class: 'split-mark' }, 'ここで取り分け') : null, withAmounts(step)));
    })));
  const jump = (label, target) => el('button', { type: 'button', onclick: () => target.scrollIntoView() }, label);
  return [
    back,
    el('h1', {}, dish.name),
    el('p', { class: 'detail-meta' }, `${dateLabel(date)} ${meal.meal}・${dish.kind}・約${dish.minutes}分`),
    dishHistory(dish.name, date, m, d),
    el('div', { class: 'dish-bar' },
      dishSwitch(details.get(date), m, d),
      el('div', { class: 'jump' }, jump('材料', ingredients), jump('作り方', steps))),
    ingredients, steps,
  ];
}

// ---------- 画面C：買い物リスト ----------
function readChecks() {
  try { return new Set(JSON.parse(localStorage.getItem(CHECK_KEY)) || []); }
  catch { return new Set(); }
}
function saveChecks(checks) {
  const oldest = addDays(today(), -60);
  const kept = [...checks].filter((key) => key.slice(0, 10) >= oldest);
  try { localStorage.setItem(CHECK_KEY, JSON.stringify(kept)); }
  catch { /* 保存できない設定のブラウザでは、画面を開いている間だけ有効 */ }
}
let checks = readChecks();

// 食材名ごとにまとめ、同じ単位の数量だけを合計する。
// チェックは「どの日のどの料理の分か」で覚えるので、翌週の同じ食材は未チェックになる。
function collect(targetDays) {
  const items = new Map();
  for (const day of targetDays) {
    day.meals.forEach((meal) => meal.dishes.forEach((dish) => dish.ingredients.forEach((source) => {
      if (!items.has(source.name)) {
        items.set(source.name, { name: source.name, section: source.section, amounts: new Map(), dates: new Set(), keys: [] });
      }
      const item = items.get(source.name);
      const sum = item.amounts.get(source.unit);
      item.amounts.set(source.unit, source.amount === null ? null : (sum || 0) + source.amount);
      item.dates.add(day.date);
      item.keys.push([day.date, meal.meal, dish.name, source.name, source.amount, source.unit].join('|'));
    })));
  }
  return [...items.values()];
}
function itemRow(item) {
  const done = item.keys.every((key) => checks.has(key));
  const partly = !done && item.keys.some((key) => checks.has(key));
  const box = el('input', {
    type: 'checkbox',
    onchange: () => {
      item.keys.forEach((key) => (box.checked ? checks.add(key) : checks.delete(key)));
      undoChecks = null;
      saveChecks(checks);
      const top = window.scrollY;
      render();
      window.scrollTo(0, top);
      [...view.querySelectorAll('.item input')].find((input) => input.dataset.name === item.name)?.focus({ preventScroll: true });
    },
  });
  box.dataset.name = item.name;
  box.checked = done;
  const amounts = [...item.amounts].map(([unit, amount]) => amountLabel(amount, unit)).join(' ＋ ');
  // 日数が多い食材は、日付を並べずに期間と日数でまとめる
  const all = [...item.dates].map(shortDate);
  const dates = all.length > 3 ? `${all[0]}〜${all[all.length - 1]}の${all.length}日分` : all.join('、');
  return el('li', {}, el('label', { class: done ? 'item done' : 'item' },
    box,
    el('span', { class: 'item-name' },
      el('span', { class: 'item-title' }, item.name),
      el('span', { class: 'item-days' }, `${dates}${partly ? '　※一部の日の分は購入済み' : ''}`)),
    el('span', { class: 'amount' }, amounts, [...item.amounts].map(([unit, amount]) => gramsNode(item.name, amount, unit)))));
}
function shoppingScreen() {
  const choices = days.map((day) => day.date).filter((date) => date >= today());
  const head = [el('h1', {}, '買い物リスト')];
  if (!choices.length) return [...head, el('p', { class: 'empty' }, 'これからの献立は、まだありません。')];

  const dates = choices.filter((date) => !skippedDates.has(date));
  const allSelected = dates.length === choices.length;
  const redraw = (focusId) => {
    const top = window.scrollY;
    render();
    window.scrollTo(0, top);
    document.getElementById(focusId)?.focus({ preventScroll: true });
  };
  head.push(
    el('div', { class: 'date-head' },
      el('p', { id: 'date-label' }, '買い物する日 ',
        el('span', {}, choices.length > 1 ? `${monthDay(choices[0])}〜${monthDay(choices[choices.length - 1])}` : monthDay(choices[0]))),
      choices.length > 1 ? el('button', { type: 'button', id: 'date-all', class: 'text-btn', onclick: () => {
        choices.forEach((date) => (allSelected ? skippedDates.add(date) : skippedDates.delete(date)));
        redraw('date-all');
      } }, allSelected ? 'すべて外す' : 'すべて選ぶ') : null),
    el('div', { class: 'date-choices', role: 'group', 'aria-labelledby': 'date-label', style: `--columns: ${Math.min(choices.length, 7)}` }, choices.map((date) => {
      const id = `date-${date}`;
      const day = toDate(date);
      return el('button', {
        type: 'button', id, class: { 0: 'sun', 6: 'sat' }[day.getDay()] || '', 'aria-label': dateLabel(date), 'aria-pressed': String(!skippedDates.has(date)),
        onclick: () => {
          if (!skippedDates.delete(date)) skippedDates.add(date);
          redraw(id);
        },
      }, el('span', { class: 'choice-week' }, WEEKDAYS[day.getDay()]),
        el('span', { class: 'choice-date' }, String(day.getDate())));
    })));
  if (!dates.length) return [...head, el('p', { class: 'empty' }, '日にちを選ぶと、必要な食材が出ます。')];
  if (!ready(dates)) return [...head, el('p', { class: 'empty' }, '読み込んでいます…')];

  const items = collect(dates.filter((date) => details.has(date)).map((date) => details.get(date)));
  const left = items.filter((item) => !item.keys.every((key) => checks.has(key))).length;
  const clearButton = undoChecks
    ? el('button', { type: 'button', class: 'btn', onclick: () => {
        checks = undoChecks; undoChecks = null; saveChecks(checks); render();
      } }, '元に戻す')
    : el('button', { type: 'button', class: 'btn', disabled: checks.size === 0, onclick: () => {
        undoChecks = checks; checks = new Set(); saveChecks(checks); render();
      } }, 'チェックを全部外す');
  const bar = el('span', {});
  bar.style.width = `${items.length ? ((items.length - left) / items.length) * 100 : 0}%`;

  return [
    ...head,
    failedNotice(dates),
    items.length ? el('div', { class: 'shop-tools' },
      el('p', { class: 'left' }, left ? ['残り ', el('b', {}, String(left)), ' 品'] : '全部そろいました'), clearButton) : null,
    items.length ? el('div', { class: 'progress', 'aria-hidden': 'true' }, bar) : null,
    ...SECTIONS.map((section) => {
      const rows = items.filter((item) => item.section === section);
      return rows.length ? el('section', { class: 'section' },
        el('h2', {}, section), el('ul', {}, rows.map(itemRow)),
        section === '野菜・果物' ? el('p', { class: 'grams-note' }, GRAMS_NOTE) : null) : null;
    }),
  ];
}

// ---------- 画面D：履歴 ----------
// 日付が過ぎた献立を「作った実績」として数える
function historyScreen() {
  const now = today();
  const records = [...occurrences].map(([name, all]) => {
    const made = all.filter((o) => o.date < now);
    return { name, made, last: made[made.length - 1], next: all.find((o) => o.date >= now) };
  }).filter((record) => record.made.length);
  const head = [el('h1', {}, '料理の履歴')];
  if (!records.length) {
    return [...head, el('p', { class: 'empty' }, 'まだ履歴はありません。献立の日付が過ぎると、作った料理と回数がここにたまります。')];
  }
  const kinds = ['すべて', ...new Set(records.map((record) => record.last.kind))];
  if (!kinds.includes(historyKind)) historyKind = 'すべて';
  const shown = records.filter((record) => historyKind === 'すべて' || record.last.kind === historyKind);
  const byRecent = (a, b) => b.last.date.localeCompare(a.last.date);
  shown.sort(historySort === 'recent' ? byRecent : (a, b) => b.made.length - a.made.length || byRecent(a, b));
  return [
    ...head,
    el('p', { class: 'lead' }, `${records.length}品を、のべ${records.reduce((sum, record) => sum + record.made.length, 0)}回作りました`),
    el('div', { class: 'choices' },
      choiceButton('最近の順', historySort === 'recent', () => { historySort = 'recent'; render(); }),
      choiceButton('回数の順', historySort === 'count', () => { historySort = 'count'; render(); })),
    kinds.length > 2 ? el('div', { class: 'choices' }, kinds.map((kind) =>
      choiceButton(kind, historyKind === kind, () => { historyKind = kind; render(); }))) : null,
    el('ul', { class: 'records' }, shown.map((record) => el('li', {},
      el('a', { class: 'record', href: dishPath(record.last.date, record.last.m, record.last.d) },
        el('span', { class: 'record-count' }, el('b', {}, String(record.made.length)), '回'),
        el('span', {},
          el('span', { class: 'dish-name' }, record.name),
          el('span', { class: 'dish-meta' }, `最後は${dateLabel(record.last.date)}`),
          record.next ? el('span', { class: 'dish-meta' }, `次は${dateLabel(record.next.date)}の予定`) : null),
        el('span', { class: 'arrow', 'aria-hidden': 'true' }, '›'))))),
  ];
}

// ---------- 切り替え ----------
function render() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  const tab = ['shopping', 'history'].includes(parts[0]) ? parts[0] : 'list';
  let screen;
  if (tab === 'shopping') screen = shoppingScreen();
  else if (tab === 'history') screen = historyScreen();
  else if (parts[0] === 'dish') screen = dishScreen(parts[1], Number(parts[2]), Number(parts[3]));
  else screen = listScreen();
  view.replaceChildren(...screen.filter(Boolean));
  document.querySelectorAll('.tabs a').forEach((link) => {
    if (link.dataset.tab === tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}
function navigate() {
  currentHash = location.hash;
  render();
  // 一覧などは元の位置へ、料理の詳細は先頭から表示する
  window.scrollTo(0, currentHash.startsWith('#/dish') ? 0 : scrollPositions[currentHash || '#/'] || 0);
}
async function start() {
  try {
    // 重さの目安は読み込めなくても、献立は表示する
    const [index, table] = await Promise.all([getJson('data/index.json'), getJson('grams.json').catch(() => null)]);
    grams = table?.items || {};
    setDays(index.days);
  } catch {
    view.replaceChildren(
      el('p', { class: 'notice' }, '献立を読み込めませんでした。電波の良い場所で、もう一度お試しください。'),
      el('button', { type: 'button', class: 'btn', onclick: start }, 'もう一度読み込む'));
    return;
  }
  navigate();
}
// 新しい献立に更新する。料理中に画面が動かないよう、そろってから入れ替える
async function refresh() {
  let index;
  try { index = await getJson('data/index.json'); } catch { return; }
  const dates = index.days.map((day) => day.date);
  const fresh = new Map();
  await Promise.all([...details.keys()].filter((date) => dates.includes(date)).map(async (date) => {
    try { fresh.set(date, await getJson(`data/${date}.json`)); } catch { fresh.set(date, details.get(date)); }
  }));
  details = fresh;
  failed.clear();
  setDays(index.days);
  const top = window.scrollY;
  render();
  window.scrollTo(0, top);
}

// ---------- アプリの更新 ----------
// ブラウザに残った古い版で動いていたら、新しい版で開き直す
const appFiles = [location.pathname + location.search, 'app.js', 'style.css', 'grams.json'];
async function readAppFiles(cache) {
  return Promise.all(appFiles.map(async (file) => {
    const response = await fetch(file, { cache });
    if (!response.ok) throw new Error(`${file}: ${response.status}`);
    return response.text();
  }));
}
const runningFiles = readAppFiles('force-cache').catch(() => null);
let restartedAt = 0;
try {
  const saved = JSON.parse(sessionStorage.getItem(RESTART_KEY));
  if (saved) { restartedAt = saved.at; saved.skipped.forEach((date) => skippedDates.add(date)); }
  sessionStorage.removeItem(RESTART_KEY);
} catch { /* 保存できない設定のブラウザでは、日にちの選択だけが元に戻る */ }
async function updateApp() {
  try {
    const running = await runningFiles;
    const latest = await readAppFiles('no-cache');
    // 続けて何度も開き直さないよう、直前に開き直したときは見送る
    if (!running || Date.now() - restartedAt < 60 * 1000 || latest.every((text, i) => text === running[i])) return;
    sessionStorage.setItem(RESTART_KEY, JSON.stringify({ at: Date.now(), skipped: [...skippedDates] }));
    location.reload();
  } catch { /* 電波が悪いときは、今の版のまま使う */ }
}

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
window.addEventListener('scroll', () => {
  if (currentHash === location.hash) scrollPositions[currentHash || '#/'] = window.scrollY;
}, { passive: true });
window.addEventListener('hashchange', () => { if (loadedAt) navigate(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !loadedAt || Date.now() - loadedAt < RELOAD_AFTER_MS) return;
  refresh();
  if (!location.hash.startsWith('#/dish')) updateApp(); // 料理中は画面を開き直さない
});
start();
updateApp();
