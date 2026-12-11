// Reconciles what should be running (instances.json) with what is running. Safe to call repeatedly:
// it reuses live clients, threads and the http server, and only replaces what is missing or stale.
import { cpSync, existsSync, readFileSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client, GatewayIntentBits, Partials } from 'discord.js'
import type { kernel as Kernel } from '../kernel.ts'

type K = typeof Kernel

const parseEnv = (file: string) => Object.fromEntries(readFileSync(file, 'utf8').split('\n')
    .map(line => line.trim()).filter(line => line && !line.startsWith('#') && line.includes('='))
    .map(line => {
        const index = line.indexOf('=')
        return [line.slice(0, index).trim().replace(/^export\s+/, ''), line.slice(index + 1).trim().replace(/^(['"])(.*)\1$/, '$2')]
    }))

// Idle heartbeat: when unaddressed messages have piled up, wake the agent to decide whether any deserve a reply.
export const heartbeat = (instance: any) => {
    const unseen = Object.entries<number>(instance.unseen ?? {}).filter(([, count]) => count > 0)
    if (!unseen.length || instance.thread?.busy) return false
    const where = unseen.map(([id, count]) => {
        const name = instance.client?.channels?.cache?.get?.(id)?.name
        return `${count} in ${name ? `#${name}` : 'a channel'} (${id})`
    }).join(', ')
    instance.unseen = {}
    instance.thread.push(`[event] heartbeat ${new Date().toISOString()}: ${where} since you were last addressed. Read /chat/channel/<id>.md and reply with \`discord POST /channels/<id>/messages\` to anything clearly relevant (ignore bots and anything you already answered). If nothing needs a reply, do nothing.`)
    return true
}

// The interval is rebuilt when the configured period changes; 0 or less disables it.
export const scheduleHeartbeat = (instance: any) => {
    const minutes = Number(instance.env?.heartbeat_minutes ?? 0)
    const ms = minutes > 0 ? Math.round(minutes * 60_000) : 0
    if (instance.heartbeatMs === ms) return
    if (instance.heartbeat) clearInterval(instance.heartbeat)
    instance.heartbeat = ms ? setInterval(() => heartbeat(instance), ms) : undefined
    instance.heartbeatMs = ms
}

// Auto-deploy: any .ts edit under src/ (kernel.ts excluded, it needs a restart) runs kernel.deploy()
// after a quiet period. deploy() typechecks and tests first, so broken edits never go live.
// Edits that land mid-deploy set dirty and trigger one more pass. A failure is reported once per
// distinct output. The watcher lives in state, so it is created once and survives reloads.
const QUIET_MS = 1_500
export const watchSrc = (state: any, kernel: K) => {
    if (state.srcWatcher) return
    let timer: ReturnType<typeof setTimeout> | undefined, dirty = false, running = false, last = ''
    const run = async () => {
        if (running) return
        running = true
        try {
            while (dirty) {
                dirty = false
                const out = await kernel.deploy()
                console.log('[autodeploy]', out.split('\n')[0])
                if (out.startsWith('deployed')) last = ''
                else if (out !== last) { last = out; kernel.report(out, 'autodeploy') }
            }
        } catch (error) { kernel.report(error, 'autodeploy') } finally { running = false }
    }
    state.srcWatcher = watch(kernel.src, { recursive: true }, (_event, file) => {
        const name = String(file ?? '')
        if (!name.endsWith('.ts') || name === 'kernel.ts') return
        dirty = true
        clearTimeout(timer)
        timer = setTimeout(run, QUIET_MS)
    })
}

export default async (state: any, kernel: K) => {
    const manifest = join(kernel.root, 'instances.json')
    const { instances } = JSON.parse(readFileSync(manifest, 'utf8')) as { instances: { name: string, directory: string }[] }

    for (const { name, directory } of instances) {
        const dir = resolve(kernel.root, directory)
        const instance = state.instances[name] ??= { name, dir, workspace: join(dir, 'workspace') }
        // config.json in the instance dir (preferred) overrides the legacy .env.local; both optional.
        // /src/config.json holds shared settings (untracked, local-only); per-instance secrets stay in the instance dir.
        const envFile = join(dir, '.env.local'), jsonFile = join(dir, 'config.json'), shared = join(kernel.root, 'config.json')
        instance.env = {
            ...(existsSync(envFile) ? parseEnv(envFile) : {}),
            ...(existsSync(shared) ? JSON.parse(readFileSync(shared, 'utf8')) as Record<string, string> : {}),
            ...(existsSync(jsonFile) ? JSON.parse(readFileSync(jsonFile, 'utf8')) as Record<string, string> : {}),
        }
        if (!existsSync(instance.workspace)) cpSync(join(kernel.root, 'template'), instance.workspace, { recursive: true })

        if (!instance.client) {
            const client = new Client({
                intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
                partials: [Partials.Channel],
                allowedMentions: { parse: [], repliedUser: false },
            })
            // Listeners resolve the hook on every event, so hook edits apply to the next message.
            client.on('messageCreate', message => kernel.load('core/hooks/message.ts')
                .then(hook => hook(message, instance, kernel)).catch(error => kernel.report(error, 'core/hooks/message.ts')))
            client.once('clientReady', () => console.log(`${name}: connected as ${client.user!.tag}`))
            instance.client = client
            await client.login(instance.env.DISCORD_TOKEN)
        }
        // Attached outside the block above so an already-running client gets it on deploy.
        if (!instance.rawHook) {
            instance.rawHook = (packet: unknown) => kernel.load('core/hooks/raw.ts')
                .then(hook => hook(packet, instance)).catch(error => kernel.report(error, 'core/hooks/raw.ts'))
            instance.client.on('raw', instance.rawHook)
        }

        // Edits that newly add a ping to the bot are handled like a fresh message (once per message id).
        if (!instance.updateHook) {
            instance.pingedEdits ??= new Set<string>()
            instance.updateHook = (old: any, msg: any) => {
                const me = instance.client.user
                if (!me || !msg?.mentions?.has?.(me) || msg.author?.id === me.id) return
                if (!old?.partial && old?.mentions?.has?.(me)) return
                if (Date.now() - (msg.createdTimestamp ?? 0) > 3_600_000 || instance.pingedEdits.has(msg.id)) return
                instance.pingedEdits.add(msg.id)
                kernel.load('core/hooks/message.ts').then(hook => hook(msg, instance, kernel)).catch(error => kernel.report(error, 'core/hooks/message.ts'))
            }
            instance.client.on('messageUpdate', instance.updateHook)
        }
        // A thread built from older code is swapped out between turns; the session itself is resumed.
        if (instance.threadVersion !== state.version && !instance.thread?.busy) {
            instance.thread?.close()
            instance.thread = await (await kernel.load('core/thread.ts'))(instance, kernel)
            instance.threadVersion = state.version
        }
        scheduleHeartbeat(instance)
    }

    watchSrc(state, kernel)

    const handler = await kernel.load('site/server.ts')
    const fetch = (request: Request) => handler(request, state, kernel)
    if (state.server) state.server.reload({ fetch })
    else {
        state.server = Bun.serve({ hostname: '0.0.0.0', port: Number(process.env.clod_PORT ?? 6769), fetch })
        console.log(`trace dashboard on http://localhost:${state.server.port}/`)
    }
}
