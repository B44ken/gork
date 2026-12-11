// The bash tool: a just-bash shell over the workspace (/), the bot's source (/src), Discord (/chat) and
// scratch space (/tmp). No real processes run; every command is either a just-bash builtin or src/core/command/*.ts.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Bash, InMemoryFs, MountableFs, ReadWriteFs, type CustomCommand, type IFileSystem } from 'just-bash'
import type { kernel as Kernel } from '../kernel.ts'

export type Image = { data: string, mimeType: string }
// What every command factory in src/core/command receives.
export type CommandContext = { instance: any, kernel: typeof Kernel, chat: { fs: unknown, source: import('./fs/chat.ts').Source }, images: Image[] }

const maxOutput = 30_000

// The agent's filesystem: workspace at /, /chat (Discord), /src (bot source), /tmp. Also used by the dashboard file browser.
export const createFs = ({ workspace, root, chat, tmp }: { workspace: string, root: string, chat: { fs: unknown }, tmp?: IFileSystem }) => new MountableFs({
    base: new ReadWriteFs({ root: workspace }),
    mounts: [
        { mountPoint: '/chat', filesystem: chat.fs as IFileSystem },
        { mountPoint: '/src', filesystem: new ReadWriteFs({ root }) },
        { mountPoint: '/tmp', filesystem: tmp ?? new InMemoryFs() },
    ],
})

export const createShell = ({ workspace, root, chat, commands, env, tmp }: {
    workspace: string, root: string, chat: { fs: unknown }, commands: CustomCommand[], env: Record<string, string>, tmp?: IFileSystem,
}) => new Bash({
    fs: createFs({ workspace, root, chat, tmp }),
    cwd: '/',
    env: { HOME: '/', PATH: '/src/src/core/command:/usr/bin', ...env },
    customCommands: commands,
    // ponytail: off because every command is trusted host code (discord.js, fetch, Bun.spawn) that needs
    // timers, network and processes. js-exec runs in QuickJS and curl is GET-only below; python stays disabled.
    // Revisit if those are ever enabled.
    // curl/wget: GET/HEAD/POST, no private/LAN ranges, 10 MB cap. js-exec: sandboxed QuickJS.
    network: { dangerouslyAllowFullInternetAccess: true, allowedMethods: ['GET', 'HEAD', 'POST'], denyPrivateRanges: true, maxResponseSize: 10 * 1024 * 1024, timeoutMs: 30_000 },
    javascript: true,
    defenseInDepth: false,
})

export const execute = async (bash: Bash, command: string, signal?: AbortSignal) => {
    try {
        const result = await bash.exec(command, signal ? { signal } : undefined)
        const out = `${result.stdout}${result.stderr}${result.exitCode ? `\n[exit ${result.exitCode}]` : ''}`
        return out.length > maxOutput ? `${out.slice(0, maxOutput)}\n[output truncated at ${maxOutput} characters]` : out || '[no output]'
    } catch (error) {
        // just-bash rejects instead of setting an exit code for some filesystem errors (e.g. writing into /chat).
        return `error: ${error instanceof Error ? error.message : String(error)}`
    }
}

// Builds the instance's shell with all custom commands; shared by the agent's bash tool and the dashboard web shell.
export const instanceShell = async (instance: any, kernel: typeof Kernel, images: Image[] = []) => {
    const chat = (await kernel.load('core/fs/chat.ts'))(instance.client)
    const context: CommandContext = { instance, kernel, chat, images }
    const files = readdirSync(join(kernel.src, 'core', 'command')).filter(file => file.endsWith('.ts'))
    const commands = await Promise.all(files.map(async file => (await kernel.load(`core/command/${file}`))(context) as CustomCommand))
    // /tmp lives on the instance for the whole agent turn; thread.ts drops it when the turn ends
    return createShell({ workspace: instance.workspace, root: kernel.root, chat, commands, env: instance.current ?? {}, tmp: instance.tmpFs ??= new InMemoryFs() })
}

export default async (command: string, instance: any, kernel: typeof Kernel, signal?: AbortSignal) => {
    const images: Image[] = []
    const bash = await instanceShell(instance, kernel, images)
    const text = await execute(bash, command, signal)
    return { content: [{ type: 'text' as const, text }, ...images.map(image => ({ type: 'image' as const, ...image }))] }
}
