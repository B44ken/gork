// opencode backend: one long-lived `opencode acp` session per instance, with the bot's virtual bash tool
// exposed over MCP. Discord events are prompts; tools still run through shell.ts, so /chat, /memory and
// /src behave exactly as they do on the Claude backend.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v3'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { kernel as Kernel } from '../../kernel.ts'

// The bot's bash tool over Streamable HTTP. The random path keeps other local processes from reaching it.
const startTools = async (instance: any, kernel: typeof Kernel) => {
    const server = new McpServer({ name: 'clod', version: '1.0.0' })
    server.registerTool('bash', {
        description: 'Run a bash command in your workspace (a virtual shell: /memory, /chat, /src, /tmp). Returns stdout, stderr and the exit code.',
        inputSchema: { command: z.string() },
    } as any, async ({ command }: any) => await (await kernel.load('core/shell.ts'))(command, instance, kernel) as any)

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), enableJsonResponse: true })
    await server.connect(transport)
    const path = `/${crypto.randomUUID()}`
    const http = Bun.serve({
        hostname: '127.0.0.1', port: 0, idleTimeout: 255,
        fetch: request => new URL(request.url).pathname === path ? transport.handleRequest(request) : new Response(null, { status: 404 }),
    })
    return {
        url: `${http.url.origin}${path}`,
        close: () => { http.stop(true); void transport.close(); void server.close() },
    }
}

// The inline config below replaces opencode's own global one, so the provider the selected model needs
// (endpoint and credential included) is read from ~/.config/opencode at startup instead of being copied
// into this repo. Whichever key that config uses (`provider`, or V2's `providers`) is passed through as-is.
const globalProvider = (model: string): { key: 'provider' | 'providers', id: string, entry: Record<string, unknown> } | undefined => {
    const id = model.split('/')[0]
    const dir = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode')
    for (const name of ['opencode.json', 'opencode.jsonc']) {
        try {
            const cfg = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, any>
            for (const key of ['provider', 'providers'] as const) {
                const entry = cfg[key]?.[id]
                if (entry) return { key, id, entry }
            }
        } catch {}
    }
}

