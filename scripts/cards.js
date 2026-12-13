// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — карточки проверок в стиле dnd5e / MIDI
//
//  Действие (Захват, Толчок, Засада…) создаёт одну карточку в чате:
//    шапка с иконкой и названием, сворачиваемое описание правила,
//    по кнопке на каждую сторону проверки, пилюли внизу.
//  Кнопку стороны жмёт её владелец (ГМ — любую). Открывается родное окно
//  броска dnd5e (Преимущество / Обычный / Помеха, ситуационный бонус,
//  режим броска); бросок не создаёт своё сообщение — результат
//  появляется прямо в карточке. Когда все бросили — развязка (resolver
//  действия) на клиенте «хозяина» карточки, итог дописывается в неё же.
//
//  Хозяин карточки — активный ГМ (иначе автор). Все записи идут через него
//  по очереди: две стороны, бросившие одновременно, не затрут друг друга,
//  а игрок может дописать бросок в карточку, которую создал не он.
//
//  Состояние: flags.bg3-hud.card = {
//    action, title, subtitle, img, desc, pills[], dc, auto, autoReason,
//    sides: { a: Side, d?: Side }, params: {...}, status, result
//  }
//  Side = { role, tokenUuid, actorUuid, name, img, opts:[{skill}|{ability}], rolled }
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, LOG, WARN, ERR, esc, setting } from "./config.js";
import * as N from "./net.js";

const FLAG = MODULE_ID;
const resolvers = new Map();

/** Развязка действия: fn(state, { success, tie }) → { lines: [], tone? } */
export function registerResolver(action, fn) { resolvers.set(action, fn); }

// ── навыки и характеристики ─────────────────────────────────────────────

const v41 = () => foundry.utils.isNewerVersion(game.system.version, "4.0.99");

export function skillLabel(k) {
  const v = CONFIG.DND5E?.skills?.[k];
  return game.i18n.localize(v?.label ?? v ?? k);
}
export function abilityLabel(k) {
  const v = CONFIG.DND5E?.abilities?.[k];
  return game.i18n.localize(v?.label ?? v ?? k);
}
export function optLabel(o) { return o.skill ? skillLabel(o.skill) : abilityLabel(o.ability); }
export function optMod(actor, o) {
  if (!actor) return 0;
  if (o.skill) { const s = actor.system.skills?.[o.skill]; return Number(s?.total ?? s?.mod ?? 0); }
  return Number(actor.system.abilities?.[o.ability]?.mod ?? 0);
}
export const signed = (n) => (n >= 0 ? `+${n}` : `${n}`);
export function bestOption(actor, opts) {
  return opts.reduce((b, o) => (optMod(actor, o) > optMod(actor, b) ? o : b), opts[0]);
}

/**
 * Бросок проверки без отдельного сообщения в чат.
 * mode: "adv" | "normal" | "dis" — бросок сразу, без окна dnd5e;
 * без mode: configure === false — без окна, иначе окно dnd5e.
 */
export async function rollOpt(actor, opt, { event = null, configure, mode = null } = {}) {
  const adv = mode === "adv", dis = mode === "dis";
  if (mode) configure = false;
  let res;
  if (v41()) {
    const dialog = configure === false ? { configure: false } : {};
    const cfg = { event: mode ? null : event };
    if (mode) { cfg.advantage = adv; cfg.disadvantage = dis; }
    res = opt.skill
      ? await actor.rollSkill({ ...cfg, skill: opt.skill }, dialog, { create: false })
      : await actor.rollAbilityCheck({ ...cfg, ability: opt.ability }, dialog, { create: false });
  } else {
    const o = { event: mode ? null : event, chatMessage: false, fastForward: configure === false, advantage: adv, disadvantage: dis };
    res = opt.skill ? await actor.rollSkill(opt.skill, o) : await actor.rollAbilityTest(opt.ability, o);
  }
  return (Array.isArray(res) ? res[0] : res) ?? null;
}

/**
 * Окно перед броском: выбор проверки (если вариантов больше одного) и
 * Преимущество / Обычный / Помеха. → { opt, mode } | null (закрыли)
 */
