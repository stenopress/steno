import { parse as parseToml } from "@std/toml";
import { parse as parseYaml } from "@std/yaml";
import { dirname, fromFileUrl } from "@std/path";
import { disposeIsolatedPlugins, loadIsolatedPlugin } from "../plugins/isolated_plugin.ts";
import { isStenoPlugin } from "../plugins/plugins.ts";
import { pluginSourceRevisions } from "../plugins/source_revision.ts";
import type { PluginEntry, PluginSourcePolicy, SiteConfig, StenoPlugin } from "../types.ts";
import { DEFAULT_DEV_PORT } from "../utils/server.ts";
import { errorMessage } from "../utils/text.ts";
import { DiagnosticBag, enforceDiagnostics } from "./diagnostics.ts";
import { validateSiteConfig } from "./config_validation.ts";

type PluginFactory = (options: Record<string, unknown>) => StenoPlugin | Promise<StenoPlugin>;

type ResolvedPluginSourcePolicy = Required<PluginSourcePolicy>;

/** Local trusted entry points eligible for development reloads. */
export function resolvePluginWatchDirs(config: SiteConfig): string[] {
  return [
    ...new Set(
      trustedLocalSources(config).flatMap((source) => {
        try {
          return [dirname(fromFileUrl(source))];
        } catch {
          return [];
        }
      }),
    ),
  ];
}

function trustedLocalSources(config: SiteConfig): string[] {
  if (!resolvePluginSourcePolicy(config).allowLocal) return [];
  return (config.plugins ?? []).flatMap((configured) => {
    const entry = toPluginEntry(configured);
    return entry && entry.mode !== "isolated" && entry.package.startsWith("file://")
      ? [entry.package]
      : [];
  });
}

/** Content revisions also detect edits that preserve file size and modification time. */
export async function getPluginSourceRevisions(
  config: SiteConfig,
): Promise<Record<string, string>> {
  const revisions: Record<string, string> = {};
  for (const source of trustedLocalSources(config)) {
    try {
      const bytes = await Deno.readFile(new URL(source));
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      revisions[source] = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      // The loader reports missing or unreadable sources through its normal diagnostics.
      revisions[source] = "unavailable";
    }
  }
  return revisions;
}

export function resolvePluginSourcePolicy(config: SiteConfig): ResolvedPluginSourcePolicy {
  const policy =
    config.pluginSourcePolicy ??
    config.custom?.pluginSourcePolicy ??
    config.custom?.pluginSecurity ??
    {};
  return {
    allowLocal: policy.allowLocal === true,
    allowRemoteHttp: policy.allowRemoteHttp === true,
    allowNodeBuiltins: policy.allowNodeBuiltins === true,
    allowThemePlugins: policy.allowThemePlugins !== false,
  };
}

/** Resolves the active theme module specifier, preferring top-level `theme`. */
export function resolveTheme(config: SiteConfig): string | undefined {
  return config.theme ?? config.custom?.theme;
}

/** Resolves theme configuration values, preferring top-level `themeConfig`. */
export function resolveThemeConfig(config: SiteConfig): Record<string, unknown> | undefined {
  return config.themeConfig ?? config.custom?.themeConfig;
}

export { resolveShortUrls } from "@steno/core/config";

/** Resolves the development server port. */
export function resolveDevPort(config: SiteConfig): number {
  return config.devPort ?? config.custom?.devPort ?? DEFAULT_DEV_PORT;
}

/** Resolves whether a specific `minify` kind (`css`/`html`) is enabled. Defaults to `true`. */
function resolveMinifyKind(config: SiteConfig, kind: "css" | "html"): boolean {
  const { minify } = config;
  if (typeof minify === "boolean") return minify;
  return minify?.[kind] ?? true;
}

/** Resolves whether theme CSS assets get minified. */
export function resolveMinifyCss(config: SiteConfig): boolean {
  return resolveMinifyKind(config, "css");
}