export default async (instance: any, kernel: typeof Kernel) => {
    const { system } = await kernel.loadMod<typeof import('../system.ts')>('core/system.ts')
    const { entries } = await kernel.loadMod<typeof import('../../site/server.ts')>('site/server.ts')
    const sessionFile = join(instance.dir, 'opencode-session-id')
    const queue: string[] = []
    const thread: any = {
        busy: false,
        sessionId: existsSync(sessionFile) ? readFileSync(sessionFile, 'utf8').trim() : undefined as string | undefined,
        live: [] as unknown[],
        push(text: string) { queue.push(text); wake() },
        // Errors belong in the trace, not in the prompt queue: a failed turn must not wake itself.
        report(text: string) { record({ type: 'user', message: { content: [{ type: 'text', text }] } }) },
        close() { closed = true; wake() },
    }
    let closed = false, wake = () => {}
    let child: ChildProcessWithoutNullStreams | undefined, tools: { url: string, close: () => void } | undefined
    let cwd = '', sessionId: string | undefined, reply = ''
    const calls = new Set<string>()
    const logged = new Set<string>()
    let toolCalls = 0, last = 0, timer: any, typing: any, request: ((method: string, params: object) => Promise<any>) | undefined

    const record = (message: any) => {
        thread.live.push(message)
        if (thread.live.length > 500) thread.live.splice(0, 100)
        try {
            const lines = entries([message]).map(entry => `[${entry.kind}] ${entry.text.trimEnd()}`).join('\n')
            if (lines) {
                mkdirSync(join(instance.workspace, 'trace'), { recursive: true })
                appendFileSync(join(instance.workspace, 'trace', 'main.log'), lines + '\n')
            }
        } catch {}
    }

    // Live Discord status: "thinking for <name> | N tool calls", throttled (presence updates are rate limited).
    const status = (text?: string) => {
        clearTimeout(timer)
        const apply = () => {
            last = Date.now(); timer = undefined
            try {
                instance.client?.user?.setPresence(text
                    ? { activities: [{ name: 'status', type: 4, state: text }], status: instance.presence ?? 'idle' }
                    : { activities: [], status: instance.presence ?? 'online' })
            } catch {}
        }
        const wait = 5000 - (Date.now() - last)
        if (wait <= 0 || !text) apply(); else timer = setTimeout(apply, wait)
    }
    const busyText = () => `thinking for ${instance.currentName ?? 'someone'} | ${toolCalls} tool call${toolCalls === 1 ? '' : 's'}`

    // Keep "clod is typing..." up while a turn runs (discord drops it after ~10s).
    const typeOn = () => {
        const ping = () => {
            const id = instance.current?.CHANNEL
            const channel = id && instance.client?.channels.cache.get(id)
            if (channel?.isSendable?.()) channel.sendTyping().catch(() => {})
        }
        clearInterval(typing); ping(); typing = setInterval(ping, 8000)
    }
    const typeOff = () => { clearInterval(typing); typing = undefined }

    const replyTo = async (id: number, result: object) => child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    const fail = (error: Error) => { kernel.report(error, 'core/provider/opencode.ts') }

    const handleUpdate = (update: any) => {
        const kind = update?.sessionUpdate
        if (kind === 'agent_message_chunk' && update.content?.type === 'text') reply += update.content.text
        if (kind === 'agent_thought_chunk' && update.content?.type === 'text' && update.content.text.trim())
            record({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: update.content.text }] } })
        if (kind !== 'tool_call' && kind !== 'tool_call_update') return
        const call = update.toolCall ?? update
        const id = String(call.toolCallId ?? '')
        // The initial tool_call often arrives before opencode fills in rawInput, so its title is just
        // the tool name (clod_bash). Defer logging until the real bash command shows up.
        const raw = call.rawInput ?? call.input ?? call.arguments
        let command = ''
        if (typeof raw === 'string') { try { command = JSON.parse(raw)?.command ?? '' } catch { command = '' } }
        else if (raw?.command) command = String(raw.command)
        if (kind === 'tool_call' && !calls.has(id)) { calls.add(id); toolCalls++; status(busyText()) }
        if (command && !logged.has(id)) {
            logged.add(id)
            record({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { command } }] } })
        }
        const text = Array.isArray(call.content)
            ? call.content.map((item: any) => item?.type === 'text' ? item.text : item?.type === 'content' ? item.content?.text : '').filter(Boolean).join('\n')
            : ''
        if (text.trim() && (call.status === 'completed' || call.status === 'failed'))
            record({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text }] }] } })
    }

    const run = async () => {
        cwd = mkdtempSync(join(tmpdir(), 'clod-opencode-'))
        tools = await startTools(instance, kernel)
        const model = instance.env.model ?? 'opencode/deepseek-v4.1-flash-free'
        const effort = instance.env.effort ?? 'high'
        // A private primary agent carries the bot's prompt and allows only its MCP tools, so opencode's
        // file, shell, and network tools stay denied. The MCP server lives in config (not session/new)
        // because only config can turn codemode off and expose the tools directly.
        const inherited = globalProvider(model)
        const config = {
            model,
            default_agent: 'clod',
            ...(inherited?.key === 'providers' ? { providers: { [inherited.id]: inherited.entry } } : {}),
            provider: {
                ...(inherited?.key === 'provider' ? { [inherited.id]: inherited.entry } : {}),
                vercel: {
                    name: 'Vercel AI Gateway',
                    options: { apiKey: process.env.AI_GATEWAY_API_KEY },
                    models: { 'alibaba/qwen4-35b-a3b': { name: 'Qwen 4 35B A3B' } },
                },
            },
            permissions: [
                { action: '*', resource: '*', effect: 'deny' },
                { action: 'clod_*', resource: '*', effect: 'allow' },
            ],
            agents: { clod: { mode: 'primary', model, system, permissions: [
                { action: '*', resource: '*', effect: 'deny' },
                { action: 'clod_*', resource: '*', effect: 'allow' },
            ] } },
            mcp: { servers: { clod: { type: 'remote', url: tools.url, oauth: false, codemode: false, headers: {} } } },
        }
        child = spawn(process.env.OPENCODE_BIN ?? 'opencode', ['acp'], {
            cwd, stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
        })
        const proc = child
        proc.stderr.pipe(process.stderr)
        const pending = new Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>()
        let nextId = 0
        const send = (message: object) => {
            try { child!.stdin.write(JSON.stringify(message) + '\n') }
            catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
        }
        proc.on('error', fail)
        proc.stdin.on('error', fail)
        proc.on('exit', code => { for (const call of pending.values()) call.reject(new Error(`opencode acp exited (${code ?? 'signal'})`)); pending.clear() })
        request = (method: string, params: object) => {
            const id = ++nextId
            return new Promise<any>((resolve, reject) => { pending.set(id, { resolve, reject }); send({ jsonrpc: '2.0', id, method, params }) })
        }
        createInterface({ input: proc.stdout }).on('line', line => {
            const message = JSON.parse(line)
            if (message.id !== undefined && message.method) {
                if (message.method === 'session/request_permission') {
                    const allowed = String(message.params?.toolCall?.name ?? '').startsWith('clod_')
                    const offer = message.params.options ?? []
                    const option = allowed
                        ? offer.find((option: any) => option.kind === 'allow_once') ?? offer.find((option: any) => option.kind === 'allow_always')
                        : offer.find((option: any) => option.kind === 'reject_once') ?? offer.find((option: any) => option.kind === 'reject_always')
                    if (option) return void replyTo(message.id, { outcome: { outcome: 'selected', optionId: option.optionId } })
                }
                return void send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `unsupported request: ${message.method}` } })
            }
            if (message.id !== undefined) {
                const call = pending.get(message.id)
                if (!call) return
                pending.delete(message.id)
                if (message.error) call.reject(new Error(message.error.message ?? 'opencode request failed'))
                else call.resolve(message.result)
                return
            }
            if (message.method === 'session/update' && !message.params?.update?._meta?.['opencode/child-session']) handleUpdate(message.params.update)
        })

        await request('initialize', { protocolVersion: 1, clientInfo: { name: 'clod', version: '1.0.0' }, clientCapabilities: {} })
        // Resume the previous opencode session when the ACP server supports it; otherwise start fresh.
        if (thread.sessionId) {
            try { await request('session/load', { sessionId: thread.sessionId, cwd, mcpServers: [] }); sessionId = thread.sessionId }
            catch { thread.sessionId = undefined }
        }
        if (!sessionId) {
            const session = await request('session/new', { cwd, mcpServers: [] })
            sessionId = session.sessionId
            thread.sessionId = sessionId
            writeFileSync(sessionFile, sessionId!)
        }
        const applied = await request('session/set_config_option', { sessionId, configId: 'model', value: model })
        if (!applied?.configOptions?.some((option: any) => option.id === 'model' && option.currentValue === model)) throw new Error(`opencode could not select ${model}`)
        // The model decides which effort levels exist; levels opencode does not offer are left alone.
        const offered = applied.configOptions.find((option: any) => option.id === 'effort')
        if (offered?.options?.some((option: any) => option.value === effort))
            await request('session/set_config_option', { sessionId, configId: 'effort', value: effort })

        while (!closed) {
            const text = await new Promise<string | undefined>(resolve => {
                const next = queue.shift()
                if (next !== undefined) return resolve(next)
                wake = () => { const item = queue.shift(); wake = () => {}; resolve(item) }
            })
            if (closed) break
            if (text === undefined) continue
            thread.busy = true; toolCalls = 0; calls.clear(); logged.clear(); reply = ''
            status(busyText()); typeOn()
            record({ type: 'user', message: { content: [{ type: 'text', text }] } })
            try {
                const result = await request!('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
                if (result.stopReason !== 'end_turn') throw new Error(`opencode turn ${result.stopReason}`)
                if (reply.trim()) record({ type: 'assistant', message: { content: [{ type: 'text', text: reply.trim() }] } })
            } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
            thread.busy = queue.length > 0
            if (!thread.busy) {
                status(); typeOff(); instance.tmpFs = undefined
                if (instance.threadVersion !== kernel.state.version) kernel.reconcile()
            }
        }
    }

    run().catch(error => { thread.busy = false; fail(error instanceof Error ? error : new Error(String(error))) })
        .finally(async () => {
            try { if (sessionId && child?.exitCode === null && request) await Promise.race([request('session/close', { sessionId }), Bun.sleep(1500)]) } catch {}
            try { child?.stdin.end() } catch {}
            try { child?.kill() } catch {}
            tools?.close()
            if (cwd) rmSync(cwd, { recursive: true, force: true })
        })
    return thread
}
