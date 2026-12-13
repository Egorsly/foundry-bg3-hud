// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD — анимация прыжка через gm-hub/flight
//
//  Дугу (подъём + увеличение к середине, опускание к концу) и тень рисует
//  подмодуль gm-hub «flight» (2.2.4+, flight 1.2.1): флаг прыжка едет вместе
//  с перемещением токена, и каждый клиент ведёт свой mesh сам — видят все.
//  Здесь только настройки вида и вызов. Нет gm-hub — токен просто
//  перемещается (без дуги), механика прыжка от этого не зависит.
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, LOG, WARN } from "./config.js";
import * as N from "./net.js";

// Любой ключ из gm-hub/flight → JUMP_DEFAULTS (api.lib("flight").jumpDefaults())
export const JUMP_FX = {
  liftBase: 0.35,          // высота дуги при прыжке на 5 фт, клетки
  liftPer5ft: 0.1,         // + за каждые следующие 5 фт
  liftMax: 1.2,
  scaleBase: 1.12,         // увеличение на пике
  scalePer5ft: 0.025,
  scaleMax: 1.3,
  msPerFt: 40,             // длительность
  minMs: 550,
  maxMs: 1600,
  showShadow: true,
  shadowOpacity: 0.38,
  shadowOpacityPeak: 0.16,
  shadowScalePeak: 0.7,
  shadowBlur: 8,
  // пыль на толчке и приземлении (первый существующий путь)
  burst: ["jb2a.smoke.puff.side.grey", "jb2a.smoke.puff.ring.01.white"],
  landing: ["jb2a.smoke.puff.ring.01.white", "jb2a.impact.ground_crack.still_frame.01"],
  burstScale: 1.3
};

function flightLib() {
  const hub = game.modules.get("gm-hub");
  if (!hub?.active) return null;
  const F = hub.api?.lib?.("flight");
  return typeof F?.jump === "function" ? F : null;
}

let warned = false;

/**
 * Переместить токен прыжком в (to.x, to.y) (левый верхний угол).
 * Перемещение считается счётчиком HUD как обычный шаг.
 */
export async function jumpMove(tokenDoc, to, dist) {
  const F = flightLib();
  if (F) {
    const arc = await F.jump(tokenDoc, { x: to.x, y: to.y, dist, ...JUMP_FX });
    if (arc) { LOG(`прыжок: дуга gm-hub (${arc.ms} мс, ${(+arc.lift).toFixed(2)} кл, ×${(+arc.scale).toFixed(2)})`); return arc; }
  } else if (!warned) {
    warned = true;
    const hub = game.modules.get("gm-hub");
    const why = !hub ? "модуль gm-hub не установлен"
      : !hub.active ? "модуль gm-hub выключен в мире"
      : `в загруженном gm-hub ${hub.version ?? "?"} нет flight.jump (нужен 2.2.4+; если файлы уже обновлены — Ctrl+F5)`;
    WARN(`анимация прыжка: ${why} — токен перемещается без дуги`);
    ui.notifications.warn(`BG3 HUD: анимация прыжка недоступна — ${why}.`);
  }
  const ms = Math.max(JUMP_FX.minMs, Math.round(dist * JUMP_FX.msPerFt));
  await N.updateToken(tokenDoc, { x: to.x, y: to.y }, { animation: { duration: ms } });
  return { ms, lift: 0, scale: 1 };
}

export const JUMP_MODULE = MODULE_ID;
