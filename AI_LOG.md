# AI_LOG

A truthful record of places where the AI assistant (Claude Code) was wrong, was corrected, or where a test, eval or tool caught a wrong assumption. Each entry gives what happened, how it was caught, and how it was fixed. Nothing here is invented; small slips are recorded too.

---

## 2026-12-10: Milestone (a), shell invocation of pnpm through a variable

- **What I did wrong:** corepack was available but pnpm was not installed globally, so I set `P="corepack pnpm@9.15.0"` and ran `$P add …`. The shell is zsh, which does **not** word-split unquoted variables the way bash does. zsh looked for a single command literally named `corepack pnpm@9.15.0`, and every install failed. In the same command, `@app/shared@workspace:*` was unquoted, and zsh treated `*` as a glob ("no matches found").
- **How it was caught:** the command output showed `command not found: corepack pnpm@9.15.0` and `no matches found`, and `package.json` still had no dependencies.
- **Fix:** created a tiny `pnpm` shim script (`exec corepack pnpm@9.15.0 "$@"`) on `PATH` and quoted workspace specifiers. The lesson is now in CLAUDE.md: if `pnpm` isn't installed, use `corepack pnpm`.
