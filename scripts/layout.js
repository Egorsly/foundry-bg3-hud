// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — раскладка хотбара (флаг актора layout) и автозаполнение
//
//  flags.bg3-hud.layout = {
//    init: true,
//    cells:   { "r0c3": Entry, ... },
//    weapons: { "w0": Entry, "w1": Entry }
//  }
//  Entry: { type: "Item", id } | { type: "Activity", id, activityId } | { type: "Macro", uuid }
//         | { type: "Action", id }  — действие из библиотеки (Захват, Рывок…)
//         | { type: "Tile", tile: {...} } — своя плитка: макрос + цена (scripts/tiles.js)
//  Предметы храним по id внутри актора — переживает дублирование актора и
//  отвязку токена (uuid синтетического актора другой, id тот же).
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, CFG, L, LOG, WARN, setting } from "./config.js";
import { ACTIONS } from "./actions.js";

export const cellKey = (r, c) => `r${r}c${c}`;
export const weaponKey = (i) => `w${i}`;

// ── размер хотбара — свой у каждого персонажа ───────────────────────────
// flags.bg3-hud.grid = { rows, cols }. Отдельно от layout, чтобы «Заполнить
// заново» / «Очистить» не сбрасывали размер. Нет флага — берём значения
// по умолчанию из настроек модуля.

export function getGridSize(actor) {
  const g = actor?.getFlag(MODULE_ID, "grid") ?? {};
  const clamp = (v, lo, hi, def) => Math.max(lo, Math.min(hi, Number(v) || def));
  return {
    rows: clamp(g.rows, 1, CFG.MAX_ROWS, setting("rows") ?? CFG.DEFAULT_ROWS),
    cols: clamp(g.cols, CFG.MIN_COLS, CFG.MAX_COLS, setting("cols") ?? CFG.DEFAULT_COLS)
  };
}

export async function setGridSize(actor, { rows, cols } = {}) {
  if (!actor?.isOwner) return ui.notifications.warn(L.noPermission);
  const cur = getGridSize(actor);
  const next = {
    rows: Math.max(1, Math.min(CFG.MAX_ROWS, rows ?? cur.rows)),
    cols: Math.max(CFG.MIN_COLS, Math.min(CFG.MAX_COLS, cols ?? cur.cols))
  };
  if (next.rows === cur.rows && next.cols === cur.cols && actor.getFlag(MODULE_ID, "grid")) return;
  await actor.setFlag(MODULE_ID, "grid", next);
  LOG(`${actor.name}: хотбар ${next.rows}×${next.cols}`);
}

export function getLayout(actor) {
  const l = actor?.getFlag(MODULE_ID, "layout") ?? {};
  return { init: !!l.init, cells: { ...(l.cells ?? {}) }, weapons: { ...(l.weapons ?? {}) } };
}

/**
 * list: [{ section: "cells"|"weapons", key, entry: Entry|null }]
 * Одна запись в документ; entry = null удаляет слот.
 */
export async function saveSlots(actor, list) {
  if (!actor?.isOwner) return ui.notifications.warn(L.noPermission);
  const upd = { [`flags.${MODULE_ID}.layout.init`]: true };
  for (const { section, key, entry } of list) {
    if (entry) upd[`flags.${MODULE_ID}.layout.${section}.${key}`] = entry;
    else upd[`flags.${MODULE_ID}.layout.${section}.-=${key}`] = null;
  }
  await actor.update(upd);
}

export async function clearLayout(actor) {
  if (!actor?.isOwner) return;
  await actor.update({ [`flags.${MODULE_ID}.-=layout`]: null });
  await actor.setFlag(MODULE_ID, "layout", { init: true, cells: {}, weapons: {} });
}

// ── разрешение ячейки ───────────────────────────────────────────────────