/** Resolves whether rendered HTML pages get minified. */
export function resolveMinifyHtml(config: SiteConfig): boolean {
  return resolveMinifyKind(config, "html");
}

/** Resolves global values exposed to templates. */
export function resolveGlobals(config: SiteConfig): Record<string, unknown> | undefined {
  return config.globals ?? config.custom?.globals;
}

export function getBlockedPluginReason(
  packageName: string,
  policy: ResolvedPluginSourcePolicy,
): string | null {
  if (!packageName.trim()) {
    return "plugin package specifier cannot be empty.";
  }

  if (
    packageName.startsWith("./") ||
    packageName.startsWith("../") ||
    packageName.startsWith("/")
  ) {
    return "path-based specifiers are not allowed. Use a registry package specifier (for example `jsr:` or `npm:`), or enable local plugins and use a `file://` URL.";
  }

  let url: URL | null = null;
  try {
    url = new URL(packageName);
  } catch {
    return "plugin specifier must use an explicit protocol (for example `jsr:`, `npm:`, `file://`, or `https://`).";
  }

  switch (url.protocol) {
    case "jsr:":
    case "npm:":
      return null;
    case "file:":
      return policy.allowLocal
        ? null
        : "local `file://` plugin imports are disabled by default. Set `pluginSourcePolicy.allowLocal: true` to allow them.";
    case "http:":
    case "https:":
      return policy.allowRemoteHttp
        ? null
        : "remote `http(s)://` plugin imports are disabled by default. Set `pluginSourcePolicy.allowRemoteHttp: true` to allow them.";
    case "node:":
      return policy.allowNodeBuiltins
        ? null
        : "`node:` builtin plugin imports are disabled by default. Set `pluginSourcePolicy.allowNodeBuiltins: true` to allow them.";
    case "data:":
    case "blob:":
      return `\`${url.protocol}\` plugin imports are not allowed.`;
    default:
      return `unsupported plugin protocol "${url.protocol}".`;
  }
}

function toPluginEntry(input: unknown): PluginEntry | null {
  if (typeof input === "string") {
    return { package: input };
  }
  if (!input || typeof input !== "object") {
    return null;
  }

  const candidate = input as Record<string, unknown>;
  if (typeof candidate.package !== "string") {
    return null;
  }

  if (
    candidate.options !== undefined &&
    (!candidate.options ||
      typeof candidate.options !== "object" ||
      Array.isArray(candidate.options))
  ) {
    return null;
  }

  if (
    candidate.mode !== undefined &&
    candidate.mode !== "trusted" &&
    candidate.mode !== "isolated"
  ) {
    return null;
  }

  const permissions = candidate.permissions;
  if (
    permissions !== undefined &&
    (!permissions ||
      typeof permissions !== "object" ||
      Array.isArray(permissions) ||
      Object.values(permissions).some(
        (value) => !Array.isArray(value) || value.some((entry) => typeof entry !== "string"),
      ))
  ) {
    return null;
  }

  if (
    candidate.timeoutMs !== undefined &&
    (typeof candidate.timeoutMs !== "number" ||
      !Number.isFinite(candidate.timeoutMs) ||
      candidate.timeoutMs <= 0)
  ) {
    return null;
  }
  if (
    candidate.maxOutputBytes !== undefined &&
    (typeof candidate.maxOutputBytes !== "number" ||
      !Number.isInteger(candidate.maxOutputBytes) ||
      candidate.maxOutputBytes <= 0)
  ) {
    return null;
  }
  if (
    candidate.memoryMb !== undefined &&
    (typeof candidate.memoryMb !== "number" ||
      !Number.isInteger(candidate.memoryMb) ||
      candidate.memoryMb < 16)
  ) {
    return null;
  }
  if (candidate.integrity !== undefined && typeof candidate.integrity !== "string") return null;
  if (candidate.lockFile !== undefined && typeof candidate.lockFile !== "string") return null;

  return {
    package: candidate.package,
    options: candidate.options as Record<string, unknown> | undefined,
    mode: candidate.mode as PluginEntry["mode"],
    permissions: permissions as PluginEntry["permissions"],
    timeoutMs: candidate.timeoutMs as number | undefined,
    maxOutputBytes: candidate.maxOutputBytes as number | undefined,
    memoryMb: candidate.memoryMb as number | undefined,
    lockFile: candidate.lockFile as string | undefined,
    integrity: candidate.integrity as string | undefined,
  };
}

