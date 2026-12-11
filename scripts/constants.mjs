export const MODULE_ID = "fatecast";
export const SOCKET_NAME = `module.${MODULE_ID}`;

export const SETTINGS = Object.freeze({
  THEME: "theme",
  CHAT_LOG_MODE: "chatLogMode",
  NAT20_RULE: "nat20Rule",
  MUTE_AUDIO: "muteAudio",
  USE_DICE_SO_NICE: "useDiceSoNice",
});

export const THEMES = Object.freeze({
  DARK_FANTASY: "dark-fantasy",
  NATIVE: "native",
});

export const CHAT_LOG_MODES = Object.freeze({
  NATIVE_AND_SUMMARY: "native_and_summary",
  SUMMARY_ONLY: "summary_only",
  NATIVE_ONLY: "native_only",
});

export const NAT20_RULES = Object.freeze({
  AUTO_SUCCESS_FAILURE: "auto_success_failure",
  HIGHLIGHT_ONLY: "highlight_only",
});

export const CHECK_MODES = Object.freeze({
  INDIVIDUAL: "individual",
  GROUP: "group",
  HELP: "help",
  OPPOSED: "opposed",
  EXTENDED: "extended",
});

export const GROUP_CRITERIA = Object.freeze({
  INDIVIDUAL: "individual",
  MAJORITY: "majority",
  ALL: "all",
});

export const DELIVERY_MODES = Object.freeze({
  POPUP: "popup",
  CHAT: "chat",
});

// Verified against tormenta20 v1.6.6 / v1.6.7 (CONFIG.T20.pericias).
export const T20_RESISTANCES = Object.freeze(["fort", "refl", "vont"]);

export const T20_ATTRIBUTES = Object.freeze(["for", "des", "con", "int", "sab", "car"]);

export const T20_DC_PRESETS = Object.freeze([10, 15, 20, 25, 30]);

export const HELP_BASE_DC = 10;
export const EXTENDED_DEFAULT_MAX_FAILURES = 3;
