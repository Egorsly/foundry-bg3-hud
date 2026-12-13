// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — заклинания на хотбаре следуют за подготовкой
//
//  Настройка персонажа «Заклинания на хотбаре» (окно BG3 HUD персонажа):
//    fixed    — фиксированный список (по умолчанию): модуль хотбар не трогает;
//    prepared — подготовка: сняли подготовку — плитка заклинания уходит с
//               хотбара, подготовили — появляется.
//
//  Куда ставится новое заклинание (всегда только в ПУСТУЮ ячейку):
//    1. в ячейку, которую только что освободило заклинание ТОГО ЖЕ круга
//       (сменили одно заклинание 1 круга на другое — плитка просто меняется);
//    2. иначе — рядом с другими заклинаниями того же круга (ближайшая пустая);
//    3. нет таких — рядом с заклинаниями ближайшего круга (после младших);
//    4. нет заклинаний вообще — в первую пустую.
//  Раскладку остальных ячеек модуль не двигает.
//
//  Работает на клиенте того, кто изменил подготовку (он владелец персонажа).
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, LOG, WARN, ERR } from "./config.js";
import * as E from "./economy.js";
import { getLayout, getGridSize, saveSlots, resolveEntry, cellKey, spellUsable } from "./layout.js";

export const SPELL_MODES = {
  fixed: "Фиксированный список — хотбар не меняется сам",
  prepared: "Подготовка — на хотбаре только подготовленные заклинания"
};

export function spellMode(actor) {
  const m = E.getConfig(actor).spellMode;
  return SPELL_MODES[m] ? m : "fixed";
}

const FREED_TTL_MS = 30 * 60 * 1000;      // сколько помнить освободившуюся ячейку
const freed = new Map();                   // actor.uuid → [{ level, key, at }]
const queues = new Map();                  // actor.uuid → Promise (изменения по очереди)

function enqueue(actor, fn) {
  const k = actor.uuid;
  const next = (queues.get(k) ?? Promise.resolve()).then(fn).catch(e => ERR("заклинания на хотбаре", e));
  queues.set(k, next);
  next.finally(() => { if (queues.get(k) === next) queues.delete(k); });
  return next;
}

const levelOf = (item) => Number(item?.system?.level) || 0;

/** Сетка: что где лежит. → { rows, cols, cells: Map(key → { r, c, idx, entry, res }) } */
function gridState(actor) {
  const { rows, cols } = getGridSize(actor);
  const layout = getLayout(actor);
  const cells = new Map();
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const key = cellKey(r, c);
    const entry = layout.cells[key] ?? null;
    cells.set(key, { key, r, c, idx: r * cols + c, entry, res: entry ? resolveEntry(actor, entry) : null });
  }
  return { rows, cols, cells, layout };
}

const isEmpty = (cell) => !cell.res;                           // пусто или ссылка на удалённый предмет
const spellIn = (cell) => (cell.res?.item?.type === "spell" ? cell.res.item : null);
const dist = (a, b) => Math.abs(a.r - b.r) + Math.abs(a.c - b.c);

/** Ячейка для заклинания круга level. → cell | null (нет пустых) */
function pickCell(actor, level, st) {
  const empties = [...st.cells.values()].filter(isEmpty);
  if (!empties.length) return null;

  // 1) только что освободившаяся ячейка того же круга
  const list = freed.get(actor.uuid) ?? [];
  const now = Date.now();
  for (let i = list.length - 1; i >= 0; i--) {
    const f = list[i];
    if (now - f.at > FREED_TTL_MS) { list.splice(i, 1); continue; }
    if (f.level !== level) continue;
    const cell = st.cells.get(f.key);
    list.splice(i, 1);
    if (cell && isEmpty(cell)) return cell;
  }

  const spells = [...st.cells.values()].map(c => ({ cell: c, item: spellIn(c) })).filter(x => x.item);
  const nearest = (anchors, preferAfter) => {
    const lastIdx = Math.max(...anchors.map(a => a.idx));
    const score = (e) => {
      const d = Math.min(...anchors.map(a => dist(a, e)));
      const after = e.idx > lastIdx ? 0 : 1;                   // при равном расстоянии — после своих
      return [d, preferAfter ? after : 1 - after, e.idx];
    };
    return empties.slice().sort((x, y) => {
      const a = score(x), b = score(y);
      return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    })[0];
  };

  // 2) рядом с заклинаниями того же круга
  const same = spells.filter(x => levelOf(x.item) === level).map(x => x.cell);
  if (same.length) return nearest(same, true);

  // 3) рядом с ближайшим кругом: после младших, иначе перед старшими
  const lower = spells.filter(x => levelOf(x.item) < level);
  if (lower.length) {
    const top = Math.max(...lower.map(x => levelOf(x.item)));
    return nearest(lower.filter(x => levelOf(x.item) === top).map(x => x.cell), true);
  }
  const higher = spells.filter(x => levelOf(x.item) > level);
  if (higher.length) {
    const low = Math.min(...higher.map(x => levelOf(x.item)));
    return nearest(higher.filter(x => levelOf(x.item) === low).map(x => x.cell), false);
  }
  // 4) заклинаний на панели нет
  return empties.sort((a, b) => a.idx - b.idx)[0];
}