function clonePluginOptions(options: Record<string, unknown>): Record<string, unknown> {
  const cloned = structuredClone(options);
  return Object.freeze(cloned);
}

function isPinnedRegistryPlugin(packageName: string): boolean {
  if (packageName.startsWith("jsr:")) {
    return /^jsr:(?:@[^/]+\/[^@]+|[^@]+)@[^/]+/.test(packageName);
  }
  if (packageName.startsWith("npm:")) {
    return /^npm:(?:@[^/]+\/[^@]+|[^@]+)@[^/]+/.test(packageName);
  }
  return true;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function verifyPluginIntegrity(entry: PluginEntry): Promise<void> {
  if (!entry.integrity) return;
  if (!entry.integrity.startsWith("sha256-")) {
    throw new Error("Plugin integrity must use the `sha256-<base64>` format.");
  }

  let source: Uint8Array;
  if (entry.package.startsWith("file://")) {
    source = await Deno.readFile(new URL(entry.package));
  } else if (entry.package.startsWith("https://") || entry.package.startsWith("http://")) {
    const response = await fetch(entry.package);
    if (!response.ok) {
      throw new Error(
        `Unable to fetch plugin for integrity verification: HTTP ${response.status}.`,
      );
    }
    source = new Uint8Array(await response.arrayBuffer());
  } else {
    throw new Error(
      "Per-plugin integrity currently supports `file://` and HTTP(S) sources. Use a frozen Deno lockfile for JSR/npm plugins.",
    );
  }

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", source.slice().buffer));
  const actual = `sha256-${encodeBase64(digest)}`;
  if (actual !== entry.integrity) {
    throw new Error(
      `Plugin integrity mismatch: expected "${entry.integrity}", received "${actual}".`,
    );
  }
}

/**
 * Loads trusted plugin factories declared in the site config.
 *
 * The configured source policy filters top-level module specifiers only.
 * Loaded plugins execute in-process with Steno's Deno permissions.
 */
export async function loadPlugins(
  config: SiteConfig,
  diagnostics: DiagnosticBag = new DiagnosticBag(),
  sourceRevisions: Record<string, string> = {},
): Promise<StenoPlugin[]> {
  if (!config.plugins?.length) return [];

  const plugins: StenoPlugin[] = [];
  const sourcePolicy = resolvePluginSourcePolicy(config);

  for (const [index, configuredEntry] of config.plugins.entries()) {
    const entry = toPluginEntry(configuredEntry);
    if (!entry) {
      diagnostics.add({
        code: "plugin-entry-invalid",
        severity: "error",
        message: `Invalid plugin entry at "plugins[${index}]" in config.`,
        hint: 'Each entry must be a package specifier string, or an object with at least a "package" field.',
      });
      continue;
    }

    const packageName = entry.package;
    const options = entry.options ?? {};

    const blockedReason = getBlockedPluginReason(packageName, sourcePolicy);
    if (blockedReason) {
      diagnostics.add({
        code: "plugin-load-failed",
        severity: "error",
        message: `Blocked plugin source "${packageName}": ${blockedReason}`,
        file: packageName,
        plugin: packageName,
        hint: "Adjust pluginSourcePolicy if this source should be allowed.",
      });
      continue;
    }

    try {
      if (entry.mode === "isolated" && !isPinnedRegistryPlugin(packageName)) {
        throw new Error(
          `Isolated registry plugin "${packageName}" must include an explicit version.`,
        );
      }
      if (
        entry.mode === "isolated" &&
        (packageName.startsWith("http://") || packageName.startsWith("https://")) &&
        !entry.integrity
      ) {
        throw new Error(
          `Isolated URL plugin "${packageName}" must include a SHA-256 integrity value.`,
        );
      }
      await verifyPluginIntegrity(entry);

      if (entry.mode === "isolated") {
        plugins.push(await loadIsolatedPlugin(entry));
        continue;
      }

      let importSpecifier = packageName;
      if (packageName.startsWith("file://") && sourceRevisions[packageName]) {
        const url = new URL(packageName);
        url.searchParams.set("steno_revision", sourceRevisions[packageName]);
        importSpecifier = url.href;
      }
      const mod = await import(importSpecifier);
      const factory = mod.default ?? mod;

      if (typeof factory !== "function") {
        diagnostics.add({
          code: "plugin-load-failed",
          severity: "error",
          message: `Plugin "${packageName}" does not export a default function.`,
          file: packageName,
          plugin: packageName,
          hint: "Export a default plugin factory that returns a valid Steno plugin object.",
        });
        continue;
      }

      const plugin = await (factory as PluginFactory)(clonePluginOptions(options));
      if (!isStenoPlugin(plugin)) {
        diagnostics.add({
          code: "plugin-load-failed",
          severity: "error",
          message: `Plugin "${packageName}" returned an invalid plugin object.`,
          file: packageName,
          plugin: packageName,
          hint: 'Its factory must return an object with at least a "name".',
        });
        continue;
      }

      if (sourceRevisions[packageName]) {
        pluginSourceRevisions.set(plugin, sourceRevisions[packageName]);
      }
      plugins.push(plugin);
    } catch (err) {
      if (entry.mode === "isolated") {
        disposeIsolatedPlugins(plugins);
        throw new Error(
          `Failed to load isolated plugin "${packageName}" from the configured plugin entry: ${errorMessage(err)}. Check its permissions and pinned source, then compare its requirements with the isolated plugin policy.`,
          { cause: err },
        );
      }
      diagnostics.add({
        code: "plugin-load-failed",
        severity: "error",
        message: `Failed to load plugin "${packageName}": ${errorMessage(err)}`,
        file: packageName,
        plugin: packageName,
        hint: "Check the package specifier, registry/network access, and the plugin's documented setup requirements.",
      });
    }
  }

  return plugins;
}

/** Reads, parses, and validates a Steno site configuration file.
 *
 * Type mismatches against `SiteConfig`'s documented shape are fatal
 * unconditionally (dev included) via {@link validateSiteConfig} - a config
 * that doesn't parse into its documented shape isn't something worth
 * building from, even provisionally. Unrecognized top-level keys are
 * reported as warnings, same as before.
 */
export function loadConfig(configPath: string): SiteConfig {
  let fileContents: string;
  try {
    fileContents = Deno.readTextFileSync(configPath);
  } catch (error) {
    throw new Error(
      `Could not read configuration file "${configPath}": ${errorMessage(error)}. Check that the path exists and is readable, then rerun with the correct --config path if needed.`,
      { cause: error },
    );
  }
  const parser =
    configPath.endsWith(".yaml") || configPath.endsWith(".yml")
      ? parseYaml
      : configPath.endsWith(".toml")
        ? parseToml
        : undefined;

  if (!parser) {
    throw new Error(
      `Unsupported config file format at "${configPath}". Please use .yaml, .yml, or .toml. Rename the file or pass a supported path with --config.`,
    );
  }

  let config: unknown;
  try {
    config = parser(fileContents);
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("expected a top-level object");
    }
  } catch (error) {
    const detail = errorMessage(error);
    throw new Error(
      `Failed to parse config "${configPath}": ${detail}. Check the file syntax near the reported location.`,
      { cause: error },
    );
  }

  const diagnostics = new DiagnosticBag(configPath);
  validateSiteConfig(config as Record<string, unknown>, configPath, diagnostics);
  enforceDiagnostics(diagnostics, false);

  return config as SiteConfig;
}
