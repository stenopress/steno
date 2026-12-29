import { parse as parseYaml } from "@std/yaml";
import { parse as parseToml } from "@std/toml";
import { errorMessage } from "./text.ts";

/** Extracts frontmatter metadata and the remaining document body. */
export function parseFrontmatter(
  content: string,
  filePath?: string,
): { frontmatter: Record<string, unknown>; body: string } {
  const opening = /^(---|\+\+\+)\r?\n/.exec(content);
  if (!opening) {
    return { frontmatter: {}, body: content };
  }

  // The first newline can also introduce the closing fence of an empty block.
  const delimiter = opening[1];
  const closingMarker =
    delimiter === "---" ? /\n---[ \t]*(?=\r?\n|$)/ : /\n\+\+\+[ \t]*(?=\r?\n|$)/;
  const closing = closingMarker.exec(content);
  if (!closing) {
    return { frontmatter: {}, body: content };
  }

  const frontmatterContent = content.slice(opening[0].length, closing.index);
  const body = content.slice(closing.index + closing[0].length);

  let frontmatter;
  try {
    frontmatter =
      delimiter === "---" ? parseYaml(frontmatterContent) : parseToml(frontmatterContent);
  } catch (error) {
    const format = delimiter === "---" ? "YAML" : "TOML";
    const fileStr = filePath ? ` in "${filePath}"` : "";
    throw new Error(`Failed to parse ${format} frontmatter${fileStr}: ${errorMessage(error)}`);
  }

  const normalizedFrontmatter =
    frontmatter && typeof frontmatter === "object" ? (frontmatter as Record<string, unknown>) : {};
  return { frontmatter: normalizedFrontmatter, body };
}
