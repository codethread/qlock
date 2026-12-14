# Qlock repository

- Keep qlock behavior and release history in this repository; `changelog.json` is the source of truth for generated `CHANGELOG.md`.
- For setup, review and trust the root `mise.toml`, then run `mise run` (or `mise run bootstrap`) to install locked dependencies with the pinned Bun version, generate the changelog, and build.
- Run full verification through `qlock exec --lock /tmp/agent-cpu.lock -w 180 -- bun run check`; focused tests can run directly.
- Use the Hub workspace selected by dev-host session routing for personal Work, Agents, and Mail.
