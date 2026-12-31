import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { runAstTransforms, runHtmlTransforms } from "./plugins.ts";
import { DiagnosticBag } from "../core/diagnostics.ts";
import { loadPlugins } from "../core/config.ts";
import type { StenoPlugin } from "./plugins.ts";
import type { MarkdownTokens } from "../types.ts";
import { marked } from "marked";

export function registerPluginTests(): void {
  // runAstTransforms

  Deno.test("plugins: runAstTransforms passes through with no plugins", async () => {
    const tokens = marked.lexer("# Hello");
    const result = await runAstTransforms(tokens, []);
    assertEquals(result, tokens);
  });

  Deno.test("plugins: runAstTransforms runs transforms in order", async () => {
    const log: number[] = [];
    const plugins: StenoPlugin[] = [
      {
        name: "a",
        transformAst: (t) => {
          log.push(1);
          return t;
        },
      },
      {
        name: "b",
        transformAst: (t) => {
          log.push(2);
          return t;
        },
      },
    ];
    const tokens: MarkdownTokens = marked.lexer("# Heading");
    const result = await runAstTransforms(tokens, plugins);
    assertStringIncludes(marked.parser(result), "<h1>Heading</h1>");
    assertEquals(log, [1, 2]);
  });

  Deno.test("plugins: runAstTransforms skips plugins without transformAst", async () => {
    const tokens = marked.lexer("hello");
    const plugins: StenoPlugin[] = [
      {
        name: "html-only",
        transformHtml: (h) => h,
      },
    ];
    const result = await runAstTransforms(tokens, plugins);
    assertEquals(result, tokens);
  });

  Deno.test(
    "plugins: runAstTransforms names the plugin when it returns the wrong shape",
    async () => {
      const plugins: StenoPlugin[] = [
        {
          name: "broken-ast-plugin",
          // deno-lint-ignore no-explicit-any
          transformAst: (() => undefined) as any,
        },
      ];
      await assertRejects(
        () => runAstTransforms(marked.lexer("hello"), plugins),
        Error,
        'Plugin "broken-ast-plugin"\'s transformAst must return an array of markdown tokens, got undefined.',
      );
    },
  );

  Deno.test("plugins: runAstTransforms names the plugin when its hook throws", async () => {
    const plugins: StenoPlugin[] = [
      {
        name: "throwing-ast-plugin",
        transformAst: () => {
          throw new Error("boom");
        },
      },
    ];
    await assertRejects(
      () => runAstTransforms(marked.lexer("hello"), plugins),
      Error,
      'Plugin "throwing-ast-plugin"\'s transformAst threw: boom',
    );
  });

  // runHtmlTransforms

  Deno.test("plugins: runHtmlTransforms passes through with no plugins", async () => {
    const result = await runHtmlTransforms("<p>hello</p>", []);
    assertEquals(result, "<p>hello</p>");
  });

  Deno.test("plugins: runHtmlTransforms runs transforms in order", async () => {
    const plugins: StenoPlugin[] = [
      { name: "a", transformHtml: (h) => h.replace("hello", "world") },
      { name: "b", transformHtml: (h) => h.replace("world", "steno") },
    ];
    const result = await runHtmlTransforms("<p>hello</p>", plugins);
    assertEquals(result, "<p>steno</p>");
  });

  Deno.test("plugins: runHtmlTransforms skips plugins without transformHtml", async () => {
    const plugins: StenoPlugin[] = [
      {
        name: "ast-only",
        transformAst: (t) => t,
      },
    ];
    const result = await runHtmlTransforms("<p>hello</p>", plugins);
    assertEquals(result, "<p>hello</p>");
  });

  Deno.test("plugins: runHtmlTransforms supports async transforms", async () => {
    const plugins: StenoPlugin[] = [
      {
        name: "async",
        transformHtml: async (h) => {
          await new Promise((r) => setTimeout(r, 1));
          return h + "<!-- async -->";
        },
      },
    ];
    const result = await runHtmlTransforms("<p>hi</p>", plugins);
    assertEquals(result, "<p>hi</p><!-- async -->");
  });

  Deno.test(
    "plugins: runHtmlTransforms names the plugin when it returns the wrong shape",
    async () => {
      const plugins: StenoPlugin[] = [
        {
          name: "broken-html-plugin",
          // deno-lint-ignore no-explicit-any
          transformHtml: ((h: string) => ({ notHtml: h })) as any,
        },
      ];
      await assertRejects(
        () => runHtmlTransforms("<p>hi</p>", plugins),
        Error,
        'Plugin "broken-html-plugin"\'s transformHtml must return a string, got object.',
      );
    },
  );

  Deno.test("plugins: runHtmlTransforms names the plugin when its hook throws", async () => {
    const plugins: StenoPlugin[] = [
      {
        name: "throwing-html-plugin",
        transformHtml: () => {
          throw new Error("boom");
        },
      },
    ];
    await assertRejects(
      () => runHtmlTransforms("<p>hi</p>", plugins),
      Error,
      'Plugin "throwing-html-plugin"\'s transformHtml threw: boom',
    );
  });

  Deno.test(
    "plugins: runHtmlTransforms stops at the offending plugin, doesn't run later ones",
    async () => {
      const ran: string[] = [];
      const plugins: StenoPlugin[] = [
        {
          name: "broken",
          // deno-lint-ignore no-explicit-any
          transformHtml: (() => undefined) as any,
        },
        {
          name: "never-runs",
          transformHtml: (h) => {
            ran.push("never-runs");
            return h;
          },
        },
      ];
      await assertRejects(() => runHtmlTransforms("<p>hi</p>", plugins));
      assertEquals(ran, []);
    },
  );

  // loadPlugins

  Deno.test({
    name: "plugins: loadPlugins blocks a local string entry by default",
    permissions: { read: true, write: true },
    fn: async () => {
      const originalError = console.error;
      console.error = () => {};
      try {
        const tempDir = Deno.makeTempDirSync();
        const pluginPath = join(tempDir, "plugin.ts");

        Deno.writeTextFileSync(
          pluginPath,
          `
        import type { StenoPlugin } from "${import.meta.resolve("./plugins.ts")}";
        export default function(_options = {}): StenoPlugin {
          return { name: "test-plugin" };
        }
      `,
        );

        const result = await loadPlugins({
          title: "",
          description: "",
          author: "",
          plugins: [`file://${pluginPath}`],
        });

        assertEquals(result.length, 0);
      } finally {
        console.error = originalError;
      }
    },
  });

  Deno.test({
    name: "plugins: loadPlugins loads plugin from object entry and passes options",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const pluginPath = join(tempDir, "plugin-opts.ts");

      Deno.writeTextFileSync(
        pluginPath,
        `
        import type { StenoPlugin } from "${import.meta.resolve("./plugins.ts")}";
        export default function(options: Record<string, unknown> = {}): StenoPlugin {
          return { name: options.name as string ?? "unnamed" };
        }
      `,
      );

      const result = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: {
          pluginSourcePolicy: {
            allowLocal: true,
          },
        },
        plugins: [
          {
            package: `file://${pluginPath}`,
            options: { name: "my-plugin" },
          },
        ],
      });

      assertEquals(result.length, 1);
      assertEquals(result[0].name, "my-plugin");
    },
  });

  Deno.test({
    name: "plugins: deprecated pluginSecurity alias remains supported",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const pluginPath = join(tempDir, "legacy-policy-plugin.ts");
      Deno.writeTextFileSync(
        pluginPath,
        `export default function() { return { name: "legacy-policy" }; }`,
      );

      const result = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: {
          pluginSecurity: {
            allowLocal: true,
          },
        },
        plugins: [`file://${pluginPath}`],
      });

      assertEquals(
        result.map((plugin) => plugin.name),
        ["legacy-policy"],
      );
    },
  });

  Deno.test({
    name: "plugins: pluginSourcePolicy takes precedence over deprecated alias",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const pluginPath = join(tempDir, "policy-precedence-plugin.ts");
      Deno.writeTextFileSync(
        pluginPath,
        `export default function() { return { name: "must-not-load" }; }`,
      );

      const originalError = console.error;
      console.error = () => {};
      try {
        const result = await loadPlugins({
          title: "",
          description: "",
          author: "",
          custom: {
            pluginSourcePolicy: {
              allowLocal: false,
            },
            pluginSecurity: {
              allowLocal: true,
            },
          },
          plugins: [`file://${pluginPath}`],
        });

        assertEquals(result, []);
      } finally {
        console.error = originalError;
      }
    },
  });

  Deno.test({
    name: "plugins: source policy does not restrict transitive imports",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const pluginPath = join(tempDir, "transitive-node-plugin.ts");
      Deno.writeTextFileSync(
        pluginPath,
        `
          import { sep } from "node:path";
          export default function() {
            return { name: sep ? "transitive-node-import" : "invalid" };
          }
        `,
      );

      const result = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: {
          pluginSourcePolicy: {
            allowLocal: true,
            allowNodeBuiltins: false,
          },
        },
        plugins: [`file://${pluginPath}`],
      });

      assertEquals(
        result.map((plugin) => plugin.name),
        ["transitive-node-import"],
      );
    },
  });

  Deno.test({
    name: "plugins: loadPlugins skips entry if export is not a function",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      const pluginPath = join(tempDir, "bad-plugin.ts");
      Deno.writeTextFileSync(pluginPath, `export default { name: "not-a-function" };`);

      const result = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: {
          pluginSourcePolicy: {
            allowLocal: true,
          },
        },
        plugins: [`file://${pluginPath}`],
      });

      assertEquals(result.length, 0);
    },
  });

  Deno.test("plugins: loadPlugins distinguishes failed imports from blocked sources", async () => {
    const missing = new URL("./missing-plugin.ts", import.meta.url).href;
    const diagnostics = new DiagnosticBag();
    const result = await loadPlugins(
      {
        title: "",
        description: "",
        author: "",
        custom: { pluginSourcePolicy: { allowLocal: true } },
        plugins: [missing, "https://example.com/plugin.ts"],
      },
      diagnostics,
    );
    assertEquals(result, []);
    assertEquals(diagnostics.errors.length, 2);
    assertStringIncludes(diagnostics.errors[0].message, `Failed to load plugin "${missing}"`);
    assertStringIncludes(diagnostics.errors[1].message, "Blocked plugin source");
  });

  Deno.test("plugins: loadPlugins skips invalid plugin entry shapes", async () => {
    const diagnostics = new DiagnosticBag();
    const result = await loadPlugins(
      {
        title: "",
        description: "",
        author: "",
        // @ts-expect-error Unvalidated config loaded from disk.
        plugins: [{ package: 123 }],
      },
      diagnostics,
    );
    assertEquals(result, []);
    assertEquals(diagnostics.errors[0].code, "plugin-entry-invalid");
  });
}
