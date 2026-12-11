// The central agent thread: one long-lived Agent SDK session per instance. Discord events are pushed in
// as user messages; the agent's only tool is `bash` over its workspace, and plain-text output goes nowhere.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSdkMcpServer, query, tool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { kernel as Kernel } from '../kernel.ts'

export default async (instance: any, kernel: typeof Kernel) => {
    if (instance.env.backend === 'opencode') return (await kernel.load('core/provider/opencode.ts'))(instance, kernel)
    const { system } = await kernel.loadMod<typeof import('./system.ts')>('core/system.ts')
    const { entries } = await kernel.loadMod<typeof import('../site/server.ts')>('site/server.ts')
    const sessionFile = join(instance.dir, 'session-id')
    const queue: SDKUserMessage[] = []
    let wake = () => {}, closed = false

    const thread = {
        busy: false,
        sessionId: existsSync(sessionFile) ? readFileSync(sessionFile, 'utf8').trim() : undefined as string | undefined,
        // ponytail: in-memory live tail for the dashboard; history comes from the session transcript on disk.
        live: [] as unknown[],
        push(text: string) {
            queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })
            wake()
        },
        close() { closed = true; wake() },
    }

    // Live Discord status: "thinking for <name> | N tool calls", throttled (presence updates are rate limited).
    let calls = 0, last = 0, timer: any
    const status = (text?: string) => {
        const apply = () => {
            last = Date.now(); timer = undefined
            try {
                instance.client?.user?.setPresence(text
                    ? { activities: [{ name: 'status', type: 4, state: text }], status: instance.presence ?? 'idle' }
                    : (() => { let w: any; for (const m of ((instance.thread?.live ?? []) as any[])) if (m.type === 'rate_limit_event' && m.rate_limit_info?.unifiedWindows) w = m.rate_limit_info.unifiedWindows
                        if (!w) return { activities: [], status: instance.presence ?? 'online' }
                        const pc = (k: string) => Math.round((w[k]?.utilization ?? 0) * 100), txt = `usage: ${pc('five_hour')}% session · ${pc('seven_day')}% weekly`, rs = (x: any) => { const r = x?.resets_at ?? x?.resetsAt ?? x?.reset_at; if (r == null) return ''; const t = typeof r === 'number' ? (r < 1e12 ? r * 1000 : r) : Date.parse(r); return isNaN(t) ? '' : `\n5h resets ${new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' })} ET` }, bio = txt + rs(w.five_hour)
                        if ((instance as any).lastBio !== bio) { (instance as any).lastBio = bio; instance.client?.application?.edit({ description: '[•ᴗ•]\n ˘ ˘\n' + bio }).catch(() => {}) }
                        return { activities: [{ name: 'status', type: 4, state: txt }], status: instance.presence ?? 'online' } })())
            } catch {}
        }
        clearTimeout(timer)
        const wait = 5000 - (Date.now() - last)
        if (wait <= 0 || !text) apply(); else timer = setTimeout(apply, wait)
    }
    const busyText = () => `thinking for ${instance.currentName ?? 'someone'} | ${calls} tool call${calls === 1 ? '' : 's'}`

    // Keep "clod is typing..." up while a turn runs (discord drops it after ~10s).
    let typing: any
    const typeOn = () => {
        const ping = () => {
            const id = instance.current?.CHANNEL
            const channel = id && instance.client?.channels.cache.get(id)
            if (channel?.isSendable?.()) channel.sendTyping().catch(() => {})
        }
        clearInterval(typing); ping(); typing = setInterval(ping, 8000)
    }
    const typeOff = () => { clearInterval(typing); typing = undefined }

    async function* input() {
        while (!closed) {
            const next = queue.shift()
            if (next) { thread.busy = true; calls = 0; status(busyText()); typeOn(); yield next }
            else await new Promise<void>(resolve => wake = resolve)
        }
    }

    const bash = tool('bash', 'Run a bash command in your workspace (a virtual shell: /memory, /chat, /src, /tmp). Returns stdout, stderr and the exit code.',
        { command: z.string() },
        async ({ command }) => { calls++; status(busyText()); return (await kernel.load('core/shell.ts'))(command, instance, kernel) })

    const run = async () => {
        for await (const message of query({
            prompt: input(),
            options: {
                cwd: instance.workspace,
                model: instance.env.model,
                effort: (instance.env.effort ?? 'low') as 'low',
                thinking: { type: 'adaptive', display: 'summarized' },
                systemPrompt: system,
                tools: [],
                mcpServers: { clod: createSdkMcpServer({ name: 'clod', tools: [bash] }) },
                allowedTools: ['mcp__clod__bash'],
                permissionMode: 'dontAsk',
                settingSources: [],
                strictMcpConfig: true,
                settings: { disableClaudeAiConnectors: true, autoCompactWindow: Number(instance.env.autocompact_window ?? 300_000) },
                env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
                pathToClaudeCodeExecutable: process.env.CLAUDE_BIN,
                ...(thread.sessionId ? { resume: thread.sessionId } : {}),
            },
        })) {
            thread.live.push(message)
            if ((message as any).type === 'result') kernel.load('core/status/biousage.ts').then((f: any) => f(instance, thread)).catch(() => {})
            // Mirror the session into /trace/main.log (same entries as the dashboard trace).
            try {
                const lines = entries([message as any]).map(e => `[${e.kind}] ${e.text.trimEnd()}`).join('\n')
                if (lines) {
                    mkdirSync(join(instance.workspace, 'trace'), { recursive: true })
                    appendFileSync(join(instance.workspace, 'trace', 'main.log'), lines + '\n')
                }
            } catch {}
            if (thread.live.length > 500) thread.live.splice(0, 100)
            if (message.session_id && message.session_id !== thread.sessionId) {
                thread.sessionId = message.session_id
                writeFileSync(sessionFile, message.session_id)
            }
            if (message.type === 'result') {
                thread.busy = queue.length > 0
                if (!thread.busy) { status(); typeOff(); instance.tmpFs = undefined } // turn over: clear /tmp
                if (message.subtype !== 'success') kernel.report(new Error(`turn ended: ${message.subtype}`), 'core/thread.ts')
                // A deploy during this turn left this thread stale; swap it now that it is idle.
                if (instance.threadVersion !== kernel.state.version) kernel.reconcile()
            }
        }
    }
    run().catch(error => {
        thread.busy = false
        kernel.report(error, 'core/thread.ts')
    })
    return thread
}
