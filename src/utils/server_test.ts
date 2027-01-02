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
  resolveWatchComparisonPath,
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

    assertStringIncludes(out, 'new EventSource("/__steno/reload")');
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
    fn: async (t) => {
      const tempDir = Deno.makeTempDirSync();
      Deno.writeTextFileSync(
        join(tempDir, "index.html"),
        "<html><body><h1>Home</h1></body></html>",
      );
      Deno.writeTextFileSync(join(tempDir, "style.css"), "body { color: red; }");
      Deno.mkdirSync(join(tempDir, "reload"));
      Deno.writeTextFileSync(join(tempDir, "reload", "index.html"), "<body>Reload page</body>");
      Deno.writeTextFileSync(join(tempDir, "404.html"), "<body>Custom missing page</body>");

      try {
        const { handler, broadcastReload } = createDevServerHandler(tempDir);

        const htmlResponse = await handler(new Request("http://localhost:5735/"));
        assertEquals(htmlResponse.status, 200);
        assertEquals(htmlResponse.headers.get("Content-Type"), "text/html; charset=utf-8");
        const endpoint = (await htmlResponse.text()).match(/new EventSource\("([^"]+)"\)/)?.[1];
        assert(endpoint);

        const cssResponse = await handler(new Request("http://localhost:5735/style.css"));
        assertEquals(cssResponse.status, 200);
        assertEquals(cssResponse.headers.get("Content-Type"), "text/css; charset=utf-8");
        assertEquals(await cssResponse.text(), "body { color: red; }");

        const stream = await handler(new Request(`http://localhost:5735${endpoint}`));
        assertEquals(stream.status, 200);
        assertEquals(stream.headers.get("Content-Type"), "text/event-stream");
        const reader = stream.body!.getReader();
        try {
          await reader.read();
          broadcastReload();
          assertEquals(new TextDecoder().decode((await reader.read()).value), "data: reload\n\n");
        } finally {
          await reader.cancel();
        }

        await t.step("custom 404 uses the same reload stream", async () => {
          for (const name of ["missing", "x".repeat(300)]) {
            const missing = await handler(new Request(`http://localhost:5735/${name}`));
            assertEquals(missing.status, 404);
            assertEquals(missing.headers.get("Content-Type"), "text/html; charset=utf-8");
            const html = await missing.text();
            assertStringIncludes(html, "Custom missing page");
            assertStringIncludes(html, `new EventSource("${endpoint}")`);
          }
        });

        await t.step("/reload serves the site's directory index", async () => {
          const response = await handler(new Request("http://localhost:5735/reload?from=dev"));
          try {
            assertEquals(response.status, 302);
          } finally {
            await response.body?.cancel();
          }
          const target = response.headers.get("Location");
          assertEquals(target, "http://localhost:5735/reload/?from=dev");
          const page = await handler(new Request("http://localhost:5735/reload/?from=dev"));
          assertEquals(page.status, 200);
          assertStringIncludes(await page.text(), "Reload page");
        });
      } finally {
        Deno.removeSync(tempDir, { recursive: true });
      }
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
      const reloadResponse = await handler(new Request("http://localhost:5735/__steno/reload"), {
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

  Deno.test(
    "server: reload clients remain independent across cancellation and disconnect",
    async () => {
      const server = createDevServerHandler(".");
      const other = createDevServerHandler(".");
      let disconnect!: () => void;
      const completed = new Promise<void>((resolve) => (disconnect = resolve));
      const request = () => new Request("http://localhost/__steno/reload");
      const info = {
        completed,
        remoteAddr: { transport: "tcp" as const, hostname: "127.0.0.1", port: 0 },
      };
      const [first, second, third, isolated] = await Promise.all([
        server.handler(request(), info),
        server.handler(request()),
        server.handler(request()),
        other.handler(request()),
      ]).then((responses) => responses.map((response) => response.body!.getReader()));
      const decoder = new TextDecoder();
      try {
        for (const reader of [first, second, third, isolated]) {
          assertEquals(decoder.decode((await reader.read()).value), "retry: 1000\n\n");
        }
        let isolatedReceived = false;
        const isolatedMessage = isolated.read().then((result) => {
          isolatedReceived = true;
          return result;
        });
        server.broadcastReload();
        for (const reader of [first, second, third]) {
          assertEquals(decoder.decode((await reader.read()).value), "data: reload\n\n");
        }
        await second.cancel();
        disconnect();
        assert((await first.read()).done);
        server.broadcastReload();
        assertEquals(decoder.decode((await third.read()).value), "data: reload\n\n");
        assertEquals(isolatedReceived, false);
        other.broadcastReload();
        assertEquals(decoder.decode((await isolatedMessage).value), "data: reload\n\n");
      } finally {
        await Promise.all([first.cancel(), second.cancel(), third.cancel(), isolated.cancel()]);
      }
    },
  );

  Deno.test({
    name: "server: dev advertises its bound listener once",
    permissions: { read: true, write: true, run: true, net: true },
    fn: async (t) => {
      const output = await Deno.makeTempDir();
      try {
        await Deno.writeTextFile(join(output, "index.html"), "Dev listener");
        await using dev = new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            'import { startDevServer } from "./src/utils/server.ts"; await startDevServer(Deno.args[0], () => {}, Deno.args[0]);',
            output,
          ],
          env: { NO_COLOR: "1" },
          stdout: "piped",
          stderr: "piped",
          signal: AbortSignal.timeout(10_000),
        }).spawn();
        const stderr = new Response(dev.stderr).text();

        let banner = "";
        for await (const chunk of dev.stdout.pipeThrough(new TextDecoderStream())) {
          banner += chunk;
          if (/Local:.*\n/.test(banner)) break;
        }

        await t.step("banner URL serves the dev site on IPv4", async () => {
          const url = banner.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
          assert(url, banner);
          const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
          assertEquals(await response.text(), "Dev listener");
        });
        await t.step("Deno's default listener message is suppressed", async () => {
          dev.kill();
          assertEquals((banner + (await stderr)).includes("Listening on"), false);
        });
      } finally {
        await Deno.remove(output, { recursive: true });
      }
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

  Deno.test({
    name: "server: preview serves routes and assets without dev behavior",
    permissions: { read: true, write: true },
    fn: async (t) => {
      const root = Deno.makeTempDirSync();
      const outputDir = join(root, "dist");
      Deno.mkdirSync(join(outputDir, "docs"), { recursive: true });
      Deno.writeTextFileSync(join(outputDir, "index.html"), "<html><body>Preview</body></html>");
      Deno.writeTextFileSync(
        join(outputDir, "docs", "index.html"),
        "<html><body>Docs</body></html>",
      );
      Deno.writeTextFileSync(join(outputDir, "app.js"), "console.log('preview');");
      Deno.mkdirSync(join(outputDir, "empty"));
      Deno.writeTextFileSync(join(outputDir, "..notes.html"), "<p>Notes</p>");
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

        await t.step("directory index redirects with its query", async () => {
          const response = await handler(new Request("http://localhost/docs?ref=a%2Fb&ref=c"));
          assertEquals(response.status, 302);
          assertEquals(response.headers.get("Location"), "http://localhost/docs/?ref=a%2Fb&ref=c");
          const doubled = await handler(new Request("http://localhost//docs"));
          assertEquals(doubled.headers.get("Location"), "http://localhost//docs/");
          const empty = await handler(new Request("http://localhost/empty"));
          assertEquals(empty.status, 404);
        });

        const script = await handler(new Request("http://localhost/app.js"));
        assertEquals(script.headers.get("Content-Type"), "text/javascript; charset=utf-8");

        const notes = await handler(new Request("http://localhost/..notes.html"));
        assertEquals(notes.status, 200);
        assertEquals(await notes.text(), "<p>Notes</p>");

        for (const name of ["missing", "x".repeat(300)]) {
          const missing = await handler(new Request(`http://localhost/${name}`));
          assertEquals(missing.status, 404);
          assertEquals(await missing.text(), "<html><body>Custom missing page</body></html>");
        }

        const reload = await handler(new Request("http://localhost/__steno/reload"));
        assertEquals(reload.status, 404);
        assertEquals(reload.headers.get("Content-Type"), "text/html; charset=utf-8");

        const traversal = await handler(new Request("http://localhost/%2e%2e%2fsecret.txt"));
        assertEquals(traversal.status, 404);
        assertEquals((await traversal.text()).includes("outside output"), false);

        const malformed = await handler(new Request("http://localhost/%E0%A4%A"));
        assertEquals(malformed.status, 400);

        for (const [path, status] of [
          ["/app.js/extra", 404],
          ["/docs%00", 400],
        ] as const) {
          await t.step(`${path} returns ${status}`, async () => {
            const response = await handler(new Request(`http://localhost${path}`));
            assertEquals(response.status, status);
          });
        }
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
