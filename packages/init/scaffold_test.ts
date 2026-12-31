import { assertEquals, assertExists, assertStringIncludes, assertThrows } from "@std/assert";
import { fromFileUrl, join, resolve } from "@std/path";
import { OnboardingError } from "./src/onboarding.ts";
import { scaffoldTheme } from "./src/scaffold_theme.ts";
import { scaffoldPlugin } from "./src/scaffold_plugin.ts";

async function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "steno scaffold " });
  try {
    await run(await Deno.realPath(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function readFile(dir: string, ...segments: string[]): string {
  return Deno.readTextFileSync(join(dir, ...segments));
}

function fileExists(dir: string, ...segments: string[]): boolean {
  try {
    Deno.statSync(join(dir, ...segments));
    return true;
  } catch {
    return false;
  }
}

Deno.test("scaffoldTheme: writes a working mod.ts/layout/style/README", () =>
  withTempDir((dir) => {
    scaffoldTheme("My Cool Theme", { targetDir: dir });

    assertEquals(fileExists(dir, "mod.ts"), true);
    assertEquals(fileExists(dir, "deno.json"), true);
    assertEquals(fileExists(dir, "layouts", "layout.tau"), true);
    assertEquals(fileExists(dir, "assets", "style.css"), true);
    assertEquals(fileExists(dir, "README.md"), true);

    const mod = readFile(dir, "mod.ts");
    assertStringIncludes(mod, `name: "my-cool-theme"`);
    assertStringIncludes(mod, "layouts: { layout }");
  }),
);

Deno.test("scaffoldTheme: slugifies the name into a stable identifier", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_theme_test_" });
  scaffoldTheme("  Weird!! Name__here  ", { targetDir: dir });
  const mod = readFile(dir, "mod.ts");
  assertStringIncludes(mod, `name: "weird-name-here"`);
});

Deno.test("scaffoldTheme: refuses to overwrite existing files without --force", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_theme_test_" });
  scaffoldTheme("dup", { targetDir: dir });
  assertThrows(() => scaffoldTheme("dup", { targetDir: dir }), OnboardingError);
});

Deno.test("scaffoldTheme: force overwrites existing files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_theme_test_" });
  scaffoldTheme("dup", { targetDir: dir });
  scaffoldTheme("dup", { targetDir: dir, force: true }); // should not throw
  assertEquals(fileExists(dir, "mod.ts"), true);
});

Deno.test("scaffoldPlugin: writes a working mod.ts/test/README", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_plugin_test_" });
  scaffoldPlugin("My Cool Plugin", { targetDir: dir });

  assertEquals(fileExists(dir, "mod.ts"), true);
  assertEquals(fileExists(dir, "mod_test.ts"), true);
  assertEquals(fileExists(dir, "deno.json"), true);
  assertEquals(fileExists(dir, "README.md"), true);

  const mod = readFile(dir, "mod.ts");
  assertStringIncludes(mod, `name: "my-cool-plugin"`);
  assertStringIncludes(mod, "export default function myCoolPlugin(");
  assertStringIncludes(mod, "export interface MyCoolPluginOptions");

  const readme = readFile(dir, "README.md");
  assertStringIncludes(readme, "pluginSourcePolicy");
  assertStringIncludes(readme, "allowLocal: true");
  assertStringIncludes(readme, `file:///absolute/path/to/my-cool-plugin/mod.ts`);
});

Deno.test("scaffoldPlugin: generated tests pass for ordinary, numeric and reserved names", () =>
  withTempDir(async (dir) => {
    const names = ["smoke", "3d-viewer", "class"];
    for (const name of names) scaffoldPlugin(name, { targetDir: join(dir, name) });

    const denoJsonPath = join(dir, "smoke", "deno.json");
    const denoJson = JSON.parse(await Deno.readTextFile(denoJsonPath));
    denoJson.imports["@steno/steno"] = new URL("../../mod.ts", import.meta.url).href;
    denoJson.minimumDependencyAge = {
      age: "P1D",
      exclude: ["jsr:@steno/core", "jsr:@steno/tau", "jsr:@steno/steno"],
    };
    await Deno.writeTextFile(denoJsonPath, JSON.stringify(denoJson, null, 2));

    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        "test",
        "-A",
        "--config",
        denoJsonPath,
        ...names.map((name) => join(name, "mod_test.ts")),
      ],
      cwd: dir,
      stderr: "piped",
    }).output();
    assertEquals(code, 0, new TextDecoder().decode(stderr));
  }),
);

Deno.test("scaffoldPlugin: refuses to overwrite existing files without --force", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_plugin_test_" });
  scaffoldPlugin("dup", { targetDir: dir });
  assertThrows(() => scaffoldPlugin("dup", { targetDir: dir }), OnboardingError);
});

for (const kind of ["plugin", "theme"]) {
  Deno.test(`scaffold ${kind} command reports the selected path`, () =>
    withTempDir(async (dir) => {
      const cwd = join(dir, "site");
      await Deno.mkdir(cwd);

      const destinations: [string | undefined, string][] = [
        [undefined, "./foo"],
        ["./nested/bar", "./nested/bar"],
        [join(cwd, "absolute"), "./absolute"],
        ["../shared", "../shared"],
        ["nested/my #1", '"./nested/my #1"'],
      ];
      if (Deno.build.os !== "windows") {
        destinations.push(["nested/a\\b", '"./nested/a\\\\b"']);
      }

      const script = fromFileUrl(new URL(`./src/create_${kind}.ts`, import.meta.url));
      for (const [target, themeValue] of destinations) {
        const args = target === undefined ? [] : ["--dir", target];
        const result = await new Deno.Command(Deno.execPath(), {
          args: ["run", "-A", script, "foo", ...args],
          cwd,
          env: { NO_COLOR: "1" },
          stdout: "piped",
          stderr: "piped",
        }).output();
        const decoder = new TextDecoder();
        assertEquals(result.code, 0, decoder.decode(result.stderr));
        const output = decoder.decode(result.stdout);
        const root = resolve(cwd, target ?? "foo");
        if (kind === "theme") {
          const hint = `theme: ${themeValue}`;
          assertStringIncludes(output, `Point a site at it: ${hint}\n`);
          assertStringIncludes(readFile(root, "README.md"), `\n${hint}\n`);
        } else {
          const specifier = output.match(/- package: (file:\/\/[^\s]+)\r?$/m)?.[1];
          assertExists(specifier);
          const url = new URL(specifier);
          assertEquals(url.hash, "");
          assertEquals(fromFileUrl(url), join(root, "mod.ts"));
          assertStringIncludes(await Deno.readTextFile(url), 'name: "foo"');
        }
      }
    }),
  );
}
