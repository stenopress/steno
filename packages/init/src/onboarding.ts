/**
 * @steno/init/onboarding - Core logic for scaffolding new Steno static-site projects.
 *
 * This module contains the interactive prompts and file generation logic
 * for setting up a new Steno project.
 *
 * @module
 */

import { isAbsolute, join, relative, resolve } from "@std/path";
import {
  c,
  ESC,
  heading,
  isInteractiveTerminal,
  paint,
  printBanner,
  readKey,
  setRawMode,
  truncate,
  writeTerminal,
} from "./terminal.ts";
import {
  promptPackageSpecifier,
  promptWithDefault,
  promptYesNo,
  toYamlString,
} from "./prompt_input.ts";
import {
  checkProjectOverwrite,
  ISOLATED_PLUGIN_LOCKFILE,
  type PluginTaskPermissions,
  projectTaskCommands,
} from "./project_files.ts";

export { c, heading, paint } from "./terminal.ts";

/** Options that can be passed directly to {@link runOnboarding}. When a field
 * is omitted the user is prompted interactively. */
export interface ProjectOptions {
  /** Site title written to configuration and starter content. */
  title?: string;
  /** Site description written to configuration. */
  description?: string;
  /** Default author written to configuration. */
  author?: string;
  /** Official plugins added to the generated configuration. */
  plugins?: PluginChoice[];
  /** Versioned JSR or npm packages added in isolated mode. */
  communityPlugins?: string[];
  /** Selected community specifiers explicitly allowed to write within the project. */
  communityPluginWrite?: string[];
  /** Public base URL used when SEO is selected. */
  siteUrl?: string;
  /** Directory of Markdown files used when Docs sync is selected. */
  docsSource?: string;
  /** Official theme used by the generated project. */
  theme?: ThemeChoice;
  /** Community theme package specifier (e.g. `jsr:@user/theme-name`),
   * used instead of an official theme when set. */
  communityTheme?: string;
  /** Local theme path (e.g. `./theme`), used instead of an official or
   * community theme when set. */
  localTheme?: string;
  /** Version range applied to the selected official theme's package
   * (default: the theme's default pinned version). Ignored for community
   * and local themes. */
  themeVersion?: string;
  /** Version range applied to `@steno/steno` in the generated `deno.json`
   * (default: `^0.15.0`). */
  stenoVersion?: string;
  /** Content directory written to configuration and scaffolded into
   * (default: `content`). */
  contentDir?: string;
  /** Build output directory written to configuration (default: `dist`). */
  outputDir?: string;
  /** Whether generated redirects/pages use short URLs (default: `true`). */
  shortUrls?: boolean;
  /** Dev server port written to configuration (default: `5735`). */
  devPort?: number;
  /** Whether existing generated files may be overwritten. */
  force?: boolean;
  /** Prompts for extra project settings (content/output dirs, short URLs,
   * dev port, version pinning, local themes) instead of using defaults. */
  advanced?: boolean;
}

/** Official theme choices supported by the onboarding CLI. */
export type ThemeChoice = "minimal" | "docs-minimal" | "marketing-minimal";

const DEFAULT_STENO_VERSION = "^0.15.0";
const DEFAULT_THEME_VERSION = "^0.15.0";

const AVAILABLE_THEMES: Record<
  ThemeChoice,
  {
    label: string;
    description: string;
    packageBase: string;
    version: string;
  }
> = {
  minimal: {
    label: "Minimal",
    description: "A clean, simple theme for personal sites and blogs",
    packageBase: "jsr:@steno/theme-minimal",
    version: DEFAULT_THEME_VERSION,
  },
  "docs-minimal": {
    label: "Docs Minimal",
    description: "A minimal theme optimised for documentation sites",
    packageBase: "jsr:@steno/theme-docs-minimal",
    version: DEFAULT_THEME_VERSION,
  },
  "marketing-minimal": {
    label: "Marketing Minimal",
    description: "A polished landing-page theme for products and campaigns",
    packageBase: "jsr:@steno/theme-marketing-minimal",
    version: DEFAULT_THEME_VERSION,
  },
};

