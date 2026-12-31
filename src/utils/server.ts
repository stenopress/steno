import { contentType } from "@std/media-types";
import * as nativePath from "@std/path";
import { dirname, extname, join, resolve } from "@std/path";
import { isPathInsideOrEqual, isOutputSibling } from "./fs.ts";
import { buildError, changeDetected, devServerReady } from "./output.ts";
import { errorMessage } from "./text.ts";

export const DEFAULT_DEV_PORT = 5735;

/** The dev server's own path for live reload, which no page of a site should use. */
export const RELOAD_PATH = "/__steno/reload";

const reloadScript = `
  <script>
    if (typeof(EventSource) !== "undefined") {
      let eventSource;
      function connect() {
        eventSource = new EventSource("${RELOAD_PATH}");
        eventSource.onmessage = function(_event) {
          location.reload();
        };
      }
      connect();
      // bfcache can freeze this page (EventSource included) instead of tearing it down on navigation.
      addEventListener("pagehide", function() {
        eventSource.close();
      });
      // Restored from bfcache: the closed EventSource won't reconnect on its own.
      addEventListener("pageshow", function(event) {
        if (event.persisted) connect();
      });
    } else {
      console.log("Sorry, your browser does not support server-sent events...");
    }
  </script>
`;

const textEncoder = new TextEncoder();
const MAX_PORT = 65535;

/**
 * Returns whether a watch event was produced by Steno's transactional output.
 *
 * Transactions use sibling directories so an atomic rename can promote the
 * completed build. In zero-config mode the project root itself is watched,
 * which means those siblings must be ignored alongside the final output.
 */
export function isTransactionalOutputPath(
  path: string,
  outputDir: string,
  paths = nativePath,
): boolean {
  const absoluteOutput = paths.resolve(outputDir);
  let outputName = paths.basename(absoluteOutput);
  let [firstSegment] = paths
    .relative(paths.dirname(absoluteOutput), path)
    .split(paths.SEPARATOR, 1);
  if (paths.SEPARATOR === "\\") {
    firstSegment = firstSegment.toLowerCase();
    outputName = outputName.toLowerCase();
  }
  return firstSegment === outputName || isOutputSibling(firstSegment, outputName);
}

type PortAvailabilityCheck = (port: number) => boolean | Promise<boolean>;

function isPortAvailable(port: number, hostname: string): boolean {
  let listener: Deno.Listener | undefined;
  try {
    listener = Deno.listen({ hostname, port });
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.AddrInUse) {
      return false;
    }
    throw error;
  } finally {
    listener?.close();
  }
}

/** Finds the first available TCP port starting at the requested port. */
export async function findAvailablePort(
  startPort: number,
  options: {
    hostname?: string;
    maxPort?: number;
    isPortAvailable?: PortAvailabilityCheck;
  } = {},
): Promise<number> {
  if (!Number.isInteger(startPort) || startPort < 1 || startPort > MAX_PORT) {
    throw new Error(
      `Invalid start port "${startPort}". Expected an integer between 1 and ${MAX_PORT}.`,
    );
  }

  const hostname = options.hostname ?? "0.0.0.0";
  const maxPort = options.maxPort ?? MAX_PORT;
  const portCheck = options.isPortAvailable ?? ((port: number) => isPortAvailable(port, hostname));

  for (let port = startPort; port <= maxPort; port++) {
    if (await portCheck(port)) {
      return port;
    }
  }

  throw new Error(`No available port found in range ${startPort}-${maxPort}.`);
}

/** Internal state for connected reload clients. */
interface DevServerState {
  clients: Set<ReadableStreamDefaultController<Uint8Array>>;
}

/** Injects the live-reload script before the closing body tag. */
export function injectReloadScript(html: string): string {
  return html.replace(/<\/body>/, `${reloadScript}</body>`);
}

