// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — библиотека базовых действий D&D 5e (2014)
//
//  Захват · Отпустить · Толчок · Рывок · Отход · Уклонение · Высвобождение ·
//  Засада · Поиск · Стабилизация
//
//  Каждое действие само: выбирает цель, проверяет досягаемость и размер,
//  тратит ресурс в счётчике HUD и выкладывает в чат карточку в стиле
//  dnd5e/MIDI (scripts/cards.js): по кнопке броска на каждую сторону,
//  владелец жмёт свою и выбирает обычный бросок / преимущество / помеху.
//  Развязка (состояния, толчок, снятие захвата) — когда бросили все. Сторожа внизу
//  файла доводят механику до конца: разрыв захвата, истечение Отхода и
//  Уклонения, потеря Уклонения, стабилизация и её снятие.
//
//  Запуск: ячейка хотбара, окно «Библиотека действий» или из макроса:
//    game.modules.get("bg3-hud").api.actions.run("grapple", { actor, token })
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, CFG, LOG, WARN, ERR, esc, setting } from "./config.js";
import * as E from "./economy.js";
import * as N from "./net.js";
import { jumpMove } from "./jumpfx.js";
import { createCard, infoCard, registerResolver, rollOpt, sideActor, sideToken, gmIds, abilityLabel, optLabel, optMod, signed } from "./cards.js";

// ── настройки действий ──────────────────────────────────────────────────
export const ACFG = {
  REACH_FT: 5,                       // досягаемость по умолчанию (PHB)
  PUSH_FT: 5,                        // Толчок отталкивает на 5 фт
  STABILIZE_DC: 10,                  // Мудрость (Медицина) Сл 10
  STABLE_HEAL: "1d4",                // стабилизированный восстанавливает 1 хит через 1к4 часа
  JUMP_DC: 10,                       // Атлетика (препятствие) и Акробатика (приземление)
  JUMP_RUNUP_FT: 10,                 // разбег перед прыжком в длину
  CONTEST_TIMEOUT_MS: 90000,         // сколько ждать встречную проверку владельца цели
  SIZES: ["tiny", "sm", "med", "lg", "huge", "grg"],
  DEAD_STATUSES: ["dead"],
  // «Хитрое действие» разбойника: Рывок / Отход / Засада бонусным действием
  CUNNING: [/хитр\w*\s+действ/i, /cunning\s+action/i],
  ICON: (id) => `modules/${MODULE_ID}/icons/actions/${id}.svg`,
  // DAE/MIDI-ключи Уклонения
  DODGE_CHANGES: [
    { key: "flags.midi-qol.grants.disadvantage.attack.all", type: "custom", value: "1" },   // атаки по вам — с помехой
    { key: "flags.midi-qol.advantage.ability.save.dex",     type: "custom", value: "1" }    // спасброски Ловкости — с преимуществом
  ]
};

const FLAG = MODULE_ID;
const COST_LABEL = { action: "Действие", bonus: "Бонусное действие", attack: "Атака (заменяет одну атаку действия «Атака»)", free: "Без действия" };

// ════════════════════════════════════════════════════════════════════════
//  Общие помощники
// ════════════════════════════════════════════════════════════════════════

const notify = {
  warn: (m) => ui.notifications.warn(`BG3 HUD: ${m}`),
  info: (m) => ui.notifications.info(`BG3 HUD: ${m}`)
};

function statusDef(id) {
  return (CONFIG.statusEffects ?? []).find(s => (s.id ?? s._id) === id) ?? null;
}
function statusName(id, fallback) {
  const d = statusDef(id);
  return d?.name ? game.i18n.localize(d.name) : fallback;
}
function statusImg(id, fallback) { return statusDef(id)?.img ?? statusDef(id)?.icon ?? fallback; }

const hasStatus = (actor, list) => list.some(id => actor?.statuses?.has?.(id));
const isIncapacitated = (actor) => hasStatus(actor, CFG.STATUS_NO_ACTIONS);
const isDead = (actor) => hasStatus(actor, ACFG.DEAD_STATUSES) || (Number(actor?.system?.attributes?.death?.failure) >= 3);
const hp = (actor) => Number(actor?.system?.attributes?.hp?.value) || 0;
const sizeIdx = (actor) => Math.max(0, ACFG.SIZES.indexOf(actor?.system?.traits?.size ?? "med"));
const sizeLabel = (actor) => {
  const k = actor?.system?.traits?.size ?? "med";
  const v = CONFIG.DND5E?.actorSizes?.[k];
  return game.i18n.localize(v?.label ?? v ?? k);
};


function tokenOf(actor, token) {
  if (token?.document) return token;
  if (token?.object) return token.object;
  return actor?.getActiveTokens?.(true, false)?.[0] ?? canvas.tokens.controlled.find(t => t.actor === actor) ?? null;
}

// ── геометрия ───────────────────────────────────────────────────────────

function cellCenters(t) {
  const d = t.document, g = canvas.grid;
  const sx = g.sizeX ?? g.size, sy = g.sizeY ?? g.size;
  const w = Math.max(1, Math.round(d.width)), h = Math.max(1, Math.round(d.height));
  const pts = [];
  for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) {
    pts.push({ x: d.x + (i + 0.5) * sx * (d.width / w), y: d.y + (j + 0.5) * sy * (d.height / h) });
  }
  return pts;
}

/** Расстояние между токенами в единицах сцены (ближайшие клетки). Соседние клетки = 5 фт. */
export function distFt(a, b) {
  const g = canvas.grid;
  if (g.type === CONST.GRID_TYPES.GRIDLESS) {
    const ca = a.center, cb = b.center;
    const perPx = (canvas.scene.grid.distance || 5) / (g.size || 100);
    const ra = (a.document.width * g.size) / 2, rb = (b.document.width * g.size) / 2;
    return Math.max(0, (Math.hypot(ca.x - cb.x, ca.y - cb.y) - ra - rb) * perPx) + (canvas.scene.grid.distance || 5);
  }
  let best = Infinity;
  for (const p of cellCenters(a)) for (const q of cellCenters(b)) {
    const d = Number(g.measurePath([p, q])?.distance);
    if (d < best) best = d;
  }
  return Math.round(best * 10) / 10;
}

/** Досягаемость существа: 5 фт или больше, если есть природное оружие с досягаемостью (щупальца, хвост). */
export function reachFt(actor) {
  let reach = ACFG.REACH_FT;
  for (const i of actor?.items ?? []) {
    if (i.type !== "weapon") continue;
    const natural = i.system?.type?.value === "natural" || i.system?.weaponType === "natural";
    const r = Number(i.system?.range?.reach);
    if (natural && r > reach) reach = r;
  }
  return reach;
}

/** Сколько рук занято экипированным (двуручное = 2, щит = 1). Природное оружие не считается. */
function handsBusy(actor) {
  let n = 0;
  for (const i of actor?.items ?? []) {
    if (!i.system?.equipped) continue;
    if (i.type === "weapon") {
      const natural = i.system?.type?.value === "natural" || i.system?.weaponType === "natural";
      if (natural) continue;
      const props = i.system?.properties;
      const two = props?.has?.("two") ?? !!props?.two;
      n += two ? 2 : 1;
    } else if (i.type === "equipment" && (i.system?.type?.value === "shield" || i.system?.armor?.type === "shield")) {
      n += 1;
    }
  }
  return n;
}

// ── диалоги ─────────────────────────────────────────────────────────────

const DialogV2 = () => foundry.applications.api.DialogV2;

async function choose(title, text, options) {
  // options: [{ action, label, icon? }]
  const res = await DialogV2().wait({
    window: { title },
    content: text ? `<p>${text}</p>` : "",
    buttons: options.map((o, i) => ({ action: o.action, label: o.label, icon: o.icon, default: i === 0 })),
    rejectClose: false
  });
  return res ?? null;
}

async function confirm(title, text) {
  return DialogV2().confirm({ window: { title }, content: `<p>${text}</p>`, rejectClose: false, modal: true }) ?? false;
}