function themePackage(choice: ThemeChoice, version?: string): string {
  const theme = AVAILABLE_THEMES[choice];
  return `${theme.packageBase}@${version ?? theme.version}`;
}

/** Official plugin choices supported by the onboarding CLI. */
export type PluginChoice = "tailwind" | "shiki" | "seo" | "docs" | "search" | "og" | "image";

const OFFICIAL_PLUGINS: Record<
  PluginChoice,
  {
    label: string;
    description: string;
    package: string;
    tasks?: PluginTaskPermissions;
  }
> = {
  tailwind: {
    label: "Tailwind CSS",
    description:
      "Compiles Tailwind utility classes used in your content and templates during the build",
    package: "jsr:@steno/plugin-tailwind",
    tasks: { localTemp: true, run: ["npm", "npx"] },
  },
  shiki: {
    label: "Shiki syntax highlighting",
    description: "Highlights fenced code blocks with the same grammars and themes as VS Code",
    package: "jsr:@steno/plugin-shiki",
  },
  seo: {
    label: "SEO",
    description: "Generates a sitemap, RSS and Atom feeds, and robots.txt from your site's pages",
    package: "jsr:@steno/plugin-seo",
  },
  docs: {
    label: "Docs sync",
    description: "Mirrors markdown from an external directory into contentDir before each build",
    package: "jsr:@steno/plugin-docs",
  },
  search: {
    label: "Search index",
    description: "Generates a JSON search index from your site's rendered HTML",
    package: "jsr:@steno/plugin-search",
  },
  og: {
    label: "OG image generation",
    description:
      "Auto-generates an SVG Open Graph preview image per page and injects og:image tags",
    package: "jsr:@steno/plugin-og",
  },
  image: {
    label: "Image optimization",
    description: "Resizes and optimizes images referenced by your theme's assets",
    package: "jsr:@steno/plugin-image",
    tasks: { sys: ["cpus", "networkInterfaces", "hostname"], ffi: true },
  },
};

export const OFFICIAL_PLUGIN_CHOICES = Object.keys(OFFICIAL_PLUGINS) as PluginChoice[];

const COMMUNITY_PLUGIN_SPECIFIER =
  /^(?:jsr:@[\w-]+\/[\w-]+|npm:(?:@[\w.-]+\/)?[\w.-]+)@\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?(?:\/[\w./-]+)?$/;

function requireCommunitySpecifier(pkg: string): void {
  if (!COMMUNITY_PLUGIN_SPECIFIER.test(pkg)) {
    throw new OnboardingError(
      `Community plugin "${pkg}" must be a JSR or npm specifier with an exact version (e.g. jsr:@user/plugin-name@1.2.3).`,
    );
  }
}

function promptCommunityPlugin(): string | undefined {
  while (true) {
    const pkg = promptPackageSpecifier("jsr:@user/plugin-name@1.2.3");
    if (!pkg) return;
    try {
      requireCommunitySpecifier(pkg);
      return pkg;
    } catch (error) {
      if (!(error instanceof OnboardingError)) throw error;
      console.log(paint(c.yellow, `  ⚠  ${error.message}`));
    }
  }
}

/** Thrown when scaffolding fails for an expected reason (e.g. files already
 * exist). Catching this lets callers do `Deno.exit(1)` cleanly. */
export class OnboardingError extends Error {
  /** Creates an expected onboarding failure with a user-facing message. */
  constructor(message: string) {
    super(message);
    this.name = "OnboardingError";
  }
}

const COMMUNITY_THEME_LABEL = "Community theme";
const LOCAL_THEME_LABEL = "Local theme";

/** Prompts for a theme and returns its resolved value, either an official
 * theme's package specifier, a community package, or a local path. In
 * `advanced` mode also offers a local-theme row and lets the pinned
 * version of an official theme be overridden. */
