import { render } from "./template.ts";
import type { SiteConfig, StenoPlugin, StenoTheme, ThemeConfigField } from "./types.ts";
import type { CollectionMap } from "./collections.ts";
import { basename, fromFileUrl, isAbsolute, join, resolve, toFileUrl } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { transpile } from "@deno/emit";
import { type ESTree, isParseError, parseModule, parseScript } from "meriyah";
import { errorMessage, isRecord } from "./text.ts";
import { copyThemeAssets } from "./assets.ts";
import { loadThemeFunctions, validateThemeFunctions } from "./functions.ts";
import { resolveSchemaDefaults, type ThemeConfig, validateThemeConfig } from "./theme_config.ts";

export type { ThemeConfig } from "./theme_config.ts";

/** Observes template sources consumed by a single render, including nested components. */
export type ThemeRenderDependency = (
  kind: "layout" | "component",
  name: string,
  source: string | undefined,
) => void;

/** Bundled theme module specifiers mapped to their directory locations. */
export type BundledThemeSources = Readonly<Record<string, URL>>;

/** Returns a filesystem path for a product-supplied local theme URL. */
export function bundledThemeLocalPath(source: URL): string | undefined {
  return source.protocol === "file:" ? fromFileUrl(source) : undefined;
}

/**
 * The context object a page's layout template renders against — every
 * field here is reachable in a `.tau` template as `{ field }`. Steno's
 * own build pipeline always sets these; they're typed optional here so a
 * hand-built context (tests, a theme's own render helpers) isn't forced
 * to fabricate every field — Tau templates already guard access with
 * `{#if theme.accent}`-style checks, so treat these the same way. Page
 * frontmatter and public env vars are additionally spread in at the top
 * level, which the index signature covers, since their exact keys vary
 * per project.
 *
 * `content` (the page's rendered HTML body) isn't included here — it's
 * merged in separately by `Theme.renderLayout`, which is also why this
 * type covers `renderLayout`'s `variables` parameter rather than the
 * complete rendered context.
 */
export interface PageRenderContext {
  /** The page's title — frontmatter, inferred from content, or the site title. */
  title?: string;
  /** Resolved site config, with any per-page `steno.*` overrides applied. */
  site?: SiteConfig;
  /** Values from top-level `globals` and any per-page `steno.globals` override, merged. */
  globals?: Record<string, unknown>;
  /** Public (non-secret) environment variables exposed to templates — also spread at the top level. */
  env?: Record<string, string>;
  /** Named collections available to templates — see `docs/content.md`. */
  collections?: CollectionMap;
  /** Parsed `_data/*` files, keyed by file name. */
  data?: Record<string, unknown>;
  /** This theme's name, version, and resolved configuration — `undefined` when the site has no theme. */
  theme?: { name: string; version: string } & ThemeConfig;
  /** Each theme asset's original relative path mapped to its (possibly content-hashed) output path. */
  assets?: Record<string, string>;
  /** Every other page frontmatter field and public env var, spread at the top level. */
  [key: string]: unknown;
}

interface ThemeDirectoryMetadata {
  name?: string;
  version?: string;
  components?: Record<string, string>;
  defaultConfig?: ThemeConfig;
  configSchema?: Record<string, ThemeConfigField>;
  extends?: string;
  functions?: string;
}

/** A directory theme's own data plus the source paths its layouts/components loaded from. */
interface LoadedDirectoryTheme {
  theme: StenoTheme;
  layoutPaths: Record<string, string>;
  componentPaths: Record<string, string>;
}

/**
 * Merges a base theme with overrides, producing a new `StenoTheme`.
 *
 * `layouts`, `components`, `functions`, `assets`, `configSchema`, and `defaultConfig` are
 * merged shallowly by key (override wins per key, unset base keys survive).
 * `name`, `version`, and `plugins` are replaced wholesale when present in
 * `overrides`. Use this instead of a raw object spread when extending a
 * bundled theme - a plain `{ ...base, layouts: { ...only-the-new-ones } }`
 * silently drops any base layout not re-listed.
 */
