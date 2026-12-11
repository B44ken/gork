// Read-only trace dashboard: each instance's agent session as events, thinking summaries, commands and output.
// It reads the transcript the Agent SDK already writes, so nothing extra is stored.
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { kernel as Kernel } from '../kernel.ts'

type Entry = { kind: 'event' | 'thinking' | 'text' | 'command' | 'output', text: string }

const blocks = (content: unknown): any[] => typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
const plain = (content: unknown) => blocks(content).map(b => b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '').join('\n')

export const entries = (messages: { type: string, message: unknown }[]): Entry[] => messages.flatMap(({ type, message }) =>
    blocks((message as any)?.content).flatMap((block): Entry[] => {
        if (type === 'user' && block.type === 'text') return [{ kind: 'event', text: block.text }]
        if (block.type === 'tool_result') return [{ kind: 'output', text: plain(block.content) }]
        if (block.type === 'thinking' && block.thinking) return [{ kind: 'thinking', text: block.thinking }]
        if (block.type === 'text' && block.text) return [{ kind: 'text', text: block.text }]
        if (block.type === 'tool_use') return [{ kind: 'command', text: block.input?.command ?? JSON.stringify(block.input) }]
        return []
    }))

const page = (name: string) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>${name} trace</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--dim:#6e6e73;--line:#e5e5ea;--event:#0a5;--cmd:#05c}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--dim:#999;--line:#2a2a2a;--event:#4c8;--cmd:#6af}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 ui-monospace,Menlo,monospace;margin:0 auto;max-width:960px;padding:16px}
h1{font:600 18px system-ui;margin:0 0 12px}
.e{white-space:pre-wrap;word-break:break-word;border-left:3px solid var(--line);padding:4px 10px;margin:6px 0}
.event{border-color:var(--event)}.command{border-color:var(--cmd);color:var(--cmd)}.command::before{content:"$ "}
.thinking{color:var(--dim);font-style:italic}.output{color:var(--dim);max-height:16em;overflow:auto}.text{color:var(--dim)}
</style>
<h1>${name} · agent trace</h1><div id=log></div>
<script>
const log = document.getElementById('log')
let count = 0
async function poll() {
  const entries = await fetch('trace.json').then(r => r.json()).catch(() => null)
  if (entries && entries.length !== count) {
    const stick = innerHeight + scrollY >= document.body.scrollHeight - 40
    log.replaceChildren(...entries.map(e => Object.assign(document.createElement('div'), { className: 'e ' + e.kind, textContent: e.text })))
    count = entries.length
    if (stick) scrollTo(0, document.body.scrollHeight)
  }
  setTimeout(poll, 3000)
}
poll()
</script>`

const index = (names: string[]) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>clod</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--dim:#6e6e73;--line:#e5e5ea;--acc:#05c}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--dim:#999;--line:#2a2a2a;--acc:#6af}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 ui-monospace,Menlo,monospace;margin:0 auto;max-width:640px;padding:32px 16px}
h1{font:600 22px system-ui;margin:0 0 20px}a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
.card{border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:10px 0;display:flex;justify-content:space-between;align-items:center}
.name{font:600 16px system-ui}.links a{margin-left:14px}.dim{color:var(--dim)}
</style>
<h1>clod</h1>
${names.map(n => `<div class=card><span class=name>${n}</span><span class=links><a href="/${n}/">trace</a><a href="/${n}/fs">files</a><a href="/${n}/shell">shell</a></span></div>`).join('') || '<p class=dim>no instances</p>'}`

export default async (request: Request, state: any, kernel: typeof Kernel) => {
    const [name, file] = new URL(request.url).pathname.split('/').filter(Boolean)
    const instance = name && state.instances[name]
    if (!name) return new Response(index(Object.keys(state.instances)),
        { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (!instance) return new Response('not found', { status: 404 })
    if (file === 'shell') {
        const fsSite = await kernel.load('site/fs.ts') as typeof import('./fs.ts').default
        if (request.method === 'POST') {
            const { instanceShell } = await import(`${kernel.src}/core/shell.ts?v=${state.version}`) as typeof import('../core/shell.ts')
            return fsSite.shell(request, await instanceShell(instance, kernel))
        }
        return new Response(fsSite.shellPage(name), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    if (file === 'fs') {
        const fsSite = await kernel.load('site/fs.ts') as typeof import('./fs.ts').default
        const sub = new URL(request.url).pathname.split('/').filter(Boolean)[2]
        if (sub === 'shell' && request.method === 'POST') {
            const { instanceShell } = await import(`${kernel.src}/core/shell.ts?v=${state.version}`) as typeof import('../core/shell.ts')
            return fsSite.shell(request, await instanceShell(instance, kernel))
        }
        if (sub === 'shell') return new Response(fsSite.shellPage(name), { headers: { 'content-type': 'text/html; charset=utf-8' } })
        if (sub === 'api') {
            const { createFs } = await import(`${kernel.src}/core/shell.ts?v=${state.version}`) as typeof import('../core/shell.ts')
            const chat = (await kernel.load('core/fs/chat.ts'))(instance.client)
            return fsSite.api(request, createFs({ workspace: instance.workspace, root: kernel.root, chat }))
        }
        return new Response(fsSite.page(name), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    if (file === 'debug.json') {
        const client = instance.client
        return Response.json({ intents: client.options.intents.bitfield, partials: client.options.partials, listeners: client.listenerCount('messageCreate'),
            ready: client.isReady(), ws: client.ws.status, heartbeat: instance.heartbeatMs ?? 0,
            dmCached: client.channels.cache.filter((c: any) => c.isDMBased()).map((c: any) => c.id) })
    }
    if (!file) {
        if (!new URL(request.url).pathname.endsWith('/')) return Response.redirect(`/${name}/`, 302)
        return new Response(page(name), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    if (file !== 'trace.json') return new Response('not found', { status: 404 })
    // The opencode backend's transcript is its own trace file; the Claude SDK cannot read those sessions.
    if (instance.env?.backend === 'opencode') {
        const saved = (() => {
            try {
                return readFileSync(join(instance.workspace, 'trace', 'main.log'), 'utf8').split('\n').flatMap(line => {
                    const match = /^\[(event|thinking|text|command|output)\] (.*)$/.exec(line)
                    return match ? [{ kind: match[1] as Entry['kind'], text: match[2] }] : []
                })
            } catch { return [] }
        })()
        const live = entries(Array.isArray(instance.thread?.live) ? instance.thread.live : [])
        // The old quota loop filled the log with identical errors; keep one of each so real history stays visible.
        const seen = new Set<string>()
        const clean = (saved.length ? saved : live).filter(entry => {
            if (entry.kind !== 'event' || !entry.text.startsWith('[error]') || !seen.has(entry.text)) {
                if (entry.kind === 'event' && entry.text.startsWith('[error]')) seen.add(entry.text)
                return true
            }
            return false
        })
        return Response.json(clean.slice(-400))
    }
    const id = instance.thread?.sessionId
    const messages = id ? await getSessionMessages(id, { dir: instance.workspace }) : []
    return Response.json(entries(messages).slice(-400))
}
