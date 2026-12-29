# antigravity-auto-archive

Cross-platform, zero-dependency Antigravity plugin that auto-archives inactive conversations after a customizable timeframe (default `7d`), using zero LLM tokens.

## Commands

- Run tests: `node --test tests/auto-archive.test.mjs`
- Validate plugin strictly: `agy plugin validate --strict .`
- Read-only preview (inside Antigravity shell): `node scripts/auto-archive.mjs preview`

## Rules

- Keep zero runtime npm dependencies and Node 18+ compatibility across macOS, Linux, and Windows.
- Never hardcode personal absolute paths, private conversation titles, or tokens.
- Never enable plugins by editing `~/.gemini/config/config.json`; guide users to `customization://auto-archive`.
