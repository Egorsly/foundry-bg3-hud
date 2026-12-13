// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — окно «Библиотека действий»
//  Перетащите действие на хотбар или нажмите ▶, чтобы выполнить сразу.
// ════════════════════════════════════════════════════════════════════════
import { esc } from "./config.js";
import { listActions, actionTooltip, runAction } from "./actions.js";
import { addBaseActions } from "./layout.js";

const { ApplicationV2 } = foundry.applications.api;
const COST = {
  action: { label: "Действие", cls: "action" },
  bonus: { label: "Бонус", cls: "bonus" },
  attack: { label: "Атака", cls: "attack" },
  free: { label: "Свободно", cls: "free" }
};

export class ActionLibraryApp extends ApplicationV2 {
  static #instance = null;

  /** Одно окно на клиента; при повторном вызове переключается на нового персонажа. */
  static open(actor) {
    const app = (this.#instance ??= new ActionLibraryApp());
    app.actor = actor ?? null;
    app.render(true);
    return app;
  }

  static DEFAULT_OPTIONS = {
    id: "bg3hud-library",
    classes: ["bg3hud-library"],
    window: { title: "Библиотека действий", icon: "fas fa-book-open", resizable: true },
    position: { width: 430, height: "auto" },
    actions: {
      run: ActionLibraryApp.#onRun,
      addAll: ActionLibraryApp.#onAddAll
    }
  };

  get title() { return this.actor ? `Библиотека действий — ${this.actor.name}` : "Библиотека действий"; }

  async _renderHTML() {
    const rows = listActions().map(def => {
      const c = COST[def.cost] ?? COST.action;
      return `<li class="bg3hud-lib-row" draggable="true" data-id="${def.id}"
                  data-tooltip="${esc(actionTooltip(def, this.actor))}" data-tooltip-class="bg3hud-tooltip" data-tooltip-direction="LEFT">
        <img src="${def.img}" draggable="false">
        <div class="bg3hud-lib-text">
          <b>${esc(def.name)}</b>
          <span class="bg3hud-cost ${c.cls}">${c.label}${def.cunning ? " · Хитрое действие" : ""}</span>
        </div>
        <button type="button" data-action="run" data-id="${def.id}" data-tooltip="Выполнить сейчас"><i class="fas fa-play"></i></button>
      </li>`;
    }).join("");
    return `<p class="hint">Перетащите действие на хотбар или нажмите ▶. Источник иконок — game-icons.net (CC BY 3.0).</p>
      <ul class="bg3hud-lib-list">${rows}</ul>
      <button type="button" data-action="addAll" ${this.actor ? "" : "disabled"}><i class="fas fa-plus"></i> Добавить все на панель${this.actor ? ` ${esc(this.actor.name)}` : ""}</button>`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
    content.querySelectorAll(".bg3hud-lib-row").forEach(li => {
      li.addEventListener("dragstart", ev => {
        game.tooltip?.deactivate?.();
        ev.dataTransfer.setData("text/plain", JSON.stringify({ type: "BG3Action", id: li.dataset.id }));
        ev.dataTransfer.effectAllowed = "copy";
      });
    });
  }

  static async #onRun(event, target) {
    await runAction(target.dataset.id, { actor: this.actor ?? undefined, event });
  }

  static async #onAddAll() {
    if (this.actor) await addBaseActions(this.actor);
  }
}

