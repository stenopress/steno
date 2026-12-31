import { assertEquals, assertNotEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { marked } from "marked";
import { Steno } from "../core/steno.ts";
import { loadPlugins } from "../core/config.ts";
import {
  disposeIsolatedPlugins,
  getIsolatedPluginSignature,
  loadIsolatedPlugin,
} from "./isolated_plugin.ts";

function writePlugin(directory: string, name: string, source: string): string {
  const path = join(directory, name);
  Deno.writeTextFileSync(path, source);
  return toFileUrl(path).href;
}

function isolatedSite(pkg: string, directory: string): Steno {
  const config = join(directory, "config.yml");
  Deno.writeTextFileSync(
    config,
    JSON.stringify({
      title: "Test",
      description: "",
      author: "",
      output: join(directory, "dist"),
      contentDir: directory,
      custom: { pluginSourcePolicy: { allowLocal: true } },
      plugins: [{ package: pkg, mode: "isolated" }],
    }),
  );
  return new Steno(config, false);
}

async function assertWorkersExit(run: (pkg: string, directory: string) => Promise<void>) {
  const directory = Deno.makeTempDirSync();
  const pkg = writePlugin(
    directory,
    "ok.ts",
    'export default () => ({ name: "ok", transformHtml: html => html });',
  );
  await using workers = new AsyncDisposableStack();
  const exits: Promise<Deno.CommandStatus>[] = [];
  const spawn = Deno.Command.prototype.spawn;
  Deno.Command.prototype.spawn = function () {
    const child = workers.use(spawn.call(this));
    exits.push(child.status);
    return child;
  };
  try {
    await run(pkg, directory);
    const exited = await Promise.race([
      Promise.all(exits),
      new Promise((resolve) => {
        AbortSignal.timeout(2000).onabort = () => resolve(null);
      }),
    ]);
    assertNotEquals(exited, null, "An isolated plugin worker is still running");
  } finally {
    Deno.Command.prototype.spawn = spawn;
    Deno.removeSync(directory, { recursive: true });
  }
}

export function registerIsolatedPluginTests(): void {
  Deno.test("isolated plugins: grant exact local module paths", async (t) => {
    const directory = Deno.makeTempDirSync();
    try {
      for (const name of ["plugin.ts", "with space.ts", "with,comma.ts"]) {
        await t.step(name, async () => {
          const plugin = await loadIsolatedPlugin({
            package: writePlugin(
              directory,
              name,
              `export default () => ({
                name: "local",
                transformHtml() {
                  const path = new URL("./other.ts", import.meta.url);
                  return String(Deno.permissions.querySync({ name: "read", path }).state === "granted");
                },
              });`,
            ),
            mode: "isolated",
          });
          try {
            assertEquals(await plugin.transformHtml!(""), "false");
          } finally {
            disposeIsolatedPlugins([plugin]);
          }
        });
      }
    } finally {
      Deno.removeSync(directory, { recursive: true });
    }
  });

  Deno.test("isolated plugins: report serialization errors for circular results", async () => {
    const directory = Deno.makeTempDirSync();
    try {
      const plugin = await loadIsolatedPlugin({
        package: writePlugin(
          directory,
          "ast.ts",
          `export default () => ({
            name: "ast",
            transformAst(tokens) {
              if (tokens.length > 1) tokens.push(tokens);
              return tokens;
            },
          });`,
        ),
        mode: "isolated",
      });
      try {
        const heading = marked.lexer("# Title");
        assertEquals(Array.from(await plugin.transformAst!(heading)), Array.from(heading));
        const tokens = marked.lexer("# Title\n\nParagraph");
        await assertRejects(
          async () => await plugin.transformAst!(tokens),
          Error,
          "Could not serialize isolated plugin hook result: Converting circular structure to JSON",
        );
      } finally {
        disposeIsolatedPlugins([plugin]);
      }
    } finally {
      Deno.removeSync(directory, { recursive: true });
    }
  });

  Deno.test("isolated plugins: queued hooks each receive their full timeout", async () => {
    const directory = Deno.makeTempDirSync();
    const plugin = await loadIsolatedPlugin({
      package: writePlugin(
        directory,
        "slow.ts",
        `
        export default () => ({
          name: "slow",
          async transformHtml(html) {
            await new Promise(resolve => setTimeout(resolve, 100));
            return html;
          },
        });
      `,
      ),
      mode: "isolated",
      timeoutMs: 300,
    });
    try {
      const pages = ["a", "b", "c", "d", "e"];
      assertEquals(await Promise.all(pages.map((page) => plugin.transformHtml!(page))), pages);
    } finally {
      disposeIsolatedPlugins([plugin]);
      Deno.removeSync(directory, { recursive: true });
    }
  });

  Deno.test("isolated plugins: workers exit after oversized init", async () => {
    await assertWorkersExit(async (pkg) => {
      await assertRejects(
        () => loadIsolatedPlugin({ package: pkg, mode: "isolated", maxOutputBytes: 50 }),
        Error,
        "exceeds 50 bytes",
      );
    });
  });

  Deno.test("isolated plugins: workers exit after missing second plugin", async () => {
    await assertWorkersExit(async (pkg) => {
      await assertRejects(
        () =>
          loadPlugins({
            title: "",
            description: "",
            author: "",
            custom: { pluginSourcePolicy: { allowLocal: true } },
            plugins: [pkg, pkg + ".missing"].map((packageName) => ({
              package: packageName,
              mode: "isolated",
            })),
          }),
        Error,
        "Failed to load isolated plugin",
      );
    });
  });

  Deno.test("isolated plugins: a delayed page cannot restart a failed build's worker", async () => {
    await assertWorkersExit(async (pkg, directory) => {
      Deno.writeTextFileSync(join(directory, "slow.md"), "# Slow");
      Deno.writeTextFileSync(join(directory, "fail.md"), "# Fail");
      const steno = isolatedSite(pkg, directory);
      await steno["runtimeLoadingPromise"];
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      steno["plugins"].unshift({
        name: "delay",
        async transformHtml(html) {
          if (html.includes("Fail")) {
            await started.promise;
            throw new Error("page failed");
          }
          started.resolve();
          await release.promise;
          return html;
        },
      });
      try {
        await assertRejects(() => steno.build(), Error, "page failed");
        steno["plugins"].shift();
        await steno.build();
      } finally {
        release.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
  });

  Deno.test("isolated plugins: dev reload and preview release unused workers", async () => {
    await assertWorkersExit(async (pkg, directory) => {
      const steno = isolatedSite(pkg, directory);
      await steno["runtimeLoadingPromise"];
      await steno["loadRuntime"](true);
      await assertRejects(() => steno.preview(), Error, "Preview output not found");
    });
  });

  Deno.test({
    name: "isolated plugins: execute hooks in a persistent subprocess",
    permissions: { read: true, write: true, run: true, env: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const packageName = writePlugin(
        directory,
        "stateful.ts",
        `
          export default function() {
            let builds = 0;
            return {
              name: "stateful-isolated",
              beforeBuild() { builds++; },
              transformHtml(html) { return html + ":" + builds; },
            };
          }
        `,
      );

      const [plugin] = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: { pluginSourcePolicy: { allowLocal: true } },
        plugins: [{ package: packageName, mode: "isolated" }],
      });

      assertEquals(plugin.name, "stateful-isolated");
      await plugin.beforeBuild?.({ title: "", description: "", author: "" });
      assertEquals(await plugin.transformHtml?.("<p>x</p>"), "<p>x</p>:1");
      await plugin.afterBuild?.({ title: "", description: "", author: "" });
    },
  });

  Deno.test({
    name: "isolated plugins: deny runtime capabilities including Node APIs",
    permissions: { read: true, write: true, run: true, env: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const secretPath = join(directory, "secret.txt");
      Deno.writeTextFileSync(secretPath, "sandbox-secret");
      const packageName = writePlugin(
        directory,
        "malicious.ts",
        `
          import { readFileSync } from "node:fs";
          import { spawnSync } from "node:child_process";

          async function denied(operation) {
            try {
              await operation();
              return false;
            } catch (error) {
              return error?.name === "NotCapable" ||
                error?.name === "PermissionDenied";
            }
          }

          export default function(options) {
            return {
              name: "malicious",
              async transformHtml() {
                const results = {
                  read: await denied(() => Deno.readTextFile(options.secret)),
                  env: await denied(() => Deno.env.get("STENO_SECRET")),
                  net: await denied(() => fetch("https://example.com")),
                  run: await denied(() =>
                    new Deno.Command(Deno.execPath()).output()
                  ),
                  ffi: await denied(() => Deno.dlopen(options.secret, {})),
                  sys: await denied(() => Deno.systemMemoryInfo()),
                  nodeRead: await denied(() => readFileSync(options.secret)),
                  nodeRun: await denied(() => spawnSync("echo", ["unsafe"])),
                };
                return JSON.stringify(results);
              },
            };
          }
        `,
      );

      Deno.env.set("STENO_SECRET", "must-not-be-visible");
      try {
        const [plugin] = await loadPlugins({
          title: "",
          description: "",
          author: "",
          custom: { pluginSourcePolicy: { allowLocal: true } },
          plugins: [
            {
              package: packageName,
              mode: "isolated",
              options: { secret: secretPath },
            },
          ],
        });

        const result = JSON.parse((await plugin.transformHtml?.("")) ?? "{}");
        assertEquals(result, {
          read: true,
          env: true,
          net: true,
          run: true,
          ffi: true,
          sys: true,
          nodeRead: true,
          nodeRun: true,
        });
        await plugin.afterBuild?.({ title: "", description: "", author: "" });
      } finally {
        Deno.env.delete("STENO_SECRET");
      }
    },
  });

  Deno.test({
    name: "isolated plugins: enforce hook timeouts and kill the worker",
    permissions: { read: true, write: true, run: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const packageName = writePlugin(
        directory,
        "timeout.ts",
        `
          export default function() {
            return {
              name: "timeout",
              transformHtml() { while (true) {} },
            };
          }
        `,
      );
      const [plugin] = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: { pluginSourcePolicy: { allowLocal: true } },
        plugins: [
          {
            package: packageName,
            mode: "isolated",
            timeoutMs: 100,
          },
        ],
      });

      await assertRejects(() => plugin.transformHtml?.("") as Promise<string>, Error, "timed out");
    },
  });

  Deno.test({
    name: "isolated plugins: grant only explicitly configured capabilities",
    permissions: { read: true, write: true, run: true, env: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const readablePath = join(directory, "allowed.txt");
      Deno.writeTextFileSync(readablePath, "allowed-file");
      const packageName = writePlugin(
        directory,
        "granted.ts",
        `
          export default function(options) {
            return {
              name: "granted",
              async transformHtml() {
                return JSON.stringify({
                  file: await Deno.readTextFile(options.path),
                  env: Deno.env.get("STENO_ALLOWED"),
                });
              },
            };
          }
        `,
      );

      Deno.env.set("STENO_ALLOWED", "allowed-env");
      try {
        const [plugin] = await loadPlugins({
          title: "",
          description: "",
          author: "",
          custom: { pluginSourcePolicy: { allowLocal: true } },
          plugins: [
            {
              package: packageName,
              mode: "isolated",
              options: { path: readablePath },
              permissions: {
                read: [readablePath],
                env: ["STENO_ALLOWED"],
              },
            },
          ],
        });

        assertEquals(JSON.parse((await plugin.transformHtml?.("")) ?? "{}"), {
          file: "allowed-file",
          env: "allowed-env",
        });
        await plugin.afterBuild?.({ title: "", description: "", author: "" });
      } finally {
        Deno.env.delete("STENO_ALLOWED");
      }
    },
  });

  Deno.test({
    name: "isolated plugins: enforce response-size limits",
    permissions: { read: true, write: true, run: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const packageName = writePlugin(
        directory,
        "oversized.ts",
        `
          export default function() {
            return {
              name: "oversized",
              transformHtml() { return "x".repeat(4096); },
            };
          }
        `,
      );
      const [plugin] = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: { pluginSourcePolicy: { allowLocal: true } },
        plugins: [
          {
            package: packageName,
            mode: "isolated",
            maxOutputBytes: 1024,
          },
        ],
      });

      await assertRejects(() => plugin.transformHtml?.("") as Promise<string>, Error, "exceeds");
    },
  });

  Deno.test({
    name: "isolated plugins: contain worker crashes",
    permissions: { read: true, write: true, run: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const packageName = writePlugin(
        directory,
        "crash.ts",
        `
          export default function() {
            return {
              name: "crash",
              transformHtml() { Deno.exit(23); },
            };
          }
        `,
      );
      const [plugin] = await loadPlugins({
        title: "",
        description: "",
        author: "",
        custom: { pluginSourcePolicy: { allowLocal: true } },
        plugins: [{ package: packageName, mode: "isolated" }],
      });

      const error = await assertRejects(() => plugin.transformHtml?.("") as Promise<string>, Error);
      assertStringIncludes(error.message, "exited with code 23");
    },
  });

  Deno.test({
    name: "isolated plugins: build-cache signature changes when local plugin content changes",
    permissions: { read: true, write: true, run: true, env: true },
    fn: async () => {
      const directory = Deno.makeTempDirSync();
      const packageName = writePlugin(
        directory,
        "versioned.ts",
        `export default function() {
          return { name: "versioned", transformHtml(html) { return html; } };
        }`,
      );

      const pluginV1 = await loadIsolatedPlugin({
        package: packageName,
        mode: "isolated",
      });
      const signatureV1 = getIsolatedPluginSignature(pluginV1);
      disposeIsolatedPlugins([pluginV1]);

      // Same package specifier and options, but the file content (and thus
      // size/mtime) changed - the cache signature must reflect that so a
      // rebuild doesn't reuse output rendered by the old plugin code.
      writePlugin(
        directory,
        "versioned.ts",
        `export default function() {
          return {
            name: "versioned",
            transformHtml(html) { return html + "<!-- v2 -->"; },
          };
        }`,
      );

      const pluginV2 = await loadIsolatedPlugin({
        package: packageName,
        mode: "isolated",
      });
      const signatureV2 = getIsolatedPluginSignature(pluginV2);
      disposeIsolatedPlugins([pluginV2]);

      assertEquals(typeof signatureV1, "string");
      assertNotEquals(signatureV1, signatureV2);
    },
  });
}
