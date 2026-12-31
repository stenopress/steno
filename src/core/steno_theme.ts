import { createHash } from "node:crypto";
import { dirname, fromFileUrl, isAbsolute, join, toFileUrl } from "@std/path";
import { Theme, bundledThemeLocalPath, bundledThemeSources } from "../theme/theme.ts";
import type { SiteConfig, StenoTheme } from "../types.ts";
import { errorMessage } from "../utils/text.ts";
import { resolveTheme, resolveThemeConfig } from "./config.ts";
import { DiagnosticBag } from "./diagnostics.ts";

export { bundledThemeLocalPath };

/** Whether `themeName` refers to a local filesystem path, not a package specifier. */
function isLocalThemePath(themeName: string): boolean {
  return themeName.startsWith(".") || themeName.startsWith("/") || themeName.startsWith("file://");
}

function resolveLocalThemeDir(themeName: string): string {
  return themeName.startsWith("file://")
    ? fromFileUrl(new URL(themeName))
    : isAbsolute(themeName)
      ? themeName
      : join(Deno.cwd(), themeName);
}

/**
 * Returns the local theme's directory to watch during `steno dev`, or
 * `undefined` when the configured theme isn't a local path — bundled/jsr/npm
 * themes aren't edited during a normal dev session, so there's nothing to
 * watch for them.
 */
export function resolveThemeWatchDir(config: SiteConfig): string | undefined {
  const themeName = resolveTheme(config);
  if (!themeName || !isLocalThemePath(themeName)) return undefined;
  return resolveLocalThemeDir(themeName);
}

// Scaffolded modules fetch their layouts at import time. Reuse the module
// only while both the entry point and its templates are unchanged.
async function importFresh(specifierUrl: string): Promise<unknown> {
  const url = new URL(specifierUrl);
  const revision = createHash("sha256").update(await Deno.readFile(url));
  const layouts = join(dirname(fromFileUrl(url)), "layouts");
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(layouts)) {
      if (entry.isFile && entry.name.endsWith(".tau")) names.push(entry.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  for (const name of names.sort()) {
    revision.update(name).update(await Deno.readFile(join(layouts, name)));
  }
  url.searchParams.set("steno_revision", revision.digest("hex"));
  return await import(url.href);
}

async function loadBundledTheme(
  themeName: string,
  themeConfig: Record<string, unknown> | undefined,
): Promise<Theme | undefined> {
  const localUrl = bundledThemeSources[themeName];
  if (!localUrl) return;
  const localPath = bundledThemeLocalPath(localUrl);
  if (!localPath) return;

  let localStat: Deno.FileInfo;
  try {
    localStat = await Deno.stat(localPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  if (localStat.isDirectory) {
    for (const themeFile of ["theme.yaml", "theme.yml"]) {
      let stat: Deno.FileInfo;
      try {
        stat = await Deno.stat(join(localPath, themeFile));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      if (stat.isFile) return await Theme.loadFromDirectory(localPath, themeConfig);
    }
    return;
  }

  const themeModule = await import(localUrl.href);
  const themeData = (themeModule.default || themeModule) as StenoTheme;
  return new Theme(themeData, themeConfig);
}

export async function loadTheme(
  config: SiteConfig,
  diagnostics: DiagnosticBag = new DiagnosticBag(),
): Promise<Theme | undefined> {
  const themeName = resolveTheme(config);
  if (!themeName) return;
  const themeConfig = resolveThemeConfig(config);

  try {
    const bundledTheme = await loadBundledTheme(themeName, themeConfig);
    if (bundledTheme) {
      return bundledTheme;
    }

    let themeModule: { default?: StenoTheme };
    if (isLocalThemePath(themeName)) {
      const themeDir = resolveLocalThemeDir(themeName);

      let resolvedPath = themeName.startsWith("file://") ? themeName : toFileUrl(themeDir).href;

      let stat: Deno.FileInfo | undefined;
      try {
        stat = Deno.statSync(new URL(resolvedPath));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }

      if (stat?.isDirectory) {
        for (const fileName of ["theme.yaml", "theme.yml"]) {
          try {
            Deno.statSync(join(themeDir, fileName));
          } catch (error) {
            if (error instanceof Deno.errors.NotFound) continue;
            throw error;
          }
          return await Theme.loadFromDirectory(themeDir, themeConfig);
        }
      }

      if (stat?.isDirectory) {
        let found = false;
        for (const entry of ["mod.ts", "theme.ts", "index.ts"]) {
          const directoryUrl = new URL(
            resolvedPath.endsWith("/") ? resolvedPath : `${resolvedPath}/`,
          );
          const testUrl = new URL(entry, directoryUrl);
          try {
            Deno.statSync(testUrl);
            resolvedPath = testUrl.href;
            found = true;
            break;
          } catch {
            // ignore
          }
        }
        if (!found) {
          diagnostics.add({
            code: "theme-load-failed",
            severity: "error",
            message: `Could not find mod.ts, theme.ts, or index.ts in theme directory "${themeName}".`,
            file: themeName,
            theme: themeName,
            hint: "A directory-based local theme needs a theme.yaml/theme.yml, or one of mod.ts/theme.ts/index.ts exporting a StenoTheme.",
          });
          return;
        }
      }

      themeModule = (await importFresh(resolvedPath)) as typeof themeModule;
    } else {
      themeModule = await import(themeName);
    }

    const themeData = (themeModule.default || themeModule) as StenoTheme;
    return new Theme(themeData, themeConfig);
  } catch (error) {
    diagnostics.add({
      code: "theme-load-failed",
      severity: "error",
      message: `Failed to load theme "${themeName}": ${errorMessage(error)}`,
      file: themeName,
      theme: themeName,
      hint: "Check the theme path or specifier, fix the named theme file, and confirm the module exports a valid StenoTheme.",
    });
  }
}
