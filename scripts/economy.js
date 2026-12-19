// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — счётчик действий (action economy)
//
//  Хранение (флаги актора, scope "bg3-hud"):
//    config  — настройки персонажа (базовые значения, атаки, скорость, свои счётчики)
//    state   — потраченное за ход/раунд/бой; сбрасывается ЛЕНИВО по ключам боя
//    mods    — постоянные модификаторы из API (addModifier/removeModifier)
//    bonus   — НЕ пишется модулем: сюда кладут активные эффекты (DAE/AE)
//              flags.bg3-hud.bonus.action  ADD 1   → +1 действие, пока висит эффект
//
//  Ленивый сброс: состояние помнит combatId / round / turnKey. При чтении, если
//  начался новый ход персонажа (или новый раунд / другой бой) — нужные поля
//  считаются обнулёнными. Писать при смене хода не нужно — нет гонок между
//  клиентами и не нужен сокет. Запись происходит только при трате.
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, CFG, L, LOG, WARN, ERR, DBG, setting } from "./config.js";

const BUILTIN = CFG.ECONOMY_KEYS;

// ── конфигурация персонажа ──────────────────────────────────────────────

export function defaultConfig() {
  return {
    base: { action: 1, bonus: 1, reaction: 1 },
    attacks: null,          // null → авто по «Дополнительной атаке»
    speed: null,            // null → авто (скорость ходьбы)
    trackMovement: true,
    spellMode: "fixed",     // "fixed" — хотбар не трогаем; "prepared" — заклинания следуют за подготовкой (spellsync.js)
    trackers: []            // [{ id, label, img, color, max, reset: turn|round|combat|none, items: "имя, имя" }]
  };
}

export function getConfig(actor) {
  const stored = actor?.getFlag(MODULE_ID, "config") ?? {};
  const cfg = foundry.utils.mergeObject(defaultConfig(), foundry.utils.deepClone(stored), { inplace: false });
  if (!Array.isArray(cfg.trackers)) cfg.trackers = Object.values(cfg.trackers ?? {});
  return cfg;
}

export async function setConfig(actor, cfg) {
  if (!actor?.isOwner) return ui.notifications.warn(L.noPermission);
  const clean = foundry.utils.mergeObject(defaultConfig(), cfg, { inplace: false });
  // массив trackers целиком заменяем, поэтому сначала снимаем старый config
  await actor.update({ [`flags.${MODULE_ID}.-=config`]: null }, { render: false });
  await actor.setFlag(MODULE_ID, "config", clean);
}

// ── автоопределение ─────────────────────────────────────────────────────

export function detectAttacks(actor) {
  let best = 1;
  for (const item of actor?.items ?? []) {
    if (item.type !== "feat") continue;
    const name = item.name ?? "";
    if (!CFG.EXTRA_ATTACK.some(re => re.test(name))) continue;
    const m = name.match(/\((\d+)\)/);
    best = Math.max(best, m ? Number(m[1]) + 1 : 2);
  }
  return best;
}

export function detectSpeed(actor) {
  const mv = actor?.system?.attributes?.movement ?? {};
  const walk = Number(mv.walk) || 0;
  if (walk > 0) return walk;
  return Math.max(0, ...["fly", "swim", "climb", "burrow"].map(k => Number(mv[k]) || 0));
}

export function movementUnits(actor) {
  const u = actor?.system?.attributes?.movement?.units ?? "ft";
  return { ft: "фт", m: "м", mi: "миль", km: "км" }[u] ?? u;
}

// ── контекст боя ────────────────────────────────────────────────────────

export function combatCtx(actor) {
  const combat = game.combat;
  if (!actor || !combat?.started) return null;
  const uuid = actor.uuid;
  if (!combat.combatants.some(c => c.actor?.uuid === uuid)) return null;
  return {
    combat,
    id: combat.id,
    round: combat.round,
    turnKey: `${combat.id}:${combat.round}:${combat.turn}`,
    isTurn: combat.combatant?.actor?.uuid === uuid
  };
}

function freshState() {
  return {
    combatId: null, round: null, turnKey: null,
    spent: {}, granted: {},
    attackPool: 0, multiattack: false,
    moved: 0, dashes: 0
  };
}

function resetScopeOf(key, cfg) {
  if (BUILTIN.includes(key)) return "turn";
  return cfg.trackers.find(t => t.id === key)?.reset ?? "none";
}