export async function askRoll(actor, opts, { title, name } = {}) {
  const many = opts.length > 1;
  const list = many ? `<p>Какой проверкой?</p>` + opts.map((o, i) =>
    `<label class="bg3hud-radio"><input type="radio" name="opt" value="${i}" ${i === 0 ? "checked" : ""}> ${esc(optLabel(o))} <b>${signed(optMod(actor, o))}</b></label>`).join("")
    : `<p>${esc(optLabel(opts[0]))} <b>${signed(optMod(actor, opts[0]))}</b></p>`;
  const pick = (mode) => (ev, button) => ({ mode, idx: Number(button.form?.elements?.opt?.value ?? 0) || 0 });
  const res = await foundry.applications.api.DialogV2.wait({
    window: { title: `${title ?? "Проверка"}: ${name ?? actor.name}` },
    classes: ["bg3hud-rolldlg"],
    content: `<div class="bg3hud-form">${list}</div>`,
    buttons: [
      { action: "adv", label: "Преимущество", icon: "fas fa-angles-up", callback: pick("adv") },
      { action: "normal", label: "Обычный", icon: "fas fa-dice-d20", default: true, callback: pick("normal") },
      { action: "dis", label: "Помеха", icon: "fas fa-angles-down", callback: pick("dis") }
    ],
    rejectClose: false
  });
  if (!res || typeof res !== "object") return null;
  return { opt: opts[res.idx] ?? opts[0], mode: res.mode };
}

// ── отрисовка ──────────────────────────────────────────────────────────

function sideButtonLabel(side, actor) {
  const opts = side.opts.map(o => `${optLabel(o)}${actor ? ` ${signed(optMod(actor, o))}` : ""}`).join(" / ");
  return opts;
}

function rolledHtml(r) {
  const mode = r.adv ? "Преимущество" : r.dis ? "Помеха" : "";
  const cls = r.crit ? "critical" : r.fumble ? "fumble" : "";
  return `<div class="bg3hud-rolled ${cls}">
    <div class="bg3hud-rolled-head"><span>${esc(r.label)}</span>${mode ? `<span class="bg3hud-mode">${mode}</span>` : ""}</div>
    ${r.html}
  </div>`;
}

function sideHtml(st, key) {
  const s = st.sides[key];
  if (!s) return "";
  const body = s.rolled
    ? rolledHtml(s.rolled)
    : st.status === "done"
      ? `<div class="bg3hud-skip">без броска</div>`
      : `<div class="card-buttons bg3hud-card-buttons">
           <button type="button" data-bg3-roll="${key}"><i class="fas fa-dice-d20"></i> ${esc(sideButtonLabel(s, s._actorForLabel))}</button>
         </div>
         <div class="bg3hud-wait" data-bg3-wait="${key}"><i class="fas fa-hourglass-half"></i> Ждём бросок: ${esc(s.name)}</div>`;
  return `<div class="bg3hud-side" data-side="${key}">
    <div class="bg3hud-side-head">
      <img src="${esc(s.img)}" alt="">
      <span class="bg3hud-side-name">${esc(s.name)}</span>
      <span class="bg3hud-side-role">${esc(s.role)}</span>
    </div>
    ${body}
  </div>`;
}

export function renderCard(st) {
  const hasD = !!st.sides.d;
  const hasA = !!st.sides.a;
  const middle = !hasA ? "" : hasD
    ? `<div class="bg3hud-vs"><span>против</span></div>`
    : st.dc != null ? `<div class="bg3hud-vs"><span>Сл ${st.dc}</span></div>` : "";
  const res = st.result;
  const resultHtml = res ? `<div class="bg3hud-result ${res.tone ?? ""}">
      ${res.headline ? `<div class="bg3hud-result-head">${res.headline}</div>` : ""}
      ${(res.lines ?? []).map(l => `<p>${l}</p>`).join("")}
    </div>` : "";
  const autoHtml = st.auto ? `<div class="bg3hud-auto"><i class="fas fa-bolt"></i> ${esc(st.autoReason ?? "Автоуспех")}</div>` : "";

  return `<div class="dnd5e2 chat-card item-card bg3hud-chat" data-bg3-card="${esc(st.action)}">
    <section class="card-header description bg3hud-collapsed">
      <header class="summary bg3hud-toggle">
        <img class="gold-icon" src="${esc(st.img)}" alt="">
        <div class="name-stacked border">
          <span class="title">${esc(st.title)}</span>
          <span class="subtitle">${esc(st.subtitle ?? "")}</span>
        </div>
        <i class="fas fa-chevron-down fa-fw"></i>
      </header>
      <section class="details card-content bg3hud-desc"><div class="wrapper">${st.desc ?? ""}</div></section>
    </section>
    ${st.intro ? `<div class="bg3hud-intro">${st.intro}</div>` : ""}
    ${autoHtml}
    ${hasA ? `<div class="bg3hud-sides ${hasD ? "two" : "one"}">
      ${sideHtml(st, "a")}
      ${middle}
      ${sideHtml(st, "d")}
    </div>` : ""}
    ${resultHtml}
    <ul class="card-footer pills unlist">
      ${(st.pills ?? []).map(p => `<li class="pill"><span class="label">${esc(p)}</span></li>`).join("")}
    </ul>
  </div>`;
}