/** Creates the dev static handler for serving built files with optional live reload. */
export function createStaticHandler(
  outputDir: string,
  liveReload = false,
): (request: Request) => Promise<Response> {
  const absoluteOutput = resolve(outputDir);
  const renderHtml = (contents: Uint8Array): string => {
    const html = new TextDecoder().decode(contents);
    return liveReload ? injectReloadScript(html) : html;
  };

  return async (request) => {
    const url = new URL(request.url);
    let pathname: string;

    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response("400 - Bad Request", { status: 400 });
    }

    // No file name holds a NUL, and Deno throws on one.
    if (pathname.includes("\0")) {
      return new Response("400 - Bad Request", { status: 400 });
    }

    let filePath = resolve(absoluteOutput, `.${pathname}`);

    if (!isPathInsideOrEqual(filePath, absoluteOutput)) {
      return new Response("404 - Not Found", { status: 404 });
    }

    if (pathname.endsWith("/")) {
      filePath = join(filePath, "index.html");
    }

    try {
      const stat = await Deno.stat(filePath);
      if (stat.isDirectory) {
        // Relative links in the page need the slash. A path that starts with
        // two slashes would lead to another host.
        await Deno.stat(join(filePath, "index.html"));
        const location = `${url.pathname.replace(/^\/+/, "/")}/${url.search}`;
        return new Response(null, { status: 302, headers: { Location: location } });
      }

      const contents = await Deno.readFile(filePath);
      const contentType = getContentType(filePath);

      if (contentType.startsWith("text/html")) {
        return new Response(renderHtml(contents), {
          headers: { "Content-Type": contentType },
        });
      }

      return new Response(contents, {
        headers: { "Content-Type": contentType },
      });
    } catch (error) {
      if (!isMissingFile(error)) throw error;

      const notFoundPath = join(absoluteOutput, "404.html");

      try {
        return new Response(renderHtml(await Deno.readFile(notFoundPath)), {
          status: 404,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      } catch (notFoundError) {
        if (!(notFoundError instanceof Deno.errors.NotFound)) {
          throw notFoundError;
        }

        return new Response("404 - Not Found", { status: 404 });
      }
    }
  };
}

/** Whether no file can have the requested path: a missing one, one below a file, or a name too long. */
function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory ||
    (error instanceof Error && "code" in error && error.code === "ENAMETOOLONG")
  );
}

function getContentType(filePath: string): string {
  const type = contentType(extname(filePath)) ?? "application/octet-stream";
  return type.replace("charset=UTF-8", "charset=utf-8");
}

/** Creates the dev-server handler and reload broadcaster. */
export function createDevServerHandler(outputDir: string): {
  handler: (req: Request, info?: Deno.ServeHandlerInfo) => Promise<Response>;
  broadcastReload: () => void;
  setOutputDir: (dir: string) => void;
} {
  const state: DevServerState = { clients: new Set() };
  let staticHandler = createStaticHandler(outputDir, true);
  const setOutputDir = (dir: string) => {
    staticHandler = createStaticHandler(dir, true);
  };

  const broadcastReload = () => {
    for (const client of state.clients) {
      try {
        client.enqueue(textEncoder.encode("data: reload\n\n"));
      } catch {
        // Client's socket is already gone - drop it rather than let it
        // linger until the next broadcast rediscovers the same failure.
        state.clients.delete(client);
      }
    }
  };

  const handler = (req: Request, info?: Deno.ServeHandlerInfo): Promise<Response> => {
    const url = new URL(req.url);

    if (url.pathname !== RELOAD_PATH) {
      return staticHandler(req);
    }

    let client: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        client = controller;
        state.clients.add(controller);
        controller.enqueue(textEncoder.encode("retry: 1000\n\n"));
      },
      cancel() {
        if (client) state.clients.delete(client);
      },
    });

    // info.completed, not req.signal - req.signal also fires on a normal successful response.
    info?.completed.then(() => {
      if (!client) return;
      state.clients.delete(client);
      try {
        client.close();
      } catch {
        // Already closed/errored - nothing left to clean up.
      }
    });

    return Promise.resolve(
      new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        },
      }),
    );
  };

  return { handler, broadcastReload, setOutputDir };
}

/** Creates a preview-server handler for static files. */
export function createPreviewHandler(outputDir: string): (request: Request) => Promise<Response> {
  return createStaticHandler(outputDir, false);
}

/**
 * Default quiet period after the last relevant fs event before a rebuild
 * fires. A single save often emits several raw events (content write,
 * rename, metadata touch); without this, each would trigger its own full
 * rebuild back-to-back.
 */
export const DEFAULT_WATCH_DEBOUNCE_MS = 75;