/** Состояние с учётом ленивых сбросов. Не пишет в документ. */
export function effectiveState(actor, ctx = combatCtx(actor)) {
  const stored = foundry.utils.deepClone(actor.getFlag(MODULE_ID, "state") ?? {});
  const s = foundry.utils.mergeObject(freshState(), stored, { inplace: false });
  const cfg = getConfig(actor);

  const clear = (scopes) => {
    for (const k of Object.keys(s.spent)) if (scopes.includes(resetScopeOf(k, cfg))) s.spent[k] = 0;
  };
  const clearTurn = () => {
    clear(["turn"]);
    for (const k of Object.keys(s.granted)) s.granted[k] = 0;
    s.attackPool = 0; s.multiattack = false; s.attacksUsed = 0; s.moved = 0; s.dashes = 0;
  };

  const curCombat = ctx?.id ?? null;
  if (s.combatId !== curCombat) {        // вход в бой / выход / другой бой
    clearTurn(); clear(["round", "combat"]);
    s.combatId = curCombat; s.round = null; s.turnKey = null;
  }
  if (ctx) {
    if (s.round !== ctx.round) { clear(["round"]); s.round = ctx.round; }
    if (ctx.isTurn && s.turnKey !== ctx.turnKey) { clearTurn(); s.turnKey = ctx.turnKey; }
  }
  // Лимит мог появиться уже после открытия пула. Нормализуем копию для
  // HUD, preUseActivity и API до любых проверок и списаний.
  const cap = capOf(actor, "attack");
  if (cap !== null) {
    const remaining = Math.max(0, cap - (s.attacksUsed ?? 1));
    s.attackPool = s.multiattack ? remaining : Math.min(s.attackPool, remaining);
    s.multiattack = false;
  }
  return s;
}

// ── лимиты ──────────────────────────────────────────────────────────────

function modSum(actor, key) {
  const fromEffects = Number(actor.getFlag(MODULE_ID, "bonus")?.[key]) || 0;
  const mods = actor.getFlag(MODULE_ID, "mods") ?? {};
  let fromApi = 0;
  for (const m of Object.values(mods)) if (m?.key === key) fromApi += Number(m.value) || 0;
  return fromEffects + fromApi;
}

// Потолки из эффектов: flags.bg3-hud.cap.<ключ> (OVERRIDE / DOWNGRADE) —
// «не больше N», в отличие от bonus, который прибавляет. Пример — Замедление:
//   cap.attack = 1        одна атака за действие «Атака», сколько бы ни было Доп. атак
//   cap.actionOrBonus = 1 действие ИЛИ бонусное действие за ход, не оба
function capOf(actor, key) {
  const value = actor.getFlag(MODULE_ID, "cap")?.[key];
  let cap = value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  // В v14 изменения системного ActiveEffect могут отсутствовать в getFlag.
  // Читаем числовые потолки напрямую. Повторный учёт того же лимита безопасен.
  if (key !== "attack" && key !== "actionOrBonus") return cap;
  const path = "flags." + MODULE_ID + ".cap." + key;
  for (const effect of actor.effects ?? []) {
    if (effect.disabled || effect.isSuppressed || effect.active === false) continue;
    const changes = effect.system?.changes ?? effect._source?.system?.changes;
    if (!changes) continue;
    for (const change of (changes.values?.() ?? Object.values(changes))) {
      if (change?.key !== path || !["override", "downgrade"].includes(change.type)) continue;
      const n = Number(change.value);
      if (Number.isInteger(n) && n > 0) cap = cap === null ? n : Math.min(cap, n);
    }
  }
  return cap;
}

function hasStatus(actor, list) {
  const st = actor?.statuses;
  return !!st && list.some(id => st.has?.(id));
}

