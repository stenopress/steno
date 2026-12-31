import { getIsolatedPluginSignature as signature } from "@steno/core/isolated-plugin";
import type { StenoPlugin } from "../types.ts";

export { disposeIsolatedPlugins, loadIsolatedPlugin } from "@steno/core/isolated-plugin";

const buildSignatures = new WeakMap<StenoPlugin, string>();

export function getIsolatedPluginSignature(plugin: StenoPlugin): string | undefined {
  return buildSignatures.get(plugin) ?? signature(plugin);
}

export function scopePluginToBuild(plugin: StenoPlugin, signal: AbortSignal): StenoPlugin {
  const key = signature(plugin);
  if (key === undefined) return plugin;

  function guard<T, R>(hook?: (input: T) => R) {
    if (!hook) return undefined;
    return (input: T) => {
      signal.throwIfAborted();
      return hook(input);
    };
  }

  const scoped: StenoPlugin = {
    name: plugin.name,
    beforeBuild: guard(plugin.beforeBuild),
    transformAst: guard(plugin.transformAst),
    transformHtml: guard(plugin.transformHtml),
    afterPage: guard(plugin.afterPage),
    afterBuild: guard(plugin.afterBuild),
  };
  buildSignatures.set(scoped, key);
  return scoped;
}