function selectTheme(advanced: boolean): string {
  heading("Choose a Theme");
  console.log();

  const entries = Object.entries(AVAILABLE_THEMES) as [
    ThemeChoice,
    (typeof AVAILABLE_THEMES)[ThemeChoice],
  ][];

  entries.forEach(([choice, theme], i) => {
    console.log(`  ${paint(c.purple, `${i + 1})`)} ${paint(c.whiteBold, theme.label)}`);
    console.log(`     ${paint(c.gray, theme.description)}`);
    console.log(`     ${paint(c.gray, themePackage(choice))}`);
    console.log();
  });

  type ExtraRow = {
    label: string;
    hint: string;
    handle: () => string | undefined;
  };
  const extraRows: ExtraRow[] = [];

  if (advanced) {
    extraRows.push({
      label: LOCAL_THEME_LABEL,
      hint: "Use a theme path inside this project (e.g. ./theme)",
      handle: () => localThemeSpecifier(promptWithDefault("Local theme path", "./theme")),
    });
  }

  extraRows.push({
    label: COMMUNITY_THEME_LABEL,
    hint: "Use your own theme package specifier",
    handle: () => promptPackageSpecifier(),
  });

  extraRows.forEach((row, i) => {
    console.log(
      `  ${paint(c.purple, `${entries.length + i + 1})`)} ${paint(c.whiteBold, row.label)}`,
    );
    console.log(`     ${paint(c.gray, row.hint)}`);
    console.log();
  });

  const maxIndex = entries.length + extraRows.length;

  while (true) {
    const arrow = paint(c.purple, "›");
    const selection = prompt(`  ${arrow} Select theme ${paint(c.gray, "[1]")}`)?.trim() || "1";

    const index = Number(selection) - 1;
    if (Number.isInteger(index) && index >= 0 && index < entries.length) {
      const [choice, theme] = entries[index];
      if (!advanced) return themePackage(choice);
      const version = promptWithDefault(`${theme.label} version`, theme.version);
      return themePackage(choice, version);
    }

    if (Number.isInteger(index) && index >= entries.length && index < maxIndex) {
      const row = extraRows[index - entries.length];
      const value = row.handle();
      if (value) return value;
      console.log(paint(c.yellow, "\n  ⚠  A value is required.\n"));
      continue;
    }

    console.log(
      paint(c.yellow, `\n  ⚠  Invalid choice. Enter a number between 1 and ${maxIndex}.\n`),
    );
  }
}

type PluginSelection = { plugins: PluginChoice[]; community: string[] };

const ADD_COMMUNITY_LABEL = "Add a community plugin";

/** Interactive arrow-key/space checkbox list of official plugins, plus a
 * row that opens a text prompt for a custom community package specifier. */