/** Выбор цели: одна цель в «таргете» — она; иначе список подходящих в досягаемости. */
async function pickTarget(token, { title, reach, filter = () => true, hint = "" }) {
  const targeted = [...game.user.targets].filter(t => t !== token && t.actor);
  if (targeted.length === 1) return targeted[0];
  const cands = canvas.tokens.placeables
    .filter(t => t !== token && t.actor && t.visible && filter(t))
    .map(t => ({ t, d: distFt(token, t) }))
    .filter(x => x.d <= reach + 0.01)
    .sort((a, b) => a.d - b.d);
  if (!cands.length) {
    notify.warn(`нет подходящих целей в пределах ${reach} фт${hint ? ` (${hint})` : ""}. Выделите цель клавишей T.`);
    return null;
  }
  if (cands.length === 1) return cands[0].t;
  const pick = await choose(title, "Выберите цель:", cands.map(({ t, d }) => ({
    action: t.id, label: `${esc(t.name)} · ${d} фт`
  })));
  return pick ? canvas.tokens.get(pick) : null;
}

// ── броски ─────────────────────────────────────────────────────────────

/**
 * Проверка без карточки (для макросов, API): сразу, без окна.
 * → { total, label, natural } | null (отменено)
 */
export async function rollCheck(actor, opt, { event } = {}) {
  let roll;
  try { roll = await rollOpt(actor, opt, { event, configure: false }); }
  catch (e) { ERR("бросок проверки упал", opt, e); return null; }
  if (!roll) return null;
  return { total: Number(roll.total), label: optLabel(opt), natural: roll.d20?.total ?? roll.dice?.[0]?.total ?? null };
}

// ── карточки ───────────────────────────────────────────────────────────

const VIDEO = /\.(webm|mp4|m4v|ogv)$/i;

/** Сторона проверки для карточки. */
function side(role, token, actor, opts) {
  const doc = token?.document ?? token ?? null;
  const tex = doc?.texture?.src;
  return {
    role,
    tokenUuid: doc?.uuid ?? null,
    actorUuid: actor.uuid,
    name: doc?.name ?? actor.name,
    img: tex && !VIDEO.test(tex) ? tex : actor.img,
    opts
  };
}

/** Документы стороны на клиенте хозяина карточки. */
async function docsOf(s) {
  if (!s) return { tokenDoc: null, actor: null, name: "?" };
  const tokenDoc = await sideToken(s);
  const actor = tokenDoc?.actor ?? await sideActor(s);
  return { tokenDoc, actor, name: s.name };
}

const COST_TEXT = { action: "Действие", bonus: "Бонусное действие", attack: "Атака", reaction: "Реакция", free: "Без действия" };

function costPills(def, kind) {
  const pills = [COST_TEXT[kind] ?? COST_TEXT[def.cost] ?? ""];
  if (kind === "bonus" && def.cunning) pills.push("Хитрое действие");
  if (kind === "attack") pills.push("Заменяет одну атаку");
  return pills.filter(Boolean);
}

/** Заготовка карточки действия. */
function baseCard(def, kind, extra = {}) {
  return {
    action: def.id,
    title: def.name,
    subtitle: COST_TEXT[kind] ?? COST_TEXT[def.cost] ?? "",
    img: def.img,
    desc: `<p>${esc(def.desc)}</p>`,
    pills: costPills(def, kind),
    params: {},
    ...extra
  };
}

/** Информационная карточка действия (без бросков). */
function actionInfo(def, kind, { actor, token, intro, lines, tone = "", whisper = null, headline = "", title }) {
  return infoCard({
    actor, token, action: def.id, title: title ?? def.name,
    subtitle: COST_TEXT[kind] ?? COST_TEXT[def.cost] ?? "",
    img: def.img, desc: `<p>${esc(def.desc)}</p>`, pills: costPills(def, kind),
    lines: intro ? [intro, ...lines] : lines, tone, whisper, headline
  });
}

// ── оплата ─────────────────────────────────────────────────────────────

export function hasCunning(actor) {
  return actor?.items?.some(i => ACFG.CUNNING.some(re => re.test(i.name))) ?? false;
}

/** Хитрое действие: Рывок/Отход/Засада бонусом, если он есть (Shift — принудительно действием). */
function costKind(actor, def, event) {
  if (def.cunning && hasCunning(actor) && !event?.shiftKey && E.snapshot(actor)?.inCombat && E.canPay(actor, "bonus")) return "bonus";
  return def.cost;
}

async function pay(actor, def, event) {
  const kind = costKind(actor, def, event);
  const r = await E.payCost(actor, kind, { label: def.name });
  return r.ok ? (r.spent ?? kind) : null;
}

// ── эффекты-метки ──────────────────────────────────────────────────────

function turnKey() {
  const c = game.combat;
  return c?.started ? `${c.id}:${c.round}:${c.turn}` : null;
}

/** Эффект на себя с истечением в начале/конце хода (сторож ниже снимет). */
function selfEffect(id, name, { expire = null, changes = [], description = "", statuses = [] } = {}) {
  return {
    name,
    img: ACFG.ICON(id),
    description,
    system: { changes },
    statuses: [`bg3hud-${id}`, ...statuses],     // статус-метка делает эффект «временным» (виден в HUD и на токене)
    flags: { [FLAG]: { action: id, expire, createdTurn: turnKey() } }
  };
}

async function removeActionEffects(actor, id) {
  const ids = actor.effects.filter(e => e.getFlag(FLAG, "action") === id).map(e => e.id);
  if (ids.length) await N.deleteEffects(actor, ids);
}

// ════════════════════════════════════════════════════════════════════════
//  Захват
// ════════════════════════════════════════════════════════════════════════

function grapplesHeldBy(actor) {
  return actor.effects.filter(e => e.getFlag(FLAG, "grapple")?.role === "grappler")
    .map(e => ({ effect: e, ...e.getFlag(FLAG, "grapple") }));
}
function grapplesOn(actor) {
  return actor.effects.filter(e => e.getFlag(FLAG, "grapple")?.role === "target")
    .map(e => ({ effect: e, ...e.getFlag(FLAG, "grapple") }));
}

/**
 * Все эффекты одного захвата (у держащего и у цели). Ищет по токенам всех
 * сцен, а не по холсту: ГМ может смотреть другую сцену.
 */
function grappleParts(gid) {
  const out = [];
  const seen = new Set();
  const scenes = [canvas.scene, ...game.scenes].filter(Boolean);
  for (const sc of scenes) for (const td of sc.tokens) {
    const a = td.actor;
    if (!a || seen.has(a.uuid)) continue;
    seen.add(a.uuid);
    for (const e of a.effects) if (e.getFlag(FLAG, "grapple")?.id === gid) out.push({ actor: a, tokenDoc: td, token: td.object, effect: e });
  }
  return out;
}

export async function releaseGrapple(gid, { reason = "" } = {}) {
  const parts = grappleParts(gid);
  for (const p of parts) {
    try { await N.deleteEffects(p.actor, [p.effect.id]); }
    catch (e) { WARN("не удалось снять эффект захвата", e); }
  }
  if (reason && parts.length) {
    const g = parts.find(p => p.effect.getFlag(FLAG, "grapple")?.role === "grappler");
    const t = parts.find(p => p.effect.getFlag(FLAG, "grapple")?.role === "target");
    LOG(`захват ${gid} снят: ${reason}`);
    if (g && t) await actionInfo(ACTIONS.release, "free", {
      actor: g.actor, token: g.tokenDoc, title: "Захват окончен",
      lines: [`<b>${esc(t.actor.name)}</b> больше не схвачен(а) <b>${esc(g.actor.name)}</b>.`, `<i>${esc(reason)}</i>`]
    });
  }
  return parts.length;
}

/** tokenDoc / targetDoc — документы токенов (работает и без холста). */
async function applyGrapple(tokenDoc, targetDoc, reach) {
  const gid = foundry.utils.randomID();
  const grappler = tokenDoc.actor, victim = targetDoc.actor;
  await N.createEffects(victim, [{
    name: statusName("grappled", "Схвачен"),
    img: statusImg("grappled", ACFG.ICON("grapple")),
    origin: grappler.uuid,
    statuses: ["grappled"],
    description: `Схвачен(а): ${grappler.name}. Скорость 0. Освободиться — действие «Высвобождение».`,
    flags: { [FLAG]: { grapple: { id: gid, role: "target", by: tokenDoc.uuid, byName: grappler.name, reach } } }
  }]);
  await N.createEffects(grappler, [{
    name: `Держит: ${victim.name}`,
    img: ACFG.ICON("grapple"),
    statuses: ["bg3hud-grappling"],
    description: `Удерживает ${victim.name}. Удалите эффект или используйте «Отпустить», чтобы отпустить.`,
    flags: { [FLAG]: { grapple: { id: gid, role: "grappler", target: targetDoc.uuid, targetName: victim.name, reach } } }
  }]);
  return gid;
}