export function limits(actor, s) {
  const cfg = getConfig(actor);
  const out = {};
  for (const k of BUILTIN) {
    out[k] = Math.max(0, (Number(cfg.base?.[k]) || 0) + modSum(actor, k) + (Number(s.granted[k]) || 0));
    const cap = capOf(actor, k);
    if (cap !== null) out[k] = Math.min(out[k], Math.max(0, cap));
  }
  // Недееспособен (ошеломлён, парализован, без сознания…) — ничего нельзя
  if (hasStatus(actor, CFG.STATUS_NO_ACTIONS)) for (const k of BUILTIN) out[k] = 0;
  // «Действие или бонусное действие, но не оба» (Замедление)
  if (capOf(actor, "actionOrBonus")) {
    const a = Number(s.spent?.action) || 0, b = Number(s.spent?.bonus) || 0;
    if (a > 0) out.bonus = Math.min(out.bonus, b);
    else if (b > 0) out.action = Math.min(out.action, a);
  }
  out.attacksPerAction = Math.max(1, (cfg.attacks ?? detectAttacks(actor)) + modSum(actor, "attack"));
  const capAtk = capOf(actor, "attack");
  out.attackCap = capAtk;
  if (capAtk !== null) out.attacksPerAction = Math.max(1, Math.min(out.attacksPerAction, capAtk));
  const speed = cfg.speed ?? detectSpeed(actor);
  out.speed = speed;
  out.movement = Math.max(0, speed * (1 + (s.dashes || 0)) + modSum(actor, "movement"));
  const capMove = capOf(actor, "movement");
  if (capMove !== null) out.movement = Math.min(out.movement, Math.max(0, capMove));
  if (hasStatus(actor, CFG.STATUS_NO_MOVEMENT)) out.movement = 0;
  out.trackers = {};
  for (const t of cfg.trackers) {
    if (isLinked(actor, t)) { out.trackers[t.id] = linkedState(actor, t)?.max ?? 0; continue; }
    out.trackers[t.id] = Math.max(0, (Number(t.max) || 0) + modSum(actor, t.id) + (Number(s.granted[t.id]) || 0));
  }
  return out;
}

// ── счётчики, привязанные к предмету (Ки, Ярость, стрелы, зелья…) ──────
// Счётчик ВСЕГДА показывает то, что сейчас у предмета:
//   • заряды  (system.uses: value / max) — Ки, Ярость, Вдохновение барда;
//   • количество (system.quantity) — стрелы, болты, зелья, если зарядов нет.
// Восстановление — родное у предмета (Recovery dnd5e), модуль его не дублирует.
// Старые счётчики без itemId привязываются к предмету с тем же названием.

const norm = (s) => String(s ?? "").trim().toLowerCase();

function itemSource(item) {
  if (!item) return null;
  const u = item.system?.uses;
  if (Number(u?.max) > 0) return "uses";
  if (item.system?.quantity != null && Number.isFinite(Number(item.system.quantity))) return "quantity";
  return null;
}

export function linkedItem(actor, t) {
  if (!actor || !t) return null;
  if (t.itemId) return actor.items.get(t.itemId) ?? null;
  // автопривязка по названию (счётчики, созданные до привязки)
  const byName = actor.items.find(i => norm(i.name) === norm(t.label) && itemSource(i));
  return byName ?? null;
}

export function isLinked(actor, t) {
  return !!t?.itemId || !!linkedItem(actor, t);
}

/** Текущее состояние предмета счётчика: { item, source, max, value, spent } или null. */
export function linkedState(actor, t) {
  const item = linkedItem(actor, t);
  const source = itemSource(item);
  if (!source) return null;
  if (source === "uses") {
    const max = Number(item.system.uses.max) || 0;
    const value = Math.max(0, Math.min(max, Number(item.system.uses.value) || 0));
    return { item, source, max, value, spent: max - value };
  }
  // количество не имеет максимума: берём запомненный при создании, но не меньше текущего
  const value = Math.max(0, Number(item.system.quantity) || 0);
  const max = Math.max(value, Number(t.max) || 0);
  return { item, source, max, value, spent: max - value };
}

async function changeLinked(actor, t, delta) {
  const st = linkedState(actor, t);
  if (!st) { ui.notifications.warn(`Предмет счётчика «${t.label}» не найден или у него нет зарядов/количества`); return false; }
  if (!st.item.isOwner) { ui.notifications.warn(L.noPermission); return false; }
  const value = Math.max(0, Math.min(st.max, st.value - delta));
  if (value === st.value) return false;
  let upd;
  if (st.source === "uses") {
    // dnd5e 4.2+: пишем spent (value — вычисляемое); fallback на старый путь
    upd = st.item.system.uses.spent !== undefined
      ? { "system.uses.spent": st.max - value }
      : { "system.uses.value": value };
  } else {
    upd = { "system.quantity": value };
  }
  await st.item.update(upd);
  LOG(`${actor.name}: счётчик «${t.label}» → ${value}/${st.max} (${st.source === "uses" ? "заряды" : "количество"} «${st.item.name}»)`);
  Hooks.callAll("bg3hud.economyChanged", actor, snapshot(actor));
  return true;
}

