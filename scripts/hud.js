// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — интерфейс внизу экрана
//  Портрет + HP | счётчик действий + ячейки | хотбар | оружие | ход/отдых
//  Эффекты — строкой над хотбаром.
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, CFG, L, ROMAN, LOG, ERR, esc, setting } from "./config.js";
import * as E from "./economy.js";
import { getLayout, getGridSize, setGridSize, saveSlots, resolveEntry, entryFromDrop, autoPopulate, clearLayout, cellKey, weaponKey } from "./layout.js";
import { ActorConfigApp } from "./actor-config.js";
import { runAction, actionTooltip, hasCunning } from "./actions.js";
import { ActionLibraryApp } from "./library.js";
import { addBaseActions } from "./layout.js";
import { TileConfigApp, runTile, tileTooltip, tileAvailable, firstFreeCell, defaultTile } from "./tiles.js";

const ITEM_TOOLTIP_CLASS = "dnd5e2 dnd5e-tooltip item-tooltip";
const DRAG_TYPE = "bg3hud";

// ── внешние кнопки боковой панели (v1.11) ──────────────────────────────
// Другие модули добавляют свои кнопки рядом с отдыхом/библиотекой:
//   api.registerSideButton({ id, order, render(ctx), onClick(ctx) })
// render возвращает null (кнопки нет) или { icon | img, tooltip, badge, active, disabled, cls }.
const SIDE_BUTTONS = new Map();

export function registerSideButton(def) {
  if (!def?.id || typeof def.render !== "function") throw new Error("registerSideButton: нужны id и render()");
  SIDE_BUTTONS.set(String(def.id), def);
  globalThis.BG3HUD?.hud?.requestRender();
  return String(def.id);
}

export function unregisterSideButton(id) {
  const had = SIDE_BUTTONS.delete(String(id));
  if (had) globalThis.BG3HUD?.hud?.requestRender();
  return had;
}

function tooltipFor(uuid) {
  return esc(`<section class="loading" data-uuid="${uuid}"><i class="fas fa-spinner fa-spin-pulse"></i></section>`);
}

export class BG3Hud {
  constructor() {
    this.actor = null;
    this.token = null;
    this.root = null;
    this._timer = null;
    this._dragging = false;
    this._pending = false;
    this._dropHandled = false;
    this._autoTried = new Set();
    this._menu = null;
  }

  // ── жизненный цикл ────────────────────────────────────────────────────

  init() {
    this.root = document.createElement("div");
    this.root.id = "bg3-hud";
    this.root.classList.add("bg3-hud", "hidden");
    document.body.appendChild(this.root);
    this._fitObserver = new ResizeObserver(() => this._fit());
    this._fitObserver.observe(this.root);
    window.addEventListener("resize", () => this._fit());
    this._bindEvents();
    this._registerHooks();
    this.applyStyle();
    this.refreshTarget();
    LOG("HUD создан");
  }

  get enabled() { return !!setting("enabled"); }

  async toggle(state) {
    const next = state ?? !this.enabled;
    await game.settings.set(MODULE_ID, "enabled", next);
    const tool = ui.controls?.controls?.find(c => c.name === "token")?.tools?.find(t => t.name === "bg3hud");
    if (tool) { tool.active = next; ui.controls.render(); }
    this.requestRender();
  }

  refreshTarget() {
    const controlled = canvas?.tokens?.controlled ?? [];
    let token = controlled.length === 1 ? controlled[0] : null;
    let actor = token?.actor ?? null;
    if (!actor && controlled.length === 0 && setting("fallbackCharacter") && game.user.character) {
      actor = game.user.character;
      token = actor.getActiveTokens(false, false)[0] ?? null;
    }
    if (actor && !actor.isOwner) { actor = null; token = null; }
    this.actor = actor;
    this.token = token;
    this.requestRender();
  }

