import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { buildSite } from "./build/build.ts";
import { resolveProject } from "./project.ts";
import { bundledThemeLocalPath, loadTheme } from "./steno_theme.ts";

export function registerProjectTests(): void {
  Deno.test("themes: remote bundled-theme candidates use JSR fallback", () => {
    assertEquals(
      bundledThemeLocalPath(
        new URL("https://jsr.io/@steno/steno/0.11.1/packages/theme-docs-minimal"),
      ),
      undefined,
    );
  });

  Deno.test({
    name: "themes: bundled marketing theme exposes landing-page defaults",
    permissions: { read: true },
    fn: async () => {
      const theme = await loadTheme({
        title: "Launch",
        description: "",
        author: "",
        custom: { theme: "jsr:@steno/theme-marketing-minimal" },
      });

      assertEquals(theme?.name, "marketing-minimal");
      if (!theme) throw new Error("Marketing theme failed to load.");
      assertEquals(theme?.config.primaryLabel, "Get started");
      const html = await theme?.renderLayout("layout", "<h2>Details</h2>", {
        title: "Launch",
        site: {
          title: "Launch",
          description: "",
          author: "",
          navigation: [],
        },
        theme: { name: theme.name, version: theme.version, ...theme.config },
      });
      assertStringIncludes(html ?? "", 'class="hero"');
      assertStringIncludes(html ?? "", "Details");
    },
  });

  Deno.test({
    name: "zero-config: single-file mode uses reserved steno namespace",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const configPath = join(tempDir, ".steno", "config.yml");
      const sourcePath = join(tempDir, "index.md");

      Deno.writeTextFileSync(
        sourcePath,
        `---
steno:
  theme: "jsr:@steno/theme-minimal"
---
# Welcome

Plain content.
`,
      );

      Deno.mkdirSync(join(tempDir, ".dist.steno-backup"));
      Deno.writeTextFileSync(join(tempDir, ".dist.steno-backup", "old.md"), "# Old");
      const project = await resolveProject(configPath, tempDir);
      assertEquals(project.mode, "single-file");
      assertEquals(project.config.title, "Welcome");
      assertEquals(project.config.theme, "jsr:@steno/theme-minimal");
      assertEquals(project.pages?.[0].frontmatter.steno, {
        theme: "jsr:@steno/theme-minimal",
      });

      const theme = await loadTheme(project.config);
      assertEquals(theme?.name, "minimal");

      await buildSite({
        config: project.config,
        theme,
        plugins: [],
        hooks: {},
        pages: project.pages,
      });

      const html = Deno.readTextFileSync(join(tempDir, "dist", "index.html"));
      assertStringIncludes(html, "<h1>Welcome</h1>");
      assertStringIncludes(html, "Plain content.");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test({
    name: "zero-config: single-file mode nested in a subdirectory builds to the site root",
    permissions: { read: true, write: true },
    fn: async () => {
      // The README's own quickstart tells users to create "content/index.md"
      // at the project root. contentDir is reassigned to the file's parent
      // directory ("content/") in single-file mode, one level deeper than
      // the scan root - relPath must be recomputed against that, or the
      // extra directory segment leaks into the output path.
      const tempDir = Deno.makeTempDirSync();
      const configPath = join(tempDir, ".steno", "config.yml");
      const sourcePath = join(tempDir, "content", "index.md");

      Deno.mkdirSync(join(tempDir, "content"), { recursive: true });
      Deno.writeTextFileSync(sourcePath, `---\ntitle: "Nested"\n---\n# Nested\n`);

      const project = await resolveProject(configPath, tempDir);
      assertEquals(project.mode, "single-file");
      assertEquals(project.config.contentDir, join(tempDir, "content"));
      assertEquals(project.pages?.[0].relPath, "index.md");

      await buildSite({
        config: project.config,
        plugins: [],
        hooks: {},
        pages: project.pages,
      });

      const html = Deno.readTextFileSync(join(tempDir, "dist", "index.html"));
      assertStringIncludes(html, "<h1>Nested</h1>");
      assertEquals(
        (() => {
          try {
            Deno.statSync(join(tempDir, "dist", "content", "index.html"));
            return true;
          } catch {
            return false;
          }
        })(),
        false,
      );

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test({
    name: "zero-config: docs mode builds navigation from folders",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const docsDir = join(tempDir, "docs");
      const configPath = join(tempDir, ".steno", "config.yml");

      Deno.mkdirSync(join(docsDir, "guide"), { recursive: true });
      Deno.writeTextFileSync(
        join(docsDir, "index.md"),
        `# Docs Home

Intro.
`,
      );
      Deno.writeTextFileSync(
        join(docsDir, "guide", "setup.md"),
        `# Setup

Steps.
`,
      );

      const project = await resolveProject(configPath, tempDir);
      assertEquals(project.mode, "docs");
      assertEquals(project.config.theme, "jsr:@steno/theme-docs-minimal");
      assertEquals(project.config.navigation?.[0].title, "Docs Home");
      assertEquals(project.config.navigation?.[0].children?.[0].title, "Guide");
      assertEquals(project.config.navigation?.[0].children?.[0].children?.[0].title, "Setup");

      const theme = await loadTheme(project.config);
      assertEquals(theme?.name, "docs-minimal");

      await buildSite({
        config: project.config,
        theme,
        plugins: [],
        hooks: {},
        pages: project.pages,
      });

      const indexHtml = Deno.readTextFileSync(join(tempDir, "dist", "index.html"));
      assertStringIncludes(indexHtml, "Docs Home");
      assertStringIncludes(indexHtml, "Guide");
      assertStringIncludes(indexHtml, "Setup");

      const setupHtml = Deno.readTextFileSync(
        join(tempDir, "dist", "guide", "setup", "index.html"),
      );
      assertStringIncludes(setupHtml, "<h1>Setup</h1>");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test(
    "zero-config: docs navigation uses page permalinks and the root index title",
    async () => {
      const root = Deno.makeTempDirSync();
      try {
        Deno.mkdirSync(join(root, "docs", "api"), { recursive: true });
        Deno.writeTextFileSync(join(root, "docs", "index.md"), "# My Product\n");
        Deno.writeTextFileSync(join(root, "docs", "api", "index.md"), "# API Reference\n");
        Deno.writeTextFileSync(
          join(root, "docs", "setup.md"),
          "---\nsteno:\n  permalink: /start/\n---\n# Setup\n",
        );
        const project = await resolveProject(join(root, ".steno", "config.yml"), root);
        const setup = project.config.navigation?.[0].children?.find(
          (node) => node.title === "Setup",
        );
        assertEquals(setup?.url, "/start/");
        assertEquals(project.config.title, "My Product");
        await buildSite({ config: project.config, plugins: [], hooks: {}, pages: project.pages });
        assertStringIncludes(
          Deno.readTextFileSync(join(root, "dist", "start", "index.html")),
          "Setup",
        );
      } finally {
        Deno.removeSync(root, { recursive: true });
      }
    },
  );

  Deno.test("zero-config: empty docs falls back to root markdown", async () => {
    const root = Deno.makeTempDirSync();
    try {
      Deno.mkdirSync(join(root, "docs"));
      Deno.writeTextFileSync(join(root, "docs", "a.txt"), "asset");
      Deno.mkdirSync(join(root, "docs", "public"));
      Deno.mkdirSync(join(root, "docs", "dist"));
      Deno.writeTextFileSync(join(root, "docs", "public", "asset.md"), "# Asset\n");
      Deno.writeTextFileSync(join(root, "docs", "dist", "generated.md"), "# Generated\n");
      Deno.writeTextFileSync(join(root, "README.md"), "# Root page\n");
      const project = await resolveProject(join(root, ".steno", "config.yml"), root);
      assertEquals(project.mode, "single-file");
      assertEquals(project.config.title, "Root page");
      assertEquals(
        project.pages?.map((page) => page.relPath),
        ["README.md"],
      );
      await buildSite({ config: project.config, plugins: [], hooks: {}, pages: project.pages });
      assertStringIncludes(
        Deno.readTextFileSync(join(root, "dist", "README", "index.html")),
        "Root page",
      );
    } finally {
      Deno.removeSync(root, { recursive: true });
    }
  });

  Deno.test({
    name: "configured project: derives title from index.md's frontmatter when config omits it",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const contentDir = join(tempDir, "content");
      const configPath = join(contentDir, ".steno", "config.yml");
      Deno.mkdirSync(join(contentDir, ".steno"), { recursive: true });
      Deno.writeTextFileSync(
        join(contentDir, "index.md"),
        `---\ntitle: "From Frontmatter"\n---\n# A different heading\n`,
      );
      Deno.writeTextFileSync(configPath, `contentDir: ${JSON.stringify(contentDir)}\n`);

      const project = await resolveProject(configPath);
      assertEquals(project.mode, "configured");
      assertEquals(project.config.title, "From Frontmatter");
      assertEquals(project.config.description, "");
      assertEquals(project.config.author, "");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test({
    name: "configured project: falls back to index.md's H1 when there's no frontmatter title",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const contentDir = join(tempDir, "content");
      const configPath = join(contentDir, ".steno", "config.yml");
      Deno.mkdirSync(join(contentDir, ".steno"), { recursive: true });
      Deno.writeTextFileSync(join(contentDir, "index.md"), `# Heading Title\n`);
      Deno.writeTextFileSync(configPath, `contentDir: ${JSON.stringify(contentDir)}\n`);

      const project = await resolveProject(configPath);
      assertEquals(project.config.title, "Heading Title");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test({
    name: "configured project: falls back to a humanized contentDir name with no index.md at all",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const contentDir = join(tempDir, "my-cool_site");
      const configPath = join(contentDir, ".steno", "config.yml");
      Deno.mkdirSync(join(contentDir, ".steno"), { recursive: true });
      Deno.writeTextFileSync(configPath, `contentDir: ${JSON.stringify(contentDir)}\n`);

      const project = await resolveProject(configPath);
      assertEquals(project.config.title, "My Cool Site");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test({
    name: "configured project: an explicit config title is never overridden",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const contentDir = join(tempDir, "content");
      const configPath = join(contentDir, ".steno", "config.yml");
      Deno.mkdirSync(join(contentDir, ".steno"), { recursive: true });
      Deno.writeTextFileSync(
        join(contentDir, "index.md"),
        `---\ntitle: "Ignored"\n---\n# Also ignored\n`,
      );
      Deno.writeTextFileSync(
        configPath,
        `title: "Explicit Title"\ncontentDir: ${JSON.stringify(contentDir)}\n`,
      );

      const project = await resolveProject(configPath);
      assertEquals(project.config.title, "Explicit Title");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });
}