export function mergeTheme(base: StenoTheme, overrides: Partial<StenoTheme>): StenoTheme {
  return {
    name: overrides.name ?? base.name,
    version: overrides.version ?? base.version,
    layouts: { ...base.layouts, ...overrides.layouts },
    components: { ...base.components, ...overrides.components },
    functions: { ...base.functions, ...overrides.functions },
    assets: { ...base.assets, ...overrides.assets },
    configSchema: { ...base.configSchema, ...overrides.configSchema },
    defaultConfig: { ...base.defaultConfig, ...overrides.defaultConfig },
    plugins: overrides.plugins ?? base.plugins,
  };
}

function readOptionalDirectory(dir: string): Deno.DirEntry[] {
  let stat: Deno.FileInfo;
  try {
    stat = Deno.lstatSync(dir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  if (stat.isSymlink) throw new Error(`Unsupported theme symlink "${dir}".`);
  if (!stat.isDirectory) throw new Error(`Theme path "${dir}" is not a directory.`);
  return [...Deno.readDirSync(dir)];
}

function walkFiles(dir: string, visit: (fullPath: string, relPath: string) => void): void {
  const walk = (currentDir: string, relPrefix = "") => {
    for (const entry of readOptionalDirectory(currentDir)) {
      const fullPath = join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymlink) throw new Error(`Unsupported theme symlink "${fullPath}".`);
      if (entry.isDirectory) walk(fullPath, relPath);
      else if (entry.isFile) visit(fullPath, relPath);
    }
  };
  walk(dir);
}

async function transpileScript(fullPath: string): Promise<string> {
  const sourceUrl = toFileUrl(fullPath);
  const result = await transpile(sourceUrl);
  const code = result.get(sourceUrl.href);
  if (code === undefined) {
    throw new Error(`Failed to transpile theme script "${fullPath}".`);
  }
  return code;
}

function scriptSpecifier(node: ESTree.Node): string | null | undefined {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
      return node.source?.value;
    case "ImportExpression":
      if (node.source.type === "Literal" && typeof node.source.value === "string") {
        return node.source.value;
      }
      if (node.source.type === "TemplateLiteral" && node.source.expressions.length === 0) {
        return node.source.quasis[0]?.value.cooked;
      }
  }
}