  requestRender() {
    if (this._dragging) { this._pending = true; return; }
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.render().catch(e => ERR("render", e)), CFG.RENDER_DEBOUNCE_MS);
  }

  _sizeResources() {
    // Масштабируем только ресурсы. Подбираем минимум строк с читаемыми значками.
    const bar = this.root.querySelector(".bg3-topline");
    const strip = bar.querySelector(".bg3-strip");
    const width = bar.clientWidth;
    if (!width) return;
    const widths = [...strip.querySelectorAll(".bg3-eco-group,.bg3-move,.bg3-slot-group")]
      .map(el => el.offsetWidth);
    const countRows = scale => {
      let rows = 1, used = 0;
      for (const w of widths) {
        if ((used + w) * scale > width - 2) { rows++; used = 0; }
        used += w;
      }
      return rows;
    };
    const rows = countRows(0.78);
    let scale = 1;
    while (scale > 0.78 && countRows(scale) > rows) scale = Math.round((scale - 0.01) * 100) / 100;
    strip.style.zoom = String(scale);
  }

  _fit() {
    const { offsetWidth: w, offsetHeight: h, style } = this.root;
    if (!w || !h) return;
    const available = window.innerWidth - 32;
    const scale = Math.min((setting("scale") ?? 100) / 100, available / w,
      (window.innerHeight - (setting("bottomOffset") ?? 8) - 16) / h);
    const limit = Math.max(0, (available - w * scale) / 2);
    style.setProperty("--bg3-scale", Math.max(0.01, scale));
    style.setProperty("--bg3-shift", Math.min(limit, Math.max(-limit, setting("horizontalOffset") ?? 0)) + "px");
  }

  applyStyle() {
    if (!this.root) return;
    const st = this.root.style;
    this._fit();
    st.setProperty("--bg3-bottom", `${setting("bottomOffset") ?? 8}px`);

    this.root.classList.toggle("show-names", !!setting("showItemNames"));
    const visible = this.enabled && !!this.actor;
    const mode = setting("hideMacroBar");
    document.body.classList.toggle("bg3hud-hide-macrobar", mode === "always" || (mode === "visible" && visible));
  }

  // ── хуки Foundry ──────────────────────────────────────────────────────

  _isMine(doc) {
    if (!this.actor || !doc) return false;
    const uuid = this.actor.uuid;
    if (doc.uuid === uuid) return true;
    const p = doc.parent;
    if (p?.uuid === uuid) return true;
    if (p?.parent?.uuid === uuid) return true;           // эффект на предмете актора
    return false;
  }

  _registerHooks() {
    const rr = () => this.requestRender();
    const mine = (doc) => { if (this._isMine(doc)) rr(); };

    Hooks.on("controlToken", () => this.refreshTarget());
    Hooks.on("canvasReady", () => this.refreshTarget());
    Hooks.on("updateActor", mine);
    Hooks.on("updateActorDelta", (delta) => { if (delta.parent && delta.parent === this.token?.document) rr(); });
    Hooks.on("updateToken", (doc, changes, options) => {
      if (doc !== this.token?.document) return;
      if ("x" in changes || "y" in changes) this._startLiveMove(doc, options);
      rr();
    });
    Hooks.on("deleteToken", (doc) => { if (doc === this.token?.document) this.refreshTarget(); });
    for (const h of ["createItem", "updateItem", "deleteItem", "createActiveEffect", "updateActiveEffect", "deleteActiveEffect"]) {
      Hooks.on(h, mine);
    }
    for (const h of ["createCombat", "updateCombat", "deleteCombat", "combatStart", "createCombatant", "updateCombatant", "deleteCombatant"]) {
      Hooks.on(h, rr);
    }
    Hooks.on("bg3hud.economyChanged", (actor) => { if (actor?.uuid === this.actor?.uuid) rr(); });
    Hooks.on("updateUser", (user, changes) => { if (user.isSelf && "character" in changes) this.refreshTarget(); });
  }

  // ── рендер ────────────────────────────────────────────────────────────

  async render() {
    this.applyStyle();
    const actor = this.actor;
    const show = this.enabled && !!actor;
    this.root.classList.toggle("hidden", !show);
    this._closeMenu();
    if (!show) { this.root.innerHTML = ""; return; }

    const layout = getLayout(actor);
    if (!layout.init && actor.isOwner && !this._autoTried.has(actor.uuid)) {
      this._autoTried.add(actor.uuid);
      await autoPopulate(actor, { reset: true });      // вызовет повторный рендер
      return;
    }

    const snap = E.snapshot(actor);
    const ctx = { actor, snap, layout, cfg: E.getConfig(actor) };
    const prevAnim = this._animActor === actor.uuid ? this._captureAnim() : {};
    if (this._animActor !== actor.uuid) this._group = "all";
    this._animActor = actor.uuid;
    this.root.innerHTML = `
      ${this._htmlEffects(ctx)}
      <div class="bg3-main">
        ${this._htmlPortrait(ctx)}
        ${this._htmlWeapons(ctx)}
        <section class="bg3-center">
          <div class="bg3-topline" data-zone="economy">
            <div class="bg3-strip">
              ${this._htmlEconomy(ctx)}
              ${this._htmlSlots(ctx)}
            </div>
          </div>
          ${this._htmlGrid(ctx)}
          <div class="bg3-tabs" role="group" aria-label="Фильтр ячеек">
            ${Object.entries({all:"Все", common:"Общие", spell:"Заклинания", gear:"Предметы", custom:"Свои"})
              .map(([id,label]) => `<button type="button" data-action="focusGroup" data-group="${id}">${label}</button>`).join("")}
          </div>
        </section>
        ${this._htmlSide(ctx)}
      </div>`;
    this._sizeResources();
    this._focusGroup(this._group);
    this._fit();
    this._playAnim(prevAnim);
    this._liveMoveFrame();          // идёт движение — сразу вернуть полосе текущее значение
  }

  // ── плавные полосы (передвижение, HP) ─────────────────────────────────
  // Перед перерисовкой снимаем то, что СЕЙЧАС на экране (в т.ч. посреди
  // анимации), после — ведём полосу и число от старого значения к новому.

  _captureAnim() {
    const out = {};
    for (const el of this.root.querySelectorAll("[data-anim]")) {
      const fill = el.querySelector(".bg3-anim-fill");
      if (!fill) continue;
      const w = el.getBoundingClientRect().width;
      const pct = fill.matches("circle") ? 100 - parseFloat(getComputedStyle(fill).strokeDashoffset)
        : w ? (fill.getBoundingClientRect().width / w) * 100 : Number(fill.dataset.pct);
      const num = el.querySelector(".bg3-anim-num");
      out[el.dataset.anim] = { pct, num: num ? Number(num.dataset.shown ?? num.dataset.value) : null };
    }
    return out;
  }

  _animDuration(kind, from, to) {
    if (kind !== "move") return 450;
    // скорость токена в v12 — около 6 клеток в секунду; полоса идёт вместе с токеном
    const gridDist = Number(canvas?.scene?.grid?.distance) || 5;
    const cells = Math.abs((to ?? 0) - (from ?? 0)) / gridDist;
    return Math.round(Math.min(3000, Math.max(300, (cells / 6) * 1000)));
  }

  // ── передвижение в такт токену ────────────────────────────────────────
  // Запись потраченного в персонажа идёт через сервер и приходит с задержкой,
  // поэтому полосу ведём сами: на updateToken запоминаем старт/цель, дальше
  // каждый кадр смотрим, где токен РЕАЛЬНО нарисован (token.x/y анимируется,
  // document.x/y — уже цель). Полоса убывает пропорционально пройденному пути:
  // начинается с первого кадра движения и заканчивается вместе с ним.

  _startLiveMove(doc, options) {
    try {
      if (E.ignoreMove(options)) return;
      const tok = this.token;
      if (!tok || !this.actor || doc.parent !== canvas.scene) return;
      const snap = E.snapshot(this.actor);
      if (!snap.movement.tracked || !snap.isTurn || !(snap.movement.max > 0)) return;

      // старт — где токен нарисован сейчас (анимация ещё не сделала ни кадра);
      // если прошлое движение не доиграло — продолжаем от текущей точки
      const start = { x: tok.x, y: tok.y };
      const target = { x: doc.x, y: doc.y };
      const px = Math.hypot(target.x - start.x, target.y - start.y);
      if (px < 1) return;
      const g = canvas.grid;
      const ox = (doc.width * (g.sizeX ?? g.size)) / 2, oy = (doc.height * (g.sizeY ?? g.size)) / 2;
      const dist = Number(g.measurePath([{ x: start.x + ox, y: start.y + oy }, { x: target.x + ox, y: target.y + oy }])?.distance) || 0;

      const num = this.root.querySelector(".bg3-move .bg3-anim-num");
      const fromLeft = this._liveMove ? this._liveMove.current
        : num ? Number(num.dataset.shown ?? num.dataset.value) : snap.movement.left;
      this._liveMove = {
        tokenId: doc.id, start, target, px,
        fromLeft, toLeft: Math.max(0, fromLeft - dist), current: fromLeft,
        max: snap.movement.max, units: snap.movement.units,
        t0: performance.now()
      };
      if (!this._liveRaf) this._liveRaf = requestAnimationFrame(() => this._liveMoveTick());
    } catch (e) { ERR("анимация передвижения", e); this._liveMove = null; }
  }

  _liveMoveTick() {
    this._liveRaf = null;
    const lm = this._liveMove;
    if (!lm) return;
    const tok = this.token;
    let k = 1;
    if (tok && tok.id === lm.tokenId) {
      k = Math.hypot(tok.x - lm.start.x, tok.y - lm.start.y) / lm.px;
      if (Math.hypot(tok.x - lm.target.x, tok.y - lm.target.y) < 0.5) k = 1;
    }
    if (performance.now() - lm.t0 > 10000) k = 1;               // страховка: анимацию прервали
    k = Math.max(0, Math.min(1, k));
    lm.current = lm.fromLeft + (lm.toLeft - lm.fromLeft) * k;
    this._liveMoveFrame();
    if (k >= 1) {
      this._liveMove = null;
      this.requestRender();                                       // сверить с записанным значением
    } else {
      this._liveRaf = requestAnimationFrame(() => this._liveMoveTick());
    }
  }

  _setFill(fill, pct) {
    if (fill.matches("circle")) fill.style.strokeDashoffset = String(100 - Math.max(0, Math.min(100, pct)));
    else fill.style.width = `${pct}%`;
  }

  _liveMoveFrame() {
    const lm = this._liveMove;
    if (!lm) return;
    const bar = this.root.querySelector(".bg3-move");
    if (!bar) return;
    const fill = bar.querySelector(".bg3-anim-fill");
    const num = bar.querySelector(".bg3-anim-num");
    const max = Number(fill?.dataset.max) || lm.max;
    if (fill) {
      fill.style.transition = "none";
      this._setFill(fill, max ? Math.max(0, Math.min(100, (lm.current / max) * 100)) : 0);
    }
    if (num) {
      const shown = Math.round(lm.current);
      num.dataset.shown = lm.current;
      num.textContent = `${shown}${num.dataset.suffix ?? ""}`;
    }
  }

  _playAnim(prev) {
    const gen = (this._animGen = (this._animGen ?? 0) + 1);
    for (const el of this.root.querySelectorAll("[data-anim]")) {
      const kind = el.dataset.anim;
      if (kind === "move" && this._liveMove) continue;   // полосу ведёт движение токена
      const p = prev[kind];
      const fill = el.querySelector(".bg3-anim-fill");
      if (!p || !fill) continue;
      const target = Number(fill.dataset.pct);
      const num = el.querySelector(".bg3-anim-num");
      const toNum = num ? Number(num.dataset.value) : null;
      if (Math.abs(p.pct - target) < 0.3 && p.num === toNum) continue;
      const dur = this._animDuration(kind, p.num, toNum);
      const ease = kind === "move" ? "linear" : "ease-out";
      fill.style.transition = "none";
      this._setFill(fill, p.pct);
      fill.getBoundingClientRect(); // зафиксировать старт перехода для HTML и SVG
      fill.style.transition = `${fill.matches("circle") ? "stroke-dashoffset" : "width"} ${dur}ms ${ease}`;
      this._setFill(fill, target);
      if (num && p.num != null && Number.isFinite(p.num) && p.num !== toNum) {
        const from = p.num, suffix = num.dataset.suffix ?? "", t0 = performance.now();
        const step = (now) => {
          if (gen !== this._animGen || !num.isConnected) return;
          const k = Math.min(1, (now - t0) / dur);
          const v = from + (toNum - from) * k;
          const shown = k < 1 ? Math.round(v) : toNum;
          num.dataset.shown = shown;
          num.textContent = `${shown}${suffix}`;
          if (k < 1) requestAnimationFrame(step);
        };
        num.dataset.shown = from;
        num.textContent = `${Math.round(from)}${suffix}`;
        requestAnimationFrame(step);
      }
    }
  }

  // ── портрет ───────────────────────────────────────────────────────────

  _portraitImg(actor) {
    const tokenImg = this.token?.document?.texture?.src ?? actor.prototypeToken?.texture?.src;
    const actorImg = actor.img && !actor.img.includes("mystery-man") ? actor.img : null;
    return setting("portraitSource") === "token" ? (tokenImg ?? actorImg) : (actorImg ?? tokenImg ?? "icons/svg/mystery-man.svg");
  }

  _htmlPortrait({ actor }) {
    const attr = actor.system.attributes ?? {};
    const hp = attr.hp ?? {};
    const max = Number(hp.effectiveMax ?? hp.max) || 0;
    const val = Math.max(0, Number(hp.value) || 0);
    const temp = Number(hp.temp) || 0;
    const pct = max ? Math.min(100, (val / max) * 100) : 0;
    const tpct = max ? Math.min(100 - pct, (temp / max) * 100) : 0;
    const ac = attr.ac?.value;
    const dying = actor.type === "character" && max > 0 && val === 0;
    const death = attr.death ?? {};
    const dpips = (n, cls) => Array.from({ length: 3 }, (_, i) => `<span class="bg3-dpip ${cls} ${i < n ? "on" : ""}"></span>`).join("");
    const hpState = pct > 50 ? "ok" : pct > 25 ? "hurt" : "bad";

    return `
      <section class="bg3-portrait-wrap">
        <div class="bg3-portrait" data-action="portrait" data-tooltip="${esc(actor.name)}">
          <img src="${esc(this._portraitImg(actor))}" draggable="false">
          ${ac != null ? `<div class="bg3-ac" data-tooltip="Класс доспеха"><span>${ac}</span></div>` : ""}
          <button type="button" class="bg3-gear" data-action="config" data-tooltip="${esc(L.settings)}"><i class="fas fa-cog"></i></button>
        </div>
        ${dying ? `
          <div class="bg3-death">
            <div class="bg3-dside">${dpips(death.success ?? 0, "ok")}</div>
            <button type="button" class="bg3-skull" data-action="death" data-tooltip="${esc(L.deathSave)}"><i class="fas fa-skull"></i></button>
            <div class="bg3-dside">${dpips(death.failure ?? 0, "bad")}</div>
          </div>` : `
          <div class="bg3-hp ${hpState}" data-anim="hp">
            <div class="bg3-hp-fill bg3-anim-fill" data-pct="${pct}" style="width:${pct}%"></div>
            <div class="bg3-hp-temp" style="left:${pct}%;width:${tpct}%"></div>
            <span>${val}${temp ? ` <em>+${temp}</em>` : ""} / ${max}</span>
          </div>`}
      </section>`;
  }

  // ── счётчик действий ──────────────────────────────────────────────────

  _pips(key, res, base, color, { extraCls = "" } = {}) {
    const title = `${L[key] ?? key}: ${res.left}/${res.max}`;
    if (res.max <= 0) {
      return `<span class="bg3-pip bg3-pip-${key} spent" style="--c:${color}" data-tooltip="${esc(title)}"></span>`;
    }
    if (res.max > CFG.MAX_PIPS) {
      return `<span class="bg3-count" data-pip="${esc(key)}" data-avail="${res.left > 0}"
                data-tooltip="${esc(title)}<br><i>ЛКМ — потратить, ПКМ — вернуть</i>">${res.left}</span>`;
    }
    let out = "";
    for (let i = 0; i < res.max; i++) {
      const avail = i < res.left;
      out += `<span class="bg3-pip bg3-pip-${key} ${avail ? "" : "spent"} ${i >= base ? "extra" : ""} ${extraCls}" style="--c:${color}"
                data-pip="${key}" data-avail="${avail}" data-tooltip="${esc(title)}<br><i>${L.pipHint}</i>"></span>`;
    }
    return out;
  }

  _htmlMovement({ movement: m, inCombat }) {
    if (!m?.tracked || !(m.max > 0)) return "";
    const pct = Math.max(0, Math.min(100, m.left * 100 / m.max));
    const tip = `${L.movement}: ${m.left}/${m.max} ${m.units}${m.dashes ? `<br>Рывок ×${m.dashes}` : ""}<br><i>ЛКМ — изменить</i>`;
    const attrs = `class="bg3-anim-fill" data-pct="${pct}" data-max="${m.max}"`;
    const meter = inCombat
      ? `<svg viewBox="0 0 100 100" aria-hidden="true">
           <circle cx="50" cy="50" r="46"/>
           <circle cx="50" cy="50" r="46" ${attrs} pathLength="100" stroke-dasharray="100 100"
             transform="rotate(-90 50 50)" style="stroke-dashoffset:${100 - pct}"/>
         </svg>`
      : `<div ${attrs} style="width:${pct}%"></div>`;
    return `<div class="bg3-move ${inCombat ? "bg3-ring" : "bg3-linear"}" data-action="movement" data-anim="move" data-tooltip="${esc(tip)}">
      ${meter}<span class="bg3-anim-num" data-value="${m.left}" data-suffix=" ${esc(m.units)}">${m.left} ${esc(m.units)}</span></div>`;
  }

  _htmlEconomy({ snap, cfg }) {
    const C = CFG.COLORS;
    const groups = [];
    for (const key of CFG.ECONOMY_KEYS) {
      groups.push(`<div class="bg3-eco-group" data-hl="act:${key}">${this._pips(key, snap[key], Number(cfg.base?.[key]) || 0, C[key])}</div>`);
    }

    const a = snap.attacks;
    if (a.capped || a.multiattack || a.perAction > 1 || a.pool > 0) {
      const txt = a.multiattack ? "∞" : a.pool > 0 ? `${a.pool}` : `×${a.perAction}`;
      const tip = a.multiattack ? L.multiattack
        : `${L.attack}: ${a.perAction}${a.pool > 0 ? `<br>Осталось бесплатных атак: ${a.pool}` : ""}`;
      groups.push(`<div class="bg3-eco-group bg3-attacks ${a.pool > 0 || a.multiattack ? "live" : ""}" data-hl="weapon" data-tooltip="${esc(tip)}">
        <i class="fas fa-khanda"></i><span>${txt}</span></div>`);
    }

    if (!snap.inCombat) groups.push(this._htmlMovement(snap));

    for (const t of snap.trackers) {
      const color = t.color || C.tracker;
      const icon = t.img ? `<img src="${esc(t.img)}" class="bg3-trk-img" draggable="false">` : "";
      const tip = t.missing ? `${t.label}: предмет не найден` : `${t.label}: ${t.left}/${t.max}${t.linked ? (t.source === "quantity" ? " (количество предмета)" : " (заряды предмета)") : ""}`;
      groups.push(`<div class="bg3-eco-group bg3-tracker ${t.missing ? "missing" : ""}" data-tooltip="${esc(tip)}">
        ${icon}<span class="bg3-charges">${this._pips(t.id, { ...t }, t.max, color, { extraCls: "bg3-pip-tracker" })}</span></div>`);
    }

    const cls = snap.inCombat ? (snap.isTurn ? "turn" : "waiting") : "peace";
    return `<div class="bg3-economy ${cls}">${groups.join("")}</div>`;
  }

  _htmlSlots({ actor }) {
    const spells = actor.system.spells ?? {};
    const groups = [];
    const squares = (value, max, color) => {
      if (max > CFG.MAX_PIPS) return `<span class="bg3-slot-count">${Number(value) || 0}</span>`;
      return `<span class="bg3-squares">${Array.from({ length: max }, (_, i) => `<span class="bg3-slot ${i < value ? "" : "spent"}" style="--c:${color}"></span>`).join("")}</span>`;
    };
    for (let lvl = 1; lvl <= 9; lvl++) {
      const s = spells[`spell${lvl}`];
      if (!(s?.max > 0)) continue;
      groups.push(`<div class="bg3-slot-group" data-hl="slotmax:${lvl}" data-tooltip="${esc(`${L.slots} ${lvl} круга: ${s.value}/${s.max}<br><i>Подсвечены заклинания ${lvl > 1 ? `1–${lvl}` : "1"} круга — их можно наложить этой ячейкой</i>`)}">
        <span class="bg3-slot-lvl">${ROMAN[lvl]}</span>${squares(s.value, s.max, CFG.COLORS.slot)}</div>`);
    }
    const p = spells.pact;
    if (p?.max > 0) {
      groups.push(`<div class="bg3-slot-group pact" data-hl="slotmax:${p.level}" data-tooltip="${esc(`${L.pact} (${p.level} круг): ${p.value}/${p.max}<br><i>Подсвечены заклинания, которые можно наложить этой ячейкой</i>`)}">
        <span class="bg3-slot-lvl">Д</span>${squares(p.value, p.max, CFG.COLORS.pact)}</div>`);
    }
    return groups.length ? `<div class="bg3-slots">${groups.join("")}</div>` : "";
  }

  // ── ячейки ────────────────────────────────────────────────────────────

  _slotAvailable(actor, level) {
    const sp = actor.system.spells ?? {};
    for (let l = level; l <= 9; l++) if ((sp[`spell${l}`]?.value ?? 0) > 0) return true;
    return (sp.pact?.value ?? 0) > 0 && (sp.pact?.level ?? 0) >= level;
  }

  _cellInfo(actor, snap, res) {
    const tags = [];
    let unavailable = false, depleted = false, uses = null, qty = null, act = null;
    if (res.kind === "macro") return { tags: ["macro"], unavailable, depleted, uses, qty, act };
    if (res.kind === "tile") {
      const cost = res.tile.cost ?? "free";
      if (cost === "attack") { tags.push("act:action", "weapon"); act = "action"; }
      else if (cost !== "free") { tags.push(`act:${cost}`); act = cost; }
      tags.push("tile");
      unavailable = !tileAvailable(actor, res.tile);
      depleted = !res.macro;
      return { tags, unavailable, depleted, uses, qty, act };
    }
    if (res.kind === "action") {
      const cost = res.def.cost;
      if (cost === "attack") { tags.push("act:action", "weapon"); act = "action"; }
      else if (cost !== "free") { tags.push(`act:${cost}`); act = cost; }
      if (res.def.cunning) tags.push("act:bonus");
      if (cost !== "free") unavailable = !E.canPay(actor, cost) && !(res.def.cunning && hasCunning(actor) && E.canPay(actor, "bonus"));
      return { tags, unavailable, depleted, uses, qty, act };
    }

    const item = res.item;
    const acts = res.activity ? [res.activity] : (item.system.activities?.contents ?? []);
    const isWeapon = (a) => a.type === "attack" && ["weapon", "unarmed"].includes(a.attack?.type?.classification);
    const types = [...new Set(acts.map(a => a.activation?.type).filter(Boolean))];
    for (const t of types) tags.push(`act:${t}`);
    if (acts.some(isWeapon)) tags.push("weapon");
    act = types.find(t => CFG.ECONOMY_KEYS.includes(t)) ?? null;

    if (acts.length && !acts.some(a => E.activationAvailable(snap, a.activation?.type, { weaponAttack: isWeapon(a) }))) unavailable = true;

    if (item.type === "spell") {
      const lvl = item.system.level ?? 0;
      const mode = item.system.method ?? item.system.preparation?.mode ?? "prepared";
      tags.push(lvl ? `lvl:${lvl}` : "lvl:0");
      if (mode === "pact") tags.push("pact");
      // заклинание тратит ячейку — его можно наложить ячейкой своего круга или выше
      if (lvl > 0 && ["spell", "prepared", "always", "pact"].includes(mode)) tags.push(`slot:${lvl}`);
      if (lvl > 0 && ["spell", "prepared", "always", "pact"].includes(mode) && !this._slotAvailable(actor, lvl)) depleted = true;
    }

    const u = item.system.uses;
    if (item.hasLimitedUses && (u?.max ?? 0) > 0 && (game.user.isGM || item.system.identified !== false)) {
      uses = { value: u.value ?? 0, max: u.max };
      if (uses.value <= 0) depleted = true;
    }
    const q = item.system.quantity;
    if (["consumable", "weapon", "loot"].includes(item.type) && q != null && (q > 1 || q === 0)) {
      qty = q;
      if (q === 0) depleted = true;
    }
    return { tags, unavailable, depleted, uses, qty, act };
  }

  _htmlCell(actor, snap, section, key, entry, { big = false } = {}) {
    const res = resolveEntry(actor, entry);
    if (!res) {
      return `<div class="bg3-cell empty ${big ? "big" : ""}" data-section="${section}" data-key="${key}"></div>`;
    }
    const info = this._cellInfo(actor, snap, res);
    const tip = res.kind === "action"
      ? `data-tooltip="${esc(actionTooltip(res.def, actor))}" data-tooltip-class="bg3hud-tooltip"`
      : res.kind === "tile"
      ? `data-tooltip="${esc(tileTooltip(res.tile, actor))}" data-tooltip-class="bg3hud-tooltip"`
      : res.kind === "macro"
      ? `data-tooltip="${esc(res.name)}"`
      : `data-tooltip="${tooltipFor(res.uuid)}" data-tooltip-class="${ITEM_TOOLTIP_CLASS}"`;
    const cls = ["bg3-cell", "filled", big ? "big" : "", info.unavailable ? "unavailable" : "", info.depleted ? "depleted" : ""].join(" ");
    const category = ["tile", "macro"].includes(res.kind) ? "custom"
      : res.item?.type === "spell" ? "spell"
      : res.kind === "action" || ["feat", "class", "subclass", "race", "background"].includes(res.item?.type) ? "common" : "gear";
    return `<div class="${cls}" data-category="${category}" data-kind="${res.kind}" draggable="true" data-section="${section}" data-key="${key}"
              data-tags="${info.tags.join(" ")}" ${tip} data-tooltip-direction="UP">
      <img src="${esc(res.img)}" draggable="false">
      ${info.act ? `<span class="bg3-act-mark bg3-pip-${info.act}" style="--c:${CFG.COLORS[info.act]}"></span>` : ""}
      ${info.uses ? `<span class="bg3-uses">${info.uses.value}/${info.uses.max}</span>` : ""}
      ${info.qty != null ? `<span class="bg3-qty">${info.qty}</span>` : ""}
      <span class="bg3-name">${esc(res.name)}</span>
    </div>`;
  }

  _htmlGrid({ actor, snap, layout }) {
    const { rows, cols } = getGridSize(actor);
    let cells = "";
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const k = cellKey(r, c);
      cells += this._htmlCell(actor, snap, "cells", k, layout.cells[k]);
    }
    const btn = (action, icon, ok, tip) =>
      `<button type="button" data-action="${action}" ${ok ? "" : "disabled"} data-tooltip="${esc(tip)}"><i class="fas ${icon}"></i></button>`;
    const keep = "Предметы в скрытых ячейках сохраняются";
    return `<div class="bg3-grid-wrap${rows === 1 ? " single" : ""}">
      <div class="bg3-grid" data-zone="grid" style="--cols:${cols};--rows:${rows}">${cells}</div>
      <div class="bg3-size-ctl" data-tooltip-direction="LEFT">
        <div class="bg3-size-group" data-tooltip="Ряды хотбара этого персонажа">
          ${btn("rowAdd", "fa-plus", rows < CFG.MAX_ROWS, `Добавить ряд (${rows} → ${rows + 1})`)}
          <span>${rows}<small>р</small></span>
          ${btn("rowDel", "fa-minus", rows > 1, `Убрать ряд (${rows} → ${rows - 1}). ${keep}`)}
        </div>
        <div class="bg3-size-group" data-tooltip="Столбцы хотбара этого персонажа">
          ${btn("colAdd", "fa-plus", cols < CFG.MAX_COLS, `Добавить столбец (${cols} → ${cols + 1})`)}
          <span>${cols}<small>с</small></span>
          ${btn("colDel", "fa-minus", cols > CFG.MIN_COLS, `Убрать столбец (${cols} → ${cols - 1}). ${keep}`)}
        </div>
      </div>
    </div>`;
  }

  _htmlWeapons({ actor, snap, layout }) {
    let cells = "";
    for (let i = 0; i < CFG.WEAPON_SLOTS; i++) {
      const k = weaponKey(i);
      cells += this._htmlCell(actor, snap, "weapons", k, layout.weapons[k], { big: true });
    }
    return `<section class="bg3-weapons" data-zone="weapons">${cells}</section>`;
  }

  // ── эффекты ───────────────────────────────────────────────────────────

  _htmlEffects({ actor }) {
    const list = [];
    for (const e of actor.allApplicableEffects()) {
      if (!e.isTemporary) continue;
      list.push(e);
    }
    if (!list.length) return `<div class="bg3-effects"></div>`;
    const html = list.map(e => {
      const dur = e.duration?.label ? `<br><i>${esc(e.duration.label)}</i>` : "";
      const src = e.parent instanceof Item ? `<br><small>${esc(e.parent.name)}</small>` : "";
      return `<div class="bg3-effect ${e.disabled ? "disabled" : ""}" data-effect="${esc(e.uuid)}"
                data-tooltip="<b>${esc(e.name)}</b>${dur}${src}<br><i>ЛКМ — вкл/выкл, ПКМ — удалить</i>" data-tooltip-direction="UP">
        <img src="${esc(e.img ?? e.icon ?? "icons/svg/aura.svg")}" draggable="false"></div>`;
    }).join("");
    return `<div class="bg3-effects">${html}</div>`;
  }

  // ── ход / отдых ───────────────────────────────────────────────────────

  _htmlSide({ actor, snap }) {
    const combat = game.combat;
    const btns = [];
    if (snap.inCombat) {
      const combatant = combat.combatants.find(c => c.actor?.uuid === actor.uuid);
      if (combatant && combatant.initiative == null) {
        btns.push(`<button type="button" class="bg3-side-btn" data-action="initiative" data-tooltip="Бросить инициативу"><i class="fas fa-dice-d20"></i></button>`);
      }
      const canEnd = snap.isTurn && (game.user.isGM || combat.combatant?.isOwner);
      btns.unshift(`<button type="button" class="bg3-end-turn ${snap.isTurn ? "active" : ""}" data-action="endTurn" ${canEnd ? "" : "disabled"}
        data-tooltip="${snap.isTurn ? L.endTurn : "Ожидание хода"}"><i class="fas ${snap.isTurn ? "fa-hourglass-end" : "fa-hourglass-half"}"></i>
        ${snap.isTurn ? `<span>${L.yourTurn}</span>` : ""}</button>`);
    } else {
      btns.push(`<button type="button" class="bg3-side-btn" data-action="shortRest" data-tooltip="${L.shortRest}"><i class="fas fa-mug-hot"></i></button>`);
      btns.push(`<button type="button" class="bg3-side-btn" data-action="longRest" data-tooltip="${L.longRest}"><i class="fas fa-campground"></i></button>`);
    }
    btns.push(`<button type="button" class="bg3-side-btn bg3-lib-btn" data-action="library" data-tooltip="Библиотека действий: Захват, Рывок, Уклонение…"><i class="fas fa-book-open"></i></button>`);
    for (const def of [...SIDE_BUTTONS.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
      let v = null;
      try { v = def.render({ actor, token: this.token, snap }); } catch (e) { ERR(`внешняя кнопка ${def.id}`, e); }
      if (!v) continue;
      const face = v.img ? `<img src="${esc(v.img)}" draggable="false">` : `<i class="${esc(v.icon ?? "fas fa-star")}"></i>`;
      const badge = v.badge != null && v.badge !== "" ? `<span class="bg3-ext-badge">${esc(v.badge)}</span>` : "";
      btns.push(`<button type="button" class="bg3-side-btn bg3-ext-btn ${v.active ? "active" : ""} ${esc(v.cls ?? "")}" data-action="ext" data-ext="${esc(def.id)}"
        ${v.disabled ? "disabled" : ""} data-tooltip="${esc(v.tooltip ?? "")}">${face}${badge}</button>`);
    }
    const dial = snap.inCombat ? `<div class="bg3-dial">${btns.shift()}${this._htmlMovement(snap)}</div>` : "";
    return `<section class="bg3-side"><div class="bg3-tools">${btns.join("")}</div>${dial}</section>`;
  }

  // ── события ───────────────────────────────────────────────────────────

  _bindEvents() {
    const r = this.root;
    r.addEventListener("click", (ev) => this._onClick(ev).catch(e => ERR("click", e)));
    r.addEventListener("dblclick", (ev) => {
      if (ev.target.closest("[data-action='portrait']") && !ev.target.closest("button")) this.actor?.sheet?.render(true);
    });
    r.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      const count = ev.target.closest(".bg3-count[data-pip]");
      if (count && this.actor) return E.togglePip(this.actor, count.dataset.pip, false);
      this._onContext(ev);
    });
    r.addEventListener("mouseover", (ev) => this._onHover(ev, true));
    r.addEventListener("mouseout", (ev) => this._onHover(ev, false));
    r.addEventListener("dragstart", (ev) => this._onDragStart(ev));
    r.addEventListener("dragover", (ev) => {
      const cell = ev.target.closest(".bg3-cell");
      if (cell) { ev.preventDefault(); cell.classList.add("dragover"); return; }
      const eco = ev.target.closest("[data-zone='economy']");
      if (eco && !this._dragging) { ev.preventDefault(); eco.classList.add("dragover"); }
    });
    r.addEventListener("dragleave", (ev) => {
      ev.target.closest?.(".bg3-cell")?.classList.remove("dragover");
      const eco = ev.target.closest?.("[data-zone='economy']");
      if (eco && !eco.contains(ev.relatedTarget)) eco.classList.remove("dragover");
    });
    r.addEventListener("drop", (ev) => this._onDrop(ev).catch(e => ERR("drop", e)));
    r.addEventListener("dragend", (ev) => this._onDragEnd(ev).catch(e => ERR("dragend", e)));
    document.addEventListener("pointerdown", (ev) => { if (this._menu && !this._menu.contains(ev.target)) this._closeMenu(); }, true);
  }

  _focusGroup(group = "all") {
    this._group = group;
    for (const btn of this.root.querySelectorAll(".bg3-tabs button")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.group === group));
    }
    // Скрываем узлы без изменения data-key и порядка в DOM.
    const grid = this.root.querySelector(".bg3-grid");
    for (const cell of grid.children) {
      cell.hidden = group !== "all" && cell.dataset.category !== group;
    }
    const weapons = this.root.querySelector(".bg3-weapons");
    for (const cell of weapons.children) {
      cell.hidden = group !== "all" && cell.dataset.category !== group;
    }
    weapons.classList.toggle("concealed", !weapons.querySelector(":not([hidden])"));
    grid.classList.toggle("no-match", !grid.querySelector(".bg3-cell:not([hidden])"));
  }

  async _onClick(ev) {
    const actor = this.actor;
    if (!actor) return;
    const t = ev.target;

    const pip = t.closest("[data-pip]");
    if (pip?.classList.contains("bg3-count") && pip.dataset.avail !== "true") return;
    if (pip) return E.togglePip(actor, pip.dataset.pip, pip.dataset.avail === "true");

    const eff = t.closest("[data-effect]");
    if (eff) {
      const effect = await foundry.utils.fromUuid(eff.dataset.effect);
      if (effect?.isOwner) await effect.update({ disabled: !effect.disabled });
      return;
    }

    const actEl = t.closest("[data-action]");
    const action = actEl?.dataset.action;
    switch (action) {
      case "focusGroup": return this._focusGroup(actEl.dataset.group);
      case "config": return new ActorConfigApp(actor).render(true);
      case "portrait":
        if (this.token) { this.token.control({ releaseOthers: true }); canvas.animatePan({ x: this.token.center.x, y: this.token.center.y, duration: 250 }); }
        return;
      case "death": return actor.rollDeathSave({ event: ev });
      case "endTurn": return game.combat?.nextTurn();
      case "initiative": return actor.rollInitiative({ createCombatants: false });
      case "shortRest": return actor.shortRest();
      case "longRest": return actor.longRest();
      case "library": return ActionLibraryApp.open(actor);
      case "ext": return SIDE_BUTTONS.get(actEl.dataset.ext)?.onClick?.({ actor, token: this.token, event: ev });
      case "movement": return this._editMovement();
      case "rowAdd": return this._resizeGrid(1, 0);
      case "rowDel": return this._resizeGrid(-1, 0);
      case "colAdd": return this._resizeGrid(0, 1);
      case "colDel": return this._resizeGrid(0, -1);
    }

    const cell = t.closest(".bg3-cell.filled");
    if (cell) return this._useCell(cell, ev);
  }

  async _useCell(cell, ev) {
    const actor = this.actor;
    const layout = getLayout(actor);
    const entry = layout[cell.dataset.section]?.[cell.dataset.key];
    const res = resolveEntry(actor, entry);
    if (!res) return;
    game.tooltip?.deactivate?.();
    try {
      if (res.kind === "action") return runAction(res.def.id, { actor, token: this.token, event: ev });
      if (res.kind === "tile") return runTile(actor, this.token, res.tile, { event: ev });
      if (res.kind === "macro") {
        const macro = res.macro.execute ? res.macro : await foundry.utils.fromUuid(res.uuid);
        return macro?.execute({ actor, token: this.token ?? actor.getActiveTokens()[0] });
      }
      if (res.kind === "activity") return res.activity.use({ event: ev });
      return res.item.use({ event: ev, legacy: false });
    } catch (e) {
      ERR("ошибка использования", res.name, e);
      ui.notifications.error(`${res.name}: ${e.message}`);
    }
  }

  async _resizeGrid(dRows, dCols) {
    const { rows, cols } = getGridSize(this.actor);
    await setGridSize(this.actor, { rows: rows + dRows, cols: cols + dCols });   // флаг → updateActor → перерисовка
  }

  async _editMovement() {
    const actor = this.actor;
    const m = E.snapshot(actor).movement;
    const DialogV2 = foundry.applications.api.DialogV2;
    const value = await DialogV2.prompt({
      window: { title: L.setMovement },
      content: `<div class="form-group"><label>Потрачено (${m.units}, из ${m.max})</label>
        <input type="number" name="used" value="${m.used}" min="0" step="5" autofocus></div>`,
      ok: { label: "OK", callback: (event, button) => button.form.elements.used.valueAsNumber },
      rejectClose: false
    });
    if (Number.isFinite(value)) await E.setMovement(actor, value);
  }

  _onHover(ev, on) {
    const el = ev.target.closest?.("[data-hl]");
    if (!el) return;
    if (!on && el.contains(ev.relatedTarget)) return;
    const tag = el.dataset.hl;
    // «slotmax:N» — ячейка N-го круга: подходят заклинания 1…N круга, тратящие ячейки (по правилам 5e)
    const slotMax = tag.startsWith("slotmax:") ? Number(tag.slice(8)) : null;
    const match = (tags) => {
      if (slotMax == null) return tags.includes(tag);
      return tags.some(t => t.startsWith("slot:") && Number(t.slice(5)) <= slotMax);
    };
    const grid = this.root.querySelectorAll(".bg3-cell.filled");
    this.root.classList.toggle("highlighting", on);
    for (const c of grid) c.classList.toggle("hl", on && match((c.dataset.tags ?? "").split(" ")));
  }

  // ── контекстное меню ──────────────────────────────────────────────────

  _onContext(ev) {
    const actor = this.actor;
    if (!actor) return;
    const t = ev.target;

    const eff = t.closest("[data-effect]");
    if (eff) {
      foundry.utils.fromUuid(eff.dataset.effect).then(e => e?.isOwner && e.delete());
      return;
    }

    const cell = t.closest(".bg3-cell");
    if (cell?.classList.contains("filled")) {
      const { section, key } = cell.dataset;
      const res = resolveEntry(actor, getLayout(actor)[section]?.[key]);
      const slot = { section, key };
      const items = [];
      if (res?.kind === "tile") {
        items.push({ icon: "fa-sliders", label: "Настроить плитку", fn: () => TileConfigApp.open(actor, slot, res.tile) });
        if (res.macro) items.push({ icon: "fa-code", label: "Открыть макрос", fn: () => res.macro.sheet?.render(true) });
      } else if (res?.kind === "action") {
        items.push({ icon: "fa-book-open", label: "Библиотека действий", fn: () => ActionLibraryApp.open(actor) });
      } else {
        items.push({ icon: "fa-book-open", label: L.openSheet, fn: () => (res?.item ?? res?.macro)?.sheet?.render(true) });
      }
      if (res?.kind === "macro") {
        items.push({ icon: "fa-sliders", label: "Сделать плиткой (цена, иконка)", fn: () =>
          TileConfigApp.open(actor, slot, defaultTile({ name: res.macro.name, img: res.macro.img || undefined, macro: res.uuid })) });
      }
      items.push({ icon: "fa-trash", label: L.removeFromBar, fn: () => saveSlots(actor, [{ section, key, entry: null }]) });
      return this._openMenu(ev, items);
    }
    if (t.closest("[data-zone='grid'], [data-zone='weapons']")) {
      const empty = cell && !cell.classList.contains("filled") ? { section: cell.dataset.section, key: cell.dataset.key } : null;
      const newTile = () => {
        const { rows, cols } = getGridSize(actor);
        const slot = empty ?? firstFreeCell(actor, rows, cols, cellKey);
        if (!slot) return ui.notifications.warn("BG3 HUD: нет свободной ячейки — добавьте ряд или освободите место");
        TileConfigApp.open(actor, slot);
      };
      return this._openMenu(ev, [
        { icon: "fa-square-plus", label: empty ? "Создать плитку здесь" : "Создать плитку", fn: newTile },
        { icon: "fa-wand-magic-sparkles", label: L.fillMissing, fn: () => autoPopulate(actor, { reset: false }) },
        { icon: "fa-rotate", label: L.fillReset, fn: () => autoPopulate(actor, { reset: true }) },
        { icon: "fa-person-running", label: "Добавить базовые действия", fn: () => addBaseActions(actor) },
        { icon: "fa-book-open", label: "Библиотека действий", fn: () => ActionLibraryApp.open(actor) },
        { icon: "fa-broom", label: L.clearBar, fn: () => clearLayout(actor) }
      ]);
    }
    if (t.closest("[data-zone='economy']") || t.closest(".bg3-portrait")) {
      return this._openMenu(ev, [
        { icon: "fa-arrow-rotate-left", label: L.resetTurn, fn: () => E.reset(actor) },
        { icon: "fa-person-running", label: L.setMovement, fn: () => this._editMovement() },
        { icon: "fa-cog", label: L.settings, fn: () => new ActorConfigApp(actor).render(true) }
      ]);
    }
  }

  _openMenu(ev, items) {
    this._closeMenu();
    const menu = document.createElement("div");
    menu.className = "bg3-menu";
    menu.innerHTML = items.map((it, i) => `<div class="bg3-menu-item" data-i="${i}"><i class="fas ${it.icon}"></i>${esc(it.label)}</div>`).join("");
    menu.addEventListener("click", (e) => {
      const i = e.target.closest("[data-i]")?.dataset.i;
      if (i == null) return;
      this._closeMenu();
      Promise.resolve(items[i].fn()).catch(err => ERR("menu", err));
    });
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(ev.clientX, window.innerWidth - rect.width - 4)}px`;
    menu.style.top = `${Math.max(4, ev.clientY - rect.height - 4)}px`;
    this._menu = menu;
  }

  _closeMenu() { this._menu?.remove(); this._menu = null; }

  // ── drag & drop ───────────────────────────────────────────────────────

  _onDragStart(ev) {
    const cell = ev.target.closest?.(".bg3-cell.filled");
    if (!cell || !this.actor) return;
    const { section, key } = cell.dataset;
    const entry = getLayout(this.actor)[section]?.[key];
    if (!entry) return;
    this._dragging = true;
    this._dropHandled = false;
    game.tooltip?.deactivate?.();
    cell.classList.add("dragging");
    const payload = { type: DRAG_TYPE, actorUuid: this.actor.uuid, section, key, entry };
    ev.dataTransfer.setData("text/plain", JSON.stringify(payload));
    ev.dataTransfer.effectAllowed = "move";
  }

  async _onDrop(ev) {
    // Предмет на панель счётчиков → новый счётчик (Ки, Ярость…)
    const eco = ev.target.closest("[data-zone='economy']");
    if (eco && this.actor) {
      ev.preventDefault();
      eco.classList.remove("dragover");
      const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(ev);
      if (data?.type !== "Item" || !data.uuid) return;
      const item = await foundry.utils.fromUuid(data.uuid);
      if (!item || item.actor?.uuid !== this.actor.uuid) return ui.notifications.warn(L.onlyOwnItems);
      await E.addItemTracker(this.actor, item);
      return;
    }
    const cell = ev.target.closest(".bg3-cell");
    if (!cell || !this.actor) return;
    ev.preventDefault();
    ev.stopPropagation();
    cell.classList.remove("dragover");
    this._dropHandled = true;
    const actor = this.actor;
    const target = { section: cell.dataset.section, key: cell.dataset.key };
    const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(ev);
    const layout = getLayout(actor);
    const targetEntry = layout[target.section]?.[target.key] ?? null;

    if (data?.type === DRAG_TYPE) {
      if (data.actorUuid !== actor.uuid) return;
      if (data.section === target.section && data.key === target.key) return;
      await saveSlots(actor, [
        { ...target, entry: data.entry },
        { section: data.section, key: data.key, entry: targetEntry }      // обмен местами
      ]);
      return;
    }
    const entry = await entryFromDrop(actor, data);
    if (entry) await saveSlots(actor, [{ ...target, entry }]);
  }

  async _onDragEnd(ev) {
    const wasDragging = this._dragging;
    this._dragging = false;
    this.root.querySelectorAll(".dragging, .dragover").forEach(el => el.classList.remove("dragging", "dragover"));
    if (wasDragging && !this._dropHandled && this.actor) {
      // Бросили вне HUD — убираем с панели, как в BG3
      const cell = ev.target.closest?.(".bg3-cell");
      const rect = this.root.querySelector(".bg3-main")?.getBoundingClientRect();
      const hasPoint = ev.clientX !== 0 || ev.clientY !== 0;
      const outside = rect && hasPoint && (ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top - 60 || ev.clientY > rect.bottom);
      if (cell && outside) await saveSlots(this.actor, [{ section: cell.dataset.section, key: cell.dataset.key, entry: null }]);
    }
    if (this._pending || wasDragging) { this._pending = false; this.requestRender(); }
  }
}