function entriesOf(layout, itemId) {
  const out = [];
  for (const section of ["cells", "weapons"]) {
    for (const [key, e] of Object.entries(layout[section] ?? {})) {
      if (e && (e.type === "Item" || e.type === "Activity") && e.id === itemId) out.push({ section, key });
    }
  }
  return out;
}

function remember(actor, level, key) {
  const list = freed.get(actor.uuid) ?? [];
  list.push({ level, key, at: Date.now() });
  if (list.length > 40) list.splice(0, list.length - 40);
  freed.set(actor.uuid, list);
}

/** Убрать заклинание с хотбара (ячейки запоминаются для заклинания того же круга). */
async function removeSpell(actor, item, { level = levelOf(item), id = item.id, name = item.name } = {}) {
  const layout = getLayout(actor);
  const found = entriesOf(layout, id);
  if (!found.length) return false;
  for (const f of found) if (f.section === "cells") remember(actor, level, f.key);
  await saveSlots(actor, found.map(f => ({ ...f, entry: null })));
  LOG(`${actor.name}: «${name}» снято с подготовки — убрано с хотбара (${found.map(f => f.key).join(", ")})`);
  return true;
}

/** Поставить заклинание на хотбар, если его там ещё нет. */
async function placeSpell(actor, item) {
  const st = gridState(actor);
  if (entriesOf(st.layout, item.id).length) return false;
  const cell = pickCell(actor, levelOf(item), st);
  if (!cell) {
    ui.notifications.warn(`BG3 HUD: для «${item.name}» нет пустой ячейки на хотбаре — добавьте ряд (кнопка + справа).`);
    return false;
  }
  await saveSlots(actor, [{ section: "cells", key: cell.key, entry: { type: "Item", id: item.id } }]);
  LOG(`${actor.name}: «${item.name}» подготовлено — ячейка ${cell.key}`);
  return true;
}

const tracked = (actor) => actor && actor.isOwner && spellMode(actor) === "prepared";
const hasActivities = (i) => (i.system?.activities?.size ?? 0) > 0;

/** Привести хотбар к текущей подготовке (при включении режима и из API). */
export function syncSpells(actor) {
  if (!actor?.isOwner) return Promise.resolve(0);
  return enqueue(actor, async () => {
    let n = 0;
    const layout = getLayout(actor);
    for (const item of actor.items) {
      if (item.type !== "spell") continue;
      if (!spellUsable(actor, item) && entriesOf(layout, item.id).length) { if (await removeSpell(actor, item)) n++; }
    }
    const add = actor.items.filter(i => i.type === "spell" && hasActivities(i) && spellUsable(actor, i))
      .sort((a, b) => levelOf(a) - levelOf(b) || a.name.localeCompare(b.name, "ru"));
    for (const item of add) if (await placeSpell(actor, item)) n++;
    LOG(`${actor.name}: хотбар приведён к подготовке (${n} изменений)`);
    return n;
  });
}

function onSpellChanged(item) {
  const actor = item.parent;
  if (!(actor instanceof Actor) || item.type !== "spell" || !tracked(actor)) return;
  enqueue(actor, async () => {
    if (!actor.items.has(item.id)) return;
    if (spellUsable(actor, item)) { if (hasActivities(item)) await placeSpell(actor, item); }
    else await removeSpell(actor, item);
  });
}

export function registerSpellSync() {
  Hooks.on("updateItem", (item, changes, options, userId) => {
    if (userId !== game.user.id || item.type !== "spell") return;
    const s = changes?.system;
    // Следим и за изменениями старой структуры при переносе предметов.
    if (!s || !("preparation" in s || "prepared" in s || "method" in s)) return;
    try { onSpellChanged(item); } catch (e) { ERR("updateItem (заклинание)", e); }
  });
  Hooks.on("createItem", (item, options, userId) => {
    if (userId !== game.user.id) return;
    try { onSpellChanged(item); } catch (e) { ERR("createItem (заклинание)", e); }
  });
  Hooks.on("deleteItem", (item, options, userId) => {
    if (userId !== game.user.id || item.type !== "spell") return;
    const actor = item.parent;
    if (!(actor instanceof Actor) || !tracked(actor)) return;
    enqueue(actor, () => removeSpell(actor, item, { id: item.id, level: levelOf(item), name: item.name }))
      .catch(e => WARN("deleteItem (заклинание)", e));
  });
}

export const SPELLSYNC_MODULE = MODULE_ID;