// ── кто пишет в карточку ───────────────────────────────────────────────

function authorityFor(msg) {
  const gm = N.activeGM();
  if (gm) return gm;
  const author = msg.author ?? msg.user;
  return author?.active ? author : game.user;
}

const queues = new Map();
function inQueue(key, fn) {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(fn).catch(e => ERR("карточка", e));
  queues.set(key, next);
  next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}

function isComplete(st) {
  if (st.auto) return true;
  return Object.values(st.sides).every(s => !s || s.rolled);
}

async function resolveState(st) {
  const a = st.sides.a?.rolled, d = st.sides.d?.rolled;
  let success = null, tie = false;
  if (st.auto) success = true;
  else if (st.sides.d) { success = a.total > d.total; tie = a.total === d.total; }   // ничья — всё как было
  else if (st.dc != null) success = a.total >= st.dc;
  let out = {};
  try {
    out = (await resolvers.get(st.action)?.(st, { success, tie })) ?? {};
  } catch (e) {
    ERR(`развязка «${st.action}» упала`, e);
    out = { lines: [`<i>Ошибка развязки: ${esc(e.message)}. Примените результат вручную.</i>`] };
  }
  st.status = "done";
  st.result = {
    success, tie,
    headline: out.headline ?? (success === true ? "Успех" : success === false ? (tie ? "Ничья — всё остаётся как было" : "Неудача") : ""),
    lines: out.lines ?? [],
    tone: out.tone ?? (success === true ? "ok" : success === false ? "fail" : "")
  };
}

function cleanState(st) {
  const c = foundry.utils.deepClone(st);
  for (const s of Object.values(c.sides)) if (s) delete s._actorForLabel;
  return c;
}

async function writeCard(msg, st) {
  await msg.update({ content: renderCard(st), [`flags.${FLAG}.card`]: cleanState(st) });
}

// Хозяин карточки: записать бросок стороны, при необходимости — развязка
N.registerHandler("card.roll", async ({ msgId, side, rolled }) => inQueue(msgId, async () => {
  const msg = game.messages.get(msgId);
  const st = foundry.utils.deepClone(msg?.getFlag(FLAG, "card") ?? null);
  if (!st || st.status === "done" || !st.sides[side] || st.sides[side].rolled) return false;
  st.sides[side].rolled = rolled;
  LOG(`карточка «${st.title}»: ${st.sides[side].name} — ${rolled.total}`);
  if (isComplete(st)) await resolveState(st);
  await writeCard(msg, st);
  return true;
}));

// Хозяин карточки: бросить за NPC автоматически (настройка «NPC бросают сами»)
N.registerHandler("card.autoRoll", async ({ msgId, side }) => {
  const msg = game.messages.get(msgId);
  const st = msg?.getFlag(FLAG, "card");
  const s = st?.sides?.[side];
  if (!s || s.rolled) return false;
  const actor = await sideActor(s);
  if (!actor) return false;
  const opt = bestOption(actor, s.opts);
  const roll = await rollOpt(actor, opt, { configure: false });
  if (!roll) return false;
  const rolled = await packRoll(roll, opt);
  return N.call(game.user.id, "card.roll", { msgId, side, rolled });
});

export async function sideActor(s) {
  const doc = s.tokenUuid ? await foundry.utils.fromUuid(s.tokenUuid) : null;
  return doc?.actor ?? (s.actorUuid ? await foundry.utils.fromUuid(s.actorUuid) : null);
}
export async function sideToken(s) {
  return s?.tokenUuid ? await foundry.utils.fromUuid(s.tokenUuid) : null;
}
export function sideActorSync(s) {
  try {
    const doc = s.tokenUuid ? foundry.utils.fromUuidSync(s.tokenUuid) : null;
    return doc?.actor ?? (s.actorUuid ? foundry.utils.fromUuidSync(s.actorUuid) : null);
  } catch { return null; }
}

async function packRoll(roll, opt, mode = null) {
  const d20 = roll.d20 ?? roll.dice?.[0];
  const nat = d20?.total ?? null;
  return {
    total: Number(roll.total),
    label: optLabel(opt),
    key: opt.skill ?? opt.ability,
    html: await roll.render(),
    adv: !!roll.hasAdvantage || (mode === "adv" && roll.hasAdvantage === undefined),
    dis: !!roll.hasDisadvantage || (mode === "dis" && roll.hasDisadvantage === undefined),
    crit: nat === 20,
    fumble: nat === 1,
    by: game.user.name
  };
}

// ── создание ───────────────────────────────────────────────────────────

/**
 * Создать карточку. Если исход известен сразу (цель недееспособна) — она
 * создаётся уже с развязкой.
 */