function linkedTracker(actor, key) {
  const t = getConfig(actor).trackers.find(x => x.id === key);
  return t && isLinked(actor, t) ? t : null;
}

/** Создать счётчик из предмета персонажа (перетаскивание в окно настроек или на счётчик HUD). */
export function trackerFromItem(item) {
  const source = itemSource(item);
  const max = source === "uses" ? Number(item.system.uses.max) : source === "quantity" ? Number(item.system.quantity) || 0 : 1;
  return {
    id: foundry.utils.randomID(8),
    label: item.name,
    img: item.img ?? "",
    color: CFG.COLORS.tracker,
    max,
    reset: source ? "none" : "turn",
    items: source ? "" : item.name,
    itemId: source ? item.id : null
  };
}

export async function addItemTracker(actor, item) {
  if (!actor?.isOwner) return ui.notifications.warn(L.noPermission);
  const cfg = getConfig(actor);
  if (cfg.trackers.some(t => linkedItem(actor, t)?.id === item.id)) {
    ui.notifications.info(`Счётчик «${item.name}» уже есть`);
    return false;
  }
  const t = trackerFromItem(item);
  cfg.trackers.push(t);
  await setConfig(actor, cfg);
  const src = itemSource(item);
  ui.notifications.info(src === "uses" ? `Добавлен счётчик «${item.name}» — следит за зарядами предмета`
    : src === "quantity" ? `Добавлен счётчик «${item.name}» — следит за количеством`
    : `У «${item.name}» нет зарядов и количества — создан обычный счётчик, тратится при использовании предмета`);
  return true;
}

// ── снимок для UI/API ───────────────────────────────────────────────────

export function snapshot(actor) {
  if (!actor) return null;
  const ctx = combatCtx(actor);
  const s = effectiveState(actor, ctx);
  const lim = limits(actor, s);
  const cfg = getConfig(actor);
  const res = (key, max) => {
    const spent = Math.min(max, Number(s.spent[key]) || 0);
    return { key, max, spent, left: Math.max(0, max - spent) };
  };
  const round1 = (n) => Math.round(n * 10) / 10;
  return {
    inCombat: !!ctx,
    isTurn: !!ctx?.isTurn,
    action: res("action", lim.action),
    bonus: res("bonus", lim.bonus),
    reaction: res("reaction", lim.reaction),
    attacks: {
      perAction: lim.attacksPerAction,
      capped: lim.attackCap !== null,
      pool: s.attackPool || 0,
      multiattack: !!s.multiattack
    },
    movement: {
      tracked: !!setting("trackMovement") && cfg.trackMovement !== false,
      speed: lim.speed,
      max: round1(lim.movement),
      used: round1(s.moved || 0),
      left: round1(Math.max(0, lim.movement - (s.moved || 0))),
      dashes: s.dashes || 0,
      units: movementUnits(actor)
    },
    trackers: cfg.trackers.map(t => {
      if (isLinked(actor, t)) {
        const st = linkedState(actor, t);
        return { ...t, key: t.id, linked: true, source: st?.source ?? null,
          max: st?.max ?? 0, spent: st?.spent ?? 0, left: st?.value ?? 0, missing: !st };
      }
      return { ...t, ...res(t.id, lim.trackers[t.id] ?? 0) };
    })
  };
}

// ── запись (очередь на актора, чтобы параллельные траты не терялись) ───

const queues = new Map();

function enqueue(actor, fn) {
  const key = actor.uuid;
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(fn).catch(e => { ERR("ошибка записи состояния", e); return false; });
  queues.set(key, next);
  next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}

export function mutate(actor, fn, { quiet = false } = {}) {
  if (!actor) return Promise.resolve(false);
  return enqueue(actor, async () => {
    if (!actor.isOwner) { if (!quiet) ui.notifications.warn(L.noPermission); return false; }
    const s = effectiveState(actor);
    const lim = limits(actor, s);
    const result = await fn(s, lim);
    if (result === false) return false;
    await actor.setFlag(MODULE_ID, "state", s);
    Hooks.callAll("bg3hud.economyChanged", actor, snapshot(actor));
    return result ?? true;
  });
}

function maxOf(key, lim) {
  if (BUILTIN.includes(key)) return lim[key];
  if (key === "movement") return lim.movement;
  return lim.trackers[key] ?? 0;
}

