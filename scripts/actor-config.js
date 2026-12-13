// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — окно настроек счётчика для конкретного персонажа
//  Открывается: шестерёнка на портрете HUD, кнопка «BG3» в шапке листа,
//  или API: game.modules.get("bg3-hud").api.openConfig(actor)
//
//  Предмет с листа можно перетащить в окно — станет счётчиком
//  (с зарядами — привязанный к ним, без зарядов — обычный).
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, CFG, L, LOG, ERR } from "./config.js";
import * as E from "./economy.js";
import { SPELL_MODES, spellMode, syncSpells } from "./spellsync.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const RESET_CHOICES = {
  turn: "В начале хода",
  round: "В начале раунда",
  combat: "В начале/конце боя",
  none: "Вручную"
};
const KEY_LABELS = { action: L.action, bonus: L.bonus, reaction: L.reaction, attack: "Атаки за действие", movement: L.movement };
const DEFAULT_TRACKER_IMG = "icons/svg/d20-grey.svg";

/**
 * Чтение формы без FormDataExtended: в v12 это класс из классического скрипта,
 * на globalThis его нет — отсюда была ошибка «Cls is not a constructor».
 */
function readFormElements(form) {
  const flat = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === "checkbox") flat[el.name] = el.checked;
    else if (el.type === "number") flat[el.name] = el.value === "" ? null : Number(el.value);
    else if (el.type === "radio") { if (el.checked) flat[el.name] = el.value; }
    else flat[el.name] = el.value;
  }
  return foundry.utils.expandObject(flat);
}

export class ActorConfigApp extends HandlebarsApplicationMixin(ApplicationV2) {
  constructor(actor, options = {}) {
    super({ id: `bg3hud-config-${actor.id}-${foundry.utils.randomID(4)}`, ...options });
    this.actor = actor;
    this._draft = null;
  }

  static DEFAULT_OPTIONS = {
    tag: "form",
    classes: ["bg3hud-config"],
    window: { title: "BG3 HUD: настройки персонажа", icon: "fas fa-gamepad", resizable: true },
    position: { width: 640, height: "auto" },
    form: { handler: ActorConfigApp.#onSubmit, submitOnChange: false, closeOnSubmit: true },
    actions: {
      addTracker: ActorConfigApp.#addTracker,
      removeTracker: ActorConfigApp.#removeTracker,
      removeMod: ActorConfigApp.#removeMod,
      pickImg: ActorConfigApp.#pickImg,
      resetState: ActorConfigApp.#resetState
    }
  };

  static PARTS = {
    form: { template: `modules/${MODULE_ID}/templates/actor-config.hbs` }
  };

  get title() { return `BG3 HUD: ${this.actor.name}`; }

  async _prepareContext() {
    const cfg = this._draft ?? E.getConfig(this.actor);
    const bonus = this.actor.getFlag(MODULE_ID, "bonus") ?? {};
    const mods = this.actor.getFlag(MODULE_ID, "mods") ?? {};
    const keyLabel = (k) => KEY_LABELS[k] ?? cfg.trackers.find(t => t.id === k)?.label ?? k;
    const effectMods = Object.entries(bonus).filter(([, v]) => Number(v)).map(([k, v]) => ({ key: keyLabel(k), value: Number(v) }));
    const apiMods = Object.entries(mods).map(([id, m]) => ({ id, key: keyLabel(m.key), value: m.value, label: m.label || id }));
    const trackers = cfg.trackers.map((t, i) => {
      const st = E.linkedState(this.actor, t);
      const linked = !!t.itemId || !!st;
      return {
        ...t, index: i,
        itemId: t.itemId || st?.item?.id || "",
        imgShown: t.img || DEFAULT_TRACKER_IMG,
        linked,
        linkedKind: st?.source === "quantity" ? "количество" : "заряды",
        linkedName: st?.item?.name ?? "предмет удалён",
        linkedUses: st ? `${st.value}/${st.max}` : "—"
      };
    });
    return {
      cfg,
      detectedAttacks: E.detectAttacks(this.actor),
      detectedSpeed: E.detectSpeed(this.actor),
      units: E.movementUnits(this.actor),
      resetChoices: RESET_CHOICES,
      trackers,
      effectMods, apiMods,
      hasMods: effectMods.length || apiMods.length,
      colors: CFG.COLORS,
      spellFixed: (cfg.spellMode ?? "fixed") !== "prepared",
      spellPrepared: cfg.spellMode === "prepared"
    };
  }

  _onRender(context, options) {
    super._onRender?.(context, options);
    const el = this.element;
    // Корневой <form> переживает перерисовку — вешаем слушатели один раз
    if (!this._dropBound) {
      this._dropBound = true;
      this.#bindDrop(el);
    }
    // Поле пути иконки обновляет превью
    el.querySelectorAll("input[data-img]").forEach(inp => inp.addEventListener("change", () => {
      const img = inp.closest(".bg3hud-trk-row")?.querySelector(".bg3hud-trk-icon img");
      if (img) img.src = inp.value || DEFAULT_TRACKER_IMG;
    }));
  }

  #bindDrop(el) {
    // Перетаскивание предмета с листа → счётчик
    el.addEventListener("dragover", (ev) => { ev.preventDefault(); el.classList.add("bg3hud-dragover"); });
    el.addEventListener("dragleave", (ev) => { if (!el.contains(ev.relatedTarget)) el.classList.remove("bg3hud-dragover"); });
    el.addEventListener("drop", (ev) => {
      el.classList.remove("bg3hud-dragover");
      this.#onDropItem(ev).catch(e => ERR("drop в окно настроек", e));
    });
  }