const CONTEST_OPTS = [{ skill: "ath" }, { skill: "acr" }];

async function doGrapple({ actor, token, event }) {
  const def = ACTIONS.grapple;
  const reach = reachFt(actor);
  const target = await pickTarget(token, {
    title: "Захват — цель", reach,
    filter: t => !isDead(t.actor) && !grapplesHeldBy(actor).some(g => g.target === t.document.uuid)
  });
  if (!target) return;
  const tA = target.actor;
  const dist = distFt(token, target);
  if (dist > reach + 0.01) return notify.warn(`${target.name} вне досягаемости (${dist} фт, досягаемость ${reach} фт).`);
  if (sizeIdx(tA) - sizeIdx(actor) > 1) {
    return notify.warn(`${target.name} (${sizeLabel(tA)}) больше чем на одну категорию больше ${actor.name} (${sizeLabel(actor)}) — схватить нельзя.`);
  }
  if (grapplesHeldBy(actor).some(g => g.target === target.document.uuid)) return notify.info(`${actor.name} уже держит ${target.name}.`);
  if (actor.type === "character" && handsBusy(actor) >= 2) {
    if (!await confirm("Захват", `Для захвата нужна хотя бы одна свободная рука, а у <b>${esc(actor.name)}</b> обе заняты экипированным. Всё равно попытаться?`)) return;
  }

  const kind = await pay(actor, def, event);
  if (!kind) return;
  const auto = isIncapacitated(tA);
  await createCard(baseCard(def, kind, {
    intro: `<b>${esc(token.name)}</b> пытается схватить <b>${esc(target.name)}</b>.`,
    sides: {
      a: side("Захватывает", token, actor, [{ skill: "ath" }]),
      d: side("Цель", target, tA, CONTEST_OPTS)
    },
    auto, autoReason: `${target.name} недееспособен(а) — успех без проверки`,
    params: { reach }
  }), { actor, token });
}

registerResolver("grapple", async (st, { success }) => {
  const a = await docsOf(st.sides.a), d = await docsOf(st.sides.d);
  if (!success) return { lines: [`<b>${esc(d.name)}</b> вырывается.`] };
  if (!a.tokenDoc || !d.tokenDoc) return { lines: ["<i>Участник пропал со сцены — захват не наложен.</i>"], tone: "fail" };
  await applyGrapple(a.tokenDoc, d.tokenDoc, st.params.reach ?? ACFG.REACH_FT);
  return { lines: [
    `<b>${esc(d.name)}</b> схвачен(а): скорость 0.`,
    "Отпустить можно в любой момент (без действия). Захват кончается, если держащий недееспособен или цель вне досягаемости."
  ] };
});

async function doRelease({ actor, token }) {
  const held = grapplesHeldBy(actor);
  if (!held.length) return notify.info(`${actor.name} никого не держит.`);
  let gid = held[0].id;
  if (held.length > 1) {
    const pick = await choose("Отпустить", "Кого отпустить?", [
      ...held.map(g => ({ action: g.id, label: esc(g.targetName ?? "цель") })),
      { action: "__all", label: "Всех" }
    ]);
    if (!pick) return;
    if (pick === "__all") { for (const g of held) await releaseGrapple(g.id, { reason: `${actor.name} отпускает.` }); return; }
    gid = pick;
  }
  await releaseGrapple(gid, { reason: `${actor.name} отпускает.` });
}

// ════════════════════════════════════════════════════════════════════════
//  Толчок
// ════════════════════════════════════════════════════════════════════════

/** Клетка «от себя» для толчка. → {x, y} | null (упёрлись в стену/токен/край). */
function pushDestination(token, target) {
  const g = canvas.grid;
  const sx = g.sizeX ?? g.size, sy = g.sizeY ?? g.size;
  const steps = Math.max(1, Math.round(ACFG.PUSH_FT / (canvas.scene.grid.distance || 5)));
  const a = token.center, b = target.center;
  let vx = b.x - a.x, vy = b.y - a.y;
  if (Math.hypot(vx, vy) < 1) { vx = 1; vy = 0; }
  const ang = Math.atan2(vy, vx);
  // направление к ближайшей из 8 клеток-соседей
  const oct = Math.round(ang / (Math.PI / 4));
  const dx = Math.round(Math.cos(oct * Math.PI / 4)), dy = Math.round(Math.sin(oct * Math.PI / 4));
  const d = target.document;
  const to = { x: d.x + dx * sx * steps, y: d.y + dy * sy * steps };
  const w = d.width * sx, h = d.height * sy;
  const dims = canvas.dimensions;
  if (to.x < dims.sceneX || to.y < dims.sceneY || to.x + w > dims.sceneX + dims.sceneWidth || to.y + h > dims.sceneY + dims.sceneHeight) return null;
  // стены
  const from = target.center, dest = { x: to.x + w / 2, y: to.y + h / 2 };
  try {
    const backend = CONFIG.Canvas.polygonBackends?.move;
    if (backend?.testCollision(from, dest, { type: "move", mode: "any" })) return null;
  } catch (e) { WARN("проверка стен не удалась", e); }
  // занятость
  const rect = new PIXI.Rectangle(to.x + 1, to.y + 1, w - 2, h - 2);
  const busy = canvas.tokens.placeables.some(t => t !== target && t.document.hidden !== true && rect.intersects?.(t.bounds));
  if (busy) return null;
  return to;
}

async function doShove({ actor, token, event }) {
  const def = ACTIONS.shove;
  const reach = reachFt(actor);
  const target = await pickTarget(token, { title: "Толчок — цель", reach, filter: t => !isDead(t.actor) });
  if (!target) return;
  const tA = target.actor;
  const dist = distFt(token, target);
  if (dist > reach + 0.01) return notify.warn(`${target.name} вне досягаемости (${dist} фт, досягаемость ${reach} фт).`);
  if (sizeIdx(tA) - sizeIdx(actor) > 1) {
    return notify.warn(`${target.name} (${sizeLabel(tA)}) больше чем на одну категорию больше ${actor.name} (${sizeLabel(actor)}) — толкнуть нельзя.`);
  }
  let mode = await choose("Толчок", `Что сделать с <b>${esc(target.name)}</b> при успехе?`, [
    { action: "prone", label: "Сбить с ног", icon: "fas fa-person-falling" },
    { action: "push", label: `Оттолкнуть на ${ACFG.PUSH_FT} фт`, icon: "fas fa-arrow-right" }
  ]);
  if (!mode) return;
  // куда толкать — считаем сразу, на холсте инициатора (у хозяина карточки холст может быть другим)
  let pushTo = null;
  if (mode === "push") {
    pushTo = pushDestination(token, target);
    if (!pushTo) {
      if (!await confirm("Толчок", `Толкнуть <b>${esc(target.name)}</b> некуда (стена, край или другое существо). Сбить с ног вместо этого?`)) return;
      mode = "prone";
    }
  }

  const kind = await pay(actor, def, event);
  if (!kind) return;
  const what = mode === "prone" ? "сбить с ног" : `оттолкнуть на ${ACFG.PUSH_FT} фт`;
  const card = baseCard(def, kind, {
    subtitle: `${COST_TEXT[kind] ?? ""} · ${mode === "prone" ? "Сбить с ног" : "Оттолкнуть"}`,
    intro: `<b>${esc(token.name)}</b> пытается ${what} <b>${esc(target.name)}</b>.`,
    sides: {
      a: side("Толкает", token, actor, [{ skill: "ath" }]),
      d: side("Цель", target, tA, CONTEST_OPTS)
    },
    auto: isIncapacitated(tA), autoReason: `${target.name} недееспособен(а) — успех без проверки`,
    params: { mode, pushTo }
  });
  await createCard(card, { actor, token });
}

