// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — свои плитки хотбара
//
//  Плитка — ячейка, которая запускает макрос и (по желанию) тратит ресурс
//  хода: действие, бонусное действие, реакцию, атаку из пула «Атаки» — или
//  ничего. Дополнительно может тратить свой счётчик персонажа (Ки, Ярость…).
//
//  Хранится прямо в раскладке персонажа:
//    { type: "Tile", tile: { name, img, cost, macro, desc, suppress, extra: { key, n } } }
//  cost: "free" | "action" | "bonus" | "reaction" | "attack"
//  macro: uuid документа Macro (из папки макросов, хотбара или компендиума)
//
//  При клике: проверка → оплата → macro.execute({ actor, token, tile, event }).
//  suppress — предметы, которые использует сам макрос, не списывают ресурс
//  второй раз (Eco.suppress).
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, L, LOG, WARN, ERR, esc } from "./config.js";
import * as E from "./economy.js";
import { getLayout, saveSlots } from "./layout.js";

const { ApplicationV2 } = foundry.applications.api;

export const TILE_COSTS = {
  free:     { label: "Ничего не тратит", short: "Свободно" },
  action:   { label: "Действие", short: "Действие" },
  bonus:    { label: "Бонусное действие", short: "Бонус" },
  reaction: { label: "Реакция", short: "Реакция" },
  attack:   { label: "Атака (одна атака действия «Атака»)", short: "Атака" }
};

export const DEFAULT_TILE_IMG = "icons/svg/dice-target.svg";

export function defaultTile(over = {}) {
  return { name: "Новая плитка", img: DEFAULT_TILE_IMG, cost: "free", macro: null, desc: "", suppress: true, extra: null, ...over };
}

export function normalizeTile(t) {
  const d = defaultTile();
  const tile = { ...d, ...(t ?? {}) };
  if (!TILE_COSTS[tile.cost]) tile.cost = "free";
  if (tile.extra && !(tile.extra.key && Number(tile.extra.n) > 0)) tile.extra = null;
  return tile;
}

export function tileMacro(tile) {
  if (!tile?.macro) return null;
  try { return foundry.utils.fromUuidSync(tile.macro) ?? null; } catch { return null; }
}

function trackerLabel(actor, key) {
  if (key === "movement") return "Передвижение";
  return E.getConfig(actor).trackers.find(t => t.id === key)?.label ?? key;
}

export function tileTooltip(tile, actor) {
  const t = normalizeTile(tile);
  const m = tileMacro(t);
  const cost = TILE_COSTS[t.cost].label + (t.extra ? ` · ${trackerLabel(actor, t.extra.key)} ×${t.extra.n}` : "");
  return `<div class="bg3hud-tip"><b>${esc(t.name)}</b><br><span class="bg3hud-tip-cost">${esc(cost)}</span>`
    + (t.desc ? `<p>${esc(t.desc)}</p>` : "")
    + `<p class="bg3hud-tip-macro"><i class="fas fa-code"></i> ${m ? esc(m.name) : "<i>макрос не выбран</i>"}</p></div>`;
}

/** Можно ли сейчас (для серой подсветки ячейки). */
export function tileAvailable(actor, tile) {
  const t = normalizeTile(tile);
  if (t.cost !== "free" && !E.canPay(actor, t.cost)) return false;
  if (t.extra) {
    const snap = E.snapshot(actor);
    const left = t.extra.key === "movement" ? snap.movement?.left : snap.trackers?.find(x => x.id === t.extra.key)?.left;
    if (left != null && left < t.extra.n) return false;
  }
  return true;
}

// ── запуск ─────────────────────────────────────────────────────────────

const running = new Set();

