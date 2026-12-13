// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD (v14) — константы, тексты, правила распознавания
// ════════════════════════════════════════════════════════════════════════

export const MODULE_ID = "bg3-hud";
export const VERSION = "1.11.3";

export const CFG = {
  // ── Хотбар ────────────────────────────────────────────────────────────
  DEFAULT_COLS: 12,
  DEFAULT_ROWS: 2,
  MAX_ROWS: 8,              // размер хотбара хранится у каждого персонажа (флаг grid)
  MIN_COLS: 4,
  MAX_COLS: 24,
  WEAPON_SLOTS: 2,          // ячейки оружия справа от хотбара

  // ── Рендер ────────────────────────────────────────────────────────────
  RENDER_DEBOUNCE_MS: 40,
  MAX_PIPS: 6,              // больше — показываем "n/max" вместо кружков

  // ── Счётчик действий ─────────────────────────────────────────────────
  // Встроенные ресурсы хода. Сбрасываются в начале хода персонажа.
  ECONOMY_KEYS: ["action", "bonus", "reaction"],

  // ID эффектов, которые MIDI-QOL вешает при трате реакции / бонуса.
  MIDI_EFFECT_IDS: {
    reaction: ["dnd5ereaction000"],
    bonus:    ["dnd5ebonusaction"]
  },
  MIDI_STATUSES: {
    reaction: ["reaction"],
    bonus:    ["bonusaction", "bonus-action"]
  },

  // Состояния (statuses) системы, при которых ресурсы хода обнуляются сами —
  // макросам не нужно вешать flags.bg3-hud.bonus.* -99 (v1.5).
  //   NO_ACTIONS  — «Недееспособен» и всё, что его включает: нет действий,
  //                 бонусных действий и реакций;
  //   NO_MOVEMENT — скорость 0.
  STATUS_NO_ACTIONS:  ["incapacitated", "stunned", "paralyzed", "unconscious", "petrified"],
  STATUS_NO_MOVEMENT: ["grappled", "restrained", "stunned", "paralyzed", "unconscious", "petrified"],

  // Распознавание особых действий по имени предмета/активности (RU + EN).
  RULES: {
    // \b в JS не работает с кириллицей — границы слов задаём явно
    dash:        [/(^|[\s:(\-—])(dash|рывок)($|[\s:)\-—.])/i],
    actionSurge: [/action\s*surge/i, /всплеск\s+действий/i],
    multiattack: [/multi\s*-?attack/i, /мульти\s*-?атака/i, /несколько\s+атак/i]
  },

  // «Дополнительная атака»: имя фичи → атак за действие Атака.
  // Базово 2; «Extra Attack (2)» → 3, «(3)» → 4.
  EXTRA_ATTACK: [/extra\s+attack/i, /дополнительн\w*\s+атак/i],

  // Опции update токена, при которых перемещение не считается
  // (телепорты из макросов): { teleport: true } или { bg3hud: { ignoreMovement: true } }
  MOVE_IGNORE_OPTIONS: ["teleport"],
  // update с { animate: false } — это телепорт (Туманный шаг, gm-hub teleport.place),
  // а не ходьба: передвижение не тратится
  MOVE_IGNORE_NO_ANIMATION: true,

  // Цвета BG3
  COLORS: {
    action:   "#43b04a",
    bonus:    "#e28a2b",
    reaction: "#b56ee0",
    attack:   "#d9d2c3",
    movement: "#e4bf49",
    slot:     "#4b8fe2",
    pact:     "#9a5ad6",
    tracker:  "#d5a25b"
  }
};

// Русские тексты интерфейса — в одном месте.
export const L = {
  action: "Действие",
  bonus: "Бонусное действие",
  reaction: "Реакция",
  attack: "Атаки в действии «Атака»",
  movement: "Передвижение",
  multiattack: "Мультиатака: атаки оружием бесплатно",
  slots: "Ячейки",
  pact: "Магия договора",
  cantrip: "Заговор",
  endTurn: "Завершить ход",
  yourTurn: "Ваш ход",
  shortRest: "Короткий отдых",
  longRest: "Продолжительный отдых",
  settings: "Настройки BG3 HUD персонажа",
  openSheet: "Открыть лист",
  removeFromBar: "Убрать с панели",
  fillMissing: "Дозаполнить панель",
  fillReset: "Заполнить заново",
  clearBar: "Очистить панель",
  resetTurn: "Сбросить счётчики хода",
  setMovement: "Изменить потраченное передвижение",
  deathSave: "Спасбросок от смерти",
  pipHint: "ЛКМ — потратить / вернуть",
  noActions: (what) => `Нет ресурса: ${what}`,
  notYourTurn: "Сейчас не ваш ход",
  onlyOwnItems: "На панель можно класть только предметы этого персонажа, их активности и макросы",
  noSpace: "На панели не хватило места — часть предметов не добавлена",
  noMovement: (left, u) => `Недостаточно передвижения (осталось ${left} ${u})`,
  noPermission: "Нет прав на изменение этого персонажа"
};

export const ROMAN = ["0", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX"];

export const LOG  = (...a) => console.log(`${MODULE_ID} |`, ...a);
export const WARN = (...a) => console.warn(`${MODULE_ID} |`, ...a);
export const ERR  = (...a) => console.error(`${MODULE_ID} |`, ...a);
export const DBG  = (...a) => { if (globalThis.BG3HUD_DEBUG) console.debug(`${MODULE_ID} |`, ...a); };

export const esc = (s) => Handlebars.escapeExpression(String(s ?? ""));

export function setting(key) {
  try { return game.settings.get(MODULE_ID, key); }
  catch { return undefined; }
}
