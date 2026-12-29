import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import { buildCollections } from "./collections.ts";
import { loadConfig } from "./config.ts";
import type { SiteConfig, StenoPlugin } from "../types.ts";

function makeConfig(overrides: Partial<SiteConfig> = {}): SiteConfig {
  return {
    title: "Test Site",
    description: "Test",
    author: "Tester",
    ...overrides,
  };
}

async function collect(
  files: Record<string, string>,
  config: Partial<SiteConfig> = {},
  plugins: StenoPlugin[] = [],
) {
  const contentDir = await Deno.makeTempDir();
  try {
    for (const [path, source] of Object.entries(files)) {
      const file = join(contentDir, path);
      await Deno.mkdir(dirname(file), { recursive: true });
      await Deno.writeTextFile(file, source);
    }
    return await buildCollections(contentDir, makeConfig(config), plugins);
  } finally {
    await Deno.remove(contentDir, { recursive: true });
  }
}

export function registerCollectionTests(): void {
  Deno.test({
    name: "collections: auto-detects collection from subdirectory",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect({
        "blog/first-post.md": '---\ntitle: "First Post"\ndate: "2024-01-01"\n---\nHello world.',
      });
      assertEquals(Object.keys(collections), ["blog"]);
      assertEquals(collections.blog.items.length, 1);
      assertEquals(collections.blog.items[0].frontmatter.title, "First Post");
    },
  });

  Deno.test({
    name: "collections: root-level pages are not collected",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect({ "index.md": '---\ntitle: "Home"\n---\nWelcome.' });
      assertEquals(Object.keys(collections), []);
    },
  });

  Deno.test({
    name: "collections: item contains url, frontmatter and rendered content",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect({
        "blog/my-post.md": '---\ntitle: "My Post"\n---\n# Heading',
      });
      const item = collections.blog.items[0];
      assertEquals(item.url, "/blog/my-post.html");
      assertEquals(item.frontmatter.title, "My Post");
      assertStringIncludes(item.content, "<h1>Heading</h1>");
    },
  });

  Deno.test({
    name: "collections: shortUrls affects item url",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        { "blog/my-post.md": "Content." },
        { custom: { shortUrls: true } },
      );
      assertEquals(collections.blog.items[0].url, "/blog/my-post");
    },
  });

  Deno.test({
    name: "collections: item URLs honor page permalinks",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        { "blog/my-post.md": "---\nsteno:\n  permalink: /notes/hello/\n---\nContent." },
        { custom: { shortUrls: true } },
      );
      assertEquals(collections.blog.items[0].url, "/notes/hello/");
    },
  });

  Deno.test({
    name: "collections: multiple collections are detected independently",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect({
        "blog/post.md": "Blog.",
        "projects/steno.md": "Project.",
      });
      assertEquals(collections.blog.items.length, 1);
      assertEquals(collections.projects.items.length, 1);
    },
  });

  Deno.test({
    name: "collections: folder names that shadow object properties are collected",
    permissions: { read: true, write: true },
    fn: async () => {
      const contentDir = await Deno.makeTempDir();
      try {
        for (const name of ["constructor", "__proto__"]) {
          await Deno.mkdir(join(contentDir, name));
          await Deno.writeTextFile(join(contentDir, name, "a.md"), "Content.");
        }

        const collections = await buildCollections(contentDir, makeConfig(), []);
        assertEquals(Object.keys(collections).sort(), ["__proto__", "constructor"]);
        assertEquals(collections["constructor"].items[0].url, "/constructor/a.html");
        assertEquals(collections["__proto__"].items[0].url, "/__proto__/a.html");

        const configured = await buildCollections(
          contentDir,
          makeConfig({ collections: { constructor: { limit: 0 } } }),
          [],
        );
        assertEquals(configured["constructor"].items, []);
      } finally {
        await Deno.remove(contentDir, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "collections: sortBy sorts items ascending by default",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        {
          "blog/a.md": '---\ndate: "2024-02-01"\n---\nA.',
          "blog/b.md": '---\ndate: "2024-01-01"\n---\nB.',
        },
        { collections: { blog: { sortBy: "date" } } },
      );
      assertEquals(
        collections.blog.items.map(({ frontmatter }) => frontmatter.date),
        ["2024-01-01", "2024-02-01"],
      );
    },
  });

  Deno.test({
    name: "collections: sortBy desc reverses order",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        {
          "blog/a.md": '---\ndate: "2024-01-01"\n---\nA.',
          "blog/b.md": '---\ndate: "2024-02-01"\n---\nB.',
        },
        { collections: { blog: { sortBy: "date", order: "desc" } } },
      );
      assertEquals(
        collections.blog.items.map(({ frontmatter }) => frontmatter.date),
        ["2024-02-01", "2024-01-01"],
      );
    },
  });

  Deno.test({
    name: "collections: unquoted YAML dates sort chronologically",
    permissions: { read: true, write: true },
    fn: async () => {
      const contentDir = await Deno.makeTempDir();
      try {
        await Deno.mkdir(join(contentDir, "posts"));
        const dates = ["2026-01-05", "2026-02-06", "2026-03-03"];
        for (const date of dates) {
          await Deno.writeTextFile(
            join(contentDir, "posts", `${date}.md`),
            `---\ndate: ${date}\n---\nContent.`,
          );
        }
        await Deno.writeTextFile(join(contentDir, "posts", "undated.md"), "Undated.");

        for (const order of ["asc", "desc"] as const) {
          const collections = await buildCollections(
            contentDir,
            makeConfig({ collections: { posts: { sortBy: "date", order } } }),
            [],
          );
          const orderedDates = order === "asc" ? dates : [...dates].reverse();
          assertEquals(
            collections.posts.items.map(({ url }) => url),
            [...orderedDates.map((date) => `/posts/${date}.html`), "/posts/undated.html"],
          );
        }
      } finally {
        await Deno.remove(contentDir, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "collections: limit caps the number of items",
    permissions: { read: true, write: true },
    fn: async () => {
      const posts = {
        "blog/a.md": "A.",
        "blog/b.md": "B.",
        "blog/c.md": "C.",
        "blog/d.md": "D.",
        "blog/e.md": "E.",
      };
      const collections = await collect(posts, { collections: { blog: { limit: 3 } } });
      assertEquals(collections.blog.items.length, 3);
      const empty = await collect(posts, { collections: { blog: { limit: 0 } } });
      assertEquals(empty.blog.items, []);
    },
  });

  Deno.test({
    name: "collections: html transforms from plugins are applied",
    permissions: { read: true, write: true },
    fn: async () => {
      const plugin = {
        name: "test",
        transformHtml: (html: string) => html + "<!-- transformed -->",
      };
      const collections = await collect({ "blog/post.md": "Hello." }, {}, [plugin]);
      assertStringIncludes(collections.blog.items[0].content, "<!-- transformed -->");
    },
  });

  Deno.test({
    name: "collections: .steno directory is ignored",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect({ ".steno/config.md": "Internal." });
      assertEquals(Object.keys(collections), []);
    },
  });

  Deno.test({
    name: "collections: collections are injected into layout render context",
    permissions: { read: true, write: true, net: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const contentDir = join(tempDir, "content");
      const outputDir = join(tempDir, "dist");
      const themeDir = join(tempDir, "theme");

      Deno.mkdirSync(join(contentDir, ".steno"), { recursive: true });
      Deno.mkdirSync(join(contentDir, "blog"), { recursive: true });
      Deno.mkdirSync(join(themeDir, "layouts"), { recursive: true });

      const configPath = join(contentDir, ".steno", "config.yml");
      Deno.writeTextFileSync(
        configPath,
        `
title: "Collections Test"
description: "Test"
author: "Tester"
contentDir: "${contentDir}"
output: "${outputDir}"
custom:
  theme: "${themeDir}"
`,
      );

      Deno.writeTextFileSync(join(themeDir, "theme.yaml"), `name: "test"\nversion: "1.0.0"\n`);

      Deno.writeTextFileSync(
        join(themeDir, "layouts", "layout.tau"),
        `{#each collections.blog.items as post}<a href={post.url}>{post.frontmatter.title}</a>{/each}`,
      );

      Deno.writeTextFileSync(
        join(contentDir, "index.md"),
        `---\ntitle: "Home"\nlayout: "layout"\n---\nHome.`,
      );

      Deno.writeTextFileSync(
        join(contentDir, "blog", "hello.md"),
        `---\ntitle: "Hello"\n---\nHello.`,
      );

      const { Steno } = await import("../../mod.ts");
      const steno = new Steno(configPath, false);
      await steno.build();

      const html = Deno.readTextFileSync(join(outputDir, "index.html"));
      assertStringIncludes(html, "Hello");
      assertStringIncludes(html, "/blog/hello.html");

      Deno.removeSync(tempDir, { recursive: true });
    },
  });

  Deno.test({
    name: "collections: filter removes items based on frontmatter",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        {
          "blog/draft.md": "---\ntitle: Draft\ndraft: true\n---\nDraft content.",
          "blog/live.md": "---\ntitle: Live\ndraft: false\n---\nLive content.",
        },
        { collections: { blog: { filter: { draft: false } } } },
      );
      assertEquals(
        collections.blog.items.map(({ frontmatter }) => frontmatter.title),
        ["Live"],
      );
    },
  });

  Deno.test({
    name: "collections: throws when required field is missing",
    permissions: { read: true, write: true },
    fn: async () => {
      await assertRejects(
        () =>
          collect(
            { "blog/my-post.md": "---\ntitle: My Post\n---\nContent." },
            {
              collections: {
                blog: { schema: { title: { type: "string" }, date: { type: "string" } } },
              },
            },
          ),
        Error,
        'Schema validation failed for "blog/my-post.md" in collection "blog":\n' +
          '  - "date" is required but missing',
      );
    },
  });

  Deno.test({
    name: "collections: throws when field has wrong type",
    permissions: { read: true, write: true },
    fn: async () => {
      await assertRejects(
        () =>
          collect(
            { "blog/post.md": "---\ntitle: 42\n---\nContent." },
            { collections: { blog: { schema: { title: { type: "string" } } } } },
          ),
        Error,
        'Schema validation failed for "blog/post.md" in collection "blog":\n' +
          '  - "title" must be of type "string", got "number"',
      );
    },
  });

  Deno.test({
    name: "collections: passes when all required fields are present and correct",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        { "blog/post.md": '---\ntitle: My Post\ndate: "2026-01-01"\ntags: [deno]\n---\nContent.' },
        {
          collections: {
            blog: {
              schema: {
                title: { type: "string", required: true },
                date: { type: "string", required: true },
                tags: { type: "array", required: false },
              },
            },
          },
        },
      );
      assertEquals(collections.blog.items.length, 1);
    },
  });

  Deno.test({
    name: "collections: date schema accepts YAML dates and rejects quoted strings",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = await Deno.makeTempDir();
      try {
        const contentDir = join(tempDir, "content");
        const configPath = join(tempDir, "config.yml");
        const postPath = join(contentDir, "posts", "a.md");
        await Deno.mkdir(join(contentDir, "posts"), { recursive: true });
        await Deno.writeTextFile(
          configPath,
          "title: Test\ndescription: Test\nauthor: Tester\ncollections:\n  posts:\n    schema:\n      date: { type: date }\n",
        );
        const config = loadConfig(configPath);
        await Deno.writeTextFile(postPath, "---\ndate: 2026-01-05\n---\nContent.");
        const collections = await buildCollections(contentDir, config, []);
        assertEquals(collections.posts.items[0].frontmatter.date, new Date("2026-01-05"));

        await Deno.writeTextFile(postPath, '---\ndate: "2026-01-05"\n---\nContent.');
        await assertRejects(
          () => buildCollections(contentDir, config, []),
          Error,
          '"date" must be of type "date", got "string"',
        );
      } finally {
        await Deno.remove(tempDir, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "collections: optional field missing does not throw",
    permissions: { read: true, write: true },
    fn: async () => {
      const collections = await collect(
        { "blog/post.md": "---\ntitle: My Post\n---\nContent." },
        { collections: { blog: { schema: { tags: { type: "array", required: false } } } } },
      );
      assertEquals(collections.blog.items.length, 1);
    },
  });
}
