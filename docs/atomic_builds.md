# Transactional builds

You don't need to read this to use Steno day to day, `steno build` and `steno dev` already handle
everything below for you automatically. This page is for when you're writing a plugin or hook that
touches the filesystem, or you're curious what actually happens if a build fails partway through.

The short version: a build never overwrites your existing `dist/` folder until every single page,
asset, and hook has succeeded. If anything fails, your previous output is left exactly as it was,
nothing is half-written.

In detail: Steno builds every site into a temporary directory beside the configured output
directory. Pages, theme assets, redirects, and lifecycle hooks must all succeed before the staged
tree is promoted.

If parsing, rendering, a plugin, a hook, an asset copy, redirect generation, or promotion fails:

- the previous output remains available;
- the staging directory is removed;
- in-memory build state is not committed; and
- the persistent cache is not advanced.

Promotion moves the previous output to a sibling backup and then renames the staged tree into place.
After a successful promotion, Steno removes the backup. Deleting `dist/` then causes the next build
to regenerate it from the current source.

If the second rename fails, Steno restores the backup. If the process stops between renames, the
next build restores the missing output before rendering. It rebuilds pages from source because the
backup may be older than the build cache.

Because portable filesystems can't replace a non-empty directory with one universal atomic syscall,
you may see a brief path transition during promotion. Steno guarantees transactional rollback and
recovery, not a lock-free directory swap for concurrent readers. If your deployment system needs a
zero-gap switch, publish the completed output as a versioned release and atomically update your own
symlink or release pointer instead.

## Plugin and hook paths

`beforeBuild` and `afterBuild` receive a copied `SiteConfig` whose `output` points to the staging
directory. Build extensions must write only within that directory.

Plugin `afterPage` hooks receive:

- `path`: the writable staging path;
- `finalPath`: the path after promotion; and
- `html`: the generated document.

Caller-provided `StenoHooks.afterPage` keeps `path` as the final path for compatibility and
additionally receives `stagingPath` for transactional writes. Writing directly to the final path
from trusted code bypasses Steno's transaction and is unsupported.

The `SiteConfig` passed to `beforeBuild` and `afterBuild` also carries a `pages` array, populated
just before rendering starts. Each entry has `slug` (the output-relative path), `title`, and
optional `description` and `date`, sourced from that page's frontmatter. Plugins and hooks can use
it to build a sitemap, an RSS feed, or a search index without re-scanning `contentDir`.

## Determinism and collisions

Fresh output trees remove stale pages and assets on their own, no extra cleanup step needed. Steno
rejects collisions between pages, theme assets, and redirects rather than letting the last writer
win silently. Clean builds with identical inputs are tested against identical file paths and SHA-256
hashes to make sure nothing drifts.

When the inputs are provably unchanged, and no theme, plugin, lifecycle hook, redirect, data file,
public environment value, or include could produce additional output, Steno does a no-op warm build
without materializing or promoting a new tree at all. Changed production builds stay transactional
and get reported separately, as atomic incremental builds, in the benchmark suite.

A warm build qualifies as a no-op only when all of the following hold: no theme is configured, no
plugins are configured, none of `beforeBuild`, `afterPage`, or `afterBuild` is set on the
caller-provided hooks, no `content/_data` files exist, no `PUBLIC_*` environment variables are set,
no `redirects` are configured, no active page's body contains `{@include`, and every previously
built page's source text and output path are unchanged and its output file still exists on disk. Any
one of these being false forces a full staged rebuild.

Choose a separate directory for generated files. Before starting a transaction, Steno checks the
output and its sibling backup, including symlink targets. It rejects paths that would replace the
filesystem root, project working directory, source content, configuration, local theme, or public
assets directory.

## Build cache

Steno keeps a build signature and per-page state in memory across `build()` calls on the same
`Steno` instance, and additionally persists it to `<contentDir>/.steno/build-cache.json` after every
committed build. On startup, if the in-memory state does not already match the current build
signature, Steno reads this file and reuses it when its signature matches. The file lets a warm
no-op build or a cache-assisted incremental build happen on the first `build()` call of a new
process, not only on a long-running `dev()` session. It is safe to delete; Steno rebuilds it on the
next build. Add `.steno/build-cache.json` to `.gitignore`.

The site-wide signature gates cache reuse when the site config, theme identity or resolved theme
config, public environment, configured plugins/hooks, or custom filters change. Layout and component
source is tracked per page, so editing a template only rerenders pages that used it.

During rendering, Steno also records the template's reads from the top-level data files,
collections, and theme assets, plus every Markdown or Tau include it resolves. A changed data file
or collection rerenders pages that read that top-level entry; an asset change rerenders pages that
embed its resolved path. Reads of missing keys are recorded, so adding a previously missing value
invalidates the page. Enumerating a namespace records the whole namespace, so adding or removing an
entry invalidates pages that enumerate it. Persisted dependency values use compact fingerprints, so
shared collection and template inputs are not repeated in each page's cache entry. This tracking
covers template context reads, not every possible dependency of arbitrary code. Opaque plugins,
hooks, custom functions, and custom filters can read inputs Steno cannot observe, so those builds
use conservative full invalidation.

On each build, Steno still scans the current inputs, stages a fresh output tree, and promotes it
only after the build succeeds. It reuses cached page output for unaffected pages while copying the
current assets and public files into the staging tree; it does not update the final output in place.
Older cache entries without dependency snapshots are rebuilt conservatively and gain snapshots on
the next successful build.

## Staging directory names

While a build runs, Steno creates a sibling directory next to the configured output directory named
`.<output-name>.steno-stage-<id>`. On promotion, the previous output is moved to
`.<output-name>.steno-backup` before the staged tree takes its place. If a backup already exists alongside
the output, Steno first moves it to `.<output-name>.steno-backup.retired-<id>`. These directories
live beside `dist/` (or your configured output), not inside it. Add `.<output-name>.steno-stage-*`,
`.<output-name>.steno-backup`, and `.<output-name>.steno-backup.retired-*` to `.gitignore` and to
any custom watcher or deployment script alongside the output directory itself.
