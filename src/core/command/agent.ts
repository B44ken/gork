// agent [-m haiku|sonnet|opus] [-f /file ...] '<prompt>': one-shot text subagent (b4 2026-12-11: "add subagent
// tooling"). No tools: it only sees the prompt, any -f files and stdin, and returns its answer on stdout.
// Cheap fan-out: `spawn 'agent -m haiku -f /tmp/chunk1 "find zingers" > /tmp/out1'` (max 5 spawn jobs).
import { decodeBytesToUtf8, defineCommand } from 'just-bash'
import { query } from '@anthropic-ai/claude-agent-sdk'
import type { CommandContext } from '../shell.ts'

const usage = "usage: agent [-m haiku|sonnet|opus] [-f /file ...] '<prompt>' (stdin is appended too)\n"
const MAX_CHARS = 600_000

export default ({ instance }: CommandContext) => defineCommand('agent', async (args, ctx) => {
    let model = 'haiku'
    const files: string[] = []
    const rest: string[] = []
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-m') model = args[++i] ?? model
        else if (args[i] === '-f') files.push(args[++i] ?? '')
        else rest.push(args[i])
    }
    const ask = rest.join(' ').trim()
    if (!ask || !['haiku', 'sonnet', 'opus'].includes(model)) return { stdout: '', stderr: usage, exitCode: 2 }
    const parts: string[] = []
    for (const f of files) {
        const path = ctx.fs.resolvePath(ctx.cwd, f)
        try { parts.push(`<file path="${path}">\n${await ctx.fs.readFile(path)}\n</file>`) }
        catch { return { stdout: '', stderr: `agent: can't read ${path}\n`, exitCode: 1 } }
    }
    const stdin = decodeBytesToUtf8(ctx.stdin).trim()
    if (stdin) parts.push(`<stdin>\n${stdin}\n</stdin>`)
    const prompt = [...parts, ask].join('\n\n')
    if (prompt.length > MAX_CHARS) return { stdout: '', stderr: `agent: input is ${prompt.length} chars, max ${MAX_CHARS}; split it\n`, exitCode: 1 }
    let out = '', err = ''
    try {
        for await (const m of query({
            prompt,
            options: {
                cwd: instance.workspace,
                model,
                systemPrompt: 'You are a helper subagent. Answer the request using only the given text. Be concise. Output only the answer.',
                tools: [],
                allowedTools: [],
                maxTurns: 1,
                permissionMode: 'dontAsk',
                settingSources: [],
                strictMcpConfig: true,
                env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
                pathToClaudeCodeExecutable: process.env.CLAUDE_BIN,
            },
        })) {
            const msg = m as any
            if (msg.type === 'result') {
                if (msg.subtype === 'success') out = msg.result ?? ''
                else err = `agent: ${msg.subtype}\n`
            }
        }
    } catch (e) {
        return { stdout: '', stderr: `agent: ${e instanceof Error ? e.message : String(e)}\n`, exitCode: 1 }
    }
    return { stdout: out.endsWith('\n') ? out : out + '\n', stderr: err, exitCode: err ? 1 : 0 }
})
