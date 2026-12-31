import { assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { runDoctor } from "./doctor.ts";

for (const [name, extra, expected] of [
  ["module theme", 'theme: "./theme/mod.ts"', false],
  ["missing file URL theme", "", true],
  ["blocked remote plugin", 'plugins:\n  - "https://example.com/plugin.ts"', true],
  [
    "allowed HTTP plugin",
    'pluginSourcePolicy:\n  allowRemoteHttp: true\nplugins:\n  - "http://localhost/plugin.ts"',
    false,
  ],
  ["default output", "", false],
  [
    "directory theme and registry plugin",
    'theme: "./theme"\nplugins:\n  - "jsr:@example/plugin@1"',
    false,
  ],
] as const) {
  Deno.test(`doctor parity: ${name}`, async () => {
    const dir = await Deno.makeTempDir();
    const cwd = Deno.cwd();
    const original = { log: console.log, warn: console.warn, error: console.error };
    const messages: string[] = [];
    console.log = console.warn = console.error = (...args) => messages.push(args.join(" "));
    try {
      Deno.chdir(dir);
      await Deno.writeTextFile("index.md", "# Home");
      await Deno.mkdir("theme");
      await Deno.writeTextFile("theme/mod.ts", "export default {};");
      if (name === "default output") {
        await Deno.mkdir("dist");
        await Deno.writeTextFile("dist/raw.md", "---\nnot: [valid\n---\n");
      }
      await Deno.writeTextFile(
        "config.yml",
        `title: Test\ndescription: Test\nauthor: Test\ncontentDir: .\n${
          name === "missing file URL theme"
            ? `theme: ${JSON.stringify(toFileUrl(join(dir, "missing.ts")).href)}`
            : extra
        }\n`,
      );
      const errors = await runDoctor("config.yml");
      assertEquals(errors, expected, messages.join("\n"));
      if (name === "blocked remote plugin") {
        assertStringIncludes(messages.join("\n"), "allowRemoteHttp");
      }
    } finally {
      Deno.chdir(cwd);
      Object.assign(console, original);
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("doctor CLI reports failures without build or help noise", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(dir, "config.yml"),
      'title: Test\ndescription: Test\nauthor: Test\ncontentDir: .\ntheme: "./missing"\n',
    );
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        fromFileUrl(new URL("../../mod.ts", import.meta.url)),
        "doctor",
        "-c",
        "config.yml",
      ],
      cwd: dir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const output =
      new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 1);
    assertStringIncludes(output, "Doctor found errors");
    assertEquals(output.includes("Build failed"), false, output);
    assertEquals(output.includes("Usage:"), false, output);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
