import { parseFrontmatter } from "./frontmatter.ts";
import { join } from "@std/path";
import type { CollectionConfig, SiteConfig, StenoPlugin } from "./types.ts";
import { renderMarkdown } from "./markdown.ts";
import {
  inferPageTitle,
  isPathInsideOrEqual,
  resolveMarkdownScanIgnorePaths,
  resolvePageRoute,
  STENO_DIR,
} from "./path_utils.ts";
import { resolveShortUrls } from "./config.ts";
import { mapWithConcurrency } from "./concurrency.ts";

/** A page captured as part of a collection. */
export interface CollectionItem {
  /** Public URL generated for the content item. */
  url: string;
  /** Parsed frontmatter fields. */
  frontmatter: Record<string, unknown>;
  /** Markdown body without frontmatter. */
  content: string;
}

/** A parsed markdown page discovered during a content scan. */
export interface MarkdownPage {
  /** Absolute source path and identity used by content caches. */
  fullPath: string;
  /** Source path relative to the content root. */
  relPath: string;
  /** Original document, including frontmatter. */
  sourceText: string;
  /** Parsed YAML or TOML metadata. */
  frontmatter: Record<string, unknown>;
  /** Markdown source after frontmatter removal. */
  body: string;
  /** Title inferred during discovery, if available. */
  title?: string;
}

/**
 * Caches parsed pages across scans, keyed by full path, so an unchanged
 * file (same mtime and size) can skip a re-read and re-parse of its frontmatter.
 * Callers own the map's lifetime — e.g. the dev server keeps one alive
 * across rebuilds so only edited files pay the read+parse cost.
 */
export type MarkdownPageCache = Map<string, { mtimeMs: number; size?: number; page: MarkdownPage }>;

/** A named collection of content items. */
export interface Collection {
  /** Collection key from the site configuration. */
  name: string;
  /** Content items selected for the collection. */
  items: CollectionItem[];
}

/** A lookup table of collection names to collection data. */
export type CollectionMap = Record<string, Collection>;
const FILE_READ_CONCURRENCY = 128;

/**
 * Scans the content directory and parses all markdown pages.
 *
 * @param contentDir - The content root to scan.
 * @returns A list of parsed markdown pages.
 */
export async function collectMarkdownPages(
  contentDir: string,
  options: { ignorePaths?: string[]; pageCache?: MarkdownPageCache } = {},
): Promise<MarkdownPage[]> {
  const markdownFiles: Array<{ fullPath: string; relPath: string }> = [];
  const ignorePaths = [
    ...resolveMarkdownScanIgnorePaths(contentDir),
    ...(options.ignorePaths ?? []),
  ];

  const scanDirectory = async (currentDir: string, relPath = "") => {
    for await (const entry of Deno.readDir(currentDir)) {
      const fullPath = join(currentDir, entry.name);
      const entryRelPath = relPath ? join(relPath, entry.name) : entry.name;

      if (ignorePaths.some((ignorePath) => isPathInsideOrEqual(fullPath, ignorePath))) {
        continue;
      }

      if (entry.isDirectory) {
        if (entry.name !== STENO_DIR) {
          await scanDirectory(fullPath, entryRelPath);
        }
      } else if (entry.isFile && entry.name.endsWith(".md")) {
        markdownFiles.push({ fullPath, relPath: entryRelPath });
      }
    }
  };

  await scanDirectory(contentDir);
  markdownFiles.sort((left, right) => left.relPath.localeCompare(right.relPath));

  const pageCache = options.pageCache;
  const pages = await mapWithConcurrency(
    markdownFiles,
    FILE_READ_CONCURRENCY,
    async ({ fullPath, relPath }) => {
      if (pageCache) {
        const stat = await Deno.stat(fullPath);
        const mtimeMs = stat.mtime?.getTime();
        // Null mtime: platform doesn't report one, skip caching.
        if (mtimeMs !== undefined) {
          const cached = pageCache.get(fullPath);
          if (cached && cached.mtimeMs === mtimeMs && cached.size === stat.size) return cached.page;

          const page = await readMarkdownPage(fullPath, relPath);
          pageCache.set(fullPath, { mtimeMs, size: stat.size, page });
          return page;
        }
      }

      return await readMarkdownPage(fullPath, relPath);
    },
  );

  if (pageCache) {
    const currentPaths = new Set(markdownFiles.map((file) => file.fullPath));
    for (const cachedPath of pageCache.keys()) {
      if (!currentPaths.has(cachedPath)) pageCache.delete(cachedPath);
    }
  }

  return pages;
}