export function resolveEntry(actor, entry) {
  if (!entry) return null;
  try {
    if (entry.type === "Action") {
      const def = ACTIONS[entry.id];
      return def ? { kind: "action", def, uuid: null, name: def.name, img: def.img } : null;
    }
    if (entry.type === "Tile") {
      const tile = entry.tile ?? {};
      let macro = null;
      try { macro = tile.macro ? foundry.utils.fromUuidSync(tile.macro) : null; } catch { macro = null; }
      return { kind: "tile", tile, macro, uuid: tile.macro ?? null, name: tile.name || macro?.name || "Плитка",
        img: tile.img || macro?.img || "icons/svg/dice-target.svg" };
    }
    if (entry.type === "Macro") {
      const macro = foundry.utils.fromUuidSync(entry.uuid);
      if (!macro) return null;
      return { kind: "macro", macro, uuid: entry.uuid, name: macro.name, img: macro.img ?? "icons/svg/dice-target.svg" };
    }
    const item = actor?.items.get(entry.id);
    if (!item) return null;
    let activity = null;
    if (entry.type === "Activity") {
      activity = item.system.activities?.get(entry.activityId);
      if (!activity) return null;
    }
    return {
      kind: activity ? "activity" : "item",
      item, activity,
      uuid: item.uuid,
      name: activity ? `${item.name}: ${activity.name}` : item.name,
      img: activity?.img || item.img || "icons/svg/item-bag.svg"
    };
  } catch (e) {
    WARN("не удалось разрешить ячейку", entry, e);
    return null;
  }
}

/** Данные drop → Entry. Возвращает null (с предупреждением), если нельзя. */
export async function entryFromDrop(actor, data) {
  if (!data?.type) return null;
  if (data.type === "BG3Action") return ACTIONS[data.id] ? { type: "Action", id: data.id } : null;
  if (data.type === "Macro") {
    const macro = data.uuid ? await foundry.utils.fromUuid(data.uuid) : null;
    return macro ? { type: "Macro", uuid: macro.uuid } : null;
  }
  if (data.type === "Item" || data.type === "Activity") {
    let uuid = data.uuid;
    let activityId = null;
    if (data.type === "Activity") {
      const i = uuid?.indexOf(".Activity.");
      if (i > 0) { activityId = uuid.slice(i + 10); uuid = uuid.slice(0, i); }
    }
    const item = uuid ? await foundry.utils.fromUuid(uuid) : null;
    if (!item || item.actor?.uuid !== actor.uuid || !actor.items.has(item.id)) {
      ui.notifications.warn(L.onlyOwnItems);
      return null;
    }
    return activityId ? { type: "Activity", id: item.id, activityId } : { type: "Item", id: item.id };
  }
  return null;
}

// ── автозаполнение ──────────────────────────────────────────────────────

const hasActivities = (i) => (i.system?.activities?.size ?? 0) > 0;

export function spellUsable(actor, i) {
  if (actor.type !== "character") return true;
  if ((i.system.level ?? 0) === 0) return true;
  const s = i.system;
  const mode = s.method ?? s.preparation?.mode ?? "prepared";
  return ["always", "atwill", "innate", "pact"].includes(mode)
    || Boolean(s.prepared ?? s.preparation?.prepared);
}

function firstAttack(i) {
  return i.system?.activities?.find?.(a => a.type === "attack") ?? null;
}

const ACT_ORDER = { action: 0, bonus: 1, reaction: 2 };
function actOrder(i) {
  const t = i.system?.activities?.contents?.[0]?.activation?.type;
  return ACT_ORDER[t] ?? 3;
}

