// kill <job id...>: abort background jobs started with spawn.
import { defineCommand } from 'just-bash'
import type { CommandContext } from '../shell.ts'

export default ({ instance }: CommandContext) => defineCommand('kill', async args => {
    if (!args.length) return { stdout: '', stderr: 'usage: kill <job id...>\n', exitCode: 2 }
    const out = args.map(id => {
        const abort = instance.jobs?.aborts?.[id]
        if (!abort) return `kill: no job ${id}`
        abort.abort(new Error('killed by kill'))
        return `killed job ${id}`
    })
    return { stdout: out.join('\n') + '\n', stderr: '', exitCode: out.every(l => l.startsWith('killed')) ? 0 : 1 }
})
