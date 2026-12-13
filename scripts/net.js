// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — связь между клиентами (свой сокет модуля)
//
//  Зачем свой: модуль автономен (не зависит от gm-hub), а библиотеке действий
//  нужно то, чего в хабе нет, — попросить ВЛАДЕЛЬЦА цели выбрать навык и
//  бросить встречную проверку у себя. Заодно здесь же — запись в чужие
//  документы руками активного ГМа (эффекты, статусы, перемещение токена).
//
//  call(userId, op, args) — выполнить обработчик op на клиенте userId и
//  получить результат. Для себя выполняется локально, без сокета.
//  Требует "socket": true в module.json.
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, LOG, WARN, ERR } from "./config.js";

const CHANNEL = `module.${MODULE_ID}`;
const handlers = new Map();
const pending = new Map();

export function registerHandler(op, fn) { handlers.set(op, fn); }

async function run(op, args, from) {
  const fn = handlers.get(op);
  if (!fn) throw new Error(`нет обработчика «${op}»`);
  return fn(args ?? {}, from);
}

export function initNet() {
  game.socket.on(CHANNEL, async (msg) => {
    if (!msg || msg.to !== game.user.id) return;
    if (msg.kind === "req") {
      let reply;
      try { reply = { ok: true, res: await run(msg.op, msg.args, msg.from) }; }
      catch (e) { ERR(`сокет: ${msg.op} упал`, e); reply = { ok: false, error: String(e?.message ?? e) }; }
      game.socket.emit(CHANNEL, { kind: "res", id: msg.id, to: msg.from, from: game.user.id, ...reply });
    } else if (msg.kind === "res") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.res); else p.reject(new Error(msg.error));
    }
  });
  registerGmHandlers();
  LOG("сокет готов");
}

export function call(userId, op, args, { timeout = 60000 } = {}) {
  if (!userId || userId === game.user.id) return run(op, args, game.user.id);
  return new Promise((resolve, reject) => {
    const id = foundry.utils.randomID();
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("timeout")); }, timeout);
    pending.set(id, { resolve, reject, timer });
    game.socket.emit(CHANNEL, { kind: "req", id, op, args, to: userId, from: game.user.id });
  });
}

// ── кто за кого отвечает ────────────────────────────────────────────────

export const activeGM = () => game.users.activeGM ?? null;

/** Активный игрок-владелец документа; нет такого — активный ГМ. */
export function ownerUser(doc) {
  const player = game.users.find(u => u.active && !u.isGM && doc?.testUserPermission?.(u, "OWNER"));
  return player ?? activeGM();
}

/** Этот клиент — «главный» для фоновой работы (сторожа): активный ГМ. */
export const isLeadGM = () => game.user.isGM && activeGM()?.id === game.user.id;

// ── запись в документы: сам, если владелец; иначе руками ГМа ────────────

async function resolveActor(uuid) {
  const doc = await foundry.utils.fromUuid(uuid);
  return doc?.actor ?? doc ?? null;          // TokenDocument → актор
}

function needGM() {
  const gm = activeGM();
  if (!gm) throw new Error("Нет активного ГМа — нельзя изменить чужого персонажа");
  return gm.id;
}

export async function createEffects(actor, data) {
  if (actor.isOwner) return (await actor.createEmbeddedDocuments("ActiveEffect", data)).map(d => d.id);
  return call(needGM(), "gm.createEffects", { uuid: actor.uuid, data });
}

export async function deleteEffects(actor, ids) {
  if (!ids?.length) return 0;
  if (actor.isOwner) {
    const live = ids.filter(id => actor.effects.get(id));
    if (live.length) await actor.deleteEmbeddedDocuments("ActiveEffect", live);
    return live.length;
  }
  return call(needGM(), "gm.deleteEffects", { uuid: actor.uuid, ids });
}

export async function updateActor(actor, changes) {
  if (actor.isOwner) { await actor.update(changes); return true; }
  return call(needGM(), "gm.updateActor", { uuid: actor.uuid, changes });
}

export async function toggleStatus(actor, statusId, active = true) {
  if (actor.isOwner) { await actor.toggleStatusEffect(statusId, { active }); return true; }
  return call(needGM(), "gm.toggleStatus", { uuid: actor.uuid, statusId, active });
}

export async function updateToken(tokenDoc, changes, options = {}) {
  if (tokenDoc.isOwner) { await tokenDoc.update(changes, { ...options }); return true; }
  return call(needGM(), "gm.updateToken", { uuid: tokenDoc.uuid, changes, options });
}

function registerGmHandlers() {
  const gmOnly = (fn) => async (args, from) => {
    if (!game.user.isGM) throw new Error("операция доступна только ГМу");
    return fn(args, from);
  };
  registerHandler("gm.createEffects", gmOnly(async ({ uuid, data }) => {
    const a = await resolveActor(uuid);
    if (!a) throw new Error(`актор не найден: ${uuid}`);
    return (await a.createEmbeddedDocuments("ActiveEffect", data ?? [])).map(d => d.id);
  }));
  registerHandler("gm.deleteEffects", gmOnly(async ({ uuid, ids }) => {
    const a = await resolveActor(uuid);
    if (!a) return 0;
    const live = (ids ?? []).filter(id => a.effects.get(id));
    if (live.length) await a.deleteEmbeddedDocuments("ActiveEffect", live);
    return live.length;
  }));
  registerHandler("gm.updateActor", gmOnly(async ({ uuid, changes }) => {
    const a = await resolveActor(uuid);
    if (!a) return false;
    await a.update(changes);
    return true;
  }));
  registerHandler("gm.toggleStatus", gmOnly(async ({ uuid, statusId, active }) => {
    const a = await resolveActor(uuid);
    if (!a) return false;
    await a.toggleStatusEffect(statusId, { active });
    return true;
  }));
  registerHandler("gm.updateToken", gmOnly(async ({ uuid, changes, options }) => {
    const t = await foundry.utils.fromUuid(uuid);
    if (!t) return false;
    await t.update(changes, { ...(options ?? {}) });   // контекст — всегда новый объект
    return true;
  }));
}