function candidates(actor) {
  const items = actor.items.contents.filter(hasActivities);
  const byName = (a, b) => a.name.localeCompare(b.name, "ru");
  const weapons = items.filter(i => i.type === "weapon")
    .sort((a, b) => (b.system.equipped ? 1 : 0) - (a.system.equipped ? 1 : 0) || byName(a, b));
  const feats = items.filter(i => i.type === "feat").sort((a, b) => actOrder(a) - actOrder(b) || byName(a, b));
  const spells = items.filter(i => i.type === "spell" && spellUsable(actor, i))
    .sort((a, b) => (a.system.level - b.system.level) || byName(a, b));
  const consumables = items.filter(i => i.type === "consumable").sort(byName);
  const other = items.filter(i => !["weapon", "feat", "spell", "consumable"].includes(i.type)).sort(byName);
  return { weapons, feats, spells, consumables, other };
}

/**
 * reset=true — заполнить заново; иначе дописать недостающие в пустые ячейки.
 */
export async function autoPopulate(actor, { reset = false } = {}) {
  if (!actor?.isOwner) return;
  const { rows, cols } = getGridSize(actor);
  const layout = reset ? { cells: {}, weapons: {} } : getLayout(actor);
  const used = new Set([...Object.values(layout.cells), ...Object.values(layout.weapons)]
    .filter(e => e?.type === "Item").map(e => e.id));
  const c = candidates(actor);

  // оружие: сначала экипированное ближнее, потом дальнее
  const weapons = { ...layout.weapons };
  const equipped = c.weapons.filter(w => w.system.equipped);
  const melee = equipped.find(w => firstAttack(w)?.attack?.type?.value === "melee");
  const ranged = equipped.find(w => firstAttack(w)?.attack?.type?.value === "ranged" && w !== melee);
  const pick = [melee, ranged, ...equipped].filter(Boolean);
  for (let i = 0; i < CFG.WEAPON_SLOTS; i++) {
    if (weapons[weaponKey(i)]) continue;
    const w = pick.find(x => !used.has(x.id));
    if (w) { weapons[weaponKey(i)] = { type: "Item", id: w.id }; used.add(w.id); }
  }

  // сетка
  const cells = { ...layout.cells };
  const queue = [...c.weapons, ...c.feats, ...c.spells, ...c.consumables, ...c.other].filter(i => !used.has(i.id));
  let overflow = 0;
  for (const item of queue) {
    let placed = false;
    for (let r = 0; r < rows && !placed; r++) for (let col = 0; col < cols && !placed; col++) {
      const k = cellKey(r, col);
      if (!cells[k]) { cells[k] = { type: "Item", id: item.id }; placed = true; }
    }
    if (!placed) overflow++;
  }
  if (overflow) ui.notifications.info(L.noSpace);

  await actor.update({ [`flags.${MODULE_ID}.-=layout`]: null }, { render: false });
  await actor.setFlag(MODULE_ID, "layout", { init: true, cells, weapons });
  LOG(`автозаполнение ${actor.name}: ${Object.keys(cells).length} ячеек, оружие ${Object.keys(weapons).length}`);
}

/** Разложить действия библиотеки, которых ещё нет на панели, по пустым ячейкам (с конца панели). */
export async function addBaseActions(actor, ids = Object.keys(ACTIONS)) {
  if (!actor?.isOwner) return 0;
  const { rows, cols } = getGridSize(actor);
  const layout = getLayout(actor);
  const have = new Set(Object.values(layout.cells).filter(e => e?.type === "Action").map(e => e.id));
  const todo = ids.filter(id => ACTIONS[id] && !have.has(id));
  if (!todo.length) { ui.notifications.info("BG3 HUD: все базовые действия уже на панели"); return 0; }
  const free = [];
  for (let r = rows - 1; r >= 0; r--) for (let c = 0; c < cols; c++) if (!layout.cells[cellKey(r, c)]) free.push(cellKey(r, c));
  const list = [];
  for (const id of todo) {
    const k = free.shift();
    if (!k) break;
    list.push({ section: "cells", key: k, entry: { type: "Action", id } });
  }
  if (list.length < todo.length) ui.notifications.info(`BG3 HUD: не хватило ячеек для ${todo.length - list.length} действий — добавьте ряд`);
  if (list.length) await saveSlots(actor, list);
  return list.length;
}
