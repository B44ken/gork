# clod

a discord bot that is one long-running claude agent with a bash shell. old bot: `legacy` branch.

discord events get fed into a single agent session. its only tool is `bash`, a virtual
[just-bash](https://github.com/vercel-labs/just-bash) shell, so it does everything through files and commands:

```
/memory/AGENTS.md       how it works, who it is (LOCKED.md: rules it can't edit)
/memory/                notes, one file per user and channel
/src/src/core/command/  its commands: .sh scripts and .ts code, on PATH
/chat/                  discord as lazy read-only files: channel/<id>.md, attachments
/src/                   this repo
```

`discord <METHOD> <route> [json]` hits the whole REST API. it changes itself by editing `/src`;
saving any `.ts` under src/ auto-deploys (core/boot.ts watcher): typecheck, tests, then hot-reload of everything except `src/kernel.ts`,
which needs a restart. `kill -HUP <pid>` does the same deploy by hand.

## layout

```
src/kernel.ts          the only cold file: process, module loader, deploy
src/core/              boot, agent thread, shell, discord hooks, commands
src/site/              trace dashboard, file browser, web shell
```

modules reach each other through `kernel.load` / `kernel.loadMod`, which version-stamps the import
so a deploy picks up the new copy. a plain relative import inside a hot-reloaded module does not.

## running

```bash
bun install
bun start
```

needs `claude login` and an `instances.json`:

```json
{ "instances": [{ "name": "clod", "directory": "/path/to/instance" }] }
```

the instance dir holds `.env.local` (`DISCORD_TOKEN`, optional `EXA_API_KEY`) and gets a `workspace/`
from `template/` on first run. trace of what it's doing: http://localhost:6769
