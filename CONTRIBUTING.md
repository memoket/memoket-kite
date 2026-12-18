# Contributing to KITE

Thank you for contributing to KITE. Clear behavior, traceable evidence, and
reproducible evaluation take priority over expanding the API surface.

## Before you start

- Search [existing issues](https://github.com/memoket/memoket-kite/issues) before
  opening a new one.
- Use the appropriate form for a
  [bug](https://github.com/memoket/memoket-kite/issues/new?template=bug.yml),
  [feature request](https://github.com/memoket/memoket-kite/issues/new?template=feature.yml),
  or [benchmark discrepancy](https://github.com/memoket/memoket-kite/issues/new?template=reproduction.yml).
- Discuss public API or benchmark protocol changes in an issue before starting
  a large implementation.
- Report security vulnerabilities privately through
  [GitHub Security Advisories](https://github.com/memoket/memoket-kite/security/advisories/new).

## Development setup

```bash
python -m pip install -e ".[dev,benchmark,mcp]"
ruff check src tests benchmarks examples
ruff format --check src tests benchmarks examples
pytest
```

For offline tests, use a warm `tiktoken` cache for the encoder used by
`pipeline/ledger.py`. Pytest resolves the encoder before enabling its socket
guard. Tests that require exact counts cannot use the character estimate.

## Pull requests

- Keep each pull request focused and explain both the change and its motivation.
- Keep algorithm changes separate from mechanical cleanup and documentation.
- Add deterministic regression coverage for retrieval, trace, serialization,
  and public API changes.
- Update user-facing documentation when behavior or public APIs change.
- Do not introduce import-time file scans, environment mutations, network
  calls, or output.
- Keep all generated datasets, Codebooks, caches, results, and reports under
  `artifacts/`; never commit credentials or private absolute paths.
- Follow the [Python API](docs/api.md) and [shared memory tool contracts](docs/agent-memory.md#memory-tools). Discuss changes to either interface before implementing them.

## Benchmark and data changes

Benchmark claims must identify the exact dataset revision and SHA256, model IDs,
prompt/protocol changes, denominator, and local generated-artifact hashes.
Update the reproduction manifest and add an offline metric test. Do not compare
scores from different dataset revisions as if they were the same experiment.

Before adding any corpus or fixture, confirm that its license permits
redistribution. Official benchmark datasets and generated benchmark outputs
remain local under `artifacts/`; do not commit or upload them.

## Policy and conformance cases

Edit the policy, schema and cases in [`governance/`](governance/README.md),
then run `node governance/sync.mjs` to update the Python package data,
plugin display settings and TypeScript test fixtures. Run `kite policy test`.
Follow the [plugin contributor guide](plugins/README.md) to rebuild the
Codex bundle and run both host suites. CI checks the generated files with
`node governance/sync.mjs --check`. The
[cases guide](governance/cases/README.md) explains how to write a case and
build key placeholders.

## Security and privacy

Remove private conversational content from bug reports and fixtures. Report
vulnerabilities through the process in
[`SECURITY.md`](https://github.com/memoket/memoket-kite/blob/main/SECURITY.md).
