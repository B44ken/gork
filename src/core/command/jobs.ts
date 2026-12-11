// jobs: list running background jobs started with spawn.
import { defineCommand } from 'just-bash'
import type { CommandContext } from '../shell.ts'

export default ({ instance }: CommandContext) => defineCommand('jobs', async () => {
    const running = Object.entries(instance.jobs?.running ?? {}) as [string, string][]
    return { stdout: running.length ? running.map(([id, cmd]) => `${id}\t${cmd}`).join('\n') + '\n' : 'no jobs\n', stderr: '', exitCode: 0 }
})