/** Processes filesystem events as serialized, debounced development rebuilds. */
export async function processWatchEvents(
  events: AsyncIterable<Deno.FsEvent>,
  options: {
    outputDir: string;
    ignoredPaths?: string[];
    buildFn: (changedPaths?: string[]) => void | Promise<void>;
    broadcastReload?: () => void;
    debounceMs?: number;
  },
): Promise<void> {
  const ignoredPaths = options.ignoredPaths ?? [];
  const debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
  // Temporary diagnostic for tracking down what's re-triggering a rebuild
  // with no real edit - set STENO_DEBUG_WATCH=1 to print every raw watch
  // event that survives the ignoredPaths filter. Guarded because tests run
  // without --allow-env.
  let debugWatch = false;
  try {
    debugWatch = Deno.env.get("STENO_DEBUG_WATCH") === "1";
  } catch {
    // No env permission - debug logging just stays off.
  }

  let pending = false;
  const changedPaths = new Set<string>();
  let unknownPaths = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Chains rebuilds so they never overlap.
  let rebuildChain: Promise<void> = Promise.resolve();

  const runRebuild = () => {
    pending = false;
    const paths = unknownPaths ? undefined : [...changedPaths];
    changedPaths.clear();
    unknownPaths = false;
    rebuildChain = rebuildChain.then(async () => {
      changeDetected();
      // Don't let a rejecting hook crash dev() - report as a failed build instead.
      try {
        await options.buildFn(paths);
      } catch (error) {
        buildError(errorMessage(error));
        return;
      }
      options.broadcastReload?.();
    });
  };

  const scheduleRebuild = () => {
    pending = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (pending) runRebuild();
    }, debounceMs);
  };

  for await (const event of events) {
    if (!["modify", "create", "remove", "rename"].includes(event.kind)) continue;
    const relevantPaths = event.paths.filter(
      (path) =>
        !isTransactionalOutputPath(path, options.outputDir) &&
        !ignoredPaths.some(
          (ignoredPath) =>
            isPathInsideOrEqual(path, ignoredPath) ||
            // The first cache write may also create .steno alongside the watched config.
            (event.kind === "create" && path === dirname(ignoredPath)),
        ),
    );
    if (event.paths.length > 0 && relevantPaths.length === 0) {
      continue;
    }
    if (event.paths.length === 0) unknownPaths = true;
    for (const path of relevantPaths) changedPaths.add(path);

    if (debugWatch) {
      console.error("[watch]", event.kind, event.paths, "ignoredPaths:", ignoredPaths);
    }
    scheduleRebuild();
  }

  if (timer !== undefined) clearTimeout(timer);
  if (pending) runRebuild();
  await rebuildChain;
}

export async function filterExistingWatchPaths(paths: string[]): Promise<string[]> {
  const existing: string[] = [];
  for (const path of paths) {
    try {
      await Deno.stat(path);
      existing.push(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return existing;
}

/**
 * Resolves a path the way `Deno.watchFs` reports it: symlinks followed.
 * `path.resolve` doesn't follow symlinks, so a symlinked `contentDir` or
 * `outputDir` would desync ignoredPaths from incoming events - e.g. the
 * build cache write would never match, re-triggering rebuilds forever.
 * Falls back to `resolve` when the path doesn't exist yet.
 */
export async function resolveWatchComparisonPath(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return resolve(path);
    throw error;
  }
}

export async function startDevServer(
  outputDir: string | (() => string),
  buildFn: (changedPaths?: string[]) => void | Promise<void>,
  watchDirs: string | string[] = "content",
  ignoredPaths: string[] = [],
  preferredPort: number = DEFAULT_DEV_PORT,
  // Loopback-only by default: dev server serves unpublished content.
  hostname: string = "127.0.0.1",
): Promise<void> {
  const requestedWatchDirs = Array.isArray(watchDirs) ? watchDirs : [watchDirs];
  const dirsToWatch = await filterExistingWatchPaths(requestedWatchDirs);
  if (!dirsToWatch.length) {
    throw new Error("No existing paths are available for the dev server to watch.");
  }
  using watcher = Deno.watchFs(dirsToWatch);
  await buildFn();

  const currentOutput = () => (typeof outputDir === "string" ? outputDir : outputDir());
  let served = currentOutput();
  const { handler, broadcastReload, setOutputDir } = createDevServerHandler(served);
  const port = await findAvailablePort(preferredPort, { hostname });

  // devServerReady prints the address.
  Deno.serve({ port, hostname, handler, onListen: () => {} });

  devServerReady(port, preferredPort, hostname);

  let resolvedOutput = await resolveWatchComparisonPath(served);
  let building = false;
  await processWatchEvents(watcher, {
    get outputDir() {
      // A new transaction emits events before it is safe to serve its output.
      const output = currentOutput();
      return building && output !== served ? output : resolvedOutput;
    },
    ignoredPaths: await Promise.all(ignoredPaths.map(resolveWatchComparisonPath)),
    async buildFn(paths) {
      building = true;
      try {
        await buildFn(paths);
        const next = currentOutput();
        if (next !== served) {
          resolvedOutput = await resolveWatchComparisonPath(next);
          setOutputDir(next);
          served = next;
        }
      } finally {
        building = false;
      }
    },
    broadcastReload,
  });
}

export const DEFAULT_PREVIEW_PORT = 4173;

export async function startPreviewServer(
  outputDir: string,
  preferredPort = DEFAULT_PREVIEW_PORT,
): Promise<void> {
  let stat: Deno.FileInfo;

  try {
    stat = await Deno.stat(outputDir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`Preview output not found at "${outputDir}". Run "steno build" first.`);
    }
    throw error;
  }

  if (!stat.isDirectory) {
    throw new Error(`Preview output "${outputDir}" is not a directory.`);
  }

  const hostname = "127.0.0.1";
  const port = await findAvailablePort(preferredPort, { hostname });
  const handler = createPreviewHandler(outputDir);

  const server = Deno.serve({
    hostname,
    port,
    handler,
    onListen: () => {
      console.log(`Preview: http://${hostname}:${port}/`);
    },
  });

  await server.finished;
}
