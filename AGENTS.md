# AGENTS.md — Repository Working Rules

## Git & Pull Request Workflow (Mandatory)
- **Never commit or push directly to `main`.**
- All changes (features, bug fixes, refactors, documentation updates) must be made on a dedicated branch:
  - `feat/<short-slug>`
  - `fix/<short-slug>`
  - `chore/<short-slug>`
  - `docs/<short-slug>`
- Open a **Pull Request** targeting `main` with a clear summary and verification results. Merge only after review/checks pass.

## Pre-PR Verification
Before opening or updating a PR:
1. Run `npm run build` and `npm run typecheck`.
2. Run `npm run lint`.
3. Run relevant tests (`npx vitest run ...`), including regression suites when touching runner, policies, security, or UI server code.

## Security & Repository Hygiene
- Never commit API keys, tokens, personal URLs, local LAN/Tailscale IPs, `.gameplay-qa/`, `deliveries/`, `.pi-guard-cache/`, or `*.log` files.
- Keep all source code, documentation, templates, and commit messages in English (localized strings belong only in `src/ui/client/i18n.ts` and explicit language prompts).
- Preserve strict CSP (`default-src 'self'`; no external CDNs or inline scripts/styles) and GT-01..08 regression contracts.

## Local Development
- Start both the Worker and LAN Web UI in a single process with `npm run serve`.
