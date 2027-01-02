import { assertEquals, assertMatch, assertStringIncludes, assertThrows } from "@std/assert";
import { resolve } from "@std/path";
import { Theme } from "../src/theme/theme.ts";
import { parseFrontmatter } from "../src/utils/frontmatter.ts";
import { scaffoldTheme } from "../packages/init/src/scaffold_theme.ts";
import minimal from "../packages/theme-minimal/mod.ts";
import docsMinimal from "../packages/theme-docs-minimal/mod.ts";
import marketing from "../packages/theme-marketing-minimal/mod.ts";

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

for (const bundled of [minimal, docsMinimal]) {
  const { name } = bundled;
  Deno.test(`${name} renders links and labels in nested navigation`, async () => {
    const context = {
      site: {
        title: "My Product",
        description: "",
        author: "",
        navigation: [
          { title: "About", url: "/about/" },
          {
            title: "Guides & examples",
            children: [
              {
                title: "Reference",
                url: "/reference/",
                children: [
                  {
                    title: "Advanced",
                    children: [{ title: "Settings", url: "/reference/advanced/settings/?a=1&b=2" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      theme: { name, version: "1" },
    };
    for (const theme of [
      new Theme(bundled),
      await Theme.loadFromDirectory(resolve(`packages/theme-${name}`)),
    ]) {
      const html = await theme.renderLayout("layout", "", context);
      const nav = html.slice(html.indexOf("<nav "), html.indexOf("</nav>"));
      assertMatch(nav, /<a [^>]*href="?\/about\/"?[^>]*>About<\/a>/);
      assertMatch(nav, /<span[^>]*>Guides &amp; examples<\/span>\s*<ul/);
      assertMatch(nav, /<a [^>]*href="?\/reference\/"?[^>]*>Reference<\/a>\s*<ul/);
      assertMatch(nav, /<span[^>]*>Advanced<\/span>\s*<ul/);
      assertMatch(
        nav,
        /<a [^>]*href="\/reference\/advanced\/settings\/\?a=1&amp;b=2"[^>]*>Settings<\/a>/,
      );
      if (name === "docs-minimal") {
        assertMatch(
          html,
          /<a class="sidebar-brand" href="\/"(?: aria-label="My Product")?>\s*<span>My Product<\/span>/,
        );
      }
    }
  });
}

Deno.test("marketing renders site-specific defaults and configured accents", async () => {
  const local = await Theme.loadFromDirectory(resolve("packages/theme-marketing-minimal"));
  for (const theme of [new Theme(marketing), local]) {
    const render = (config: Record<string, string>) =>
      theme.renderLayout("layout", "Details", {
        site: { title: "Ink & Paper", description: "", author: "" },
        theme: { name: marketing.name, version: marketing.version, ...theme.resolveConfig(config) },
      });
    const html = await render({});
    assertStringIncludes(html, "--accent-light: #7760a9;");
    assertStringIncludes(html, "--accent-dark: #a994d8;");
    assertEquals(html.match(/href="?#content\b/g)?.length, 2);
    assertStringIncludes(html, 'id="content"');
    const footer = html.slice(html.indexOf("<footer"));
    assertStringIncludes(footer, "Ink &amp; Paper");
    assertEquals(/<img|<a |MIT|Steno/.test(footer), false);

    const custom = await render({
      githubUrl: "https://example.org/source",
      accent: "#ff0000",
      accentHover: "#aa0000",
      accentFg: "#111111",
      accentDark: "#00ff00",
      accentDarkHover: "#00aa00",
      accentDarkFg: "#222222",
    });
    assertStringIncludes(custom, "https://example.org/source");
    assertEquals(custom.includes("JSR"), false);
    assertStringIncludes(custom, "--accent-light: #ff0000;");
    assertStringIncludes(custom, "--accent-light-hover: #aa0000;");
    assertStringIncludes(custom, "--accent-light-fg: #111111;");
    assertStringIncludes(custom, "--accent-dark: #00ff00;");
    assertStringIncludes(custom, "--accent-dark-hover: #00aa00;");
    assertStringIncludes(custom, "--accent-dark-fg: #222222;");
  }
});

Deno.test("marketing preview selectors leave docs prose alone", async () => {
  const css = await Deno.readTextFile("packages/theme-marketing-minimal/assets/style.css");
  for (const selector of css.match(/^.*\.docs-(page|side)\b.*$/gm) ?? []) {
    assertMatch(selector.trim(), /^\.theme-preview-docs /);
  }
});