// ── публичные операции ──────────────────────────────────────────────────

/** Потратить n единиц ресурса. force — тратить даже сверх лимита (фиксируется как max). */
export function spend(actor, key, n = 1, { force = false } = {}) {
  const lt = linkedTracker(actor, key);
  if (lt) return changeLinked(actor, lt, n);
  return mutate(actor, (s, lim) => {
    const max = maxOf(key, lim);
    const cur = Number(s.spent[key]) || 0;
    if (!force && cur + n > max) return false;
    s.spent[key] = Math.min(max, cur + n);
  });
}

export function restore(actor, key, n = 1) {
  const lt = linkedTracker(actor, key);
  if (lt) return changeLinked(actor, lt, -n);
  return mutate(actor, (s) => {
    s.spent[key] = Math.max(0, (Number(s.spent[key]) || 0) - n);
  }).then(async ok => {
    if (ok && setting("midiSync") && (key === "reaction" || key === "bonus")) await removeMidiEffect(actor, key);
    return ok;
  });
}

/** Временно добавить n единиц до конца текущего хода (Всплеск действий и т.п.). */
export function grant(actor, key, n = 1) {
  return mutate(actor, (s) => { s.granted[key] = (Number(s.granted[key]) || 0) + n; });
}

/** Сбросить потраченное за ход (и всё, если all). */
export function reset(actor, { all = false } = {}) {
  return mutate(actor, (s) => {
    const cfg = getConfig(actor);
    for (const k of Object.keys(s.spent)) {
      if (all || resetScopeOf(k, cfg) === "turn") s.spent[k] = 0;
    }
    for (const k of Object.keys(s.granted)) s.granted[k] = 0;
    s.attackPool = 0; s.multiattack = false; s.attacksUsed = 0; s.moved = 0; s.dashes = 0;
  });
}

export function addMovement(actor, dist) {
  return mutate(actor, (s) => { s.moved = Math.max(0, (Number(s.moved) || 0) + dist); }, { quiet: true });
}

export function setMovement(actor, used) {
  return mutate(actor, (s) => { s.moved = Math.max(0, Number(used) || 0); });
}

/** Добавить дополнительный «Рывок» (удваивает скорость на ход). */
export function dash(actor, n = 1) {
  return mutate(actor, (s) => { s.dashes = (s.dashes || 0) + n; });
}

/**
 * Постоянный модификатор (живёт, пока не снимут removeModifier).
 * Для временных эффектов лучше AE: flags.bg3-hud.bonus.<key> ADD <n>.
 */
export async function addModifier(actor, { id, key, value = 1, label = "" }) {
  if (!actor?.isOwner) return false;
  id ??= foundry.utils.randomID();
  await actor.update({ [`flags.${MODULE_ID}.mods.${id}`]: { key, value: Number(value), label } });
  return id;
}

export async function removeModifier(actor, id) {
  if (!actor?.isOwner) return false;
  await actor.update({ [`flags.${MODULE_ID}.mods.-=${id}`]: null });
  return true;
}

/** Переключение кружка из HUD: доступный → потратить, потраченный → вернуть. */
export function togglePip(actor, key, available) {
  return available ? spend(actor, key, 1) : restore(actor, key, 1);
}

// ── подавление автосписания на время выполнения макроса ─────────────────
// Всё, что использовано этим актором внутри fn, не тратит ресурсы — каким бы
// путём ни шло использование (activity.use, item.use, MidiQOL.completeActivityUse).
// Хвост SUPPRESS_TAIL_MS ловит хуки MIDI, которые приходят чуть позже resolve.

const suppressed = new Map();          // actor.uuid → счётчик вложенных suppress
const SUPPRESS_TAIL_MS = 1000;

export function isSuppressed(actor) {
  return (suppressed.get(actor?.uuid) ?? 0) > 0;
}