export async function runTile(actor, token, tile, { event = null } = {}) {
  const t = normalizeTile(tile);
  const macro = t.macro ? await foundry.utils.fromUuid(t.macro) : null;
  if (!macro) return ui.notifications.warn(`BG3 HUD: у плитки «${t.name}» не выбран макрос (ПКМ → Настроить плитку)`);
  if (typeof macro.canExecute === "boolean" && !macro.canExecute) {
    return ui.notifications.warn(`BG3 HUD: нет прав запускать макрос «${macro.name}»`);
  }
  const lock = `${actor.uuid}:${t.name}:${t.macro}`;
  if (running.has(lock)) return;
  running.add(lock);
  try {
    // свой счётчик — проверяем до оплаты хода, чтобы не списать действие зря
    if (t.extra && t.extra.key !== "movement") {
      const tr = E.snapshot(actor).trackers?.find(x => x.id === t.extra.key);
      if (!tr) WARN(`плитка «${t.name}»: счётчика «${t.extra.key}» нет у ${actor.name}`);
      else if (tr.left < t.extra.n) return ui.notifications.warn(`BG3 HUD: ${L.noActions(`${tr.label} (нужно ${t.extra.n})`)}`);
    }
    const paid = await E.payCost(actor, t.cost, { label: t.name });
    if (!paid.ok) return;
    if (t.extra) {
      if (t.extra.key === "movement") await E.addMovement(actor, t.extra.n);
      else await E.spend(actor, t.extra.key, t.extra.n);
    }
    LOG(`плитка «${t.name}» (${actor.name}) → макрос «${macro.name}», цена ${t.cost}${t.extra ? ` + ${t.extra.key}×${t.extra.n}` : ""}`);
    const scope = { actor, token: token ?? actor.getActiveTokens?.()[0] ?? null, tile: t, event };
    const exec = () => macro.execute(scope);
    return (t.suppress && t.cost !== "free") ? await E.suppress(actor, exec) : await exec();
  } catch (e) {
    ERR(`плитка «${t.name}»`, e);
    ui.notifications.error(`BG3 HUD: «${t.name}»: ${e.message}`);
  } finally {
    running.delete(lock);
  }
}

// ── окно настройки ─────────────────────────────────────────────────────

export class TileConfigApp extends ApplicationV2 {
  /**
   * actor, slot { section, key }, tile — начальные данные (новая плитка — пустые).
   */
  constructor(actor, slot, tile = null, options = {}) {
    super(options);
    this.actor = actor;
    this.slot = slot;
    this.tile = normalizeTile(tile);
  }

  static open(actor, slot, tile = null) {
    return new TileConfigApp(actor, slot, tile).render(true);
  }

  static DEFAULT_OPTIONS = {
    classes: ["bg3hud-tilecfg"],
    tag: "form",
    window: { title: "Плитка хотбара", icon: "fas fa-square-plus", resizable: false },
    position: { width: 440, height: "auto" },
    actions: {
      pickImg: TileConfigApp.#onPickImg,
      imgFromMacro: TileConfigApp.#onImgFromMacro,
      newMacro: TileConfigApp.#onNewMacro,
      editMacro: TileConfigApp.#onEditMacro,
      save: TileConfigApp.#onSave,
      cancel: TileConfigApp.#onCancel
    }
  };

  get title() { return `Плитка — ${this.actor?.name ?? ""}`; }

  _macroOptions(selected) {
    const list = game.macros.contents
      .filter(m => m.canExecute !== false && m.testUserPermission?.(game.user, "OBSERVER") !== false)
      .sort((a, b) => a.name.localeCompare(b.name, "ru"));
    let opts = `<option value="">— не выбран —</option>`;
    let found = !selected;
    for (const m of list) {
      const sel = m.uuid === selected;
      if (sel) found = true;
      opts += `<option value="${esc(m.uuid)}" ${sel ? "selected" : ""}>${esc(m.name)}</option>`;
    }
    if (!found) {
      const m = tileMacro({ macro: selected });
      opts += `<option value="${esc(selected)}" selected>${esc(m?.name ?? selected)}</option>`;
    }
    return opts;
  }

