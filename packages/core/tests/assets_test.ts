import { assertEquals, assertRejects } from "@std/assert";
import { join, resolve } from "@std/path";
import { copyThemeAssets } from "../src/assets.ts";

Deno.test("theme assets preserve sorted manifest and collision processing order", async () => {
  const output = await Deno.makeTempDir();
  try {
    const assets = { "z.txt": new Uint8Array([1, 2]), "a.css": "a { color: red; }" };
    const manifest = await copyThemeAssets(assets, output, new Set(), true, true);
    assertEquals(Object.keys(manifest), ["a.css", "z.txt"]);
    assertEquals(
      await Deno.readTextFile(join(output, "assets", manifest["a.css"])),
      "a{color:red}",
    );
    assertEquals(
      await Deno.readFile(join(output, "assets", manifest["z.txt"])),
      new Uint8Array([1, 2]),
    );

    const occupied = new Set([resolve(output, "assets/z.txt")]);
    await assertRejects(
      () => copyThemeAssets(assets, output, occupied, false, false),
      Error,
      'theme asset "z.txt"',
    );
    assertEquals(occupied.has(resolve(output, "assets/a.css")), true);
  } finally {
    await Deno.remove(output, { recursive: true });
  }
});