registerResolver("shove", async (st, { success }) => {
  const d = await docsOf(st.sides.d);
  if (!success) return { lines: [`<b>${esc(d.name)}</b> устоял(а).`] };
  if (!d.actor) return { lines: ["<i>Цель пропала со сцены.</i>"], tone: "fail" };
  const { mode, pushTo } = st.params;
  if (mode === "push" && pushTo && d.tokenDoc) {
    await N.updateToken(d.tokenDoc, { x: pushTo.x, y: pushTo.y }, { bg3hud: { ignoreMovement: true } });
    return { lines: [`<b>${esc(d.name)}</b> отлетает на ${ACFG.PUSH_FT} фт.`] };
  }
  await N.toggleStatus(d.actor, "prone", true);
  return { lines: [`<b>${esc(d.name)}</b> сбит(а) с ног.`] };
});

// ════════════════════════════════════════════════════════════════════════
//  Рывок · Отход · Уклонение
// ════════════════════════════════════════════════════════════════════════

async function doDash({ actor, token, event }) {
  const def = ACTIONS.dash;
  const kind = await pay(actor, def, event);
  if (!kind) return;
  const snap = E.snapshot(actor);
  if (snap?.inCombat) await E.dash(actor);
  const speed = snap?.movement?.speed ?? E.detectSpeed(actor);
  await actionInfo(def, kind, {
    actor, token,
    intro: `<b>${esc(token?.name ?? actor.name)}</b> совершает Рывок.`,
    lines: [`Дополнительное перемещение в этом ходу: <b>+${speed} ${snap?.movement?.units ?? "фт"}</b>.`]
  });
}

async function doDisengage({ actor, token, event }) {
  const def = ACTIONS.disengage;
  const kind = await pay(actor, def, event);
  if (!kind) return;
  await removeActionEffects(actor, "disengage");
  const inCombat = !!E.snapshot(actor)?.inCombat;
  await N.createEffects(actor, [selfEffect("disengage", "Отход", {
    expire: inCombat ? "turnEnd" : null,
    description: "До конца текущего хода перемещение не провоцирует атаки."
  })]);
  await actionInfo(def, kind, {
    actor, token,
    intro: `<b>${esc(token?.name ?? actor.name)}</b> совершает Отход.`,
    lines: ["До конца текущего хода перемещение не провоцирует атаки."]
  });
}

async function doDodge({ actor, token, event }) {
  const def = ACTIONS.dodge;
  const kind = await pay(actor, def, event);
  if (!kind) return;
  await removeActionEffects(actor, "dodge");
  const inCombat = !!E.snapshot(actor)?.inCombat;
  await N.createEffects(actor, [selfEffect("dodge", "Уклонение", {
    expire: inCombat ? "turnStart" : null,
    changes: foundry.utils.deepClone(ACFG.DODGE_CHANGES),
    description: "До начала вашего следующего хода атаки по вам — с помехой (если вы видите атакующего), спасброски Ловкости — с преимуществом. Пропадает, если вы недееспособны или ваша скорость 0."
  })]);
  await actionInfo(def, kind, {
    actor, token,
    intro: `<b>${esc(token?.name ?? actor.name)}</b> уклоняется.`,
    lines: [
      "До начала следующего хода: атаки по нему — с помехой (если он видит атакующего), спасброски Ловкости — с преимуществом.",
      "<i>Пропадает, если он становится недееспособным или его скорость падает до 0.</i>"
    ]
  });
}

// ════════════════════════════════════════════════════════════════════════
//  Высвобождение
// ════════════════════════════════════════════════════════════════════════

async function doEscape({ actor, token, event }) {
  const def = ACTIONS.escape;
  const holds = grapplesOn(actor);
  const restraints = actor.effects.filter(e => !e.disabled && !e.getFlag(FLAG, "grapple")
    && (e.statuses?.has?.("restrained") || e.statuses?.has?.("grappled")));

  if (!holds.length && !restraints.length) return notify.info(`${actor.name} не схвачен(а) и не опутан(а) — высвобождаться не из чего.`);

  let choice;
  if (holds.length === 1 && !restraints.length) {
    choice = { what: `g:${holds[0].id}`, dc: 10 };                 // единственный захват — без вопросов
  } else {
    const whatOpts = [
      ...holds.map(h => ({ value: `g:${h.id}`, label: `Из захвата: <b>${esc(h.byName ?? "?")}</b> — встречная проверка` })),
      ...restraints.map(e => ({ value: `e:${e.id}`, label: `${esc(e.name)} — проверка против Сл` }))
    ];
    const radio = (name, value, label, checked) =>
      `<label class="bg3hud-radio"><input type="radio" name="${name}" value="${value}" ${checked ? "checked" : ""}> ${label}</label>`;
    const content = `
      <div class="bg3hud-form">
        <p>Из чего высвобождается <b>${esc(actor.name)}</b>?</p>
        ${whatOpts.map((o, i) => radio("what", o.value, o.label, i === 0)).join("")}
        ${restraints.length ? `<hr><label>Сл (кроме захвата): <input type="number" name="dc" value="10" min="1" max="40" style="width:60px"></label>` : ""}
      </div>`;
    choice = await DialogV2().prompt({
      window: { title: "Высвобождение" },
      content,
      ok: {
        label: "Попытаться",
        callback: (ev, button) => {
          const f = button.form.elements;
          return { what: f.what?.value, dc: Number(f.dc?.value) || 10 };
        }
      },
      rejectClose: false
    });
  }
  if (!choice?.what) return;

  if (choice.what.startsWith("g:")) {
    const gid = choice.what.slice(2);
    const hold = holds.find(h => h.id === gid);
    const gp = grappleParts(gid).find(p => p.effect.getFlag(FLAG, "grapple")?.role === "grappler");
    const gDoc = gp?.tokenDoc ?? (hold?.by ? await foundry.utils.fromUuid(hold.by) : null);
    const gActor = gp?.actor ?? gDoc?.actor;
    if (!gActor) {                                      // держащего нет — захват недействителен
      await releaseGrapple(gid, { reason: "держащего нет на сцене" });
      return;
    }
    const kind = await pay(actor, def, event);
    if (!kind) return;
    await createCard(baseCard(def, kind, {
      subtitle: `${COST_TEXT[kind] ?? ""} · Захват`,
      intro: `<b>${esc(token.name)}</b> пытается вырваться из захвата <b>${esc(gDoc?.name ?? gActor.name)}</b>.`,
      sides: {
        a: side("Вырывается", token, actor, CONTEST_OPTS),
        d: side("Держит", gDoc, gActor, [{ skill: "ath" }])
      },
      params: { mode: "grapple", gid }
    }), { actor, token });
    return;
  }

  const eff = actor.effects.get(choice.what.slice(2));
  if (!eff) return;
  const kind = await pay(actor, def, event);
  if (!kind) return;
  await createCard(baseCard(def, kind, {
    subtitle: `${COST_TEXT[kind] ?? ""} · Сл ${choice.dc}`,
    intro: `<b>${esc(token.name)}</b> пытается высвободиться (${esc(eff.name)}).`,
    sides: { a: side("Высвобождается", token, actor, [{ ability: "str" }, { ability: "dex" }]) },
    dc: choice.dc,
    params: { mode: "dc", effectId: eff.id, effectName: eff.name }
  }), { actor, token });
}

registerResolver("escape", async (st, { success }) => {
  const a = await docsOf(st.sides.a);
  const p = st.params;
  if (p.mode === "grapple") {
    if (!success) return { lines: ["Захват держится."] };
    await releaseGrapple(p.gid);
    return { lines: [`<b>${esc(a.name)}</b> свободен(а)!`] };
  }
  if (!success) return { lines: ["Не вышло."] };
  const eff = p.effectId ? a.actor?.effects.get(p.effectId) : null;
  if (eff) { await N.deleteEffects(a.actor, [eff.id]); return { lines: [`Эффект «${esc(eff.name)}» снят.`] }; }
  return { lines: [`Эффект «${esc(p.effectName ?? "?")}» уже снят.`] };
});

// ════════════════════════════════════════════════════════════════════════
//  Засада · Поиск
// ════════════════════════════════════════════════════════════════════════

const hideEffectOf = (actor) => actor?.effects?.find(e => e.getFlag(FLAG, "action") === "hide") ?? null;

async function doHide({ actor, token, event }) {
  const def = ACTIONS.hide;
  const kind = await pay(actor, def, event);
  if (!kind) return;
  await createCard(baseCard(def, kind, {
    intro: `<b>${esc(token.name)}</b> пытается спрятаться.`,
    sides: { a: side("Прячется", token, actor, [{ skill: "ste" }]) }
  }), { actor, token });
}

