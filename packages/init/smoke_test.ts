import { assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";

const isolatedSearch = "jsr:@steno/plugin-search@1.0.1";
const projects = [
  {
    theme: "minimal",
    flags: ["--plugins", "tailwind,shiki,seo,og", "--site-url", "https://smoke.example"],
  },
  { theme: "docs-minimal", flags: ["--plugins", "docs"] },
  { theme: "marketing-minimal", flags: ["--plugins", "search"] },
  {
    theme: "local",
    flags: [
      "--plugins",
      "image",
      "--community-plugins",
      isolatedSearch,
      "--community-plugin-write",
      isolatedSearch,
    ],
  },
];
const useSourceCandidate = Deno.env.get("STENO_INIT_SMOKE_SOURCE") === "1";

async function copyTheme(source: URL, destination: string): Promise<void> {
  await Deno.mkdir(destination, { recursive: true });
  for await (const entry of Deno.readDir(source)) {
    const sourcePath = new URL(entry.name, source);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory) {
      await copyTheme(new URL(`${entry.name}/`, source), destinationPath);
    } else if (entry.isFile) {
      await Deno.copyFile(sourcePath, destinationPath);
    }
  }
}

Deno.test({
  name: "generated projects: CLI build tasks work with official themes, local themes, and plugins",
  permissions: { env: true, read: true, run: true, write: true },
  fn: async () => {
    for (const { theme, flags } of projects) {
      const projectDir = await Deno.realPath(
        await Deno.makeTempDir({
          prefix: `steno_init_${theme}_`,
        }),
      );

      try {
        const custom = theme === "docs-minimal";
        const contentDir = custom ? "it's pages" : "content";
        if (theme === "local") {
          const starter = await new Deno.Command(Deno.execPath(), {
            args: [
              "run",
              "-A",
              fromFileUrl(new URL("./src/create_theme.ts", import.meta.url)),
              "my-theme",
            ],
            cwd: projectDir,
            stdout: "piped",
            stderr: "piped",
          }).output();
          assertEquals(starter.success, true, new TextDecoder().decode(starter.stderr));
        }
        const scaffold = await new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "-A",
            fromFileUrl(new URL("./src/create.ts", import.meta.url)),
            "--title",
            `${theme} smoke test`,
            "--description",
            "Generated-project build verification",
            "--author",
            "Steno",
            ...flags,
            ...(theme === "local" ? ["--local-theme", "my-theme"] : ["--theme", theme]),
            ...(custom
              ? ["--content-dir", contentDir, "--output-dir", "public", "--no-short-urls"]
              : []),
          ],
          cwd: projectDir,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        const decoder = new TextDecoder();
        assertEquals(scaffold.success, true, decoder.decode(scaffold.stderr));

        const configPath = join(projectDir, contentDir, ".steno", "config.yml");
        if (custom) {
          assertStringIncludes(await Deno.readTextFile(configPath), "shortUrls: false");
          await Deno.writeTextFile(
            join(projectDir, "docs-source", "start.md"),
            "# Docs smoke test",
          );
        }
        if (theme === "minimal") {
          await Deno.writeTextFile(
            join(projectDir, contentDir, "index.md"),
            "\n```ts\nconst example = 42;\n```\n",
            { append: true },
          );
        }
        if (theme === "local") {
          const image = Uint8Array.from(
            atob(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            ),
            (character) => character.charCodeAt(0),
          );
          const publicDir = join(projectDir, contentDir, "public");
          await Deno.mkdir(publicDir);
          await Deno.writeFile(join(publicDir, "pixel.png"), image);
          await Deno.writeTextFile(
            join(projectDir, contentDir, "index.md"),
            '\n<img src="/pixel.png" alt="Smoke test pixel">\n',
            { append: true },
          );
        }
        const denoPath = join(projectDir, "deno.json");
        const generated = JSON.parse(await Deno.readTextFile(denoPath));
        assertEquals(generated.imports["@steno/steno"], "jsr:@steno/steno@^0.15.0");
        if (useSourceCandidate) {
          // Substitute candidate dependencies only; keep the generated task and permissions intact.
          const localTheme = join(projectDir, "candidate-theme");
          if (theme !== "local") {
            await copyTheme(new URL(`../theme-${theme}/`, import.meta.url), localTheme);
          }
          const source = JSON.parse(
            await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
          );
          generated.imports = {
            ...source.imports,
            "@steno/steno": new URL("../../mod.ts", import.meta.url).href,
            ...(theme !== "local"
              ? {
                  [`jsr:@steno/theme-${theme}@^0.15.0`]: toFileUrl(join(localTheme, "mod.ts")).href,
                }
              : {}),
          };
          generated.links = [
            fromFileUrl(new URL("../core", import.meta.url)),
            fromFileUrl(new URL("../../../tau", import.meta.url)),
          ];
          await Deno.writeTextFile(denoPath, JSON.stringify(generated));
        }

        const result = await new Deno.Command(Deno.execPath(), {
          args: ["task", "build"],
          cwd: projectDir,
          env: { ...Deno.env.toObject(), NO_COLOR: "1" },
          stdout: "piped",
          stderr: "piped",
        }).output();
        const stdout = new TextDecoder().decode(result.stdout);
        const stderr = new TextDecoder().decode(result.stderr);

        assertEquals(
          result.success,
          true,
          `${theme} generated project failed to build:\n${stdout}${stderr}`,
        );

        const outputDir = custom ? "public" : "dist";
        const html = await Deno.readTextFile(join(projectDir, outputDir, "index.html"));
        assertStringIncludes(html, `Welcome to ${theme} smoke test`);
        if (theme === "minimal") {
          assertStringIncludes(html, '<pre class="shiki');
          assertStringIncludes(html, 'property="og:image"');
          assertStringIncludes(
            await Deno.readTextFile(join(projectDir, outputDir, "sitemap.xml")),
            "https://smoke.example",
          );
          await Deno.stat(join(projectDir, outputDir, "assets", "tailwind.css"));
        }
        if (custom) {
          assertStringIncludes(
            await Deno.readTextFile(join(projectDir, outputDir, "docs", "start.html")),
            "Docs smoke test",
          );
        }
        if (theme === "local" || theme === "marketing-minimal") {
          assertStringIncludes(
            await Deno.readTextFile(join(projectDir, outputDir, "search-index.json")),
            theme === "local"
              ? "Welcome to local smoke test"
              : "Home - marketing-minimal smoke test",
          );
        }
        if (theme === "local") {
          const lock = JSON.parse(await Deno.readTextFile(join(projectDir, "deno.plugins.lock")));
          assertEquals(lock.specifiers[isolatedSearch], "1.0.1");
          assertStringIncludes(html, 'width="1" height="1" loading="lazy"');
        }
        // hashAssets defaults to true, so the shipped filename is
        // `style.<hash>.css`, not the literal source name - match by prefix.
        const assetsDir = join(projectDir, outputDir, "assets");
        let hasStylesheet = false;
        try {
          for await (const entry of Deno.readDir(assetsDir)) {
            if (entry.isFile && entry.name.startsWith("style") && entry.name.endsWith(".css")) {
              hasStylesheet = true;
              break;
            }
          }
        } catch {
          hasStylesheet = false;
        }
        assertEquals(
          hasStylesheet,
          true,
          `${theme} did not copy its stylesheet:\n${stdout}${stderr}`,
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    }
  },
});
