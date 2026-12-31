/**
 * Steno: A fast Deno-powered static site generator.
 *
 * @module
 */

import { StenoDiagnosticError } from "./src/core/diagnostics.ts";
import { DoctorError, runStenoCli } from "./src/core/steno_cli.ts";
import { printHelp } from "./src/utils/cli.ts";
import { buildError } from "./src/utils/output.ts";
import { formatTauError, TauError } from "./src/utils/tau_error.ts";
import { errorMessage } from "./src/utils/text.ts";

/** The main site generator class. */
export { Steno } from "./src/core/steno.ts";
/** Runs the Steno CLI with the provided arguments. */
export { runStenoCli } from "./src/core/steno_cli.ts";
/** A single item within a generated collection. */
export type { Collection, CollectionItem, CollectionMap } from "./src/core/collections.ts";
/** Built-in template filters and the template renderer. */
export { clearTauCache, filters, getTauCacheStats, render } from "./src/utils/tau.ts";
/** Types used to configure and extend the Tau template renderer. */
export type { FilterFunction, TauCacheStats, TauLimits, TauOptions } from "./src/utils/tau.ts";
/** Structured Tau failures and their stable machine-readable codes. */
export { TauError } from "./src/utils/tau_error.ts";
export type { TauErrorCode, TauErrorLocation } from "./src/utils/tau_error.ts";
/** Core site and theme configuration types. */
export type {
  CollectionConfig,
  CollectionFieldSchema,
  GeneratedPage,
  HeadTag,
  HeadTagBase,
  IsolatedPluginPermissions,
  LinkHeadTag,
  MarkdownToken,
  MarkdownTokens,
  MetaHeadTag,
  NavigationNode,
  PageConfigOverrides,
  PluginEntry,
  PluginSecurityConfig,
  PluginSourcePolicy,
  ScriptHeadTag,
  SiteConfig,
  StenoHooks,
  StenoPlugin,
  StenoTheme,
  ThemeConfigField,
} from "./src/types.ts";
/** Loads and renders theme instances. */
export { mergeTheme, Theme } from "./src/theme/theme.ts";
/** Shared theme runtime without Steno's bundled directory defaults. */
export { Theme as CoreTheme } from "@steno/core/theme";
export type { PageRenderContext, ThemeConfig, ThemeRenderDependency } from "./src/theme/theme.ts";
/** Structured problems found while resolving a project's theme, plugins,
 * data files, or redirects - and the error thrown when a production build
 * has any of error severity. */
export { StenoDiagnosticError } from "./src/core/diagnostics.ts";
export type { Diagnostic } from "./src/core/diagnostics.ts";

// Not awaited to prevent build deadlock from re-imports
async function runCli(): Promise<void> {
  try {
    await runStenoCli(Deno.args);
  } catch (error) {
    if (error instanceof DoctorError) Deno.exit(1);
    buildError(
      error instanceof StenoDiagnosticError
        ? "See diagnostics above."
        : error instanceof TauError
          ? formatTauError(error)
          : errorMessage(error),
    );
    printHelp();
    Deno.exit(1);
  }
}

if (import.meta.main) {
  runCli();
}

// my face i