export async function createCard(st, { actor, token, whisper = null } = {}) {
  st.sides ??= {};
  for (const s of Object.values(st.sides)) if (s) { s.rolled = null; s._actorForLabel = sideActorSync(s); }
  if (st.result) st.status = "done";                  // информационная карточка — итог уже известен
  else {
    st.status = "pending";
    if (isComplete(st)) await resolveState(st);
  }
  const data = {
    speaker: ChatMessage.getSpeaker({ actor, token: token?.document ?? token }),
    content: renderCard(st),
    flags: { [FLAG]: { card: cleanState(st) } }
  };
  if (whisper) data.whisper = whisper;
  const msg = await ChatMessage.create(data);
  // NPC бросают сами — по настройке
  if (msg && st.status !== "done" && setting("npcAutoRoll")) {
    for (const [key, s] of Object.entries(st.sides)) {
      const a = s && sideActorSync(s);
      if (a && !a.hasPlayerOwner) {
        const auth = authorityFor(msg);
        N.call(auth?.id, "card.autoRoll", { msgId: msg.id, side: key }).catch(e => WARN("автоброс NPC", e));
      }
    }
  }
  return msg;
}

/** Карточка без бросков: шапка + текст итога. */
export function infoCard({ actor, token, action, title, subtitle, img, desc, lines, tone = "", headline = "", pills = [], whisper = null }) {
  return createCard({
    action, title, subtitle, img, desc, pills, sides: {},
    result: { lines, tone, headline }
  }, { actor, token, whisper });
}

export const gmIds = () => game.users.filter(u => u.isGM).map(u => u.id);

// ── клики в чате ───────────────────────────────────────────────────────

const rolling = new Set();

async function onRollClick(msg, key, event) {
  const lock = `${msg.id}:${key}`;
  if (rolling.has(lock)) return;
  rolling.add(lock);
  try {
    const st = msg.getFlag(FLAG, "card");
    const s = st?.sides?.[key];
    if (!s || s.rolled || st.status === "done") return;
    const actor = await sideActor(s);
    if (!actor?.isOwner) return ui.notifications.warn("BG3 HUD: этот бросок делает владелец персонажа");

    // Shift / Alt / Ctrl — сразу обычный / преимущество / помеха лучшим навыком, без окна
    let choice;
    if (event?.shiftKey || event?.altKey || event?.ctrlKey || event?.metaKey) {
      choice = { opt: bestOption(actor, s.opts), mode: event.shiftKey ? "normal" : event.altKey ? "adv" : "dis" };
    } else {
      choice = await askRoll(actor, s.opts, { title: st.title, name: s.name });
      if (!choice) return;
    }
    const opt = choice.opt;
    const roll = await rollOpt(actor, opt, { mode: choice.mode });
    if (!roll) return;
    if (game.dice3d) {
      try { await game.dice3d.showForRoll(roll, game.user, true); } catch (e) { WARN("Dice So Nice", e); }
    }
    const rolled = await packRoll(roll, opt, choice.mode);
    await N.call(authorityFor(msg)?.id, "card.roll", { msgId: msg.id, side: key, rolled });
  } catch (e) {
    ERR("бросок из карточки", e);
    ui.notifications.error(`BG3 HUD: ${e.message}`);
  } finally {
    rolling.delete(lock);
  }
}

export function registerCardHooks() {
  Hooks.on("renderChatMessageHTML", (msg, html) => {
    const st = msg.getFlag?.(FLAG, "card");
    if (!st) return;
    const root = html?.[0] ?? html;
    const card = root?.querySelector?.(".bg3hud-chat");
    if (!card) return;

    card.querySelector(".bg3hud-toggle")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      card.querySelector(".card-header")?.classList.toggle("bg3hud-collapsed");
    });

    for (const btn of card.querySelectorAll("[data-bg3-roll]")) {
      const key = btn.dataset.bg3Roll;
      const s = st.sides?.[key];
      const actor = s && sideActorSync(s);
      const mine = !!actor?.isOwner;
      const wait = card.querySelector(`[data-bg3-wait="${key}"]`);
      if (mine) {
        if (actor) btn.innerHTML = `<i class="fas fa-dice-d20"></i> ${esc(sideButtonLabel(s, actor))}`;
        wait?.remove();
        btn.addEventListener("click", (ev) => { ev.preventDefault(); onRollClick(msg, key, ev); });
      } else {
        btn.closest(".card-buttons")?.remove();
      }
    }
    for (const w of card.querySelectorAll("[data-bg3-wait]")) {
      if (!st.sides?.[w.dataset.bg3Wait]) w.remove();
    }
  });
}