registerResolver("hide", async (st) => {
  const a = await docsOf(st.sides.a);
  const total = st.sides.a.rolled.total;
  if (a.actor) {
    await removeActionEffects(a.actor, "hide");
    await N.createEffects(a.actor, [{
      ...selfEffect("hide", `Скрывается (${total})`, {
        description: `Результат Скрытности: ${total}. Против него — Восприятие тех, кто ищет, и пассивное Восприятие остальных. Снимается, если вас нашли или вы перестали прятаться.`
      }),
      flags: { [FLAG]: { action: "hide", stealth: total, createdTurn: turnKey() } }
    }]);
  }
  // ГМу — сравнение с пассивным Восприятием существ на той же сцене
  const scene = a.tokenDoc?.parent;
  const others = (scene?.tokens?.contents ?? []).filter(t => t !== a.tokenDoc && t.actor && !isDead(t.actor)
    && t.disposition !== a.tokenDoc.disposition);
  if (others.length) {
    const rows = others.map(t => {
      const pp = Number(t.actor.system?.skills?.prc?.passive ?? (10 + Number(t.actor.system?.abilities?.wis?.mod ?? 0)));
      const sees = pp >= total;
      return `<tr><td>${esc(t.name)}</td><td style="text-align:center">${pp}</td><td>${sees ? "<b class='bg3hud-bad'>замечает</b>" : "не замечает"}</td></tr>`;
    }).join("");
    await actionInfo(ACTIONS.hide, "action", {
      actor: a.actor, token: a.tokenDoc, title: "Засада — для Мастера", whisper: gmIds(),
      lines: [
        `Скрытность <b>${esc(a.name)}</b>: <b>${total}</b>. Пассивное Восприятие:`,
        `<table class="bg3hud-table"><tr><th>Существо</th><th>Пасс.</th><th></th></tr>${rows}</table>`,
        "<i>Учтите, видят ли они место, где прячутся (укрытие, освещение).</i>"
      ]
    });
  }
  return {
    headline: `Скрытность ${total}`, tone: "",
    lines: ["<i>Нельзя спрятаться от того, кто вас видит; шум выдаёт укрытие.</i>"]
  };
});

async function doSearch({ actor, token, event }) {
  const def = ACTIONS.search;
  const kind = await pay(actor, def, event);
  if (!kind) return;
  await createCard(baseCard(def, kind, {
    intro: `<b>${esc(token.name)}</b> ищет.`,
    sides: { a: side("Ищет", token, actor, [{ skill: "prc" }, { skill: "inv" }]) }
  }), { actor, token });
}

registerResolver("search", async (st) => {
  const a = await docsOf(st.sides.a);
  const r = st.sides.a.rolled;
  if (r.key !== "prc") return { headline: `${r.label} ${r.total}`, tone: "", lines: ["<i>Мастер сообщит, что удалось найти.</i>"] };
  const scene = a.tokenDoc?.parent;
  const hidden = (scene?.tokens?.contents ?? []).filter(t => t !== a.tokenDoc && t.actor && hideEffectOf(t.actor));
  const stealth = (t) => Number(hideEffectOf(t.actor)?.getFlag(FLAG, "stealth") ?? 0);
  const found = hidden.filter(t => r.total >= stealth(t));
  const missed = hidden.filter(t => !found.includes(t));
  for (const t of found) {
    try { await N.deleteEffects(t.actor, [hideEffectOf(t.actor).id]); } catch (e) { WARN("не снять укрытие", e); }
  }
  if (missed.length) {
    await actionInfo(ACTIONS.search, "action", {
      actor: a.actor, token: a.tokenDoc, title: "Поиск — для Мастера", whisper: gmIds(),
      lines: [`Восприятие ${r.total}. Не найдены: ${missed.map(t => `${esc(t.name)} (Скрытность ${stealth(t)})`).join(", ")}.`]
    });
  }
  return {
    headline: `${r.label} ${r.total}`, tone: found.length ? "ok" : "",
    lines: [found.length ? `Обнаружен(ы): <b>${found.map(t => esc(t.name)).join(", ")}</b>.` : "Никого спрятавшегося не нашли."]
  };
});

// ════════════════════════════════════════════════════════════════════════
//  Стабилизация
// ════════════════════════════════════════════════════════════════════════

const stableEffectOf = (actor) => actor?.effects?.find(e => e.getFlag(FLAG, "stable")) ?? null;
export const isStable = (actor) => !!stableEffectOf(actor);

async function doStabilize({ actor, token, event }) {
  const def = ACTIONS.stabilize;
  const target = await pickTarget(token, {
    title: "Стабилизация — кого", reach: ACFG.REACH_FT, hint: "существо с 0 хитов рядом",
    filter: t => ["character", "npc"].includes(t.actor.type) && hp(t.actor) === 0 && !isDead(t.actor) && !isStable(t.actor)
  });
  if (!target) return;
  const tA = target.actor;
  if (hp(tA) > 0) return notify.warn(`${target.name} не при смерти (хиты ${hp(tA)}).`);
  if (isDead(tA)) return notify.warn(`${target.name} мёртв(а).`);
  if (isStable(tA)) return notify.info(`${target.name} уже стабилизирован(а).`);
  const dist = distFt(token, target);
  if (dist > ACFG.REACH_FT + 0.01) return notify.warn(`Нужно быть рядом с ${target.name} (${dist} фт).`);

  const kind = await pay(actor, def, event);
  if (!kind) return;
  await createCard(baseCard(def, kind, {
    intro: `<b>${esc(token.name)}</b> оказывает первую помощь <b>${esc(target.name)}</b>.`,
    sides: { a: side("Лечит", token, actor, [{ skill: "med" }]) },
    dc: ACFG.STABILIZE_DC,
    params: { target: target.document.uuid, targetName: target.name }
  }), { actor, token });
}

registerResolver("stabilize", async (st, { success }) => {
  const name = esc(st.params.targetName ?? "цель");
  if (!success) return { lines: ["Не удалось — состояние не изменилось."] };
  const doc = await foundry.utils.fromUuid(st.params.target);
  const tA = doc?.actor;
  if (!tA) return { lines: ["<i>Цель пропала со сцены.</i>"], tone: "fail" };
  if (hp(tA) > 0 || isDead(tA) || isStable(tA)) return { lines: [`${name} уже не нуждается в стабилизации.`] };
  const heal = await new Roll(ACFG.STABLE_HEAL).evaluate();
  const wakeAt = game.time.worldTime + heal.total * 3600;
  await N.createEffects(tA, [{
    name: "Стабилизирован",
    img: statusImg("stable", ACFG.ICON("stabilize")),
    statuses: ["bg3hud-stable", ...(statusDef("stable") ? ["stable"] : [])],
    description: `Не совершает спасброски от смерти. Остаётся с 0 хитов без сознания. Перестаёт быть стабилизированным при получении урона. Восстановит 1 хит через ${heal.total} ч.`,
    flags: { [FLAG]: { stable: { wakeAt, hours: heal.total, by: st.sides.a.name } } }
  }]);
  await N.updateActor(tA, { "system.attributes.death.success": 0, "system.attributes.death.failure": 0 });
  return { lines: [
    `<b>${name}</b> стабилизирован(а): больше не бросает спасброски от смерти.`,
    `Восстановит 1 хит через <b>${heal.total}</b> ч (${ACFG.STABLE_HEAL}), если не получит урон.`
  ] };
});

// ════════════════════════════════════════════════════════════════════════
//  Прыжок в длину
//
//  С разбегом (≥ 10 фт перемещения прямо перед прыжком) — футов по значению
//  Силы, без разбега — половина. Каждый фут прыжка — это перемещение: полоса
//  передвижения убывает как при обычном шаге, дальше остатка прыгнуть нельзя.
//  Препятствие (по решению Мастера) — Сила (Атлетика) Сл 10, иначе удар о него.
//  Приземление в труднопроходимую местность — Ловкость (Акробатика) Сл 10,
//  иначе сбит с ног. Место приземления — кликом по карте.
// ════════════════════════════════════════════════════════════════════════

function strScore(actor) {
  return Number(actor?.system?.abilities?.str?.value) || 10;
}

