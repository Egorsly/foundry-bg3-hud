// ════════════════════════════════════════════════════════════════════════
//  BG3 HUD (v14) — точка входа
// ════════════════════════════════════════════════════════════════════════
import { MODULE_ID, VERSION, CFG, LOG, WARN, setting } from "./config.js";
import { registerSettings, registerKeybindings } from "./settings.js";
import * as E from "./economy.js";
import { BG3Hud, registerSideButton, unregisterSideButton } from "./hud.js";
import { ActorConfigApp } from "./actor-config.js";
import { autoPopulate, clearLayout, getGridSize, setGridSize, addBaseActions } from "./layout.js";
import { initNet } from "./net.js";
import { ACTIONS, listActions, runAction, releaseGrapple, registerActionHooks, distFt, reachFt, rollCheck, ACFG } from "./actions.js";
import { ActionLibraryApp } from "./library.js";
import { JUMP_FX } from "./jumpfx.js";
import { registerSpellSync, syncSpells, spellMode } from "./spellsync.js";
import { TileConfigApp, runTile, TILE_COSTS } from "./tiles.js";
import { registerCardHooks, createCard, infoCard, registerResolver, rollOpt } from "./cards.js";

Hooks.once("init", () => {
  LOG(`старт v${VERSION}`);
  registerSettings();
  registerKeybindings();
  E.registerEconomyHooks();
  registerActionHooks();
  registerCardHooks();
  registerSpellSync();
  foundry.applications.handlebars.loadTemplates([`modules/${MODULE_ID}/templates/actor-config.hbs`]);
});

// Кнопка на панели токенов (v12: controls — массив)
Hooks.on("getSceneControlButtons", (controls) => {
  const token = controls.tokens;
  if (!token) return;
  const tool = {
    name: "bg3hud",
    title: "BG3 HUD",
    icon: "fas fa-gamepad",
    toggle: true,
    active: !!setting("enabled"),
    onChange: (_event, toggled) => globalThis.BG3HUD?.hud?.toggle(toggled)
  };
  tool.order = Object.keys(token.tools).length;
  token.tools[tool.name] = tool;
});

// Кнопка «BG3» в шапке листа персонажа (листы dnd5e 6.1.x — ApplicationV2)
Hooks.on("getHeaderControlsApplicationV2", (sheet, buttons) => {
  if (sheet.document?.documentName !== "Actor") return;
  const actor = sheet.actor ?? sheet.document;
  if (!actor?.isOwner) return;
  buttons.unshift({
    label: "BG3",
    action: "bg3hud-open-config",
    icon: "fas fa-gamepad",
    onClick: () => new ActorConfigApp(actor).render(true)
  });
});

Hooks.once("ready", () => {
  const hud = new BG3Hud();

  const api = {
    VERSION, CFG,
    hud,
    economy: {
      get: E.snapshot,
      spend: E.spend,
      restore: E.restore,
      grant: E.grant,
      reset: E.reset,
      dash: E.dash,
      addMovement: E.addMovement,
      setMovement: E.setMovement,
      addModifier: E.addModifier,
      removeModifier: E.removeModifier,
      getConfig: E.getConfig,
      setConfig: E.setConfig,
      suppress: E.suppress,
      canPay: E.canPay,
      payCost: E.payCost,
      isSuppressed: E.isSuppressed
    },
    spells: { mode: spellMode, sync: syncSpells },     // «Подготовка»: привести хотбар к подготовленным заклинаниям
    layout: { autoPopulate, clear: clearLayout, getSize: getGridSize, setSize: setGridSize, addBaseActions },
    actions: {
      CFG: ACFG,
      JUMP_FX,                              // вид прыжка (передаётся в gm-hub/flight.jump)
      list: listActions,
      get: (id) => ACTIONS[id] ?? null,
      run: runAction,                       // run("grapple", { actor, token, event })
      releaseGrapple,
      distFt, reachFt, rollCheck,
      openLibrary: (actor) => ActionLibraryApp.open(actor)
    },
    tiles: {
      COSTS: TILE_COSTS,
      run: (actor, tile, { token = null, event = null } = {}) => runTile(actor, token, tile, { event }),
      configure: (actor, slot, tile = null) => TileConfigApp.open(actor, slot, tile)   // slot: { section: "cells", key: "r0c3" }
    },
    cards: { create: createCard, info: infoCard, registerResolver, rollOpt },
    registerSideButton,                     // своя кнопка на боковой панели (для других модулей)
    unregisterSideButton,
    openConfig: (actor) => new ActorConfigApp(actor).render(true)
  };

  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = api;
  globalThis.BG3HUD = api;

  initNet();
  hud.init();

  if (game.system.id !== "dnd5e" || !game.system.version.startsWith("6.1.")) {
    WARN(`рассчитан на dnd5e 6.1.x, у вас ${game.system.id} ${game.system.version}`);
  }
  LOG("готов", api);
});
