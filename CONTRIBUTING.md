# Contributing to Steno

Thank you for helping build Steno. This guide outlines the project architecture, local development
workflows, and standard contribution guidelines to help you get started quickly.

## Contributions and Pull Requests

Anyone may open multiple pull requests; there is no limit on quantity and no prior approval is
required to start work or submit a pull request. Contributions are judged on their quality
regardless of the tools used to create them.

A human contributor must read and understand the full change, verify any test or benchmark claims,
and take responsibility for answering review feedback. Every pull request requires human maintainer
review and approval before merging, regardless of its scope or file count.

---

## Project Architecture

Steno is structured into clean, modular domains. Understanding where logic lives makes it easier to
write focused, maintainable code:

```text
steno/
├── mod.ts               # Public SDK and CLI entrypoint
├── src/
│   ├── core/            # Config parsing, collection engines, and build orchestration
│   ├── plugins/         # Trusted and isolated plugin execution
│   ├── theme/           # Theme rendering runtime and Tau integrations
│   ├── utils/           # Parser utilities, CLI arguments, file systems, and dev servers
│   └── types.ts         # Shared public TypeScript type definitions and contracts
├── packages/             # Shared Core library, official themes, and init scaffolder
├── benchmarks/           # Benchmark suite, budgets, and report generation
└── integration/          # Example sites and ecosystem compatibility tests
```

---

## Local Workflow

Core lives in `packages/core` and is published independently as `@steno/core`.
Check out `stenopress/tau` as `../tau` beside Steno. The root `deno.json` includes
Core as a workspace member and links Tau locally, retaining versioned JSR dependencies.
Run `deno task check` from the repository root.

## Releasing packages

Steno is published as `@steno/steno`, Core from `packages/core` as `@steno/core`,
and Tau from its own repository as `@steno/tau`. Keep Core changes and their
Steno integration in the same PR. Core must not import Steno.

Before release, run these commands from the Steno repository root:

```sh
deno task check
deno task bench:check
```

For performance-sensitive changes, compare repeated before/after benchmarks on
the same machine and Deno version; passing absolute budgets alone does not prove parity.

Keep the full Tau commit SHA in the CI, real-sites, and registry workflows aligned
with the version in both Deno manifests. Core comes from the
same Steno checkout and needs no separate repository pin.

Update package versions, dependency specifiers, and the workspace lockfile together.
Publish prereleases in dependency order: Tau, Core, then Steno. Core can be published
with the manual `core` target in Steno's **Publish** workflow. Its JSR publishing
authorization must point to `stenopress/steno` for GitHub Actions publication.

After publishing Core and Tau, validate the candidate Steno package:

```sh
deno task check:registry
deno task test:registry
```

The registry tests remove local links and workspace membership from a temporary
installation and use a fresh Deno cache. They cover build, doctor, isolated plugins,
and the official themes. Steno's publishing workflow requires these checks.

After publishing a Steno prerelease, build an existing site using that exact JSR
version without local links. Compare its output with the stable version and preview
it before deployment. Repeat the checks for stable versions; retain the previous
site lockfile and deployment artifact for rollback.

### Filter cache behavior

Adding, replacing, or removing a custom filter invalidates the build cache.
Custom filter identities are process-local, so their disk caches are not reused
across processes. Unchanged built-in filters retain persistent caching. Replace
a custom filter when changing its captured configuration: mutations inside an
unchanged closure cannot be detected automatically.

Ensure you have the latest version of Deno installed. Once the repository is cloned, use the
following native tasks for development:

### Sandbox Development

Run the local CLI against the tracked blog in `integration/sites/blog`:

```sh
deno task dev
```

### Running the Test Suite

Always ensure all tests pass before submitting a pull request:

```sh
deno task test           # Unit tests: ./test.ts and ./src
deno task test:sites     # Builds real-world sample sites (integration/real_sites_test.ts)
deno task test:ecosystem # Official theme/plugin compatibility (integration/ecosystem_compat_test.ts)
deno task test:installed # Runs the CLI from a simulated `deno publish` (integration/installed_product_test.ts)
deno task test:all       # Unit, initializer, site, ecosystem, installed product and benchmark tests
```

`test:sites`, `test:ecosystem`, and `test:installed` build real projects end to end; expect them to
take longer than the unit suite.

### Static Analysis

Run the built-in linters and type checkers to enforce code quality:

```sh
deno lint
deno check mod.ts
deno task doc:check   # Lints public API doc comments with `deno doc --lint`
```

Run the CI quality checks locally, including Tau, Core and the initializer smoke tests.
Run `deno task bench:check` separately for performance budgets. CI also generates and uploads
a benchmark report.

```sh
deno task check
```

### Benchmarks

Changes to the parser, renderer, or build pipeline should not regress performance. See
[docs/benchmarks.md](docs/benchmarks.md) for the full methodology.

```sh
deno task bench         # Run the benchmark suite
deno task bench:check   # Assert performance budget thresholds
deno task bench:report  # Regenerate the published benchmark report
deno task bench:trends  # Compare recent benchmark runs
```

---

## Change Checklist

To maintain a clean codebase, please ensure your pull request adheres to these architectural
guidelines:

1. **Domain Ownership:** Place new logic in the smallest, most specific module that owns the
   responsibility.
2. **Test Coverage:** Add a focused test alongside the exact module or code path you modified.
   Changes to the isolated plugin protocol (`packages/core/src/isolated_protocol.ts`,
   `packages/core/src/isolated_worker.ts`) need coverage on both sides of the stdin/stdout boundary. Changes to the
   Tau parser or compiler should add or update a fixture in the [Tau fixture suite](https://github.com/stenopress/tau/tree/0.9.0/src/fixtures/tau).
3. **Strict Boundaries:** Prefer exporting contracts as explicit `type` definitions and keep runtime
   imports strictly one-way to prevent circular dependency issues.
4. **Code Formatting:** Run the repository formatter on your workspace before committing your changes:

```sh
deno task fmt
```