function pxPerFt() {
  const d = canvas.dimensions;
  return (d?.size ?? 100) / (d?.distance || 5);
}

/** Центр токена, если его левый верхний угол поставить в (x, y). */
function centerAt(token, x, y) {
  return { x: x + token.w / 2, y: y + token.h / 2 };
}

function snapTopLeft(token, p) {
  const raw = { x: p.x - token.w / 2, y: p.y - token.h / 2 };
  try { if (typeof token.getSnappedPosition === "function") return token.getSnappedPosition(raw); } catch (_) {}
  try {
    const M = CONST.GRID_SNAPPING_MODES;
    if (M && canvas.grid.getSnappedPoint) return canvas.grid.getSnappedPoint(raw, { mode: M.TOP_LEFT_CORNER });
  } catch (_) {}
  const s = canvas.grid.size;
  return { x: Math.round(raw.x / s) * s, y: Math.round(raw.y / s) * s };
}

function jumpDist(token, to) {
  const a = token.center, b = centerAt(token, to.x, to.y);
  return Math.round((Number(canvas.grid.measurePath([a, b])?.distance) || 0) * 10) / 10;
}

/** Почему сюда нельзя: текст или null. */
function landingProblem(token, to, range) {
  const d = jumpDist(token, to);
  if (d <= 0) return "это та же клетка";
  if (d > range + 0.01) return `слишком далеко: ${d} фт, можно ${range} фт`;
  const dims = canvas.dimensions;
  if (to.x < dims.sceneX || to.y < dims.sceneY || to.x + token.w > dims.sceneX + dims.sceneWidth || to.y + token.h > dims.sceneY + dims.sceneHeight) return "за краем сцены";
  try {
    const backend = CONFIG.Canvas.polygonBackends?.move;
    if (backend?.testCollision(token.center, centerAt(token, to.x, to.y), { type: "move", mode: "any" })) return "на пути стена";
  } catch (e) { WARN("прыжок: проверка стен", e); }
  const rect = new PIXI.Rectangle(to.x + 1, to.y + 1, token.w - 2, token.h - 2);
  const busy = canvas.tokens.placeables.find(t => t !== token && t.document.hidden !== true && rect.intersects?.(t.bounds));
  if (busy) return `клетка занята (${busy.name})`;
  return null;
}

/**
 * Выбор места приземления на карте: круг дальности, линия с расстоянием.
 * ЛКМ — выбрать, ПКМ / Esc — отмена. → { x, y } (левый верхний угол) | null
 */
function pickLanding(token, range) {
  return new Promise(resolve => {
    const layer = canvas.controls ?? canvas.stage;
    const g = new PIXI.Graphics();
    const label = new PIXI.Text("", { fontFamily: "Signika, sans-serif", fontSize: 22, fill: 0xffffff, stroke: 0x000000, strokeThickness: 4 });
    const c = token.center;
    const r = range * pxPerFt() + Math.max(token.w, token.h) / 2;
    layer.addChild(g); layer.addChild(label);
    let last = null;
    const draw = (to) => {
      g.clear();
      g.lineStyle(3, 0xc9a86a, 0.9).beginFill(0xc9a86a, 0.07).drawCircle(c.x, c.y, r).endFill();
      if (!to) return;
      const bad = landingProblem(token, to, range);
      const col = bad ? 0xd04040 : 0x7fd37f;
      const e = centerAt(token, to.x, to.y);
      g.lineStyle(4, col, 0.95).moveTo(c.x, c.y).lineTo(e.x, e.y);
      g.lineStyle(3, col, 0.95).beginFill(col, 0.2).drawRect(to.x, to.y, token.w, token.h).endFill();
      label.text = bad ? `${jumpDist(token, to)} фт — ${bad}` : `${jumpDist(token, to)} фт`;
      label.position.set(e.x + 12, e.y - 34);
    };
    const pos = (ev) => ev.getLocalPosition ? ev.getLocalPosition(canvas.stage) : ev.data.getLocalPosition(canvas.stage);
    const onMove = (ev) => { last = snapTopLeft(token, pos(ev)); draw(last); };
    const onDown = (ev) => {
      const btn = ev.button ?? ev.data?.button;
      if (btn === 2) return finish(null);
      if (btn !== 0) return;
      ev.stopPropagation?.();
      const to = snapTopLeft(token, pos(ev));
      const bad = landingProblem(token, to, range);
      if (bad) return notify.warn(`сюда прыгнуть нельзя: ${bad}`);
      finish(to);
    };
    const onKey = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); finish(null); } };
    function finish(res) {
      canvas.stage.off("pointermove", onMove);
      canvas.stage.off("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
      g.destroy(); label.destroy();
      setTimeout(() => { try { token.control({ releaseOthers: true }); } catch (_) {} }, 50);
      resolve(res);
    }
    canvas.stage.on("pointermove", onMove);
    canvas.stage.on("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    draw(null);
    notify.info(`прыжок до ${range} фт: кликните место приземления (ПКМ или Esc — отмена).`);
  });
}


/**
 * Приземление: переместить токен (перемещение считается как обычный шаг),
 * при труднопроходимой местности — карточка Акробатики.
 * Выполняется у того, кто прыгал (его права, его ход, его полоса передвижения).
 */
async function jumpLand(p) {
  const doc = await foundry.utils.fromUuid(p.tokenUuid);
  const actor = doc?.actor;
  if (!doc || !actor) throw new Error("токен прыгуна не найден");
  // дуга, тень и пыль — gm-hub/flight.jump (видно всем); без gm-hub — простое перемещение
  const arc = await jumpMove(doc, p.to, p.dist);
  await new Promise(r => setTimeout(r, arc.ms));          // карточка приземления — после касания земли
  LOG(`прыжок: ${actor.name} → ${p.dist} фт`);
  if (!p.landing) return true;
  await createCard(baseCard(ACTIONS.jump, "free", {
    action: "jump-landing",
    title: "Прыжок: приземление",
    subtitle: "Труднопроходимая местность",
    intro: `<b>${esc(doc.name)}</b> приземляется в труднопроходимую местность.`,
    sides: { a: side("Приземляется", doc, actor, [{ skill: "acr" }]) },
    dc: ACFG.JUMP_DC,
    pills: ["Без действия", "Акробатика Сл 10"]
  }), { actor, token: doc });
  return true;
}

N.registerHandler("jump.land", async (p) => jumpLand(p));

/** Приземлить у прыгуна; если его нет в сети — у себя. */
async function landVia(p) {
  const u = p.userId && game.users.get(p.userId);
  if (u?.active && u.id !== game.user.id) {
    try { return await N.call(u.id, "jump.land", p, { timeout: 20000 }); }
    catch (e) { WARN(`прыжок: приземление у ${u.name} не удалось (${e.message}) — делаю сам`); }
  }
  return jumpLand(p);
}