function selectPluginsInteractive(): PluginSelection {
  const officialItems = (Object.keys(OFFICIAL_PLUGINS) as PluginChoice[]).map((key) => ({
    key,
    label: OFFICIAL_PLUGINS[key].label,
    description: OFFICIAL_PLUGINS[key].description,
  }));

  const selectedOfficial = new Set<number>();
  const communityPackages: string[] = [];
  const selectedCommunity = new Set<number>();
  let cursor = 0;

  type Row =
    | { type: "official"; index: number }
    | { type: "add-community" }
    | { type: "community"; index: number };

  const buildRows = (): Row[] => [
    ...officialItems.map((_, index): Row => ({ type: "official", index })),
    { type: "add-community" },
    ...communityPackages.map((_, index): Row => ({ type: "community", index })),
  ];

  const maxLabelWidth = Math.max(
    ...officialItems.map((item) => item.label.length),
    ADD_COMMUNITY_LABEL.length,
  );

  const descWidth = (): number => {
    const termWidth = (() => {
      try {
        return Deno.consoleSize().columns;
      } catch {
        return 80;
      }
    })();
    const prefixLen = 2 + 1 + 1 + 3 + 1 + maxLabelWidth + 2;
    return Math.max(20, termWidth - prefixLen);
  };

  const renderRow = (row: Row, active: boolean): string => {
    const pointer = active ? paint(c.purple, "❯") : " ";
    const paintLabel = (label: string) =>
      paint(active ? c.whiteBold : c.white, label.padEnd(maxLabelWidth));

    if (row.type === "official") {
      const item = officialItems[row.index];
      const box = selectedOfficial.has(row.index) ? paint(c.green, "[x]") : paint(c.gray, "[ ]");
      const desc = truncate(item.description, descWidth());
      return `  ${pointer} ${box} ${paintLabel(item.label)}  ${paint(c.gray, desc)}`;
    }

    if (row.type === "add-community") {
      const desc = truncate("type a package specifier of your own", descWidth());
      return `  ${pointer} ${paint(c.cyan, "[+]")} ${paintLabel(ADD_COMMUNITY_LABEL)}  ${paint(
        c.gray,
        desc,
      )}`;
    }

    const pkg = communityPackages[row.index];
    const box = selectedCommunity.has(row.index) ? paint(c.green, "[x]") : paint(c.gray, "[ ]");
    return `  ${pointer} ${box} ${paint(active ? c.whiteBold : c.white, pkg)}  ${paint(
      c.gray,
      "community plugin",
    )}`;
  };

  let lastRowCount = 0;
  const render = (first: boolean): void => {
    const rows = buildRows();
    if (!first) writeTerminal(`${ESC}${lastRowCount}A`);
    for (let i = 0; i < rows.length; i++) {
      writeTerminal(`\r${ESC}2K${renderRow(rows[i], i === cursor)}\n`);
    }
    lastRowCount = rows.length;
  };

  writeTerminal(`${ESC}?25l`); // hide cursor
  setRawMode(true);

  try {
    let first = true;
    while (true) {
      render(first);
      first = false;

      const rows = buildRows();
      const key = readKey();

      if (key === "up") {
        cursor = (cursor - 1 + rows.length) % rows.length;
      } else if (key === "down") {
        cursor = (cursor + 1) % rows.length;
      } else if (key === "space") {
        const row = rows[cursor];
        if (row.type === "official") {
          selectedOfficial.has(row.index)
            ? selectedOfficial.delete(row.index)
            : selectedOfficial.add(row.index);
        } else if (row.type === "community") {
          selectedCommunity.has(row.index)
            ? selectedCommunity.delete(row.index)
            : selectedCommunity.add(row.index);
        }
      } else if (key === "enter") {
        const row = rows[cursor];
        if (row.type === "add-community") {
          setRawMode(false);
          writeTerminal(`${ESC}?25h`);
          const pkg = promptCommunityPlugin();
          setRawMode(true);
          writeTerminal(`${ESC}?25l`);
          if (pkg) {
            communityPackages.push(pkg);
            selectedCommunity.add(communityPackages.length - 1);
            cursor = officialItems.length + 1 + (communityPackages.length - 1);
          }
          first = true;
        } else {
          break;
        }
      } else if (key === "cancel") {
        setRawMode(false);
        writeTerminal(`${ESC}?25h`);
        console.log();
        Deno.exit(130);
      }
    }
  } finally {
    setRawMode(false);
    writeTerminal(`${ESC}?25h`);
  }

  console.log();

  return {
    plugins: officialItems.filter((_, i) => selectedOfficial.has(i)).map((item) => item.key),
    community: communityPackages.filter((_, i) => selectedCommunity.has(i)),
  };
}

