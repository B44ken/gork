// spawn [-t <secs>|none] '<bash>': run a command in the background (host side). Returns a job id at once; output goes to
// /trace/spawn/<id>.log and a `[job] <id> done` event wakes the agent when it finishes. Default timeout 300s.
// ("bg" is a just-bash builtin, so it can't be overridden.)
// ponytail: jobs live in memory and die on restart; max 5 running.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineCommand } from 'just-bash'
import type { CommandContext } from '../shell.ts'

const maxJobs = 5, defaultSecs = 300

export default ({ instance, kernel }: CommandContext) => defineCommand('spawn', async args => {
    let secs: number | null = defaultSecs
    if (args[0] === '-t') {
        const t = args[1]
        secs = t === 'none' ? null : Number(t)
        if (secs !== null && !(secs > 0)) return { stdout: '', stderr: 'spawn: -t takes seconds or none\n', exitCode: 2 }
        args = args.slice(2)
    }
    const command = args.join(' ')
    if (!command) return { stdout: '', stderr: "usage: spawn [-t <secs>|none] '<command>'\n", exitCode: 2 }
    instance.jobs ??= { next: 1, running: {} as Record<string, string> }
    if (Object.keys(instance.jobs.running).length >= maxJobs) return { stdout: '', stderr: `spawn: ${maxJobs} jobs already running\n`, exitCode: 1 }
    const id = String(instance.jobs.next++)
    instance.jobs.running[id] = command
    const dir = join(instance.workspace, 'trace', 'spawn')
    mkdirSync(dir, { recursive: true })
    const log = join(dir, `${id}.log`)
    writeFileSync(log, `$ ${command}\n`)
    const abort = new AbortController()
    instance.jobs.aborts ??= {}
    instance.jobs.aborts[id] = abort
    const timer = secs === null ? undefined : setTimeout(() => abort.abort(new Error(`timed out after ${secs}s`)), secs * 1000)
    const run = (async () => {
        const shell = await kernel.load('core/shell.ts')
        const result = await shell(command, instance, kernel, abort.signal) as { content: { type: string, text?: string }[] }
        return result.content.filter(c => c.type === 'text').map(c => c.text).join('')
    })()
    run.then(out => out, error => `error: ${error instanceof Error ? error.message : String(error)}`).then(out => {
        clearTimeout(timer)
        if (abort.signal.aborted) out += `
[killed: ${abort.signal.reason instanceof Error ? abort.signal.reason.message : 'killed'}]`
        writeFileSync(log, `$ ${command}\n${out}`)
        delete instance.jobs.running[id]
        delete instance.jobs.aborts?.[id]
        const preview = out.length > 1500 ? out.slice(0, 1500) + '\n[...see log]' : out
        instance.thread?.push(`[job] ${id} done: ${command}\nlog: /trace/spawn/${id}.log\n${preview}`)
    })
    return { stdout: `job ${id} started (timeout ${secs === null ? 'none' : secs + 's'}), log: /trace/spawn/${id}.log\n`, stderr: '', exitCode: 0 }
})