  async _renderHTML() {
    const t = this.tile;
    const costOpts = Object.entries(TILE_COSTS)
      .map(([k, v]) => `<option value="${k}" ${t.cost === k ? "selected" : ""}>${esc(v.label)}</option>`).join("");
    const trackers = E.getConfig(this.actor).trackers;
    const extraOpts = [`<option value="">— нет —</option>`,
      `<option value="movement" ${t.extra?.key === "movement" ? "selected" : ""}>Передвижение (фт)</option>`,
      ...trackers.map(tr => `<option value="${esc(tr.id)}" ${t.extra?.key === tr.id ? "selected" : ""}>${esc(tr.label)}</option>`)
    ].join("");
    return `
      <div class="bg3hud-tile-head">
        <button type="button" class="bg3hud-tile-img" data-action="pickImg" data-tooltip="Выбрать иконку">
          <img src="${esc(t.img)}" alt="">
        </button>
        <div class="bg3hud-tile-headfields">
          <label>Название<input type="text" name="name" value="${esc(t.name)}" autofocus></label>
          <input type="hidden" name="img" value="${esc(t.img)}">
          <div class="bg3hud-tile-imgrow">
            <button type="button" data-action="pickImg"><i class="fas fa-image"></i> Иконка</button>
            <button type="button" data-action="imgFromMacro"><i class="fas fa-code"></i> Как у макроса</button>
          </div>
        </div>
      </div>

      <fieldset>
        <legend>Макрос</legend>
        <div class="bg3hud-tile-macro bg3hud-drop" data-tooltip="Можно перетащить макрос сюда из папки макросов, с панели макросов или компендиума">
          <select name="macro">${this._macroOptions(t.macro)}</select>
          <button type="button" data-action="editMacro" data-tooltip="Открыть макрос"><i class="fas fa-pen"></i></button>
          <button type="button" data-action="newMacro" data-tooltip="Создать новый макрос"><i class="fas fa-plus"></i></button>
        </div>
        <p class="hint">Перетащите макрос сюда или выберите из списка. В макрос приходят <code>actor</code>, <code>token</code>, <code>tile</code>, <code>event</code>.</p>
      </fieldset>

      <fieldset>
        <legend>Тратит</legend>
        <label>Ресурс хода<select name="cost">${costOpts}</select></label>
        <div class="bg3hud-tile-extra">
          <label>И ещё<select name="extraKey">${extraOpts}</select></label>
          <label>×<input type="number" name="extraN" min="1" step="1" value="${Number(t.extra?.n) || 1}"></label>
        </div>
        <label class="bg3hud-check"><input type="checkbox" name="suppress" ${t.suppress ? "checked" : ""}>
          Не списывать ещё раз то, что использует сам макрос (предметы, заклинания)</label>
        <p class="hint">Вне боя ресурсы хода не тратятся. «Атака» — как Захват: первая тратит действие и открывает пул атак.</p>
      </fieldset>

      <label>Описание (в подсказке)<textarea name="desc" rows="2">${esc(t.desc)}</textarea></label>

      <footer class="bg3hud-footer">
        <button type="button" data-action="save"><i class="fas fa-check"></i> Сохранить</button>
        <button type="button" data-action="cancel"><i class="fas fa-times"></i> Отмена</button>
      </footer>`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
    const form = this.element;
    if (!this._bound) {                       // окно (form) живёт между перерисовками — слушатели вешаем один раз
      this._bound = true;
      const drop = () => form.querySelector(".bg3hud-drop");
      form.addEventListener("submit", ev => ev.preventDefault());
      form.addEventListener("dragover", ev => { ev.preventDefault(); drop()?.classList.add("dragover"); });
      form.addEventListener("dragleave", ev => { if (!form.contains(ev.relatedTarget)) drop()?.classList.remove("dragover"); });
      form.addEventListener("drop", ev => this._onDropMacro(ev));
    }
    // выбрали макрос из списка — подхватить его имя и иконку, если свои ещё не заданы
    content.querySelector("select[name=macro]")?.addEventListener("change", () => {
      const before = { name: this.tile.name, img: this.tile.img };
      this._read();
      const m = tileMacro(this.tile);
      if (!m) return;
      const defName = !before.name || before.name === defaultTile().name || before.name === tileMacro({ macro: before.macro })?.name;
      if (defName || this.tile.name === defaultTile().name) this.tile.name = m.name;
      if (!this.tile.img || this.tile.img === DEFAULT_TILE_IMG) this.tile.img = m.img || DEFAULT_TILE_IMG;
      this.render();
    });
    // превью иконки
    const imgInput = content.querySelector("input[name=img]");
    const preview = content.querySelector(".bg3hud-tile-img img");
    imgInput?.addEventListener("change", () => { if (preview) preview.src = imgInput.value; });
  }

