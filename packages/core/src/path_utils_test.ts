import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import type { MarkdownPage } from "./collections.ts";
import {
  commonAncestorDir,
  inferPageTitle,
  resolvePageOutputPath,
  resolvePageRoute,
} from "./path_utils.ts";

function page(relPath: string, frontmatter: Record<string, unknown> = {}): MarkdownPage {
  return {
    fullPath: `/content/${relPath}`,
    relPath,
    sourceText: "",
    frontmatter,
    body: "",
  };
}

export function registerPathUtilsTests(): void {
  Deno.test("titles: read inline heading text without Markdown syntax", () => {
    const body = "# **Bold** [a *link*](url) and `<code>` & <em>more</em>";
    assertEquals(inferPageTitle({ ...page("post.md"), body }), "Bold a link and <code> & more");
    assertEquals(inferPageTitle({ ...page("post.md", { title: "Explicit" }), body }), "Explicit");
  });

  Deno.test("titles: decode HTML entities in text tokens only", () => {
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# Fish &amp; Chips" }),
      "Fish & Chips",
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# Fish &#38; &#x26; Chips" }),
      "Fish & & Chips",
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# Rock &rsquo;n&rsquo; Roll" }),
      "Rock \u2019n\u2019 Roll",
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# caf&eacute; &Alpha; &NotEqualTilde;" }),
      "café Α ≂̸",
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# A &quot;quoted&quot; &lt;tag&gt;" }),
      'A "quoted" <tag>',
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# Use `a &amp; b` and `<code>`" }),
      "Use a &amp; b and <code>",
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# \\&amp; literal and \\*stars\\*" }),
      "&amp; literal and *stars*",
    );
    assertEquals(
      inferPageTitle({ ...page("post.md"), body: "# A &amp;amp; B and &unknown; &#99999999;" }),
      "A &amp; B and &unknown; &#99999999;",
    );
  });

  Deno.test("titles: capitalize words without splitting accents or contractions", () => {
    assertEquals(inferPageTitle(page("résumé-élan.md")), "Résumé Élan");
    assertEquals(inferPageTitle(page("what's-new.md")), "What's New");
    assertEquals(inferPageTitle(page("l’été/index.md")), "L’été");
  });

  Deno.test("routes: preserve existing short and HTML route behavior", () => {
    assertEquals(resolvePageRoute(page("index.md"), true), {
      url: "/",
      outputPath: "index.html",
    });
    assertEquals(resolvePageRoute(page("guides/setup.md"), true), {
      url: "/guides/setup",
      outputPath: "guides/setup/index.html",
    });
    assertEquals(resolvePageRoute(page("guides/setup.md"), false), {
      url: "/guides/setup.html",
      outputPath: "guides/setup.html",
    });
  });

  Deno.test("routes: root 404 page uses static-host compatible output", () => {
    assertEquals(resolvePageRoute(page("404.md"), true), {
      url: "/404.html",
      outputPath: "404.html",
    });
    assertEquals(resolvePageRoute(page("404.md"), false), {
      url: "/404.html",
      outputPath: "404.html",
    });
  });

  Deno.test("routes: explicit permalinks support clean and exact URLs", () => {
    assertEquals(resolvePageRoute(page("company.md", { permalink: "/about/" }), true), {
      url: "/about/",
      outputPath: "about/index.html",
    });
    assertEquals(
      resolvePageRoute(page("legacy.md", { permalink: "/company/history.html" }), true),
      {
        url: "/company/history.html",
        outputPath: "company/history.html",
      },
    );
    assertEquals(resolvePageRoute(page("landing.md", { permalink: "/" }), true), {
      url: "/",
      outputPath: "index.html",
    });
    assertEquals(resolvePageRoute(page("company.md", { permalink: "/about" }), false), {
      url: "/about",
      outputPath: "about/index.html",
    });
  });

  Deno.test("routes: steno.permalink overrides the top-level field", () => {
    assertEquals(
      resolvePageRoute(
        page("company.md", {
          permalink: "/old/",
          steno: { permalink: "/new/" },
        }),
        true,
      ),
      { url: "/new/", outputPath: "new/index.html" },
    );
  });

  Deno.test(
    "routes: invalid namespaces and nullish overrides fall back to the top-level permalink",
    () => {
      for (const steno of [null, false, [], { permalink: null }, {}]) {
        assertEquals(resolvePageRoute(page("company.md", { permalink: "/old/", steno }), true), {
          url: "/old/",
          outputPath: "old/index.html",
        });
      }
    },
  );

  Deno.test("common ancestor: handles empty, single and multiple paths", () => {
    assertEquals(commonAncestorDir([]), ".");
    assertEquals(commonAncestorDir(["content/a.md"]), "content");
    assertEquals(commonAncestorDir(["content/a.md", "content/posts/b.md"]), "content");
  });

  Deno.test("routes: output paths stay beneath the configured directory", () => {
    assertEquals(
      resolvePageOutputPath("site-output", page("company.md", { permalink: "/about/" }), true),
      join("site-output", "about", "index.html"),
    );
    for (const permalink of [
      "../escape",
      "/safe/../escape",
      "https://example.com/page",
      "/page?draft=true",
      "/page#section",
      String.raw`\windows\path`,
    ]) {
      assertThrows(
        () => resolvePageRoute(page("unsafe.md", { permalink }), true),
        Error,
        "Invalid permalink",
      );
    }
  });
}