async function doJump({ actor, token, event }) {
  const def = ACTIONS.jump;
  if (hasStatus(actor, CFG.STATUS_NO_MOVEMENT) || isIncapacitated(actor)) return notify.warn(`${actor.name} не может прыгать (скорость 0 или недееспособен).`);
  const str = strScore(actor);
  const snap = E.snapshot(actor);
  const tracked = !!(snap?.inCombat && snap?.isTurn && snap?.movement?.tracked !== false && setting("trackMovement"));
  const moved = Number(snap?.movement?.used) || 0;
  const left = tracked ? Number(snap.movement.left) || 0 : Infinity;
  const runUpDefault = tracked ? moved >= ACFG.JUMP_RUNUP_FT : true;
  const cap = (ft) => Math.min(ft, left);

  const radio = (name, value, label, checked) =>
    `<label class="bg3hud-radio"><input type="radio" name="${name}" value="${value}" ${checked ? "checked" : ""}> ${label}</label>`;
  const full = str, half = Math.floor(str / 2);
  const content = `
    <div class="bg3hud-form">
      <p><b>${esc(actor.name)}</b>: Сила ${str}${tracked ? ` · осталось передвижения ${left} фт (прыжок тратит его)` : ""}</p>
      ${radio("run", "1", `С разбегом (${ACFG.JUMP_RUNUP_FT}+ фт перед прыжком) — <b>${cap(full)} фт</b>${cap(full) < full ? ` <i>(из ${full}, упирается в передвижение)</i>` : ""}${tracked ? ` <span class="hint">— пройдено ${moved} фт</span>` : ""}`, runUpDefault)}
      ${radio("run", "0", `Без разбега — <b>${cap(half)} фт</b>${cap(half) < half ? ` <i>(из ${half})</i>` : ""}`, !runUpDefault)}
      <hr>
      <label class="bg3hud-check"><input type="checkbox" name="obstacle"> Препятствие на пути — Сила (Атлетика) Сл ${ACFG.JUMP_DC}</label>
      <p class="hint">Изгородь, невысокая стена: не выше четверти прыжка (${Math.floor(full / 4)} фт с разбегом, ${Math.floor(half / 4)} фт без). Провал — удар о препятствие.</p>
      <label class="bg3hud-check"><input type="checkbox" name="landing"> Приземление в труднопроходимую местность — Ловкость (Акробатика) Сл ${ACFG.JUMP_DC}</label>
      <p class="hint">Провал — падает ничком.</p>
    </div>`;
  const choice = await DialogV2().prompt({
    window: { title: "Прыжок в длину" },
    content,
    ok: {
      label: "Выбрать место",
      icon: "fas fa-person-running",
      callback: (ev, button) => {
        const f = button.form.elements;
        return { run: f.run?.value === "1", obstacle: !!f.obstacle?.checked, landing: !!f.landing?.checked };
      }
    },
    rejectClose: false
  });
  if (!choice) return;
  const base = choice.run ? full : half;
  const range = Math.floor(cap(base) / 5) * 5 || cap(base);
  if (!(range >= 5)) return notify.warn(`прыгать некуда: ${tracked && left < base ? `осталось ${left} фт передвижения` : `дальность ${base} фт`}.`);

  const to = await pickLanding(token, range);
  if (!to) return;
  const dist = jumpDist(token, to);
  const p = {
    tokenUuid: token.document.uuid, userId: game.user.id, to, dist,
    run: choice.run, landing: choice.landing
  };
  const how = choice.run ? "с разбегом" : "без разбега";

  if (choice.obstacle) {
    await createCard(baseCard(def, "free", {
      action: "jump-obstacle",
      title: "Прыжок: препятствие",
      subtitle: `Прыжок в длину · ${dist} фт ${how}`,
      intro: `<b>${esc(token.name)}</b> прыгает ${how} на <b>${dist} фт</b> через препятствие.`,
      sides: { a: side("Прыгает", token, actor, [{ skill: "ath" }]) },
      dc: ACFG.JUMP_DC,
      pills: ["Без действия", `${dist} фт передвижения`, "Атлетика Сл 10"],
      params: p
    }), { actor, token });
    return;
  }

  await actionInfo(def, "free", {
    actor, token,
    intro: `<b>${esc(token.name)}</b> прыгает ${how} на <b>${dist} фт</b>.`,
    lines: [
      tracked ? `Потрачено ${dist} фт передвижения.` : "Прыжок учитывается как перемещение.",
      p.landing ? "Приземление в труднопроходимую местность — проверка Акробатики ниже." : ""
    ].filter(Boolean)
  });
  await jumpLand(p);
}

registerResolver("jump-obstacle", async (st, { success }) => {
  const p = st.params;
  if (!success) return { lines: [
    `<b>${esc(st.sides.a.name)}</b> ударяется о препятствие и не перелетает его.`,
    "<i>Мастер решает, где он остановился.</i>"
  ] };
  await landVia(p);
  return { lines: [`<b>${esc(st.sides.a.name)}</b> перелетает препятствие и приземляется в ${p.dist} фт.`] };
});

registerResolver("jump-landing", async (st, { success }) => {
  const a = await docsOf(st.sides.a);
  if (success) return { lines: [`<b>${esc(a.name)}</b> приземляется на ноги.`] };
  if (a.actor) await N.toggleStatus(a.actor, "prone", true);
  return { lines: [`<b>${esc(a.name)}</b> не удерживается и падает ничком.`] };
});

// ════════════════════════════════════════════════════════════════════════
//  Реестр
// ════════════════════════════════════════════════════════════════════════

export const ACTIONS = {
  grapple:   { id: "grapple",   name: "Захват",        cost: "attack", run: doGrapple,
    desc: "Особая рукопашная атака (заменяет одну атаку действия «Атака»). Цель не больше чем на одну категорию больше вас, в досягаемости; нужна свободная рука. Атлетика против Атлетики или Акробатики цели (выбирает цель). Недееспособная цель — автоуспех. Успех: цель схвачена (скорость 0)." },
  release:   { id: "release",   name: "Отпустить",     cost: "free",   run: doRelease,
    desc: "Отпустить схваченное существо. Действие не требуется." },
  shove:     { id: "shove",     name: "Толчок",        cost: "attack", run: doShove,
    desc: "Особая рукопашная атака (заменяет одну атаку действия «Атака»). Цель не больше чем на одну категорию больше вас, в досягаемости. Атлетика против Атлетики или Акробатики цели. Успех: сбить с ног или оттолкнуть на 5 фт." },
  dash:      { id: "dash",      name: "Рывок",         cost: "action", cunning: true, run: doDash,
    desc: "Дополнительное перемещение в этом ходу, равное вашей скорости после всех модификаторов." },
  disengage: { id: "disengage", name: "Отход",         cost: "action", cunning: true, run: doDisengage,
    desc: "До конца текущего хода ваше перемещение не провоцирует атаки." },
  dodge:     { id: "dodge",     name: "Уклонение",     cost: "action", run: doDodge,
    desc: "До начала вашего следующего хода атаки по вам — с помехой (если вы видите атакующего), спасброски Ловкости — с преимуществом. Пропадает при недееспособности или скорости 0." },
  escape:    { id: "escape",    name: "Высвобождение", cost: "action", run: doEscape,
    desc: "Вырваться из захвата: Атлетика или Акробатика против Атлетики держащего. Из эффекта «Опутан» — проверка Силы или Ловкости против Сл." },
  hide:      { id: "hide",      name: "Засада",        cost: "action", cunning: true, run: doHide,
    desc: "Проверка Ловкости (Скрытность). Против неё — Восприятие ищущих и пассивное Восприятие остальных. Нельзя прятаться от того, кто вас видит." },
  search:    { id: "search",    name: "Поиск",         cost: "action", run: doSearch,
    desc: "Проверка Мудрости (Восприятие) или Интеллекта (Расследование). Восприятие находит спрятавшихся, если результат не ниже их Скрытности." },
  jump:      { id: "jump",      name: "Прыжок",        cost: "free",   run: doJump,
    desc: "Прыжок в длину — часть перемещения, каждый фут прыжка тратит передвижение. С разбегом (10+ фт перед прыжком) — футов по значению Силы, без разбега — половина. Препятствие (не выше четверти прыжка) — Сила (Атлетика) Сл 10, иначе удар о него. Приземление в труднопроходимую местность — Ловкость (Акробатика) Сл 10, иначе падаете ничком." },
  stabilize: { id: "stabilize", name: "Стабилизация",  cost: "action", run: doStabilize,
    desc: "Первая помощь существу с 0 хитов: Мудрость (Медицина) Сл 10. Стабилизированный не бросает спасброски от смерти, пока не получит урон, и через 1к4 часа восстанавливает 1 хит." }
};
for (const a of Object.values(ACTIONS)) a.img = ACFG.ICON(a.id);

export function actionTooltip(def, actor) {
  const cost = def.cunning && actor && hasCunning(actor)
    ? `${COST_LABEL[def.cost]} · или бонусное (Хитрое действие)` : COST_LABEL[def.cost];
  return `<div class="bg3hud-tip"><b>${esc(def.name)}</b><br><span class="bg3hud-tip-cost">${esc(cost)}</span><p>${esc(def.desc)}</p></div>`;
}

export function listActions() { return Object.values(ACTIONS); }

const running = new Set();

