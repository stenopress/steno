import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { resolve } from "@std/path";
import { Theme } from "../src/theme/theme.ts";
import { parseFrontmatter } from "../src/utils/frontmatter.ts";
import { scaffoldTheme } from "../packages/init/src/scaffold_theme.ts";
import marketing from "../packages/theme-marketing-minimal/mod.ts";
import minimal from "../packages/theme-minimal/mod.ts";

Deno.test("theme layouts render escaped descriptions", async () => {
  const dir = await Deno.makeTempDir();
  try {
    scaffoldTheme("test", { targetDir: dir });
    for (const path of [
      "packages/theme-minimal/layouts/layout.tau",
      "packages/theme-docs-minimal/layouts/layout.tau",
      `${dir}/layouts/layout.tau`,
    ]) {
      const layout = await Deno.readTextFile(path);
      const theme = new Theme({ name: "test", version: "1", layouts: { layout } });
      const context = {
        site: { title: "Site", description: "", author: "" },
        theme: { name: "test", version: "1" },
        description: 'A "quoted" & useful description',
      };
      const html = await theme.renderLayout("layout", "", context);
      assertStringIncludes(html, 'content="A &quot;quoted&quot; &amp; useful description"');
      const without = await theme.renderLayout("layout", "", { ...context, description: "" });
      assertEquals(without.includes('name="description"'), false);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("minimal dates are stable and preserve text dates", async () => {
  const themes = [
    new Theme(minimal),
    await Theme.loadFromDirectory(resolve("packages/theme-minimal")),
  ];
  const context = {
    site: { title: "Site", description: "", author: "" },
    theme: { name: "minimal", version: "1" },
  };
  const date = parseFrontmatter("---\ndate: 2026-01-10\n---\n").frontmatter.date;
  const previous = Deno.env.get("TZ");
  try {
    for (const theme of themes) {
      for (const tz of ["America/New_York", "Pacific/Auckland"]) {
        Deno.env.set("TZ", tz);
        assertStringIncludes(
          await theme.renderLayout("layout", "", { ...context, date }),
          "January 10, 2026",
        );
      }
      assertStringIncludes(
        await theme.renderLayout("layout", "", { ...context, date: "April 18, 2026" }),
        "April 18, 2026",
      );
    }
  } finally {
    if (previous === undefined) Deno.env.delete("TZ");
    else Deno.env.set("TZ", previous);
  }
});

Deno.test("bundled theme versions match their manifests", async () => {
  for (const name of ["minimal", "docs-minimal", "marketing-minimal"]) {
    const dir = `packages/theme-${name}`;
    const local = await Theme.loadFromDirectory(resolve(dir));
    const manifest = JSON.parse(await Deno.readTextFile(`${dir}/deno.json`));
    assertEquals(local.version, manifest.version);
  }
});

Deno.test("minimal validation agrees across load paths", async () => {
  const local = await Theme.loadFromDirectory(resolve("packages/theme-minimal"));
  for (const theme of [new Theme(minimal), local]) {
    assertEquals(theme.config, {});
    assertThrows(() => theme.resolveConfig({ accent: 123 }));
    assertEquals(theme.resolveConfig({ accent: "rebeccapurple" }).accent, "rebeccapurple");
  }
});

Deno.test("marketing layout uses the site's settings instead of Steno's", async () => {
  const dir = "packages/theme-marketing-minimal";
  const css = await Deno.readTextFile(`${dir}/assets/style.css`);
  for (const theme of [new Theme(marketing), await Theme.loadFromDirectory(resolve(dir))]) {
    const render = (config: Record<string, unknown>) =>
      theme.renderLayout("layout", "<h2>Details</h2>", {
        site: { title: "Launch & Co", description: "", author: "" },
        theme: { name: "marketing-minimal", version: "1", ...theme.resolveConfig(config) },
      });

    const html = await render({});
    const footer = html.slice(html.indexOf("<footer"));
    assertStringIncludes(footer, "&copy; Launch &amp; Co. Built with Steno.");
    for (const text of ["<img", "<a ", "MIT"]) assertEquals(footer.includes(text), false);
    for (const [, anchor] of html.matchAll(/href="?#([\w-]+)/g)) {
      assertStringIncludes(html, `id="${anchor}"`);
    }

    const custom = await render({
      accent: "#ff0000",
      accentHover: "#ee0000",
      accentFg: "#dd0000",
      accentDark: "#00ff00",
      accentDarkHover: "#00ee00",
      accentDarkFg: "#00dd00",
      githubUrl: "https://example.com/code",
    });
    assertStringIncludes(custom, "https://example.com/code");
    assertEquals(custom.includes("JSR"), false);
    const [, light, dark] =
      css.match(
        /\n(:root \{[^}]*--theme-[^}]*\})[^]*?@media \(prefers-color-scheme: dark\) \{([^}]*)\}/,
      ) ?? [];
    for (const [variable, value, scheme] of [
      ["--theme-accent", "#ff0000", light],
      ["--theme-accent-hover", "#ee0000", light],
      ["--theme-accent-fg", "#dd0000", light],
      ["--theme-accent-dark", "#00ff00", dark],
      ["--theme-accent-dark-hover", "#00ee00", dark],
      ["--theme-accent-dark-fg", "#00dd00", dark],
    ]) {
      assertStringIncludes(custom, `${variable}: ${value};`);
      assertStringIncludes(scheme ?? "", `var(${variable},`);
    }
  }
});

Deno.test("marketing gallery styles stay inside the gallery", async () => {
  const css = await Deno.readTextFile("packages/theme-marketing-minimal/assets/style.css");
  const selectors = css.match(/^.*\.docs-(?:page|side)\b.*$/gm) ?? [];
  assertEquals(selectors.length > 0, true);
  assertEquals(
    selectors.filter((selector) => !selector.includes(".theme-preview-docs ")),
    [],
  );
});
