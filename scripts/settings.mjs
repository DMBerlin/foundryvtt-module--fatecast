import {
  CHAT_LOG_MODES,
  MODULE_ID,
  NAT20_RULES,
  SETTINGS,
  THEMES,
} from "./constants.mjs";

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTINGS.THEME, {
    name: "FATECAST.Settings.Theme.Name",
    hint: "FATECAST.Settings.Theme.Hint",
    scope: "client",
    config: true,
    type: String,
    default: THEMES.DARK_FANTASY,
    choices: {
      [THEMES.DARK_FANTASY]: "FATECAST.Settings.Theme.DarkFantasy",
      [THEMES.NATIVE]: "FATECAST.Settings.Theme.Native",
    },
  });

  game.settings.register(MODULE_ID, SETTINGS.CHAT_LOG_MODE, {
    name: "FATECAST.Settings.ChatLogMode.Name",
    hint: "FATECAST.Settings.ChatLogMode.Hint",
    scope: "world",
    // Hidden until more than one chat output mode is actually implemented.
    config: false,
    type: String,
    default: CHAT_LOG_MODES.NATIVE_AND_SUMMARY,
    choices: {
      [CHAT_LOG_MODES.NATIVE_AND_SUMMARY]: "FATECAST.Settings.ChatLogMode.NativeAndSummary",
      [CHAT_LOG_MODES.SUMMARY_ONLY]: "FATECAST.Settings.ChatLogMode.SummaryOnly",
      [CHAT_LOG_MODES.NATIVE_ONLY]: "FATECAST.Settings.ChatLogMode.NativeOnly",
    },
  });

  game.settings.register(MODULE_ID, SETTINGS.NAT20_RULE, {
    name: "FATECAST.Settings.Nat20Rule.Name",
    hint: "FATECAST.Settings.Nat20Rule.Hint",
    scope: "world",
    config: true,
    type: String,
    default: NAT20_RULES.AUTO_SUCCESS_FAILURE,
    choices: {
      [NAT20_RULES.AUTO_SUCCESS_FAILURE]: "FATECAST.Settings.Nat20Rule.AutoSuccessFailure",
      [NAT20_RULES.HIGHLIGHT_ONLY]: "FATECAST.Settings.Nat20Rule.HighlightOnly",
    },
  });

  game.settings.register(MODULE_ID, SETTINGS.MUTE_AUDIO, {
    name: "FATECAST.Settings.MuteAudio.Name",
    hint: "FATECAST.Settings.MuteAudio.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MODULE_ID, SETTINGS.USE_DICE_SO_NICE, {
    name: "FATECAST.Settings.UseDiceSoNice.Name",
    hint: "FATECAST.Settings.UseDiceSoNice.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
  });
}
