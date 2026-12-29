import { assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { scaffoldTheme } from "./src/scaffold_theme.ts";
import {
  OnboardingError,
  parsePluginChoices,
  parseThemeChoice,
  runOnboarding,
} from "./src/onboarding.ts";

// helpers

async function scaffold(opts: Parameters<typeof runOnboarding>[1] = {}): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_test_" });
  await runOnboarding(dir, {
    title: "Test Site",
    description: "A test",
    author: "Tester",
    plugins: [],
    theme: "minimal",
    ...opts,
  });
  return dir;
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

// tests

Deno.test("onboarding: scaffolds all expected files", async () => {
  const dir = await scaffold();

  const expected = [["content", ".steno", "config.yml"], ["content", "index.md"], ["deno.json"]];

  for (const segments of expected) {
    assertEquals(
      fileExists(dir, ...segments),
      true,
      `Expected file to exist: ${segments.join("/")}`,
    );
  }

  // local theme dir should NOT be created anymore
  assertEquals(fileExists(dir, "themes"), false, "themes/ directory should not be scaffolded");

  // mod.ts should NOT be created anymore
  assertEquals(fileExists(dir, "mod.ts"), false, "mod.ts should not be scaffolded");

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml contains correct title/author", async () => {
  const dir = await scaffold({ title: "My Blog", author: "Alice" });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /title: "My Blog"/);
  assertMatch(config, /author: "Alice"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml uses JSR theme package for minimal", async () => {
  const dir = await scaffold({ theme: "minimal" });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /theme: "jsr:@steno\/theme-minimal@\^0\.15\.0"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml uses JSR theme package for docs-minimal", async () => {
  const dir = await scaffold({ theme: "docs-minimal" });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /theme: "jsr:@steno\/theme-docs-minimal@\^0\.15\.0"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml uses a local theme path when set", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_local_" });
  scaffoldTheme("my-theme", { targetDir: join(dir, "my-theme") });
  await runOnboarding(dir, {
    title: "Local site",
    description: "Test",
    author: "Tester",
    plugins: [],
    theme: undefined,
    localTheme: "my-theme",
  });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /theme: "\.\/my-theme"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: missing local theme fails before writing project files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_missing_theme_" });
  try {
    await assertRejects(
      () =>
        runOnboarding(dir, {
          title: "Test",
          description: "Test",
          author: "Test",
          plugins: [],
          localTheme: "./missing",
        }),
      OnboardingError,
      "Create it first",
    );
    assertEquals([...Deno.readDirSync(dir)].length, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("onboarding: preserves deno.jsonc and gives runnable commands", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_jsonc_" });
  const original = '{ // existing settings\n"tasks": { "test": "deno test" }\n}\n';
  const messages: string[] = [];
  const log = console.log;
  try {
    Deno.writeTextFileSync(join(dir, "deno.jsonc"), original);
    console.log = (...args: unknown[]) => messages.push(args.join(" "));
    await runOnboarding(dir, {
      title: "Test",
      description: "Test",
      author: "Test",
      plugins: [],
      theme: "minimal",
    });
    assertEquals(readFile(dir, "deno.jsonc"), original);
    assertEquals(fileExists(dir, "deno.json"), false);
    assertMatch(messages.join("\n"), /"jsr:@steno\/steno@\^0\.15\.0" build --config/);
    assertEquals(messages.join("\n").includes("deno task build"), false);
  } finally {
    console.log = log;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("onboarding: custom content path is passed to both generated tasks", async () => {
  const dir = await scaffold({ contentDir: "it's pages" });
  try {
    const config = JSON.parse(readFile(dir, "deno.json"));
    assertMatch(config.tasks.build, /build --config "it's pages\/\.steno\/config.yml"/);
    assertMatch(config.tasks.dev, /dev --config "it's pages\/\.steno\/config.yml"/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("onboarding: pins a custom theme version for an official theme", async () => {
  const dir = await scaffold({
    theme: "minimal",
    themeVersion: "^1.2.3",
  });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /theme: "jsr:@steno\/theme-minimal@\^1\.2\.3"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: pins a custom @steno/steno version in deno.json", async () => {
  const dir = await scaffold({ stenoVersion: "^1.0.0" });

  const denoJson = JSON.parse(readFile(dir, "deno.json"));
  assertEquals(denoJson.imports["@steno/steno"], "jsr:@steno/steno@^1.0.0");

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: writes top-level project, theme, and short URL configuration", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_test_" });
  await runOnboarding(dir, {
    title: "Test Site",
    description: "A test",
    author: "Tester",
    plugins: [],
    theme: "minimal",
    contentDir: "src",
    outputDir: "public",
    shortUrls: false,
    devPort: 6100,
  });

  const config = readFile(dir, "src", ".steno", "config.yml");
  assertMatch(config, /contentDir: "src"/);
  assertMatch(config, /output: "public"/);
  assertMatch(config, /shortUrls: false/);
  assertMatch(config, /devPort: 6100/);
  assertMatch(config, /theme: "jsr:@steno\/theme-minimal@\^0\.15\.0"/);
  assertMatch(config, /themeConfig:\n\s{2}author: "Tester"/);
  assertEquals(config.includes("custom:"), false);
  assertEquals(fileExists(dir, "src", "index.md"), true);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml uses a community theme package when set", async () => {
  const dir = await scaffold({
    theme: undefined,
    communityTheme: "jsr:@user/theme-custom",
  });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /theme: "jsr:@user\/theme-custom"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test(
  "onboarding: official theme takes priority over community theme when both set",
  async () => {
    const dir = await scaffold({
      theme: "minimal",
      communityTheme: "jsr:@user/theme-custom",
    });

    const config = readFile(dir, "content", ".steno", "config.yml");
    assertMatch(config, /theme: "jsr:@steno\/theme-minimal@\^0\.15\.0"/);

    await Deno.remove(dir, { recursive: true });
  },
);

Deno.test("onboarding: config.yml uses JSR theme package for marketing-minimal", async () => {
  const dir = await scaffold({ theme: "marketing-minimal" });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /theme: "jsr:@steno\/theme-marketing-minimal@\^0\.15\.0"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: index.md contains site title", async () => {
  const dir = await scaffold({ title: "Hello World" });

  const index = readFile(dir, "content", "index.md");
  assertMatch(index, /# Welcome to Hello World/);
  assertMatch(index, /layout: layout/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: deno.json scaffold has build/dev tasks", async () => {
  const dir = await scaffold();

  const denoJson = JSON.parse(readFile(dir, "deno.json"));
  assertEquals(typeof denoJson.tasks.build, "string");
  assertEquals(typeof denoJson.tasks.dev, "string");
  assertEquals(denoJson.imports["@steno/steno"], "jsr:@steno/steno@^0.15.0");
  assertMatch(denoJson.tasks.build, /--allow-read=\./);
  assertMatch(denoJson.tasks.build, /--allow-write=\./);
  assertMatch(denoJson.tasks.build, /--allow-net=jsr\.io/);
  assertEquals(denoJson.tasks.build.includes("--allow-env"), true);
  assertMatch(denoJson.tasks.build, /@steno\/steno build/);
  assertMatch(denoJson.tasks.dev, /--allow-net=127\.0\.0\.1,0\.0\.0\.0,jsr\.io/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml includes selected plugins", async () => {
  const dir = await scaffold({ plugins: ["tailwind", "shiki"] });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /plugins:/);
  assertMatch(config, /package: "jsr:@steno\/plugin-tailwind/);
  assertMatch(config, /package: "jsr:@steno\/plugin-shiki/);
  assertEquals(config.match(/mode: trusted/g)?.length, 2);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml has no plugins section when none selected", async () => {
  const dir = await scaffold({ plugins: [] });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertEquals(config.includes("plugins:"), false);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml includes all official plugins", async () => {
  const dir = await scaffold({
    plugins: ["tailwind", "shiki", "seo", "docs", "search", "og", "image"],
    siteUrl: "https://steno.example",
  });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /package: "jsr:@steno\/plugin-tailwind/);
  assertMatch(config, /package: "jsr:@steno\/plugin-shiki/);
  assertMatch(config, /package: "jsr:@steno\/plugin-seo/);
  assertMatch(config, /package: "jsr:@steno\/plugin-docs/);
  assertMatch(config, /package: "jsr:@steno\/plugin-search/);
  assertMatch(config, /package: "jsr:@steno\/plugin-og/);
  assertMatch(config, /package: "jsr:@steno\/plugin-image/);
  assertEquals(config.match(/mode: trusted/g)?.length, 7);
  assertMatch(config, /siteUrl: "https:\/\/steno.example"/);
  assertMatch(config, /sourceDir: "docs-source"/);
  assertMatch(config, /layout: "layout"/);
  assertEquals(fileExists(dir, "docs-source"), true);
  const { tasks } = JSON.parse(readFile(dir, "deno.json"));
  for (const task of [tasks.build, tasks.dev]) {
    assertMatch(task, /TMPDIR=/);
    assertMatch(task, /--allow-run=npm,npx/);
    assertMatch(task, /--allow-ffi/);
  }

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: config.yml includes community plugins in isolated mode", async () => {
  const dir = await scaffold({
    plugins: [],
    communityPlugins: ["jsr:@user/plugin-foo@1.2.3", "npm:some-plugin@2.0.0"],
  });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /plugins:/);
  assertMatch(config, /package: "jsr:@user\/plugin-foo@1\.2\.3"/);
  assertMatch(config, /package: "npm:some-plugin@2\.0\.0"/);
  assertEquals(config.match(/mode: isolated/g)?.length, 2);
  assertEquals(config.includes("mode: trusted"), false);
  assertEquals(config.includes("permissions:"), false);
  const { tasks } = JSON.parse(readFile(dir, "deno.json"));
  for (const task of [tasks.build, tasks.dev]) {
    assertMatch(
      task,
      /^deno cache --no-config --lock=deno\.plugins\.lock .*plugin-foo@1\.2\.3.*some-plugin@2\.0\.0.* && /,
    );
    assertMatch(task, /--allow-run=/);
  }

  await Deno.remove(dir, { recursive: true });
});

Deno.test(
  "onboarding: rejects unsupported and unversioned community plugins before writing",
  async () => {
    const dir = await Deno.makeTempDir();
    try {
      for (const pkg of [
        "jsr:@steno/plugin-search",
        "jsr:@steno/plugin-search@latest",
        "npm:@example/plugin",
        "https://example.com/plugin.ts",
      ]) {
        await assertRejects(
          () =>
            runOnboarding(dir, {
              title: "Site",
              description: "",
              author: "",
              communityPlugins: [pkg],
              theme: "minimal",
            }),
          OnboardingError,
          "version",
        );
        assertEquals([...Deno.readDirSync(dir)], []);
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
);

Deno.test("onboarding: throws OnboardingError when files exist (no force)", async () => {
  const dir = await scaffold();

  await assertRejects(
    () =>
      runOnboarding(dir, {
        title: "Again",
        description: "Again",
        author: "Again",
        plugins: [],
        theme: "minimal",
      }),
    OnboardingError,
    "already exist",
  );

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: --force allows overwrite of existing files", async () => {
  const dir = await scaffold();

  await runOnboarding(dir, {
    title: "Overwritten",
    description: "Overwrite test",
    author: "Bob",
    plugins: [],
    theme: "minimal",
    force: true,
  });

  const config = readFile(dir, "content", ".steno", "config.yml");
  assertMatch(config, /title: "Overwritten"/);

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: does not overwrite existing deno.json", async () => {
  const dir = await Deno.makeTempDir({ prefix: "steno_init_preexist_" });

  Deno.writeTextFileSync(join(dir, "deno.json"), '{"custom":true}\n');

  await runOnboarding(dir, {
    title: "T",
    description: "D",
    author: "A",
    plugins: [],
    theme: "minimal",
  });

  assertEquals(readFile(dir, "deno.json"), '{"custom":true}\n');

  await Deno.remove(dir, { recursive: true });
});

Deno.test("onboarding: parses theme choices", () => {
  assertEquals(parseThemeChoice(undefined), undefined);
  assertEquals(parseThemeChoice("minimal"), "minimal");
  assertEquals(parseThemeChoice(" DOCS-MINIMAL "), "docs-minimal");
  assertEquals(parseThemeChoice("marketing-minimal"), "marketing-minimal");
});

Deno.test("onboarding: rejects unknown themes", () => {
  assertThrows(
    () => parseThemeChoice("unknown"),
    OnboardingError,
    "Available themes: minimal, docs-minimal, marketing-minimal",
  );
});

Deno.test("onboarding: parses plugin choices", () => {
  assertEquals(parsePluginChoices(undefined), []);
  assertEquals(parsePluginChoices("tailwind"), ["tailwind"]);
  assertEquals(parsePluginChoices("tailwind, shiki"), ["tailwind", "shiki"]);
  assertEquals(parsePluginChoices("seo,docs,search,og"), ["seo", "docs", "search", "og"]);
});

Deno.test("onboarding: rejects unknown plugin choices", () => {
  assertThrows(
    () => parsePluginChoices("not-a-plugin"),
    OnboardingError,
    "Available plugins: tailwind, shiki, seo, docs, search, og, image",
  );
});

Deno.test("init CLI: both entrypoints honor help without scaffolding", async () => {
  for (const entry of ["./mod.ts", "./src/create.ts"]) {
    const dir = await Deno.makeTempDir({ prefix: "steno_init_help_" });
    try {
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", fromFileUrl(new URL(entry, import.meta.url)), "--help"],
        cwd: dir,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
      const help = new TextDecoder().decode(result.stdout);
      const choices = help.match(/Comma-separated official plugins:\s+([^\n]+)/)?.[1];
      assertEquals(parsePluginChoices(choices), [
        "tailwind",
        "shiki",
        "seo",
        "docs",
        "search",
        "og",
        "image",
      ]);
      assertEquals([...Deno.readDirSync(dir)].length, 0);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("init CLI: invalid ports fail before scaffolding", async () => {
  for (const port of ["0", "65536", "5735junk", "1.5"]) {
    const dir = await Deno.makeTempDir({ prefix: "steno_init_port_" });
    try {
      const result = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          fromFileUrl(new URL("./src/create.ts", import.meta.url)),
          "--dev-port",
          port,
        ],
        cwd: dir,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.success, false);
      assertMatch(new TextDecoder().decode(result.stderr), /Invalid --dev-port/);
      assertEquals([...Deno.readDirSync(dir)].length, 0);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