async function readMarkdownPage(fullPath: string, relPath: string): Promise<MarkdownPage> {
  const sourceText = await Deno.readTextFile(fullPath);
  const { frontmatter, body } = parseFrontmatter(sourceText, fullPath);
  return {
    fullPath,
    relPath,
    sourceText,
    frontmatter,
    body,
    title: inferPageTitle({ fullPath, relPath, sourceText, frontmatter, body }),
  };
}

function sortItems(items: CollectionItem[], collectionConfig?: CollectionConfig): CollectionItem[] {
  let result = [...items];

  if (collectionConfig?.sortBy) {
    const { sortBy, order = "asc" } = collectionConfig;
    result = result.sort((a, b) => {
      const aVal = a.frontmatter[sortBy];
      const bVal = b.frontmatter[sortBy];

      if (aVal === undefined && bVal === undefined) return 0;
      if (aVal === undefined) return 1;
      if (bVal === undefined) return -1;

      const comparison =
        aVal instanceof Date && bVal instanceof Date
          ? aVal.getTime() - bVal.getTime()
          : String(aVal instanceof Date ? aVal.toJSON() : aVal).localeCompare(
              String(bVal instanceof Date ? bVal.toJSON() : bVal),
            );
      return order === "desc" ? -comparison : comparison;
    });
  }

  if (collectionConfig?.limit !== undefined) {
    result = result.slice(0, collectionConfig.limit);
  }

  return result;
}

function validateCollectionItem(
  item: CollectionItem,
  schema: Record<string, import("./types.ts").CollectionFieldSchema>,
  pageRelPath: string,
  collectionName: string,
): void {
  const errors: string[] = [];

  for (const [field, rule] of Object.entries(schema)) {
    const value = item.frontmatter[field];

    if (value === undefined || value === null) {
      if (rule.required !== false) {
        errors.push(`  - "${field}" is required but missing`);
      }
      continue;
    }

    const actualType =
      value instanceof Date ? "date" : Array.isArray(value) ? "array" : typeof value;
    if (actualType !== rule.type) {
      errors.push(`  - "${field}" must be of type "${rule.type}", got "${actualType}"`);
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Schema validation failed for "${pageRelPath}" in collection "${collectionName}":\n${errors.join(
        "\n",
      )}`,
    );
  }
}

/**
 * Scans the content directory and builds collection data from markdown files.
 *
 * @param contentDir - The content root to scan.
 * @param config - The site configuration.
 * @param plugins - Plugins that can transform Markdown tokens and HTML.
 * @returns A map of collection names to collection data.
 */
export async function buildCollections(
  contentDir: string,
  config: SiteConfig,
  plugins: StenoPlugin[],
  pages?: MarkdownPage[],
  options: {
    /** Include-resolved body per page, keyed by `fullPath`, overriding `page.body`. */
    processedBodies?: Map<string, string>;
    /** Shared rendered-HTML cache keyed by `fullPath`, read and populated in place. */
    htmlCache?: Map<string, string>;
  } = {},
): Promise<CollectionMap> {
  const collections: CollectionMap = Object.create(null);
  const shortUrls = resolveShortUrls(config);
  const collectionConfigs = config.collections ?? {};
  const markdownPages = pages ?? (await collectMarkdownPages(contentDir));

  for (const page of markdownPages) {
    const parts = page.relPath.replace(/\\/g, "/").split("/");
    if (parts.length < 2) continue;

    const collectionName = parts[0];

    const body = options.processedBodies?.get(page.fullPath) ?? page.body;
    let htmlContent = options.htmlCache?.get(page.fullPath);
    if (htmlContent === undefined) {
      htmlContent = await renderMarkdown(body, plugins);
      options.htmlCache?.set(page.fullPath, htmlContent);
    }

    const url = resolvePageRoute(page, shortUrls).url;

    const collection = (collections[collectionName] ??= { name: collectionName, items: [] });
    collection.items.push({
      url,
      frontmatter: page.frontmatter,
      content: htmlContent,
    });

    // validate against schema if defined
    const schema = Object.hasOwn(collectionConfigs, collectionName)
      ? collectionConfigs[collectionName]?.schema
      : undefined;
    if (schema) {
      validateCollectionItem(
        collection.items[collection.items.length - 1],
        schema,
        page.relPath,
        collectionName,
      );
    }
  }

  // Apply filter, then sort/order/limit from config
  for (const [name, collection] of Object.entries(collections)) {
    const config = Object.hasOwn(collectionConfigs, name) ? collectionConfigs[name] : undefined;
    let items = collection.items;

    if (config?.filter) {
      items = items.filter((item) =>
        Object.entries(config.filter!).every(([key, val]) => item.frontmatter[key] === val),
      );
    }

    collection.items = sortItems(items, config);
  }

  return collections;
}