function validateScriptImports(code: string, sourcePath: string): void {
  if (code === "") return;
  const options = { jsx: sourcePath.endsWith(".jsx") };
  let program: ESTree.Program;
  try {
    program = parseModule(code, options);
  } catch (error) {
    if (!isParseError(error)) throw error;
    program = parseScript(code, { ...options, webcompat: true });
  }

  const nodes: ESTree.Node[] = [program];
  let node: ESTree.Node | undefined;
  while ((node = nodes.pop()) !== undefined) {
    const specifier = scriptSpecifier(node);
    if (
      specifier &&
      /^(?:\.\.?\/|\/(?!\/)|file:)[^?#]*\.(?:[cm]?ts|tsx)(?:[?#]|$)/i.test(specifier)
    ) {
      throw new Error(
        `Theme script "${sourcePath}" imports local TypeScript "${specifier}". Bundle local TypeScript dependencies before adding the script to the theme.`,
      );
    }
    const children = Object.values(node)
      .flat()
      .filter(
        (child: unknown): child is ESTree.Node => isRecord(child) && typeof child.type === "string",
      );
    for (const child of children) nodes.push(child);
  }
}

/**
 * Represents a Steno Theme, providing methods to load, render layouts and components,
 * and copy static assets.
 */
export class Theme {
  /** The theme name. */
  public name: string;
  /** The theme version. */
  public version: string;
  /** The merged configuration options (defaults + user overrides). */
  public config: ThemeConfig;
  private themeData: StenoTheme;
  private readonly functionsSignature?: string;
  private layoutPaths: Record<string, string> = {};
  private componentPaths: Record<string, string> = {};
  /** An array of plugins bundled with this theme. */
  public readonly plugins: StenoPlugin[];

  /**
   * Creates a new Theme instance.
   *
   * @param themeData - The base configuration/templates of the theme.
   * @param userConfig - Optional overrides for the theme defaults.
   * @throws {Error} if `themeData` doesn't have a usable name, version, or
   *   at least one layout. Thrown rather than deferred to render time, since
   *   the alternative is a confusing per-page "Layout not found" error much
   *   later - a theme this incomplete can't render anything at all. Callers
   *   that load a theme (`loadTheme` in `steno_theme.ts`) already wrap
   *   construction in a try/catch that turns this into a proper
   *   `theme-load-failed` diagnostic, so this can stay a plain throw.
   */
  constructor(themeData: StenoTheme, userConfig: ThemeConfig = {}) {
    if (typeof themeData.name !== "string" || !themeData.name.trim()) {
      throw new Error('A theme must have a non-empty "name".');
    }
    if (typeof themeData.version !== "string" || !themeData.version.trim()) {
      throw new Error(
        `Theme "${themeData.name}" must have a non-empty "version" as a quoted string.`,
      );
    }
    if (!isRecord(themeData.layouts) || Object.keys(themeData.layouts).length === 0) {
      throw new Error(`Theme "${themeData.name}" declares no layouts - it needs at least one.`);
    }

    validateThemeFunctions(themeData.functions);
    const functions =
      themeData.functions && Object.keys(themeData.functions).length > 0
        ? { ...themeData.functions }
        : undefined;
    this.themeData = { ...themeData, functions };
    if (functions) {
      // Closures cannot be serialized; never reuse a previous instance's page cache.
      this.functionsSignature = crypto.randomUUID();
    }
    this.name = themeData.name;
    this.version = themeData.version;
    this.plugins = themeData.plugins ?? [];

    this.config = {
      ...resolveSchemaDefaults(themeData.configSchema),
      ...themeData.defaultConfig,
      ...userConfig,
    };
    if (themeData.configSchema) {
      validateThemeConfig(this.name, themeData.configSchema, this.config);
    }
  }

  /** Resolves and validates shallow theme overrides for a single page. */
  public resolveConfig(overrides: ThemeConfig = {}): ThemeConfig {
    // Base config already validated in constructor; skip re-validating when no override.
    if (Object.keys(overrides).length === 0) return this.config;

    const config = { ...this.config, ...overrides };
    if (this.themeData.configSchema) {
      validateThemeConfig(this.name, this.themeData.configSchema, config);
    }
    return config;
  }

  /**
   * Helper to load a filesystem-based theme directory using a theme.yaml file.
   *
   * @param dir - The path to the theme directory.
   * @param userConfig - Optional overrides for the theme configuration.
   * @param bundledThemes - Named base themes with local directory overrides.
   * @returns A new {@link Theme} instance.
   */
  public static async loadFromDirectory(
    dir: string,
    userConfig: ThemeConfig = {},
    bundledThemes: BundledThemeSources = {},
  ): Promise<Theme> {
    const { theme, layoutPaths, componentPaths } = await Theme.loadDirectoryChain(
      dir,
      new Set(),
      bundledThemes,
    );

    const themeInstance = new this(theme, userConfig);
    themeInstance.layoutPaths = layoutPaths;
    themeInstance.componentPaths = componentPaths;
    return themeInstance;
  }

  /**
   * Loads a single directory theme's own data (no `extends` resolution),
   * then - if its `theme.yaml` declares `extends` - recursively loads and
   * `mergeTheme`s the base theme underneath it with the same field-by-field
   * semantics as module-based theme composition. Source-path maps (used for Tau error messages) merge the
   * same way: a layout/component this theme redeclares points at this
   * theme's file, everything else still points at the base's.
   *
   * `seen` guards against a cycle (`A extends B extends A`) - each
   * directory's resolved absolute path is added before recursing, so a
   * repeat throws instead of recursing forever.
   */
  private static async loadDirectoryChain(
    dir: string,
    seen: Set<string>,
    bundledThemes: BundledThemeSources,
  ): Promise<LoadedDirectoryTheme> {
    const resolvedDir = resolve(dir);
    if (seen.has(resolvedDir)) {
      throw new Error(
        `Circular "extends" chain in theme directory "${dir}" - it already appears earlier in the chain.`,
      );
    }
    seen.add(resolvedDir);

    const metadata = Theme.loadMetadata(dir);
    const name = metadata.name || "unnamed";
    const version = metadata.version ?? "1.0.0";

    const { layouts, layoutPaths } = Theme.loadLayouts(dir);
    const { components, componentPaths } = Theme.loadComponents(dir, metadata.components);
    const staticAssets = Theme.loadAssets(dir);
    const scripts = await Theme.loadScripts(dir, staticAssets);

    const own: StenoTheme = {
      name,
      version,
      layouts,
      components,
      assets: { ...staticAssets, ...scripts },
      defaultConfig: metadata.defaultConfig || {},
      configSchema: metadata.configSchema,
      functions: await loadThemeFunctions(dir, metadata.functions),
    };

    if (!metadata.extends) {
      return { theme: own, layoutPaths, componentPaths };
    }

    const base = await Theme.loadBaseTheme(dir, metadata.extends, seen, bundledThemes);
    return {
      theme: mergeTheme(base.theme, own),
      layoutPaths: { ...base.layoutPaths, ...layoutPaths },
      componentPaths: { ...base.componentPaths, ...componentPaths },
    };
  }

  /** Prefers a bundled directory to keep source checkouts working offline. */
  private static async loadBaseTheme(
    dir: string,
    specifier: string,
    seen: Set<string>,
    bundledThemes: BundledThemeSources,
  ): Promise<LoadedDirectoryTheme> {
    const bundledSource = bundledThemes[specifier];
    if (bundledSource) {
      const localPath = bundledThemeLocalPath(bundledSource);
      if (localPath) {
        const stat = await Deno.stat(localPath).catch((error) => {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
        if (stat?.isDirectory) return Theme.loadDirectoryChain(localPath, seen, bundledThemes);
      }

      const module = await import(specifier);
      return {
        theme: (module.default || module) as StenoTheme,
        layoutPaths: {},
        componentPaths: {},
      };
    }

    if (specifier.startsWith("file://") || isAbsolute(specifier) || specifier.startsWith(".")) {
      const baseDir = specifier.startsWith("file://")
        ? fromFileUrl(new URL(specifier))
        : isAbsolute(specifier)
          ? specifier
          : resolve(dir, specifier);
      return Theme.loadDirectoryChain(baseDir, seen, bundledThemes);
    }

    const bundledNames = Object.keys(bundledThemes);
    const available = bundledNames.length > 0 ? ` (${bundledNames.join(", ")})` : "";
    throw new Error(
      `Theme "extends: ${specifier}" is not a recognized bundled theme${available} or a local path ` +
        `(starting with ".", "/", or "file://").`,
    );
  }

  /**
   * Loads the metadata for a theme from its directory.
   *
   * @param dir - The path to the theme directory.
   * @returns The parsed theme metadata.
   */
  private static loadMetadata(dir: string): ThemeDirectoryMetadata {
    let yamlContent: string | undefined;
    let yamlPath: string | undefined;
    for (const fileName of ["theme.yaml", "theme.yml"]) {
      try {
        yamlPath = join(dir, fileName);
        yamlContent = Deno.readTextFileSync(yamlPath);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw new Error(
            `Could not read theme metadata "${yamlPath}": ${errorMessage(error)}. Check that the file is readable.`,
            { cause: error },
          );
        }
        // Try the next candidate filename.
      }
    }
    if (yamlContent === undefined) return {};
    let parsed: unknown;
    try {
      parsed = parseYaml(yamlContent);
    } catch (error) {
      throw new Error(
        `Failed to parse theme metadata "${yamlPath}": ${errorMessage(error)}. Check the YAML syntax and indentation in this file.`,
        { cause: error },
      );
    }
    return parsed && typeof parsed === "object" ? (parsed as ThemeDirectoryMetadata) : {};
  }

  /** Loads layout templates and their source paths from a theme directory. */
  private static loadLayouts(dir: string): {
    layouts: Record<string, string>;
    layoutPaths: Record<string, string>;
  } {
    const layouts: Record<string, string> = {};
    const layoutPaths: Record<string, string> = {};
    const layoutsDir = join(dir, "layouts");
    for (const entry of readOptionalDirectory(layoutsDir)) {
      const fullPath = join(layoutsDir, entry.name);
      if (entry.isSymlink) throw new Error(`Unsupported theme symlink "${fullPath}".`);
      if (entry.isFile && entry.name.endsWith(".tau")) {
        const key = entry.name.slice(0, -".tau".length);
        layouts[key] = Deno.readTextFileSync(fullPath);
        layoutPaths[key] = fullPath;
      }
    }

    return { layouts, layoutPaths };
  }

  /** Loads configured component templates and their source paths. */
  private static loadComponents(
    dir: string,
    rawComponents?: Record<string, string>,
  ): {
    components: Record<string, string>;
    componentPaths: Record<string, string>;
  } {
    const components: Record<string, string> = {};
    const componentPaths: Record<string, string> = {};

    if (rawComponents) {
      for (const [key, relPath] of Object.entries(rawComponents)) {
        const capKey = key.charAt(0).toUpperCase() + key.slice(1);
        const fullPath = join(dir, relPath);
        try {
          components[capKey] = Deno.readTextFileSync(fullPath);
          componentPaths[capKey] = fullPath;
        } catch (err) {
          throw new Error(
            `Failed to load component "${capKey}" from "${fullPath}": ${errorMessage(err)}`,
            { cause: err },
          );
        }
      }
    }
    return { components, componentPaths };
  }

  /** Recursively indexes static assets in a theme directory. */
  private static loadAssets(dir: string): Record<string, URL> {
    const assets: Record<string, URL> = {};
    walkFiles(join(dir, "assets"), (fullPath, relPath) => {
      assets[relPath] = toFileUrl(fullPath);
    });
    return assets;
  }

  /**
   * Recursively compiles `scripts/*.ts`/`*.tsx` into JS text, and passes
   * `*.js`/`*.jsx` through unchanged. Output is flattened to a single
   * directory level (`scripts/sub/foo.ts` -> `foo.js`) so themes can
   * reference compiled scripts the same way they reference `assets/*.js`.
   */
  private static async loadScripts(
    dir: string,
    assets: Record<string, URL>,
  ): Promise<Record<string, string>> {
    const scripts: Record<string, string> = {};
    const scriptsDir = join(dir, "scripts");

    const sourcePaths: string[] = [];
    walkFiles(scriptsDir, (_fullPath, relPath) => {
      if (/\.(ts|tsx|js|jsx)$/.test(relPath)) sourcePaths.push(relPath);
    });

    const outputs = new Map<string, string>();
    for (const relPath of sourcePaths) {
      const outName = basename(relPath).replace(/\.(ts|tsx)$/, ".js");
      const previousScript = outputs.get(outName);
      const conflict = previousScript
        ? `scripts/${previousScript}`
        : Object.hasOwn(assets, outName)
          ? `assets/${outName}`
          : undefined;
      if (conflict) {
        throw new Error(
          `Theme output collision: "${conflict}" and "scripts/${relPath}" both produce "${outName}".`,
        );
      }
      outputs.set(outName, relPath);
    }

    for (const [outName, relPath] of outputs) {
      const fullPath = join(scriptsDir, relPath);
      const code = /\.(ts|tsx)$/.test(relPath)
        ? await transpileScript(fullPath)
        : Deno.readTextFileSync(fullPath);
      validateScriptImports(code, `scripts/${relPath}`);
      scripts[outName] = code;
    }

    return scripts;
  }

  /**
   * Internal common renderer wrapper to dry up Tau orchestrations.
   */
  private async executeRender(
    template: string,
    context: Record<string, unknown>,
    filePath?: string,
    onDependency?: ThemeRenderDependency,
  ): Promise<string> {
    const sources = this.themeData.components || {};
    const observe = (name: string | symbol) => {
      if (typeof name === "string") onDependency?.("component", name, sources[name]);
    };
    const components = onDependency
      ? new Proxy(sources, {
          get(target, name, receiver) {
            observe(name);
            return Reflect.get(target, name, receiver);
          },
          getOwnPropertyDescriptor(target, name) {
            observe(name);
            return Reflect.getOwnPropertyDescriptor(target, name);
          },
        })
      : sources;
    return await render({
      template,
      context,
      components,
      functions: this.themeData.functions,
      filePath,
      includeResolver: (path) => {
        const component = components[path];
        if (component) return component;
        throw new Error(`Include "${path}" not found in theme "${this.name}".`);
      },
    });
  }

  /**
   * Renders a layout template with content and page variables using Tau.
   */
  public async renderLayout(
    layoutName: string,
    content: string,
    variables: PageRenderContext,
    onDependency?: ThemeRenderDependency,
  ): Promise<string> {
    const template = this.themeData.layouts[layoutName];
    onDependency?.("layout", layoutName, template);
    if (!template) {
      throw new Error(
        `Layout "${layoutName}" not found in theme "${this.name}". Available layouts: ${Object.keys(
          this.themeData.layouts,
        ).join(", ")}`,
      );
    }
    return await this.executeRender(
      template,
      { assets: {}, ...variables, content },
      this.layoutPaths[layoutName],
      onDependency,
    );
  }

  /**
   * Renders a theme component using Tau.
   */
  public async renderComponent(
    componentName: string,
    variables: Record<string, unknown>,
    onDependency?: ThemeRenderDependency,
  ): Promise<string> {
    const template = this.themeData.components?.[componentName];
    onDependency?.("component", componentName, template);
    if (!template) {
      throw new Error(`Component "${componentName}" not found in theme "${this.name}".`);
    }
    return await this.executeRender(
      template,
      variables,
      this.componentPaths[componentName],
      onDependency,
    );
  }

  /**
   * Returns deterministic theme data used in build cache signatures.
   */
  public getBuildSignatureData(): {
    name: string;
    version: string;
    config: ThemeConfig;
    layouts: [string, string][];
    components: [string, string][];
    functions?: string;
  } {
    const sortEntries = (obj: Record<string, string> = {}) =>
      Object.entries(obj).sort(([l], [r]) => l.localeCompare(r));

    return {
      name: this.name,
      version: this.version,
      config: this.config,
      layouts: sortEntries(this.themeData.layouts),
      components: sortEntries(this.themeData.components),
      functions: this.functionsSignature,
    };
  }

  /**
   * Copies all theme assets to the output directory (e.g., dist/assets/).
   *
   * CSS and JS assets are written under a content-hashed filename (e.g.
   * `style.css` -> `style.a1b2c3d4.css`) so redeploys don't need a manual
   * CDN cache purge - the returned manifest maps the original relative path
   * to the hashed one, ready to expose to templates.
   */
  public async copyAssets(
    outputDir: string,
    occupiedPaths: Set<string> = new Set(),
    hashAssets = true,
    minifyCssAssets = true,
  ): Promise<Record<string, string>> {
    return await copyThemeAssets(
      this.themeData.assets,
      outputDir,
      occupiedPaths,
      hashAssets,
      minifyCssAssets,
    );
  }
}
