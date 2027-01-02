# Contributing to Steno

Thank you for helping build Steno. This guide covers how the project is laid out, how to work on it
locally, and what we expect from a pull request, so you can get moving quickly instead of guessing.

---

## Project architecture

Steno is split into clean, focused modules. Knowing where logic lives makes it much easier to write
code that's easy to find later:

```text
steno/
├── mod.ts               # Public SDK and CLI entrypoint
├── src/
│   ├── core/            # Config parsing, collection engines, and build orchestration
│   ├── plugins/         # Trusted and isolated plugin execution
│   ├── theme/            # Theme rendering runtime and Tau integrations
│   ├── utils/            # Parser utilities, CLI arguments, file systems, and dev servers
│   └── types.ts          # Shared public TypeScript type definitions and contracts
├── packages/             # Official themes and the init scaffolder
├── benchmarks/           # Benchmark suite, budgets, and report generation
└── integration/          # Example sites and ecosystem compatibility tests
```

---

## Local workflow

Install Deno and check out `stenopress/tau` at `../tau` beside Steno for the local workspace link.

### Sandbox development

Run the local CLI against the tracked blog in `integration/sites/blog`:

```sh
deno task dev
```

### Running the test suite

Run the full suite before you open a pull request:

```sh
deno task test           # Unit tests: ./test.ts and ./src
deno task test:sites     # Builds real-world sample sites (integration/real_sites_test.ts)
deno task test:ecosystem # Official theme/plugin compatibility (integration/ecosystem_compat_test.ts)
deno task test:installed # Runs the CLI from a simulated `deno publish` (integration/installed_product_test.ts)
deno task test:all       # Unit, initializer, site, ecosystem, installed product and benchmark tests
```

`test:sites`, `test:ecosystem`, and `test:installed` build real projects end to end, so give them
more time than the unit suite.

### Static analysis

Run the linters and type checker so obvious problems get caught before review:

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

If you're touching the parser, renderer, or build pipeline, make sure you haven't regressed
performance. See [docs/benchmarks.md](docs/benchmarks.md) for the full methodology.

```sh
deno task bench         # Run the benchmark suite
deno task bench:check   # Assert performance budget thresholds
deno task bench:report  # Regenerate the published benchmark report
deno task bench:trends  # Compare recent benchmark runs
```

---

## Change checklist

Before you open a pull request, run through this list:

1. **Domain ownership.** Put new logic in the smallest, most specific module that actually owns it -
   don't scatter it across layers that only touch it in passing.
2. **Test coverage.** Add a focused test alongside whichever module or code path you changed.
   Touching the isolated plugin protocol (`packages/core/src/isolated_protocol.ts`, `packages/core/src/isolated_worker.ts`)
   needs coverage on both sides of the stdin/stdout boundary. Touching the Tau parser or compiler
   should add or update a fixture in the [Tau fixture suite](https://github.com/stenopress/tau/tree/0.9.0/src/fixtures/tau).
3. **Strict boundaries.** Export contracts as explicit `type` definitions where you can, and keep
   runtime imports one-way so you don't end up with circular dependencies down the line.
4. **Code formatting.** Run the formatter before you commit:

```sh
deno task fmt
```