  async _onDropMacro(ev) {
    ev.preventDefault();
    this.element.querySelector(".bg3hud-drop")?.classList.remove("dragover");
    let data;
    try { data = foundry.applications.ux.TextEditor.implementation.getDragEventData(ev); } catch { return; }
    if (data?.type !== "Macro") return ui.notifications.warn("BG3 HUD: сюда можно перетащить только макрос");
    const macro = data.uuid ? await foundry.utils.fromUuid(data.uuid) : null;
    if (!macro) return;
    this._read();
    this.tile.macro = macro.uuid;
    if (!this.tile.name || this.tile.name === defaultTile().name) this.tile.name = macro.name;
    if (!this.tile.img || this.tile.img === DEFAULT_TILE_IMG) this.tile.img = macro.img || DEFAULT_TILE_IMG;
    this.render();
  }

  /** Считать форму в this.tile (без сохранения). */
  _read() {
    const f = this.element?.elements;
    if (!f) return this.tile;
    const n = Math.max(1, Math.floor(Number(f.extraN?.value) || 1));
    this.tile = normalizeTile({
      name: String(f.name?.value ?? "").trim() || "Плитка",
      img: String(f.img?.value ?? "").trim() || DEFAULT_TILE_IMG,
      macro: f.macro?.value || null,
      cost: f.cost?.value || "free",
      extra: f.extraKey?.value ? { key: f.extraKey.value, n } : null,
      suppress: !!f.suppress?.checked,
      desc: String(f.desc?.value ?? "").trim()
    });
    return this.tile;
  }

  static #onPickImg() {
    this._read();
    new foundry.applications.apps.FilePicker.implementation({
      type: "image",
      current: this.tile.img,
      callback: (path) => {
        this.tile.img = path;
        const input = this.element.querySelector("input[name=img]");
        if (input) input.value = path;
        const img = this.element.querySelector(".bg3hud-tile-img img");
        if (img) img.src = path;
      }
    }).browse(this.tile.img);
  }

  static #onImgFromMacro() {
    this._read();
    const m = tileMacro(this.tile);
    if (!m) return ui.notifications.warn("BG3 HUD: сначала выберите макрос");
    this.tile.img = m.img || DEFAULT_TILE_IMG;
    this.render();
  }

  static async #onEditMacro() {
    this._read();
    const m = this.tile.macro ? await foundry.utils.fromUuid(this.tile.macro) : null;
    if (!m) return ui.notifications.warn("BG3 HUD: макрос не выбран");
    m.sheet?.render(true);
  }

  static async #onNewMacro() {
    this._read();
    try {
      const m = await CONFIG.Macro.documentClass.create({
        name: this.tile.name || "Новый макрос",
        type: "script",
        img: this.tile.img || DEFAULT_TILE_IMG,
        command: `// Плитка BG3 HUD «${this.tile.name}»\n// Доступно: actor, token, tile, event\nconsole.log("${MODULE_ID} | плитка", tile?.name, actor?.name);\n`
      });
      if (!m) return;
      this.tile.macro = m.uuid;
      this.render();
      m.sheet?.render(true);
    } catch (e) {
      ERR("создание макроса", e);
      ui.notifications.error(`BG3 HUD: не удалось создать макрос — ${e.message}`);
    }
  }

  static async #onSave() {
    const t = this._read();
    if (!t.macro) {
      const ok = await foundry.applications.api.DialogV2.confirm({
        window: { title: "Плитка без макроса" },
        content: "<p>Макрос не выбран — плитка ничего не будет делать. Сохранить всё равно?</p>",
        rejectClose: false
      });
      if (!ok) return;
    }
    await saveSlots(this.actor, [{ ...this.slot, entry: { type: "Tile", tile: t } }]);
    LOG(`плитка «${t.name}» сохранена: ${this.actor.name} ${this.slot.section}.${this.slot.key}`);
    this.close();
  }

  static #onCancel() { this.close(); }
}

/** Первая свободная ячейка хотбара (сверху слева) или null. */
export function firstFreeCell(actor, rows, cols, cellKey) {
  const layout = getLayout(actor);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const k = cellKey(r, c);
    if (!layout.cells[k]) return { section: "cells", key: k };
  }
  return null;
}
