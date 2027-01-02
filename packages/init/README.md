# @steno/init

Interactive scaffolder for new [Steno](https://jsr.io/@steno/steno) static-site projects.

## Usage

```sh
deno create jsr:@steno/init
```

The wizard asks for:

- **Site title**
- **Site description**
- **Author name**
- **Plugins** - toggle any official plugin with an arrow-key checkbox list, or add your own
  community plugin package
- **Theme** - choose an official theme, or a community/local theme

Run with `--advanced` (or `-a`) to also be asked for the content/output directories, short URLs, dev
server port, a local theme path, and version pinning for `@steno/steno` and the selected official
theme:

```sh
deno create jsr:@steno/init -- --advanced
```

Every prompt can be skipped with a flag - run `deno create jsr:@steno/init -- --help` for the full
list, including `--plugins`, `--site-url`, `--docs-source`, `--community-plugins`, `--theme`,
`--community-theme`, `--local-theme`,
`--content-dir`, `--output-dir`, `--dev-port`, `--short-urls`, `--steno-version`, and
`--theme-version`.

It then generates the following structure in your current directory:

```
my-site/
├── deno.json
└── content/
    ├── .steno/
    │   └── config.yml
    └── index.md
```

Themes and plugins are loaded directly from JSR (or wherever the community package specifier
points); a local theme selection uses files you already created. The
generated project pins `@steno/steno` to `^0.16.0` and official themes to `^0.16.0` by default;
override with `--advanced` or the `--steno-version`/`--theme-version` flags.

## Themes

| Key                 | Package                              | Description                                             |
| ------------------- | ------------------------------------ | ------------------------------------------------------- |
| `minimal`           | `jsr:@steno/theme-minimal`           | Clean, simple theme for personal sites and blogs        |
| `docs-minimal`      | `jsr:@steno/theme-docs-minimal`      | Minimal theme optimised for documentation sites         |
| `marketing-minimal` | `jsr:@steno/theme-marketing-minimal` | Editorial landing-page theme for products and campaigns |

Each is pinned to `^0.16.0` unless overridden. You can also pass any `jsr:`/`npm:`/HTTPS package as
a **community theme**, or an existing path inside your project as a **local theme**. Create a local
theme first with `deno run -A jsr:@steno/init/create-theme my-theme`, then select `./my-theme`.

## Plugins

| Key        | Package                      | Description                                                    |
| ---------- | ---------------------------- | -------------------------------------------------------------- |
| `tailwind` | `jsr:@steno/plugin-tailwind` | Compiles Tailwind utility classes during the build             |
| `shiki`    | `jsr:@steno/plugin-shiki`    | Highlights fenced code blocks with VS Code grammars and themes |
| `seo`      | `jsr:@steno/plugin-seo`      | Generates a sitemap, RSS/Atom feeds, and robots.txt            |
| `docs`     | `jsr:@steno/plugin-docs`     | Mirrors markdown from an external directory into `contentDir`  |
| `search`   | `jsr:@steno/plugin-search`   | Generates a JSON search index from rendered HTML               |
| `og`       | `jsr:@steno/plugin-og`       | Auto-generates Open Graph preview images and `og:image` tags   |
| `image`    | `jsr:@steno/plugin-image`    | Resizes and optimizes images referenced by your theme's assets |

The initializer writes unversioned JSR specifiers for official plugins in `mode: trusted`. It
prompts for the public URL when SEO is selected (`--site-url`, default `https://example.com`) and
the Markdown source when Docs sync is selected (`--docs-source`, default `docs-source`). The
initializer creates the default source directory. Supply an existing directory to use another
source. Replace the example URL before deploying.

The generated build and dev tasks grant the permissions the selected official plugins need.
Tailwind uses the project as its temporary directory and requires Node.js with `npm` and `npx`
on your PATH.

Community plugins require a JSR or npm specifier with an exact version, such as
`jsr:@user/plugin-name@1.2.3`. The generated tasks populate `deno.plugins.lock` before starting Steno.
Community plugins run in `mode: isolated` without runtime permissions by default. To opt a
selected plugin into project-wide writes, pass its full specifier to `--community-plugin-write`.
For example, the Search plugin in isolated mode needs to write its index to the staging output:

```sh
deno create jsr:@steno/init -- --community-plugins jsr:@steno/plugin-search@1.0.1 \
  --community-plugin-write jsr:@steno/plugin-search@1.0.1
```

See the [plugin sandbox](../../docs/plugin_sandbox.md) for other plugin-specific permissions.

## Building a theme or plugin

`deno create jsr:@steno/init` scaffolds a whole site. To start a standalone theme or plugin package
use:

```sh
deno run -A jsr:@steno/init/create-theme my-theme
deno run -A jsr:@steno/init/create-plugin my-plugin
```

`create-theme` generates `mod.ts` (a `StenoTheme` export), a Tau layout, and a stylesheet - the same
shape as the bundled themes above. `create-plugin` generates `mod.ts` (a factory returning a
`StenoPlugin`) plus a starter test. Both accept `--dir <path>` to change where they scaffold, and
`--force` to overwrite existing files.

Point a site's `config.yml` at a local theme with a relative path (`theme: ./my-theme`) -
`steno dev` watches it and reloads on change. A local plugin is stricter: steno blocks bare relative
plugin paths by default, so it needs an absolute `file://` URL plus an explicit opt-in (see the
scaffolded plugin's own README for the exact config).

## Next steps after scaffolding

```sh
deno task build   # build the site into dist/
deno task dev     # start the live-reload dev server
```

The tasks use the content and output directories you selected, including custom paths. Use
`--no-short-urls` to disable short URLs. If `deno.json` or `deno.jsonc` already exists, it is
preserved and the wizard prints direct commands you can run or add as tasks yourself.

Steno's CI scaffolds and builds a project with every official theme to ensure generated projects
work without manual changes.

## License

MIT