function selectPlugins(): PluginSelection {
  heading("Choose Plugins");
  console.log();

  const items = (Object.keys(OFFICIAL_PLUGINS) as PluginChoice[]).map((key) => ({
    key,
    label: OFFICIAL_PLUGINS[key].label,
    description: OFFICIAL_PLUGINS[key].description,
  }));

  if (!isInteractiveTerminal()) {
    console.log(`  ${paint(c.gray, "Official plugins available in this starter:")}`);
    for (const item of items) {
      console.log(
        `  ${paint(c.purple, "•")} ${item.label}  ${paint(
          c.gray,
          `(${OFFICIAL_PLUGINS[item.key].package})`,
        )}`,
      );
    }
    console.log();

    const plugins: PluginChoice[] = [];
    for (const item of items) {
      if (promptYesNo(`Add ${item.label}?`, false)) {
        plugins.push(item.key);
      }
    }

    const community: string[] = [];
    while (promptYesNo("Add a community plugin?", false)) {
      const pkg = promptCommunityPlugin();
      if (pkg) community.push(pkg);
    }

    return { plugins, community };
  }

  console.log(paint(c.gray, "  ↑/↓ move   space toggle   enter select/confirm"));
  console.log();

  return selectPluginsInteractive();
}

function toPluginList(
  plugins: PluginChoice[],
  community: string[],
  communityWrite: Set<string>,
  options: Partial<Record<PluginChoice, Record<string, string>>>,
): string {
  if (plugins.length === 0 && community.length === 0) return "";

  return [
    "plugins:",
    ...plugins.flatMap((plugin) => [
      `  - package: ${toYamlString(OFFICIAL_PLUGINS[plugin].package)}`,
      "    mode: trusted",
      ...(options[plugin] ? ["    options:"] : []),
      ...Object.entries(options[plugin] ?? {}).map(
        ([name, value]) => `      ${name}: ${toYamlString(value)}`,
      ),
    ]),
    ...community.flatMap((pkg) => [
      `  - package: ${toYamlString(pkg)}`,
      "    mode: isolated",
      `    lockFile: ./${ISOLATED_PLUGIN_LOCKFILE}`,
      ...(communityWrite.has(pkg) ? ['    permissions: { write: ["."] }'] : []),
    ]),
    "",
  ].join("\n");
}

export function parsePluginChoices(value?: string): PluginChoice[] {
  if (!value) return [];

  const choices = new Set<PluginChoice>();
  for (const rawChoice of value.split(",")) {
    const choice = rawChoice.trim().toLowerCase();
    if (!choice) continue;
    if (Object.hasOwn(OFFICIAL_PLUGINS, choice)) {
      choices.add(choice as PluginChoice);
      continue;
    }
    throw new OnboardingError(
      `Unknown plugin "${rawChoice.trim()}". Available plugins: ${Object.keys(
        OFFICIAL_PLUGINS,
      ).join(", ")}.`,
    );
  }

  return [...choices];
}

export function parseThemeChoice(value?: string): ThemeChoice | undefined {
  if (!value) return undefined;

  const choice = value.trim().toLowerCase();
  if (Object.hasOwn(AVAILABLE_THEMES, choice)) {
    return choice as ThemeChoice;
  }
  throw new OnboardingError(
    `Unknown theme "${value.trim()}". Available themes: ${Object.keys(AVAILABLE_THEMES).join(
      ", ",
    )}.`,
  );
}

/**
 * Throws {@link OnboardingError} naming any of `paths` that already exist,
 * so a scaffolder can fail loudly instead of silently overwriting a file —
 * unless the caller already checked its own `force` flag.
 */
export function checkOverwrite(paths: string[]): void {
  checkProjectOverwrite(paths, OnboardingError);
}

function isInside(parent: string, path: string): boolean {
  const suffix = relative(parent, path);
  return !isAbsolute(suffix) && !suffix.split(/[\\/]/).includes("..");
}

function localThemeSpecifier(path: string): string {
  return isAbsolute(path) || path.startsWith(".") ? path : `./${path}`;
}

/**
 * Runs the interactive onboarding process to scaffold a new Steno project.
 *
 * @param projectRoot The root directory where the new project will be created.
 * @param options Optional project configuration to bypass interactive prompts.
 * @returns A promise that resolves when the scaffolding is complete.
 * @throws {OnboardingError} if files already exist and `force` is not true.
 */
