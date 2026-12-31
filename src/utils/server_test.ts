import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import * as posix from "@std/path/posix";
import * as windows from "@std/path/windows";
import { buildSite } from "../core/build/build.ts";
import {
  createDevServerHandler,
  createPreviewHandler,
  filterExistingWatchPaths,
  findAvailablePort,
  injectReloadScript,
  isTransactionalOutputPath,
  processWatchEvents,
  RELOAD_PATH,
  resolveWatchComparisonPath,
  startDevServer,
  startPreviewServer,
} from "./server.ts";

function createEventQueue(): {
  events: AsyncIterable<Deno.FsEvent>;
  push: (event: Deno.FsEvent) => void;
  close: () => void;
} {
  const queued: Deno.FsEvent[] = [];
  const waiting: Array<(result: IteratorResult<Deno.FsEvent>) => void> = [];
  let closed = false;
  return {
    events: {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<Deno.FsEvent>> {
            const event = queued.shift();
            if (event) return Promise.resolve({ value: event, done: false });
            if (closed) {
              return Promise.resolve({
                value: undefined,
                done: true,
              });
            }
            return new Promise((resolve) => waiting.push(resolve));
          },
        };
      },
    },
    push(event) {
      const resolve = waiting.shift();
      if (resolve) resolve({ value: event, done: false });
      else queued.push(event);
    },
    close() {
      closed = true;
      for (const resolve of waiting.splice(0)) {
        resolve({ value: undefined, done: true });
      }
    },
  };
}

