// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — регистрация настроек
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, CFG } from "./config.js";

const rerender = () => globalThis.BG3HUD?.hud?.requestRender();
const restyle  = () => globalThis.BG3HUD?.hud?.applyStyle();

export function registerSettings() {
  const reg = (key, data) => game.settings.register(MODULE_ID, key, data);

  // ── скрытые ─────────────────────────────────────────────────────────
  reg("enabled", { scope: "client", config: false, type: Boolean, default: true });

  // ── внешний вид (клиент) ────────────────────────────────────────────
  reg("scale", {
    name: "Масштаб интерфейса, %",
    scope: "client", config: true, type: Number,
    range: { min: 50, max: 150, step: 5 }, default: 100, onChange: restyle
  });
  reg("bottomOffset", {
    name: "Отступ снизу, px",
    scope: "client", config: true, type: Number,
    range: { min: 0, max: 200, step: 2 }, default: 8, onChange: restyle
  });
  reg("horizontalOffset", {
    name: "Сдвиг по горизонтали, px",
    hint: "Отрицательное значение — левее центра экрана, положительное — правее.",
    scope: "client", config: true, type: Number,
    range: { min: -800, max: 800, step: 10 }, default: -150, onChange: restyle
  });
  reg("cols", {
    name: "Хотбар: столбцов по умолчанию",
    hint: "Для персонажей, у которых размер ещё не менялся. Свой размер у каждого персонажа задаётся кнопками рядом с хотбаром.",
    scope: "client", config: true, type: Number,
    range: { min: 4, max: 24, step: 1 }, default: CFG.DEFAULT_COLS, onChange: rerender
  });
  reg("rows", {
    name: "Хотбар: рядов по умолчанию",
    hint: "Для персонажей, у которых размер ещё не менялся. Свой размер у каждого персонажа задаётся кнопками рядом с хотбаром.",
    scope: "client", config: true, type: Number,
    range: { min: 1, max: 8, step: 1 }, default: CFG.DEFAULT_ROWS, onChange: rerender
  });
  reg("portraitSource", {
    name: "Картинка портрета",
    scope: "client", config: true, type: String,
    choices: { actor: "Портрет персонажа", token: "Изображение токена" },
    default: "actor", onChange: rerender
  });
  reg("hideMacroBar", {
    name: "Скрывать панель макросов Foundry",
    scope: "client", config: true, type: String,
    choices: { never: "Никогда", visible: "Когда виден HUD", always: "Всегда" },
    default: "visible", onChange: restyle
  });
  reg("fallbackCharacter", {
    name: "Показывать своего персонажа без выделения",
    hint: "Если токен не выделен — показывать назначенного игроку персонажа.",
    scope: "client", config: true, type: Boolean, default: true, onChange: () => globalThis.BG3HUD?.hud?.refreshTarget()
  });
  reg("showItemNames", {
    name: "Подписи под иконками",
    scope: "client", config: true, type: Boolean, default: false, onChange: restyle
  });

  // ── счётчик действий (мир) ──────────────────────────────────────────
  reg("economyEnabled", {
    name: "Счётчик действий: автоматическое списание",
    hint: "Тратить действие / бонус / реакцию при использовании предметов в бою по типу активации.",
    scope: "world", config: true, type: Boolean, default: true, onChange: rerender
  });
  reg("economyMode", {
    name: "Счётчик действий: контроль",
    hint: "Что делать, если ресурса не осталось. Блокировка действует только на игроков, ГМа только предупреждает.",
    scope: "world", config: true, type: String,
    choices: { off: "Только считать", warn: "Предупреждать", block: "Запрещать" },
    default: "warn"
  });
  reg("economyOwnTurnOnly", {
    name: "Счётчик: действие и бонус только в свой ход",
    hint: "Вне своего хода тратится только реакция.",
    scope: "world", config: true, type: Boolean, default: true
  });
  reg("economyNPC", {
    name: "Счётчик: вести для NPC",
    scope: "world", config: true, type: Boolean, default: true
  });
  reg("trackMovement", {
    name: "Счётчик: учитывать передвижение",
    hint: "Считать пройденное расстояние токена в его ход (по сетке сцены).",
    scope: "world", config: true, type: Boolean, default: true, onChange: rerender
  });
  reg("movementLimit", {
    name: "Счётчик: ограничение передвижения",
    hint: "Что делать, если токен пытается пройти больше, чем осталось передвижения в его ход. Запрет действует на игроков; ГМ только получает предупреждение (он может двигать токены как угодно).",
    scope: "world", config: true, type: String,
    choices: { off: "Не ограничивать", warn: "Предупреждать", block: "Запрещать" },
    default: "block"
  });
  reg("npcAutoRoll", {
    name: "Карточки действий: NPC бросают сами",
    hint: "Встречная проверка за NPC (без владельца-игрока) бросается автоматически лучшим навыком, как только карточка появилась. Выключено — ГМ жмёт кнопку NPC сам и выбирает навык, преимущество или помеху.",
    scope: "world", config: true, type: Boolean, default: false
  });
  reg("midiSync", {
    name: "Синхронизация с MIDI-QOL",
    hint: "Эффекты реакции/бонуса от MIDI отмечают ресурс как потраченный; ручной возврат снимает эффект.",
    scope: "world", config: true, type: Boolean, default: true
  });
}

export function registerKeybindings() {
  game.keybindings.register(MODULE_ID, "toggle", {
    name: "Показать / скрыть BG3 HUD",
    editable: [{ key: "KeyH", modifiers: ["Shift"] }],
    onDown: () => { globalThis.BG3HUD?.hud?.toggle(); return true; },
    restricted: false,
    precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL
  });
}