export async function runOnboarding(
  projectRoot: string = Deno.cwd(),
  options?: ProjectOptions,
): Promise<void> {
  printBanner();
  heading("Project Details");
  console.log(paint(c.gray, "  Press Enter to accept the defaults.\n"));

  const title = options?.title ?? promptWithDefault("Site title", "My Steno Site");
  const description =
    options?.description ?? promptWithDefault("Site description", "A site built with Steno");
  const author = options?.author ?? promptWithDefault("Author", "Your Name");
  let plugins = options?.plugins;
  let communityPlugins = options?.communityPlugins;
  if (plugins === undefined && communityPlugins === undefined) {
    const selection = selectPlugins();
    plugins = selection.plugins;
    communityPlugins = selection.community;
  }
  plugins ??= [];
  communityPlugins ??= [];
  for (const pkg of communityPlugins) requireCommunitySpecifier(pkg);
  const communityWrite = new Set(options?.communityPluginWrite ?? []);
  for (const pkg of communityWrite) {
    if (!communityPlugins.includes(pkg)) {
      throw new OnboardingError(`Write access requires selecting community plugin "${pkg}".`);
    }
  }

  const pluginOptions: Partial<Record<PluginChoice, Record<string, string>>> = {};
  if (plugins.includes("seo")) {
    const siteUrl = options?.siteUrl ?? promptWithDefault("Public site URL", "https://example.com");
    const url = URL.parse(siteUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname) {
      throw new OnboardingError("The SEO site URL must be an absolute HTTP or HTTPS URL.");
    }
    pluginOptions.seo = { siteUrl };
  }
  const docsSource = plugins.includes("docs")
    ? (options?.docsSource ?? promptWithDefault("Docs sync source directory", "docs-source"))
    : undefined;
  const docsSourcePath = docsSource === undefined ? undefined : resolve(projectRoot, docsSource);
  if (docsSource !== undefined) {
    pluginOptions.docs = { sourceDir: docsSource, layout: "layout" };
  }

  const advanced = options?.advanced ?? false;
  if (advanced) {
    heading("Advanced Options");
    console.log(paint(c.gray, "  Press Enter to accept the defaults.\n"));
  }

  const contentDirName =
    options?.contentDir ??
    (advanced ? promptWithDefault("Content directory", "content") : "content");
  const outputDirName =
    options?.outputDir ?? (advanced ? promptWithDefault("Output directory", "dist") : "dist");
  const shortUrls =
    options?.shortUrls ?? (advanced ? promptYesNo("Enable short URLs?", true) : true);
  const devPort =
    options?.devPort ?? (advanced ? Number(promptWithDefault("Dev server port", "5735")) : 5735);
  if (!Number.isInteger(devPort) || devPort < 1 || devPort > 65535) {
    throw new OnboardingError("Dev server port must be an integer between 1 and 65535.");
  }
  const stenoVersion =
    options?.stenoVersion ??
    (advanced
      ? promptWithDefault("@steno/steno version", DEFAULT_STENO_VERSION)
      : DEFAULT_STENO_VERSION);

  const contentDirPath = join(projectRoot, contentDirName);
  const stenoConfigDir = join(contentDirPath, ".steno");
  const configPath = join(stenoConfigDir, "config.yml");
  const homePagePath = join(contentDirPath, "index.md");
  const denoJsonPath = join(projectRoot, "deno.json");

  const resolvedTheme = options?.theme
    ? themePackage(options.theme, options.themeVersion)
    : (options?.communityTheme ??
      (options?.localTheme ? localThemeSpecifier(options.localTheme) : selectTheme(advanced)));
  if (resolvedTheme.startsWith(".") || isAbsolute(resolvedTheme)) {
    const themePath = resolve(projectRoot, resolvedTheme);
    const themeRelativePath = relative(resolve(projectRoot), themePath);
    if (isAbsolute(themeRelativePath) || themeRelativePath.split(/[\\/]/).includes("..")) {
      throw new OnboardingError("Local theme must be inside the project directory.");
    }
    try {
      Deno.statSync(themePath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      throw new OnboardingError(
        `Local theme "${resolvedTheme}" does not exist. Create it first with deno run -A jsr:@steno/init/create-theme my-theme --dir <path>, then run init again.`,
      );
    }
  }

  if (docsSourcePath !== undefined) {
    const target = join(contentDirPath, "docs");
    if (isInside(target, docsSourcePath)) {
      throw new OnboardingError(
        "The Docs sync source must be outside the generated docs directory.",
      );
    }
    try {
      if (!Deno.statSync(docsSourcePath).isDirectory) {
        throw new OnboardingError(`Docs sync source "${docsSource}" must be a directory.`);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      if (docsSource !== "docs-source") {
        throw new OnboardingError(
          `Docs sync source "${docsSource}" must be an existing directory.`,
        );
      }
    }
  }

  const taskOptions = {
    configPath: relative(projectRoot, configPath),
    docsSource:
      docsSourcePath !== undefined && !isInside(projectRoot, docsSourcePath)
        ? docsSourcePath
        : undefined,
    communityPlugins,
    permissions: plugins.map((plugin) => OFFICIAL_PLUGINS[plugin].tasks),
  };
  const [buildCommand, devCommand] = projectTaskCommands(
    `jsr:@steno/steno@${stenoVersion}`,
    taskOptions,
  );

  if (!options?.force) {
    checkOverwrite([configPath, homePagePath]);
  }

  heading("Scaffolding");
  console.log();

  Deno.mkdirSync(stenoConfigDir, { recursive: true });
  if (docsSource === "docs-source" && docsSourcePath) {
    Deno.mkdirSync(docsSourcePath, { recursive: true });
  }

  // config.yml
  Deno.writeTextFileSync(
    configPath,
    `title: ${toYamlString(title)}
description: ${toYamlString(description)}
author: ${toYamlString(author)}
${toPluginList(plugins, communityPlugins, communityWrite, pluginOptions)}contentDir: ${toYamlString(contentDirName)}
output: ${toYamlString(outputDirName)}
devPort: ${devPort}
shortUrls: ${shortUrls}
theme: ${toYamlString(resolvedTheme)}
themeConfig:
  author: ${toYamlString(author)}
`,
  );

  // content/index.md
  Deno.writeTextFileSync(
    homePagePath,
    `---
title: Home
layout: layout
---

# Welcome to ${title}

Your Steno site is ready. Edit this page at \`${contentDirName}/index.md\`.
`,
  );

  const existingDenoConfig = [denoJsonPath, join(projectRoot, "deno.jsonc")].some((path) => {
    try {
      Deno.statSync(path);
      return true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      return false;
    }
  });
  if (!existingDenoConfig) {
    const [build, dev] = projectTaskCommands("@steno/steno", taskOptions);
    Deno.writeTextFileSync(
      denoJsonPath,
      JSON.stringify(
        {
          tasks: { build, dev },
          imports: { "@steno/steno": `jsr:@steno/steno@${stenoVersion}` },
        },
        null,
        2,
      ) + "\n",
    );
  }

  // success

  console.log(`  ${paint(c.green, "✔")} Config   → ${paint(c.gray, configPath)}`);
  console.log(`  ${paint(c.green, "✔")} Content  → ${paint(c.gray, homePagePath)}`);
  console.log(`  ${paint(c.green, "✔")} Theme    → ${paint(c.gray, resolvedTheme)}`);

  console.log();
  console.log(`${paint(c.purpleBold, "◆")} ${paint(c.whiteBold, "You're all set!")}`);
  console.log();
  if (existingDenoConfig) {
    console.log("  Kept your existing Deno config. Run these commands, or add them as tasks:");
  }
  console.log(
    `  ${paint(c.cyanBold, existingDenoConfig ? buildCommand : "deno task build")}   ${paint(c.gray, `# build the site into ${outputDirName}/`)}`,
  );
  console.log(
    `  ${paint(c.cyanBold, existingDenoConfig ? devCommand : "deno task dev")}     ${paint(
      c.gray,
      "# start live-reload dev server",
    )}`,
  );
  console.log();

  await Promise.resolve();
}