export async function suppress(actor, fn) {
  if (!actor) return fn?.();
  const key = actor.uuid;
  suppressed.set(key, (suppressed.get(key) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    setTimeout(() => {
      const n = (suppressed.get(key) ?? 1) - 1;
      if (n > 0) suppressed.set(key, n); else suppressed.delete(key);
    }, SUPPRESS_TAIL_MS);
  }
}

// ── разбор использования активности ─────────────────────────────────────

function matchRule(names, rule) {
  return names.some(n => CFG.RULES[rule].some(re => re.test(n)));
}

function isTracked(actor) {
  if (!setting("economyEnabled")) return false;
  if (!actor.hasPlayerOwner && !setting("economyNPC")) return false;
  return true;
}

function planUse(activity) {
  const item = activity?.item;
  const actor = item?.actor;
  if (!item || !actor) return null;
  // Временные предметы (лучи Мистического заряда и т.п.) не считаем
  if (!actor.items.has(item.id)) { DBG("пропуск временного предмета", item.name); return null; }
  if (isSuppressed(actor)) { LOG(`${actor.name}: ${item.name} — списание подавлено (suppress)`); return null; }
  if (!isTracked(actor)) return null;
  const ctx = combatCtx(actor);
  if (!ctx) return null;

  const type = activity.activation?.type;
  const names = [item.name, activity.name].filter(Boolean);
  const classification = activity.attack?.type?.classification;
  const plan = {
    actor, item, activity, ctx,
    type: BUILTIN.includes(type) ? type : null,
    weaponAttack: activity.type === "attack" && type === "action" && ["weapon", "unarmed"].includes(classification),
    dash: matchRule(names, "dash"),
    actionSurge: matchRule(names, "actionSurge"),
    multiattack: matchRule(names, "multiattack"),
    trackers: getConfig(actor).trackers
      .filter(t => !isLinked(actor, t))   // привязанные меняются вместе с самим предметом
      .filter(t => String(t.items ?? "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean)
        .some(x => names.some(n => n.toLowerCase() === x)))
      .map(t => t.id)
  };
  // Действие/бонус вне своего хода не тратим (подготовленное действие, эффекты и т.п.)
  if (plan.type && plan.type !== "reaction" && !ctx.isTurn && setting("economyOwnTurnOnly")) plan.type = null;
  return plan;
}

function canAfford(plan, s, lim) {
  if (!plan.type) return true;
  const left = (k) => lim[k] - (Number(s.spent[k]) || 0);
  if (plan.weaponAttack && (s.multiattack || s.attackPool > 0)) return true;
  return left(plan.type) > 0;
}

function onPreUse(activity, usageConfig) {
  try {
    if (usageConfig?.bg3hud?.skip) return;
    const mode = setting("economyMode");
    if (mode === "off") return;
    const plan = planUse(activity);
    if (!plan?.type) return;
    const s = effectiveState(plan.actor, plan.ctx);
    const lim = limits(plan.actor, s);
    if (canAfford(plan, s, lim)) return;
    const what = L[plan.type];
    const block = mode === "block" && !game.user.isGM;
    ui.notifications.warn(L.noActions(what));
    LOG(`нет ресурса «${what}» у ${plan.actor.name} (${plan.item.name})${block ? " — заблокировано" : ""}`);
    if (block) return false;
  } catch (e) { ERR("preUseActivity", e); }
}

// Двойная страховка: dnd5e.postUseActivity + midi-qol.preambleComplete.
// Одно использование, пойманное обоими хуками, считаем один раз.
const lastUse = new Map();
const DEDUPE_MS = 1500;
function firstSighting(activity, source) {
  const key = activity?.uuid ?? `${activity?.item?.id}.${activity?.id}`;
  const now = Date.now();
  const prev = lastUse.get(key);
  lastUse.set(key, { t: now, source });
  if (prev && prev.source !== source && now - prev.t < DEDUPE_MS) {
    lastUse.delete(key);
    return false;
  }
  return true;
}

function onMidiPreamble(workflow) {
  try {
    const activity = workflow?.activity;
    if (!activity || workflow?.options?.bg3hud?.skip) return;
    onPostUse(activity, {}, "midi");
  } catch (e) { ERR("midi preamble", e); }
}

/** Списать ресурс по плану { type, weaponAttack } в уже нормализованном состоянии. */
function applyCost(s, lim, plan) {
  const take = (k) => { s.spent[k] = Math.min(maxOf(k, lim), (Number(s.spent[k]) || 0) + 1); };
  if (plan.type === "action" && plan.weaponAttack) {
    // атака в действии «Атака»: первая тратит действие и открывает пул,
    // остальные берутся из пула (Дополнительная атака) или бесплатны (Мультиатака)
    if (s.multiattack || s.attackPool > 0) {
      if (!s.multiattack) s.attackPool -= 1;
      s.attacksUsed = (s.attacksUsed ?? 1) + 1;
    } else {
      take("action");
      s.attacksUsed = 1;
      s.attackPool = Math.max(0, lim.attacksPerAction - 1);
    }
    if (plan.multiattack && lim.attackCap === null) s.multiattack = true;
  } else if (plan.type === "action" && plan.multiattack) {
    // Отдельная кнопка мультиатаки уже оплачивает действие, но сама не бьёт.
    take("action");
    s.attacksUsed = 0;
    s.multiattack = lim.attackCap === null;
    s.attackPool = lim.attackCap ?? 0;
  } else if (plan.type) {
    take(plan.type);
  }
}

/**
 * Хватает ли ресурса прямо сейчас. kind: "action" | "bonus" | "reaction" | "attack" | "free".
 * Вне боя / вне учёта — всегда true.
 */
export function canPay(actor, kind) {
  if (!actor || kind === "free" || !isTracked(actor)) return true;
  const ctx = combatCtx(actor);
  if (!ctx) return true;
  const type = kind === "attack" ? "action" : kind;
  if (type !== "reaction" && !ctx.isTurn && setting("economyOwnTurnOnly")) return true;
  const s = effectiveState(actor, ctx);
  return canAfford({ type, weaponAttack: kind === "attack" }, s, limits(actor, s));
}

/**
 * Оплатить действие, которое идёт НЕ через предмет (библиотека действий, макрос).
 * kind "attack" — особая рукопашная атака (Захват, Толчок): заменяет одну из
 * атак действия «Атака», как атака оружием.
 * → { ok, spent: kind | null, blocked }
 */
export async function payCost(actor, kind, { label = "" } = {}) {
  if (!actor || kind === "free" || !isTracked(actor)) return { ok: true, spent: null };
  const ctx = combatCtx(actor);
  if (!ctx) return { ok: true, spent: null };
  const type = kind === "attack" ? "action" : kind;
  if (type !== "reaction" && !ctx.isTurn && setting("economyOwnTurnOnly")) return { ok: true, spent: null };
  const plan = { type, weaponAttack: kind === "attack" };
  const s0 = effectiveState(actor, ctx);
  if (!canAfford(plan, s0, limits(actor, s0))) {
    const mode = setting("economyMode");
    if (mode !== "off") {
      ui.notifications.warn(L.noActions(L[type]));
      if (mode === "block" && !game.user.isGM) {
        LOG(`${actor.name}: ${label} — нет ресурса «${L[type]}», заблокировано`);
        return { ok: false, spent: null, blocked: true };
      }
    }
  }
  await mutate(actor, (s, lim) => applyCost(s, lim, plan), { quiet: true });
  LOG(`${actor.name}: ${label || "действие"} → ${kind}`);
  return { ok: true, spent: kind };
}

function onPostUse(activity, usageConfig, source = "dnd5e") {
  try {
    if (usageConfig?.bg3hud?.skip) return;
    if (!firstSighting(activity, source)) { DBG("дубль использования пропущен", activity?.name); return; }
    const plan = planUse(activity);
    if (!plan) return;
    if (!plan.type && !plan.dash && !plan.actionSurge && !plan.trackers.length) return;
    mutate(plan.actor, (s, lim) => {
      const take = (k) => { s.spent[k] = Math.min(maxOf(k, lim), (Number(s.spent[k]) || 0) + 1); };
      applyCost(s, lim, plan);
      if (plan.dash) s.dashes = (s.dashes || 0) + 1;
      if (plan.actionSurge) s.granted.action = (Number(s.granted.action) || 0) + 1;
      for (const id of plan.trackers) take(id);
      LOG(`${plan.actor.name}: ${plan.item.name} → ${plan.type ?? "—"}${plan.weaponAttack ? " (атака оружием)" : ""}`
        + `${plan.dash ? " +рывок" : ""}${plan.actionSurge ? " +действие" : ""}${plan.multiattack ? " мультиатака" : ""}`);
    }, { quiet: true });
  } catch (e) { ERR("postUseActivity", e); }
}

// ── синхронизация с MIDI-QOL ────────────────────────────────────────────

function midiKeyOf(effect) {
  for (const key of ["reaction", "bonus"]) {
    if (CFG.MIDI_EFFECT_IDS[key].includes(effect.id)) return key;
    if (CFG.MIDI_STATUSES[key].some(st => effect.statuses?.has?.(st))) return key;
  }
  return null;
}

function onCreateEffect(effect, options, userId) {
  if (userId !== game.user.id || !setting("midiSync")) return;
  const actor = effect.parent;
  if (!(actor instanceof Actor)) return;
  const key = midiKeyOf(effect);
  if (!key || !combatCtx(actor) || !isTracked(actor)) return;
  mutate(actor, (s) => {
    if ((Number(s.spent[key]) || 0) >= 1) return false;   // уже отмечено нашим списанием
    s.spent[key] = 1;
  }, { quiet: true });
}

async function removeMidiEffect(actor, key) {
  const ids = actor.effects.filter(e => midiKeyOf(e) === key).map(e => e.id);
  if (ids.length) {
    try { await actor.deleteEmbeddedDocuments("ActiveEffect", ids); }
    catch (e) { WARN("не удалось снять эффект MIDI", e); }
  }
}

// ── передвижение ────────────────────────────────────────────────────────

const pendingMoves = new Map();

function measureMove(doc, from, to) {
  const g = canvas.grid;
  const ox = (doc.width * (g.sizeX ?? g.size)) / 2;
  const oy = (doc.height * (g.sizeY ?? g.size)) / 2;
  const r = g.measurePath([{ x: from.x + ox, y: from.y + oy }, { x: to.x + ox, y: to.y + oy }]);
  return Number(r?.distance) || 0;
}

export function ignoreMove(options) {
  if (options?.bg3hud?.ignoreMovement || options?.forced === true) return true;
  if (CFG.MOVE_IGNORE_NO_ANIMATION && options?.animate === false) return true;   // телепорт макросом
  return CFG.MOVE_IGNORE_OPTIONS.some(k => options?.[k]);
}

function onPreUpdateToken(doc, changes, options, userId) {
  try {
    if (!("x" in changes) && !("y" in changes)) return;
    if (!setting("trackMovement") || ignoreMove(options)) return;
    if (doc.parent !== canvas.scene) return;
    const actor = doc.actor;
    if (!actor || !isTracked(actor) || getConfig(actor).trackMovement === false) return;
    const ctx = combatCtx(actor);
    if (!ctx?.isTurn) return;
    const dist = measureMove(doc, { x: doc.x, y: doc.y }, { x: changes.x ?? doc.x, y: changes.y ?? doc.y });
    if (dist <= 0) return;
    const limit = setting("movementLimit") ?? "block";
    if (limit !== "off") {
      const snap = snapshot(actor);
      const left = snap.movement.left;
      if (dist > left + 0.01) {
        const block = limit === "block" && !game.user.isGM;
        ui.notifications.warn(L.noMovement(left, snap.movement.units));
        LOG(`${actor.name}: шаг ${dist} ${snap.movement.units}, осталось ${left}${block ? " — движение отменено" : ""}`);
        if (block) return false;
      }
    }
    pendingMoves.set(doc.uuid, dist);
  } catch (e) { ERR("preUpdateToken", e); }
}

function onUpdateToken(doc, changes, options, userId) {
  if (userId !== game.user.id) return;
  if (!("x" in changes || "y" in changes) || ignoreMove(options)) { pendingMoves.delete(doc.uuid); return; }
  const dist = pendingMoves.get(doc.uuid);
  if (dist == null) return;
  pendingMoves.delete(doc.uuid);
  if (doc.actor) addMovement(doc.actor, dist);
}

// ── регистрация ─────────────────────────────────────────────────────────

export function registerEconomyHooks() {
  Hooks.on("dnd5e.preUseActivity", onPreUse);
  Hooks.on("dnd5e.postUseActivity", (activity, usageConfig) => onPostUse(activity, usageConfig, "dnd5e"));
  Hooks.on("midi-qol.preambleComplete", onMidiPreamble);
  Hooks.on("createActiveEffect", onCreateEffect);
  Hooks.on("preUpdateToken", onPreUpdateToken);
  Hooks.on("updateToken", onUpdateToken);
}

/** Для HUD: доступна ли активность прямо сейчас по счётчику. */
export function activationAvailable(snap, type, { weaponAttack = false } = {}) {
  if (!snap?.inCombat || !BUILTIN.includes(type)) return true;
  if (type !== "reaction" && !snap.isTurn) return true;
  if (type === "action" && weaponAttack && (snap.attacks.multiattack || snap.attacks.pool > 0)) return true;
  return snap[type].left > 0;
}
