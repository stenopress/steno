import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { injectHeadTags, mergeHeadTags, renderHeadTags, validateHeadTags } from "./head.ts";

export function registerHeadTests(): void {
  Deno.test("head: renders meta, Open Graph, links and scripts", () => {
    const tags = validateHeadTags([
      { name: "description", content: 'Fast & "small"' },
      { property: "og:type", content: "website" },
      { tag: "link", rel: "canonical", href: "https://example.com" },
      { tag: "script", src: "/app.js", defer: true },
      { tag: "script", type: "application/ld+json", content: "</script>" },
    ]);
    const html = renderHeadTags(tags);

    assertStringIncludes(html, '<meta name="description" content="Fast &amp; &quot;small&quot;">');
    assertStringIncludes(html, '<meta property="og:type" content="website">');
    assertStringIncludes(html, '<link rel="canonical" href="https://example.com">');
    assertStringIncludes(html, '<script src="/app.js" defer></script>');
    assertStringIncludes(html, "<\\/script>");
  });

  Deno.test("head: page tags replace stable site identities", () => {
    const merged = mergeHeadTags(
      [
        { name: "description", content: "Site" },
        { property: "og:title", content: "Site" },
        { tag: "script", src: "/app.js" },
      ],
      [
        { name: "description", content: "Page" },
        { property: "og:title", content: "Page" },
        { tag: "script", src: "/app.js", defer: true },
        { key: "analytics", tag: "script", content: "track()" },
      ],
    );

    assertEquals(merged.length, 4);
    assertEquals(merged[0], { name: "description", content: "Page" });
    assertEquals(merged[1], { property: "og:title", content: "Page" });
    assertEquals(merged[2], { tag: "script", src: "/app.js", defer: true });
  });

  Deno.test("head: repeated page images survive with and without a site default", () => {
    const images = [
      { property: "og:image", content: "first.jpg" },
      { property: "og:image", content: "second.jpg" },
    ];
    assertEquals(mergeHeadTags([], images), images);
    assertEquals(mergeHeadTags([{ property: "og:image", content: "site.jpg" }], images), images);
    const title = { name: "title", content: "Site" };
    const defaults = [
      { property: "og:image", content: "site.jpg" },
      title,
      { property: "og:image", content: "other.jpg" },
    ];
    assertEquals(mergeHeadTags(defaults, images), [images[0], title, images[1]]);
  });

  Deno.test("head: singleton page tags use last-wins uniqueness", () => {
    assertEquals(
      mergeHeadTags(
        [{ tag: "link", rel: "canonical", href: "https://site.example/" }],
        [
          { tag: "link", rel: "canonical", href: "https://a.example/" },
          { tag: "link", rel: "canonical", href: "https://b.example/" },
        ],
      ),
      [{ tag: "link", rel: "canonical", href: "https://b.example/" }],
    );
    assertEquals(mergeHeadTags([], [{ charset: "utf-8" }, { charset: "iso-8859-1" }]), [
      { charset: "iso-8859-1" },
    ]);
    assertEquals(
      mergeHeadTags([{ charset: "utf-8" }], [{ charset: "utf-8" }, { charset: "iso-8859-1" }]),
      [{ charset: "iso-8859-1" }],
    );
    assertEquals(
      mergeHeadTags(
        [{ key: "analytics", tag: "script", content: "site()" }],
        [
          { key: "analytics", tag: "script", content: "a()" },
          { key: "analytics", tag: "script", content: "b()" },
        ],
      ),
      [{ key: "analytics", tag: "script", content: "b()" }],
    );
    assertEquals(
      mergeHeadTags(
        [],
        [
          { key: "hero", property: "og:image", content: "first.jpg" },
          { key: "hero", property: "og:image", content: "second.jpg" },
        ],
      ),
      [{ key: "hero", property: "og:image", content: "second.jpg" }],
    );
  });

  Deno.test(
    "head: duplicate inherited singletons collapse last-wins and preserve repeatable order",
    () => {
      const img1 = { property: "og:image", content: "site-1.jpg" };
      const img2 = { property: "og:image", content: "site-2.jpg" };
      const c1 = { tag: "link" as const, rel: "canonical", href: "https://s1.example/" };
      const c2 = { tag: "link" as const, rel: "canonical", href: "https://s2.example/" };
      const cp = { tag: "link" as const, rel: "canonical", href: "https://page.example/" };
      assertEquals(mergeHeadTags([c1, img1, c2, img2], []), [img1, c2, img2]);
      assertEquals(
        mergeHeadTags(
          [c1, img1, c2, img2],
          [
            cp,
            { property: "og:image", content: "page-1.jpg" },
            { property: "og:image", content: "page-2.jpg" },
          ],
        ),
        [
          { property: "og:image", content: "page-1.jpg" },
          cp,
          { property: "og:image", content: "page-2.jpg" },
        ],
      );
      assertEquals(mergeHeadTags([{ charset: "iso-8859-1" }, img1, { charset: "utf-8" }], []), [
        img1,
        { charset: "utf-8" },
      ]);
      assertEquals(
        mergeHeadTags(
          [
            { key: "analytics", tag: "script", content: "old()" },
            img1,
            { key: "analytics", tag: "script", content: "new()" },
          ],
          [
            { key: "analytics", tag: "script", content: "page-1()" },
            { key: "analytics", tag: "script", content: "page-2()" },
          ],
        ),
        [img1, { key: "analytics", tag: "script", content: "page-2()" }],
      );
    },
  );

  Deno.test("head: dollar sequences in attributes and scripts stay literal", () => {
    const tags = validateHeadTags([
      { name: "description", content: "Save $$5 with $& now" },
      { tag: "script", content: "const price = '$$ $& $1';" },
    ]);
    const rendered = renderHeadTags(tags);
    assertEquals(injectHeadTags("<head></HEAD>", tags), "<head>" + rendered + "\n</HEAD>");
    assertEquals(
      injectHeadTags('<body class="post">', tags),
      "<head>\n" + rendered + '\n</head>\n<body class="post">',
    );
  });

  Deno.test("head: injects before head close or creates a head", () => {
    assertEquals(
      injectHeadTags("<html><head><title>X</title></head><body></body></html>", [
        { name: "robots", content: "index" },
      ]),
      '<html><head><title>X</title><meta name="robots" content="index">\n</head><body></body></html>',
    );
    assertStringIncludes(
      injectHeadTags("<html><body>Page</body></html>", [
        { property: "og:type", content: "article" },
      ]),
      '<head>\n<meta property="og:type" content="article">\n</head>\n<body>',
    );
  });

  Deno.test("head: rejects malformed entries with a precise path", () => {
    assertThrows(
      () => validateHeadTags([{ tag: "script", defer: true }]),
      Error,
      'at "head[0]": script tags require src or content',
    );
    assertThrows(
      () => validateHeadTags([{ property: "og:title" }]),
      Error,
      'at "head[0].content": expected a string',
    );
  });
}
