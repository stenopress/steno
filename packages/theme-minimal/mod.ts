/**
 * This module exports the minimal theme for Steno.
 *
 * @module
 */

import type { StenoTheme } from "@steno/steno";
import functions from "./functions.ts";

// fetch() works universally: file:// for local/bundled imports,
// https:// for direct JSR imports (jsr:@steno/theme-minimal@x.y.z).
const layout = await fetch(new URL("./layouts/layout.tau", import.meta.url)).then((r) => r.text());

/** Minimal official Steno theme. */
const theme: StenoTheme = {
  name: "minimal",
  version: "0.16.0",
  layouts: { layout },
  functions,
  configSchema: {
    accent: { type: "string" },
    accentHover: { type: "string" },
    accentFg: { type: "string" },
    accentDark: { type: "string" },
    accentDarkHover: { type: "string" },
    accentDarkFg: { type: "string" },
  },
  assets: {
    "style.css": new URL("./assets/style.css", import.meta.url),
  },
};

export default theme;
