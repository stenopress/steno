import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DiagnosticBag } from "./diagnostics.ts";
import { loadDataFiles } from "./data.ts";

function makeDataDir(files: Record<string, string>): string {
  const tempDir = Deno.makeTempDirSync();
  const dataDir = join(tempDir, "_data");
  Deno.mkdirSync(dataDir, { recursive: true });

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(dataDir, relPath);
    Deno.mkdirSync(join(fullPath, ".."), { recursive: true });
    Deno.writeTextFileSync(fullPath, content);
  }

  return tempDir;
}

export function registerDataTests(): void {
  Deno.test("data: returns empty object when _data dir does not exist", async () => {
    const tempDir = Deno.makeTempDirSync();
    const result = await loadDataFiles(tempDir);
    assertEquals(result, {});
  });

  Deno.test("data: reports conflicting file and directory names", async () => {
    const dir = makeDataDir({
      "blog.json": `{"title":"Blog"}`,
      "blog/authors.json": `["Ada"]`,
      "other.json": `true`,
    });
    const diagnostics = new DiagnosticBag();
    const result = await loadDataFiles(dir, diagnostics);
    assertEquals(result, { blog: { authors: ["Ada"] }, other: true });
    assertEquals(diagnostics.errors.length, 1);
    assertEquals(diagnostics.errors[0].file, join(dir, "_data", "blog.json"));
    assertEquals(diagnostics.errors[0].message.includes(join(dir, "_data", "blog")), true);
  });

  Deno.test("data: reports when the data path is not a directory", async () => {
    const dir = Deno.makeTempDirSync();
    Deno.writeTextFileSync(join(dir, "_data"), "not a directory");
    const diagnostics = new DiagnosticBag();
    assertEquals(await loadDataFiles(dir, diagnostics), {});
    assertEquals(diagnostics.errors.length, 1);
    assertEquals(diagnostics.errors[0].file, join(dir, "_data"));
  });

  Deno.test({
    name: "data: reports an unreadable data directory",
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const dir = makeDataDir({ "private/item.json": "true" });
      const privateDir = join(dir, "_data", "private");
      Deno.chmodSync(privateDir, 0);
      try {
        const diagnostics = new DiagnosticBag();
        await loadDataFiles(dir, diagnostics);
        assertEquals(diagnostics.errors.length, 1);
        assertEquals(diagnostics.errors[0].file, privateDir);
      } finally {
        Deno.chmodSync(privateDir, 0o700);
        Deno.removeSync(dir, { recursive: true });
      }
    },
  });

  Deno.test("data: loads a JSON file", async () => {
    const dir = makeDataDir({ "team.json": `[{"name":"Alice"}]` });
    const result = await loadDataFiles(dir);
    assertEquals(result.team, [{ name: "Alice" }]);
  });

  Deno.test("data: loads a YAML file", async () => {
    const dir = makeDataDir({ "nav.yaml": `- title: Home\n  url: /\n` });
    const result = await loadDataFiles(dir);
    assertEquals(result.nav, [{ title: "Home", url: "/" }]);
  });

  Deno.test("data: loads a TOML file", async () => {
    const dir = makeDataDir({ "site.toml": `title = "My Site"\n` });
    const result = await loadDataFiles(dir);
    assertEquals(result.site, { title: "My Site" });
  });

  Deno.test("data: nested directory becomes nested key", async () => {
    const dir = makeDataDir({
      "blog/authors.json": `[{"name":"Bob"}]`,
    });
    const result = await loadDataFiles(dir);
    assertEquals((result.blog as Record<string, unknown>).authors, [
      {
        name: "Bob",
      },
    ]);
  });

  Deno.test("data: multiple files are merged", async () => {
    const dir = makeDataDir({
      "team.json": `[{"name":"Alice"}]`,
      "nav.yaml": `- title: Home\n  url: /\n`,
    });
    const result = await loadDataFiles(dir);
    assertEquals(Array.isArray(result.team), true);
    assertEquals(Array.isArray(result.nav), true);
  });

  Deno.test("data: skips unsupported file types", async () => {
    const dir = makeDataDir({
      "notes.txt": `hello`,
      "team.json": `[{"name":"Alice"}]`,
    });
    const result = await loadDataFiles(dir);
    assertEquals(Object.keys(result), ["team"]);
  });

  Deno.test("data: yml extension is supported", async () => {
    const dir = makeDataDir({ "config.yml": `debug: true\n` });
    const result = await loadDataFiles(dir);
    assertEquals(result.config, { debug: true });
  });

  Deno.test("data: skips parsed null values", async () => {
    const dir = makeDataDir({ "empty.json": "null", "empty.yaml": "null", "empty.yml": "" });
    try {
      const diagnostics = new DiagnosticBag();
      assertEquals(await loadDataFiles(dir, diagnostics), {});
      assertEquals(diagnostics.errors, []);
    } finally {
      Deno.removeSync(dir, { recursive: true });
    }
  });

  Deno.test("data: invalid JSON is skipped with warning", async () => {
    const dir = makeDataDir({ "broken.json": `{not valid json` });
    // should not throw
    const result = await loadDataFiles(dir);
    assertEquals(result.broken, undefined);
  });
}
