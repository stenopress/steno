export const PLUGIN_HOOKS = [
  "beforeBuild",
  "transformAst",
  "transformHtml",
  "afterPage",
  "afterBuild",
] as const;
Object.freeze(PLUGIN_HOOKS);
