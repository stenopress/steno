import { assertEquals } from "@std/assert";
import { render } from "./tau.ts";

function evaluate(expression: string, context: Record<string, unknown>) {
  return render({ template: expression, context, components: {} });
}

Deno.test("tau filters: Steno extends the default filters with inline Markdown", async () => {
  assertEquals(
    await evaluate(
      '{@html text | markdown_inline} {text | slugify} {n | number_format} {n | pluralize("person", "people")}',
      { text: "**Crème**", n: 1200 },
    ),
    "<strong>Crème</strong> creme 1,200 people",
  );
});

Deno.test("tau filters: markdown_inline returns inline HTML with explicit raw output", async () => {
  const context = { value: "A **bold** and *italic* [link](/docs)." };
  assertEquals(
    await evaluate("{@html value | markdown_inline}", context),
    'A <strong>bold</strong> and <em>italic</em> <a href="/docs">link</a>.',
  );
  assertEquals(
    await evaluate("{value | markdown_inline}", { value: "**bold**" }),
    "&lt;strong&gt;bold&lt;/strong&gt;",
  );
  assertEquals(await evaluate("{@html value | markdown_inline}", { value: null }), "");
  assertEquals(
    await evaluate("{@html value | markdown_inline}", { value: "# heading" }),
    "# heading",
  );
});