  async #onDropItem(ev) {
    ev.preventDefault();
    const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(ev);
    if (data?.type !== "Item" || !data.uuid) return;
    const item = await foundry.utils.fromUuid(data.uuid);
    if (!item || item.actor?.uuid !== this.actor.uuid) {
      ui.notifications.warn("Перетащите предмет с листа этого персонажа");
      return;
    }
    this._draft = this._readForm();
    if (this._draft.trackers.some(t => E.linkedItem(this.actor, t)?.id === item.id)) {
      ui.notifications.info(`Счётчик «${item.name}» уже есть`);
      return;
    }
    const t = E.trackerFromItem(item);
    this._draft.trackers.push(t);
    LOG(`окно настроек: счётчик из предмета «${item.name}»${t.itemId ? " (привязан к предмету)" : ""}`);
    this.render();
  }

  _readForm() {
    const data = readFormElements(this.element);
    const num = (v, def = null) => (v === "" || v == null || Number.isNaN(Number(v))) ? def : Number(v);
    const trackers = Object.values(data.trackers ?? {}).map(t => ({
      id: t.id || foundry.utils.randomID(8),
      label: String(t.label ?? "").trim() || "Счётчик",
      img: String(t.img ?? "").trim(),
      color: t.color || CFG.COLORS.tracker,
      max: Math.max(0, num(t.max, 1)),
      reset: RESET_CHOICES[t.reset] ? t.reset : "none",
      items: String(t.items ?? "").trim(),
      itemId: t.itemId || null
    }));
    return {
      base: {
        action: Math.max(0, num(data.base?.action, 1)),
        bonus: Math.max(0, num(data.base?.bonus, 1)),
        reaction: Math.max(0, num(data.base?.reaction, 1))
      },
      attacks: num(data.attacks) == null ? null : Math.max(1, num(data.attacks)),
      speed: num(data.speed) == null ? null : Math.max(0, num(data.speed)),
      trackMovement: !!data.trackMovement,
      spellMode: SPELL_MODES[data.spellMode] ? data.spellMode : "fixed",
      trackers
    };
  }

  static async #onSubmit(event, form, formData) {
    const cfg = this._readForm();
    const before = spellMode(this.actor);
    await E.setConfig(this.actor, cfg);
    ui.notifications.info(`BG3 HUD: настройки ${this.actor.name} сохранены`);
    // включили «Подготовку» — сразу привести хотбар к подготовленным заклинаниям
    if (cfg.spellMode === "prepared" && before !== "prepared") await syncSpells(this.actor);
  }

  static #addTracker() {
    this._draft = this._readForm();
    this._draft.trackers.push({
      id: foundry.utils.randomID(8), label: "Новый счётчик", img: "", color: CFG.COLORS.tracker,
      max: 1, reset: "turn", items: "", itemId: null
    });
    this.render();
  }

  static #removeTracker(event, target) {
    this._draft = this._readForm();
    this._draft.trackers.splice(Number(target.dataset.index), 1);
    this.render();
  }

  static async #removeMod(event, target) {
    this._draft = this._readForm();
    await E.removeModifier(this.actor, target.dataset.id);
    this.render();
  }

  static #pickImg(event, target) {
    const row = target.closest(".bg3hud-trk-row");
    const input = row?.querySelector("input[data-img]");
    if (!input) return;
    new foundry.applications.apps.FilePicker.implementation({
      type: "image",
      current: input.value,
      callback: (path) => {
        input.value = path;
        const img = row.querySelector(".bg3hud-trk-icon img");
        if (img) img.src = path;
      }
    }).browse(input.value);
  }

  static async #resetState() {
    await E.reset(this.actor, { all: true });
    ui.notifications.info(`BG3 HUD: счётчики ${this.actor.name} сброшены`);
    this.render();
  }
}
