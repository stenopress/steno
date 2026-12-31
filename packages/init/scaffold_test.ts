import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { OnboardingError } from "./src/onboarding.ts";
import { scaffoldTheme } from "./src/scaffold_theme.ts";
import { scaffoldPlugin } from "./src/scaffold_plugin.ts";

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

/** Runs a scaffolder's command in `cwd` and returns what it prints. */
async function runScaffolder(script: string, args: string[], cwd: string): Promise<string> {
  const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", fromFileUrl(new URL(`./src/${script}`, import.meta.url)), ...args],
    cwd,
    env: { NO_COLOR: "1" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(success, true, new TextDecoder().decode(stderr));
  return new TextDecoder().decode(stdout);
}

Deno.test("scaffoldTheme: writes a working mod.ts/layout/style/README", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_theme_test_" });
  scaffoldTheme("My Cool Theme", { targetDir: dir });

  assertEquals(fileExists(dir, "mod.ts"), true);
  assertEquals(fileExists(dir, "deno.json"), true);
  assertEquals(fileExists(dir, "layouts", "layout.tau"), true);
  assertEquals(fileExists(dir, "assets", "style.css"), true);
  assertEquals(fileExists(dir, "README.md"), true);

  const mod = readFile(dir, "mod.ts");
  assertStringIncludes(mod, `name: "my-cool-theme"`);
  assertStringIncludes(mod, "layouts: { layout }");
});

Deno.test("scaffoldTheme: points a site at the directory the theme is in", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "steno_init_theme_test_" }));
  const cwd = join(dir, "site");
  await Deno.mkdir(cwd);
  for (const [args, theme] of [
    [["foo"], "./foo"],
    [["foo", "--dir", "./themes/bar"], "./themes/bar"],
    [["foo", "--dir", join(cwd, "absolute")], "./absolute"],
    [["foo", "--dir", "../shared"], "../shared"],
    [["foo", "--dir", "themes/my #1"], '"./themes/my #1"'],
  ] as const) {
    const output = await runScaffolder("create_theme.ts", [...args], cwd);
    assertStringIncludes(output, `Point a site at it: theme: ${theme}\n`);
    const readme = readFile(join(cwd, theme.replaceAll('"', "")), "README.md");
    assertStringIncludes(readme, `\ntheme: ${theme}\n`);
  }
});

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

for (const name of ["smoke", "3d-viewer", "class"]) {
  Deno.test(
    `scaffoldPlugin: the generated plugin "${name}" passes its own generated test`,
    async () => {
      const dir = await Deno.makeTempDir({ prefix: "steno_init_plugin_test_" });
      scaffoldPlugin(name, { targetDir: dir });

      const denoJsonPath = join(dir, "deno.json");
      const denoJson = JSON.parse(await Deno.readTextFile(denoJsonPath));
      denoJson.imports["@steno/steno"] = new URL("../../mod.ts", import.meta.url).href;
      denoJson.minimumDependencyAge = {
        age: "P1D",
        exclude: ["jsr:@steno/core", "jsr:@steno/tau", "jsr:@steno/steno"],
      };
      await Deno.writeTextFile(denoJsonPath, JSON.stringify(denoJson, null, 2));

      const command = new Deno.Command(Deno.execPath(), {
        args: ["test", "-A", "mod_test.ts"],
        cwd: dir,
        stdout: "piped",
        stderr: "piped",
      });
      const { code, stderr } = await command.output();
      if (code !== 0) {
        throw new Error(`generated plugin test failed:\n${new TextDecoder().decode(stderr)}`);
      }
      assertEquals(code, 0);
    },
  );
}

Deno.test("scaffoldPlugin: prints the file URL of the generated module", async () => {
  const cwd = await Deno.realPath(await Deno.makeTempDir({ prefix: "steno_init_plugin_test_" }));
  for (const [args, dir] of [
    [["foo"], "foo"],
    [["foo", "--dir", "plugins/my foo #1"], "plugins/my foo #1"],
    [["foo", "--dir", join(cwd, "absolute")], "absolute"],
  ] as const) {
    const output = await runScaffolder("create_plugin.ts", [...args], cwd);
    const url = output.match(/- package: (file:.*)\n/)?.[1] ?? "";
    assertEquals(url.includes(" "), false);
    assertEquals(fromFileUrl(url), join(cwd, dir, "mod.ts"));
  }
});

Deno.test("scaffoldPlugin: refuses to overwrite existing files without --force", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_plugin_test_" });
  scaffoldPlugin("dup", { targetDir: dir });
  assertThrows(() => scaffoldPlugin("dup", { targetDir: dir }), OnboardingError);
});