/** Запуск действия. ctx: { actor, token, event } — по умолчанию персонаж из HUD. */
export async function runAction(id, ctx = {}) {
  const def = ACTIONS[id];
  if (!def) return notify.warn(`неизвестное действие «${id}»`);
  const hud = globalThis.BG3HUD?.hud;
  const actor = ctx.actor ?? hud?.actor ?? canvas.tokens.controlled[0]?.actor ?? game.user.character;
  if (!actor) return notify.warn("не выбран персонаж");
  const token = tokenOf(actor, ctx.token ?? (hud?.actor === actor ? hud?.token : null));
  if (!token && def.id !== "release") return notify.warn(`у ${actor.name} нет токена на сцене`);
  const key = `${actor.uuid}:${id}`;
  if (running.has(key)) return;                        // двойной клик
  running.add(key);
  try {
    LOG(`действие «${def.name}» — ${actor.name}`);
    await def.run({ actor, token, event: ctx.event ?? null });
  } catch (e) {
    ERR(`действие «${def.name}» упало`, e);
    ui.notifications.error(`BG3 HUD: «${def.name}»: ${e.message}`);
  } finally {
    running.delete(key);
  }
}

// ════════════════════════════════════════════════════════════════════════
//  Сторожа — только на клиенте активного ГМа (чтобы не дублировать)
// ════════════════════════════════════════════════════════════════════════

const SPEED_KEYS = ["walk", "fly", "swim", "climb", "burrow"];
function speedZero(actor) {
  if (hasStatus(actor, CFG.STATUS_NO_MOVEMENT)) return true;
  const mv = actor?.system?.attributes?.movement ?? {};
  return SPEED_KEYS.every(k => !(Number(mv[k]) > 0));
}

async function checkActor(actor) {
  if (!actor) return;
  // держащий стал недееспособным — захват окончен
  if (isIncapacitated(actor)) {
    for (const g of grapplesHeldBy(actor)) await releaseGrapple(g.id, { reason: `${actor.name} недееспособен(а).` });
  }
  // Уклонение пропадает при недееспособности или скорости 0
  const dodge = actor.effects.find(e => e.getFlag(FLAG, "action") === "dodge");
  if (dodge && (isIncapacitated(actor) || speedZero(actor))) {
    await N.deleteEffects(actor, [dodge.id]);
    LOG(`${actor.name}: Уклонение снято (недееспособен или скорость 0)`);
  }
  // Стабилизация: исцелён — больше не нужна
  const st = stableEffectOf(actor);
  if (st && (hp(actor) > 0 || isDead(actor))) await N.deleteEffects(actor, [st.id]);
}

async function checkGrappleReach(tokenDoc) {
  const actor = tokenDoc.actor;
  if (!actor || !tokenDoc.object) return;
  const rels = [...grapplesHeldBy(actor), ...grapplesOn(actor)];
  for (const g of rels) {
    const parts = grappleParts(g.id);
    const gp = parts.find(p => p.effect.getFlag(FLAG, "grapple")?.role === "grappler");
    const tp = parts.find(p => p.effect.getFlag(FLAG, "grapple")?.role === "target");
    if (!gp || !tp) { await releaseGrapple(g.id); continue; }
    if (gp.tokenDoc.parent !== tp.tokenDoc.parent) {
      await releaseGrapple(g.id, { reason: `${tp.actor.name} и ${gp.actor.name} на разных сценах.` });
      continue;
    }
    if (!gp.token || !tp.token) continue;               // сцена не на холсте — расстояние не измерить
    const reach = Number(gp.effect.getFlag(FLAG, "grapple")?.reach) || ACFG.REACH_FT;
    const d = distFt(gp.token, tp.token);
    if (d > reach + 0.01) await releaseGrapple(g.id, { reason: `${tp.actor.name} вне досягаемости ${gp.actor.name} (${d} фт).` });
  }
}

async function onTurnChange(combat) {
  const cur = combat.combatant?.actor;
  const key = `${combat.id}:${combat.round}:${combat.turn}`;
  for (const c of combat.combatants) {
    const a = c.actor;
    if (!a) continue;
    const drop = a.effects.filter(e => {
      const exp = e.getFlag(FLAG, "expire");
      if (exp === "turnEnd") return a !== cur;                                   // ход ушёл — Отход кончился
      if (exp === "turnStart") return a === cur && e.getFlag(FLAG, "createdTurn") !== key;  // начался новый ход — Уклонение кончилось
      return false;
    }).map(e => e.id);
    if (drop.length) { await N.deleteEffects(a, drop); LOG(`${a.name}: истекли эффекты действий (${drop.length})`); }
  }
}

async function onCombatEnd(combat) {
  for (const c of combat.combatants) {
    const a = c.actor;
    if (!a) continue;
    const drop = a.effects.filter(e => e.getFlag(FLAG, "expire")).map(e => e.id);
    if (drop.length) await N.deleteEffects(a, drop);
  }
}

async function wakeStable() {
  const now = game.time.worldTime;
  const seen = new Set();
  for (const sc of game.scenes) for (const td of sc.tokens) {
    const a = td.actor;
    if (!a || seen.has(a.uuid)) continue;
    seen.add(a.uuid);
    const st = stableEffectOf(a);
    const wakeAt = Number(st?.getFlag(FLAG, "stable")?.wakeAt);
    if (!st || !wakeAt || now < wakeAt) continue;
    await N.deleteEffects(a, [st.id]);
    if (hp(a) === 0 && !isDead(a)) {
      await a.update({ "system.attributes.hp.value": 1 });
      await actionInfo(ACTIONS.stabilize, "free", {
        actor: a, token: td, title: "Приходит в себя",
        lines: [`<b>${esc(td.name)}</b> восстанавливает 1 хит.`]
      });
    }
  }
}

async function dropStableOnDamage(actor, amount) {
  if (!(Number(amount) > 0)) return;
  const st = stableEffectOf(actor);
  if (!st) return;
  try {
    await N.deleteEffects(actor, [st.id]);
    LOG(`${actor.name}: получил урон — больше не стабилизирован`);
  } catch (e) { WARN("не удалось снять стабилизацию", e); }
}

export function registerActionHooks() {
  // Стабилизированный не бросает спасброски от смерти (на всех клиентах)
  const blockDeathSave = (actor) => {
    if (!isStable(actor)) return;
    ui.notifications.info(`${actor.name} стабилизирован(а) — спасброски от смерти не нужны.`);
    return false;
  };
  Hooks.on("dnd5e.preRollDeathSave", (config) => blockDeathSave(config?.subject));


  // Урон снимает стабилизацию (хуки срабатывают там, где урон применили)
  Hooks.on("dnd5e.applyDamage", (actor, amount) => { dropStableOnDamage(actor, amount); });
  Hooks.on("dnd5e.damageActor", (actor, changes) => {
    const dmg = -(Number(changes?.hp) || 0) - (Number(changes?.temp) || 0);
    dropStableOnDamage(actor, dmg);
  });

  const lead = (fn) => (...args) => { if (N.isLeadGM()) Promise.resolve(fn(...args)).catch(e => ERR("сторож действий", e)); };

  Hooks.on("deleteActiveEffect", lead(async (effect) => {
    const g = effect.getFlag?.(FLAG, "grapple");
    if (g?.id) await releaseGrapple(g.id);            // сняли одну половину захвата — снимаем вторую
    const actor = effect.parent;
    if (actor instanceof Actor) await checkActor(actor);
  }));
  Hooks.on("createActiveEffect", lead(async (effect) => { if (effect.parent instanceof Actor) await checkActor(effect.parent); }));
  Hooks.on("updateActiveEffect", lead(async (effect) => { if (effect.parent instanceof Actor) await checkActor(effect.parent); }));
  Hooks.on("updateActor", lead(async (actor, changes) => {
    // провал спасброска от смерти у стабилизированного значит урон — снять
    const fail = foundry.utils.getProperty(changes, "system.attributes.death.failure");
    if (Number(fail) > 0 && isStable(actor)) await dropStableOnDamage(actor, 1);
    await checkActor(actor);
  }));
  Hooks.on("updateToken", lead(async (doc, changes) => { if ("x" in changes || "y" in changes) await checkGrappleReach(doc); }));
  Hooks.on("deleteToken", lead(async (doc) => {
    const a = doc.actor;
    if (!a) return;
    for (const g of [...grapplesHeldBy(a), ...grapplesOn(a)]) await releaseGrapple(g.id, { reason: `${a.name} покинул(а) сцену.` });
  }));
  Hooks.on("updateCombat", lead(async (combat, changes) => {
    if ("turn" in changes || "round" in changes) await onTurnChange(combat);
  }));
  Hooks.on("deleteCombat", lead(onCombatEnd));
  Hooks.on("updateWorldTime", lead(wakeStable));
}