export function registerServerTests(): void {
  Deno.test("server: injectReloadScript adds the reload script before body close", () => {
    const html = "<html><body><h1>Hi</h1></body></html>";
    const out = injectReloadScript(html);

    assertStringIncludes(out, `new EventSource("${RELOAD_PATH}")`);
    assertStringIncludes(out, "</body>");
  });

  Deno.test("server: injectReloadScript closes the EventSource on pagehide", () => {
    // bfcache can freeze the page (EventSource included) instead of tearing it down on navigation.
    const out = injectReloadScript("<html><body></body></html>");

    assertStringIncludes(out, 'addEventListener("pagehide"');
    assertStringIncludes(out, "eventSource.close()");
  });

  Deno.test("server: injectReloadScript reconnects on a bfcache restore", () => {
    // pagehide's close() doesn't come back on its own when the page is
    // restored from bfcache instead of freshly loaded - reconnect explicitly.
    const out = injectReloadScript("<html><body></body></html>");

    assertStringIncludes(out, 'addEventListener("pageshow"');
    assertStringIncludes(out, "event.persisted");
  });

  Deno.test({
    name: "server: handler serves HTML, CSS and reload stream",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      Deno.writeTextFileSync(
        join(tempDir, "index.html"),
        "<html><body><h1>Home</h1></body></html>",
      );
      Deno.writeTextFileSync(join(tempDir, "style.css"), "body { color: red; }");

      const { handler } = createDevServerHandler(tempDir);

      const htmlResponse = await handler(new Request("http://localhost:5735/"));
      assertEquals(htmlResponse.status, 200);
      assertEquals(htmlResponse.headers.get("Content-Type"), "text/html; charset=utf-8");
      assertStringIncludes(await htmlResponse.text(), `new EventSource("${RELOAD_PATH}")`);

      const cssResponse = await handler(new Request("http://localhost:5735/style.css"));
      assertEquals(cssResponse.status, 200);
      assertEquals(cssResponse.headers.get("Content-Type"), "text/css; charset=utf-8");
      assertEquals(await cssResponse.text(), "body { color: red; }");

      const reloadResponse = await handler(new Request(`http://localhost:5735${RELOAD_PATH}`));
      assertEquals(reloadResponse.status, 200);
      assertEquals(reloadResponse.headers.get("Content-Type"), "text/event-stream");
    },
  });

  Deno.test({
    name: "server: navigating away closes the stale reload stream instead of leaking it",
    permissions: { read: true, write: true },
    fn: async () => {
      const tempDir = Deno.makeTempDirSync();
      Deno.writeTextFileSync(join(tempDir, "index.html"), "<html><body>Home</body></html>");

      // info.completed resolves on real disconnect; req.signal can't be trusted for this.
      let resolveCompleted: () => void;
      const completed = new Promise<void>((resolve) => {
        resolveCompleted = resolve;
      });
      const { handler, broadcastReload } = createDevServerHandler(tempDir);
      const reloadResponse = await handler(new Request(`http://localhost:5735${RELOAD_PATH}`), {
        completed,
        remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 0 },
      });
      const reader = reloadResponse.body!.getReader();
      await reader.read(); // the initial "retry: 1000" comment

      resolveCompleted!();
      const afterDisconnect = await reader.read();
      assert(afterDisconnect.done, "stream should close once the client disconnects");

      // A broadcast after the client is gone must not resurrect it or throw.
      broadcastReload();
    },
  });

  Deno.test("server: findAvailablePort returns first free port", async () => {
    const port = await findAvailablePort(5735, {
      maxPort: 5737,
      isPortAvailable: (candidatePort) => Promise.resolve(candidatePort === 5737),
    });

    assertEquals(port, 5737);
  });

  Deno.test("server: findAvailablePort throws when range is exhausted", async () => {
    await assertRejects(
      () =>
        findAvailablePort(5735, {
          maxPort: 5736,
          isPortAvailable: () => Promise.resolve(false),
        }),
      Error,
      "No available port found in range 5735-5736.",
    );
  });

  Deno.test("server: output filtering respects Windows and POSIX path casing", () => {
    const output = String.raw`C:\site\DIST`;
    assert(isTransactionalOutputPath(String.raw`C:\site\dist\index.html`, output, windows));
    assert(
      isTransactionalOutputPath(
        String.raw`C:\site\.dist.steno-stage-abc\index.html`,
        output,
        windows,
      ),
    );
    assert(!isTransactionalOutputPath(String.raw`C:\site\dist-notes\index.md`, output, windows));
    assert(!isTransactionalOutputPath("/site/dist/index.html", "/site/DIST", posix));
  });

  Deno.test("server: ignores transactional output paths beside dist", () => {
    const root = join(Deno.cwd(), "sandbox");
    const outputDir = join(root, "dist");

    assertEquals(isTransactionalOutputPath(join(outputDir, "index.html"), outputDir), true);
    assertEquals(
      isTransactionalOutputPath(
        join(root, ".dist.steno-stage-abc123", "assets", "style.css"),
        outputDir,
      ),
      true,
    );
    assertEquals(
      isTransactionalOutputPath(join(root, ".dist.steno-backup", "index.html"), outputDir),
      true,
    );
    assertEquals(
      isTransactionalOutputPath(
        join(root, ".dist.steno-backup.retired-abc123", "index.html"),
        outputDir,
      ),
      true,
    );
    assertEquals(isTransactionalOutputPath(join(root, "index.md"), outputDir), false);
    assertEquals(isTransactionalOutputPath(join(root, "dist-notes", "index.md"), outputDir), false);
  });

  Deno.test({
    name: "server: ignores nonexistent optional watch paths",
    permissions: { read: true, write: true },
    fn: async () => {
      const root = await Deno.makeTempDir();
      try {
        assertEquals(
          await filterExistingWatchPaths([root, join(root, "content", ".steno", "config.yml")]),
          [root],
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "server: resolveWatchComparisonPath follows symlinks like Deno.watchFs does",
    permissions: { read: true, write: true },
    fn: async () => {
      const root = await Deno.makeTempDir();
      try {
        const realContentDir = join(root, "real_content");
        const stenoDir = join(realContentDir, ".steno");
        await Deno.mkdir(stenoDir, { recursive: true });
        const cachePath = join(stenoDir, "build-cache.json");
        await Deno.writeTextFile(cachePath, "{}");

        const symlinkedContentDir = join(root, "content");
        await Deno.symlink(realContentDir, symlinkedContentDir, { type: "dir" });

        const resolved = await resolveWatchComparisonPath(
          join(symlinkedContentDir, ".steno", "build-cache.json"),
        );
        assertEquals(resolved, await Deno.realPath(cachePath));
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "server: resolveWatchComparisonPath falls back to a plain resolve for a missing path",
    permissions: { read: true, write: true },
    fn: async () => {
      const root = await Deno.makeTempDir();
      try {
        const missingPath = join(root, "content", ".steno", "build-cache.json");
        assertEquals(await resolveWatchComparisonPath(missingPath), missingPath);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "server: a rejecting buildFn is reported, not left as an unhandled rejection",
    permissions: { read: true, write: true },
    fn: async () => {
      const queue = createEventQueue();
      let buildCount = 0;
      let broadcastCount = 0;

      const watchLoop = processWatchEvents(queue.events, {
        outputDir: "/nonexistent-output",
        buildFn: () => {
          buildCount++;
          if (buildCount === 1) {
            throw new Error("beforeBuild hook exploded");
          }
          return Promise.resolve();
        },
        broadcastReload: () => {
          broadcastCount++;
        },
        debounceMs: 0,
      });

      const onRejection = (event: PromiseRejectionEvent) => event.preventDefault();
      globalThis.addEventListener("unhandledrejection", onRejection);

      try {
        queue.push({ kind: "modify", paths: ["/nonexistent-content/index.md"] });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(buildCount, 1);
        assertEquals(broadcastCount, 0, "a failed build must not trigger a reload");

        // The watch loop must still be alive for the next edit.
        queue.push({ kind: "modify", paths: ["/nonexistent-content/index.md"] });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(buildCount, 2);
        assertEquals(broadcastCount, 1);
      } finally {
        globalThis.removeEventListener("unhandledrejection", onRejection);
        queue.close();
        await watchLoop;
      }
    },
  });

  Deno.test({
    name: "server: rapid concurrent edits converge on the latest content",
    permissions: { read: true, write: true },
    fn: async () => {
      const root = await Deno.makeTempDir({ prefix: "steno-rapid-edits-" });
      const contentDir = join(root, "content");
      const outputDir = join(root, "dist");
      const pagePath = join(contentDir, "index.md");
      await Deno.mkdir(contentDir);
      await Deno.writeTextFile(pagePath, "# Revision 0");
      await buildSite({
        config: {
          title: "Rapid edits",
          description: "Watcher stress fixture",
          author: "Steno",
          contentDir,
          output: outputDir,
        },
        plugins: [],
        hooks: {},
      });

      const queue = createEventQueue();
      let buildCount = 0;
      let resolveBuildStarted: (() => void) | undefined;
      const buildStarted = new Promise<void>((resolve) => {
        resolveBuildStarted = resolve;
      });
      const watchLoop = processWatchEvents(queue.events, {
        outputDir,
        buildFn: async () => {
          buildCount++;
          resolveBuildStarted?.();
          resolveBuildStarted = undefined;
          await new Promise((resolve) => setTimeout(resolve, 5));
          await buildSite({
            config: {
              title: "Rapid edits",
              description: "Watcher stress fixture",
              author: "Steno",
              contentDir,
              output: outputDir,
            },
            plugins: [],
            hooks: {},
            dev: true,
          });
        },
      });

      try {
        await Deno.writeTextFile(pagePath, "# Revision 1");
        queue.push({ kind: "modify", paths: [pagePath] });
        await buildStarted;

        for (let revision = 2; revision <= 20; revision++) {
          await Deno.writeTextFile(pagePath, `# Revision ${revision}`);
          queue.push({ kind: "modify", paths: [pagePath] });
        }
        await Deno.writeTextFile(pagePath, "# Revision final");
        queue.push({ kind: "modify", paths: [pagePath] });

        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const html = await Deno.readTextFile(join(outputDir, "index.html"));
          if (html.includes("Revision final")) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        assert(buildCount > 0, "Expected at least one watched rebuild");
        assertStringIncludes(
          await Deno.readTextFile(join(outputDir, "index.html")),
          "Revision final",
        );
      } finally {
        queue.close();
        await watchLoop;
        await Deno.remove(root, { recursive: true });
      }
    },
  });

  for (const [name, createHandler] of [
    ["dev", (dir: string) => createDevServerHandler(dir).handler],
    ["preview", createPreviewHandler],
  ] as const) {
    Deno.test({
      name: `server: ${name} redirects a directory to its slash form`,
      permissions: { read: true, write: true },
      fn: async () => {
        const root = await Deno.makeTempDir();
        try {
          await Deno.mkdir(join(root, "docs", "my page"), { recursive: true });
          await Deno.mkdir(join(root, "reload"));
          await Deno.mkdir(join(root, "assets"));
          await Deno.writeTextFile(join(root, "docs", "my page", "index.html"), "<p>Page</p>");
          await Deno.writeTextFile(join(root, "reload", "index.html"), "<p>Reload</p>");
          const handler = createHandler(root);

          for (const [path, location] of [
            ["/docs/my%20page", "/docs/my%20page/"],
            ["/reload?a=1&b=%2F", "/reload/?a=1&b=%2F"],
            // Not `//reload/`, which would lead to a host with that name.
            ["//reload", "/reload/"],
          ]) {
            const response = await handler(new Request(`http://localhost${path}`));
            assertEquals([response.status, response.headers.get("Location")], [302, location]);
            const page = await handler(new Request(`http://localhost${location}`));
            assertEquals(page.status, 200);
            assertEquals(page.headers.get("Content-Type"), "text/html; charset=utf-8");
            await page.body?.cancel();
          }

          const noIndex = await handler(new Request("http://localhost/assets"));
          assertEquals(noIndex.status, 404);
        } finally {
          await Deno.remove(root, { recursive: true });
        }
      },
    });

    Deno.test({
      name: `server: ${name} answers unusable paths with a client error`,
      permissions: { read: true, write: true },
      fn: async () => {
        const root = await Deno.makeTempDir();
        try {
          await Deno.writeTextFile(join(root, "style.css"), "body {}");
          const handler = createHandler(root);
          for (const [path, status] of [
            ["/style.css/x", 404],
            ["/style.css/", 404],
            [`/${"a".repeat(300)}`, 404],
            ["/style.css%00", 400],
            ["/%00/", 400],
          ] as const) {
            const response = await handler(new Request(`http://localhost${path}`));
            assertEquals([path, response.status], [path, status]);
            await response.body?.cancel();
          }
        } finally {
          await Deno.remove(root, { recursive: true });
        }
      },
    });
  }

  Deno.test({
    name: "server: only dev adds live reload to a custom 404 page",
    permissions: { read: true, write: true },
    fn: async () => {
      const root = await Deno.makeTempDir();
      try {
        await Deno.writeTextFile(join(root, "404.html"), "<html><body>Missing</body></html>");
        for (const [handler, reloads] of [
          [createDevServerHandler(root).handler, true],
          [createPreviewHandler(root), false],
        ] as const) {
          const response = await handler(new Request("http://localhost/missing"));
          assertEquals(response.status, 404);
          assertEquals(response.headers.get("Content-Type"), "text/html; charset=utf-8");
          const html = await response.text();
          assertStringIncludes(html, "Missing");
          assertEquals(html.includes("EventSource"), reloads);
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "server: dev prints the address it listens on once",
    permissions: { read: true, write: true, net: true },
    fn: async () => {
      const root = await Deno.makeTempDir();
      const { watchFs, serve } = Deno;
      const { log } = console;
      const lines: string[] = [];
      const shutdown = new AbortController();
      let server: Deno.HttpServer | undefined;
      try {
        await Deno.writeTextFile(join(root, "index.html"), "<p>Home</p>");
        console.log = (...args) => lines.push(args.join(" "));
        Object.assign(Deno, {
          watchFs: () => ({ async *[Symbol.asyncIterator]() {}, [Symbol.dispose]() {} }),
          serve: (options: Deno.ServeTcpOptions & { handler: Deno.ServeHandler }) =>
            (server = serve({
              ...options,
              // Without a callback Deno prints the address itself, past console.log.
              onListen:
                options.onListen ??
                (({ hostname, port }) => lines.push(`Listening on http://${hostname}:${port}/`)),
              signal: shutdown.signal,
            })),
        });
        await startDevServer(root, () => {}, root);

        const [url = "", ...others] = lines.join("\n").match(/http:\/\/[\w.:]+\//g) ?? [];
        assertEquals(others, []);
        assertEquals(new URL(url).hostname, "127.0.0.1");
        assertEquals(await (await fetch(url)).text(), "<p>Home</p>");
      } finally {
        console.log = log;
        Object.assign(Deno, { watchFs, serve });
        shutdown.abort();
        await server?.finished;
        await Deno.remove(root, { recursive: true });
      }
    },
  });

  Deno.test({
    name: "server: preview serves routes and assets without dev behavior",
    permissions: { read: true, write: true },
    fn: async () => {
      const root = Deno.makeTempDirSync();
      const outputDir = join(root, "dist");
      Deno.mkdirSync(join(outputDir, "docs"), { recursive: true });
      Deno.writeTextFileSync(join(outputDir, "index.html"), "<html><body>Preview</body></html>");
      Deno.writeTextFileSync(
        join(outputDir, "docs", "index.html"),
        "<html><body>Docs</body></html>",
      );
      Deno.writeTextFileSync(join(outputDir, "app.js"), "console.log('preview');");
      Deno.writeTextFileSync(
        join(outputDir, "404.html"),
        "<html><body>Custom missing page</body></html>",
      );
      Deno.writeTextFileSync(join(root, "secret.txt"), "outside output");

      try {
        const handler = createPreviewHandler(outputDir);
        const home = await handler(new Request("http://localhost/"));
        const homeHtml = await home.text();
        assertEquals(home.status, 200);
        assertStringIncludes(homeHtml, "Preview");
        assertEquals(homeHtml.includes("EventSource"), false);

        const docs = await handler(new Request("http://localhost/docs/"));
        assertEquals(docs.status, 200);
        assertStringIncludes(await docs.text(), "Docs");

        const script = await handler(new Request("http://localhost/app.js"));
        assertEquals(script.headers.get("Content-Type"), "text/javascript; charset=utf-8");

        const missing = await handler(new Request("http://localhost/missing"));
        assertEquals(missing.status, 404);
        assertStringIncludes(await missing.text(), "Custom missing page");

        const reload = await handler(new Request(`http://localhost${RELOAD_PATH}`));
        assertEquals(reload.status, 404);
        assertEquals(reload.headers.get("Content-Type"), "text/html; charset=utf-8");

        const traversal = await handler(new Request("http://localhost/%2e%2e%2fsecret.txt"));
        assertEquals(traversal.status, 404);
        assertEquals((await traversal.text()).includes("outside output"), false);

        const malformed = await handler(new Request("http://localhost/%E0%A4%A"));
        assertEquals(malformed.status, 400);
      } finally {
        Deno.removeSync(root, { recursive: true });
      }
    },
  });

  Deno.test("server: preview explains missing output", async () => {
    const root = Deno.makeTempDirSync();
    try {
      await assertRejects(
        () => startPreviewServer(join(root, "dist")),
        Error,
        "Preview output not found at",
      );
    } finally {
      Deno.removeSync(root, { recursive: true });
    }
  });
}
