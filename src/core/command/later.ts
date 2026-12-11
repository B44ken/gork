// later <delay> <note>: wake the agent after a delay with a `[later] <id>: <note>` event, so a turn
// never has to block on sleep (b4 2026-12-11). delay: 90, 90s, 15m, 2h. `later` lists pending
// wake-ups, `later cancel <id>` drops one. Timers live in memory and die on restart.
import { defineCommand } from 'just-bash'
import type { CommandContext } from '../shell.ts'

const UNIT: Record<string, number> = { s: 1, m: 60, h: 3600 }
const MAX_SECS = 7 * 24 * 3600

const parse = (text: string) => {
    const match = /^(\d+(?:\.\d+)?)([smh]?)$/.exec(text)
    return match ? Number(match[1]) * UNIT[match[2] || 's'] : NaN
}

const usage = 'usage: later <delay e.g. 90s|15m|2h> <note> · later (list) · later cancel <id>\n'

type Pending = { at: number, note: string, timer: ReturnType<typeof setTimeout> }

export default ({ instance }: CommandContext) => defineCommand('later', async args => {
    instance.later ??= { next: 1, pending: {} as Record<string, Pending> }
    const pending = instance.later.pending as Record<string, Pending>
    if (!args.length) {
        const rows = Object.entries(pending).map(([id, p]) => `${id}\t${new Date(p.at).toISOString()}\t${p.note}`)
        return { stdout: rows.length ? rows.join('\n') + '\n' : 'nothing pending\n', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'cancel') {
        const p = pending[args[1] ?? '']
        if (!p) return { stdout: '', stderr: `later: no pending id ${args[1] ?? ''}\n`, exitCode: 1 }
        clearTimeout(p.timer)
        delete pending[args[1]]
        return { stdout: `cancelled ${args[1]}\n`, stderr: '', exitCode: 0 }
    }
    const secs = parse(args[0])
    const note = args.slice(1).join(' ').trim()
    if (!(secs > 0) || secs > MAX_SECS || !note) return { stdout: '', stderr: usage, exitCode: 2 }
    const id = String(instance.later.next++)
    const at = Date.now() + secs * 1000
    const timer = setTimeout(() => {
        delete pending[id]
        instance.thread?.push(`[later] ${id}: ${note}`)
    }, secs * 1000)
    pending[id] = { at, note, timer }
    return { stdout: `later ${id} fires ${new Date(at).toISOString()}\n`, stderr: '', exitCode: 0 }
})
