import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Steno } from "../core/steno.ts";
import { processWatchEvents } from "./server.ts";

Deno.test("watch: batches changed input paths and excludes output/cache paths", async () => {
  async function* events(): AsyncGenerator<Deno.FsEvent> {
    yield { kind: "modify", paths: ["/content/a.md", "/dist/a.html"] };
    yield { kind: "modify", paths: ["/content/a.md", "/content/b.md"] };
    yield { kind: "modify", paths: ["/content/.steno/build-cache.json"] };
  }
  const builds: Array<string[] | undefined> = [];
  await processWatchEvents(events(), {
    outputDir: "/dist",
    ignoredPaths: ["/content/.steno/build-cache.json"],
    buildFn: (paths) => {
      builds.push(paths);
    },
  });
  assertEquals(builds, [["/content/a.md", "/content/b.md"]]);
});

Deno.test("watch: events without paths request a complete parser cache refresh", async () => {
  async function* events(): AsyncGenerator<Deno.FsEvent> {
    yield { kind: "modify", paths: ["/content/a.md"] };
    yield { kind: "modify", paths: [] };
  }
  const builds: Array<string[] | undefined> = [];
  await processWatchEvents(events(), {
    outputDir: "/dist",
    buildFn: (paths) => {
      builds.push(paths);
    },
  });
  assertEquals(builds, [undefined]);
});

Deno.test({
  name: "watch: same-size edits with preserved timestamps invalidate the parsed page",
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "steno-watch-cache-" });
    const contentDir = join(root, "content");
    const output = join(root, "dist");
    const configPath = join(contentDir, ".steno", "config.yml");
    const pagePath = join(contentDir, "index.md");
    try {
      await Deno.mkdir(join(contentDir, ".steno"), { recursive: true });
      await Deno.writeTextFile(
        configPath,
        `title: Watch\ncontentDir: ${JSON.stringify(contentDir)}\noutput: ${JSON.stringify(output)}\n`,
      );
      await Deno.writeTextFile(pagePath, "# First");
      const steno = new Steno(configPath, false);
      const runtime = steno as unknown as {
        runtimeLoadingPromise: Promise<unknown>;
        executeBuild: (dev: boolean, changedPaths?: string[]) => Promise<void>;
      };
      await runtime.runtimeLoadingPromise;
      await runtime.executeBuild(true);
      const before = await Deno.stat(pagePath);
      await Deno.writeTextFile(pagePath, "# Later");
      await Deno.utime(pagePath, before.atime!, before.mtime!);
      await runtime.executeBuild(true, [pagePath]);
      assertStringIncludes(await Deno.readTextFile(join(output, "index.html")), "Later");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("watch: renames into content rebuild new and replaced pages", async () => {
  async function* events(): AsyncGenerator<Deno.FsEvent> {
    yield { kind: "rename", paths: ["/content/new.md"] };
    yield { kind: "rename", paths: ["/content/index.md", "/dist/index.html"] };
  }
  const builds: Array<string[] | undefined> = [];
  await processWatchEvents(events(), {
    outputDir: "/dist",
    buildFn: (paths) => {
      builds.push(paths);
    },
  });
  assertEquals(builds, [["/content/new.md", "/content/index.md"]]);
});

Deno.test("watch: dot output transactions do not trigger another build", async () => {
  async function* events(): AsyncGenerator<Deno.FsEvent> {
    yield { kind: "create", paths: ["/site/..output.steno-stage-abc/index.html"] };
    yield { kind: "remove", paths: ["/site/..output.steno-backup"] };
    yield { kind: "rename", paths: ["/site/..output.steno-backup.retired-abc", "/site/.output"] };
    yield { kind: "modify", paths: ["/site/..notes.md"] };
  }
  const builds: Array<string[] | undefined> = [];
  await processWatchEvents(events(), {
    outputDir: "/site/.output",
    buildFn: (paths) => {
      builds.push(paths);
    },
  });
  assertEquals(builds, [["/site/..notes.md"]]);
});

for (const [edit, output, expected] of [
  ["during startup", undefined, "Updated"],
  ["with a new output", "new-dist", "Updated"],
  ["with an unsafe output", ".", "Original"],
] as const) {
  Deno.test(`dev: serves the last successful build after an edit ${edit}`, async () => {
    const root = await Deno.makeTempDir();
    const config = join(root, "config.yml");
    const page = join(root, "index.md");
    const writeConfig = (output: string) =>
      Deno.writeTextFileSync(
        config,
        `title: Watch\ncontentDir: ${root}\noutput: ${join(root, output)}\n`,
      );
    const { watchFs, serve } = Deno;
    type Handler = (request: Request) => Promise<Response>;
    let handler: Handler;
    const events: Deno.FsEvent[] = [];
    let watching = false;
    const save = () => {
      Deno.writeTextFileSync(page, "# Updated");
      if (watching) events.push({ kind: "modify", paths: [page] });
    };
    try {
      writeConfig("dist");
      Deno.writeTextFileSync(page, "# Original");
      Deno.watchFs = () => {
        watching = true;
        return {
          async *[Symbol.asyncIterator]() {
            if (output) {
              writeConfig(output);
              save();
            }
            yield* events;
          },
          close() {},
          [Symbol.dispose]() {},
        };
      };
      Object.assign(Deno, {
        serve(options: { handler: Handler }) {
          handler = options.handler;
        },
      });
      const site = new Steno(config, false, {
        afterBuild() {
          if (!output && !events.length) save();
        },
      });
      await site.dev();
      const response = await handler!(new Request("http://localhost/"));
      assertStringIncludes(await response.text(), expected);
    } finally {
      Object.assign(Deno, { watchFs, serve });
      await Deno.remove(root, { recursive: true });
    }
  });
}
