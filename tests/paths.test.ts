// Every module path handed to the kernel loader must exist. Moving files around broke dozens of
// these at once and nothing caught it until the bot refused to boot; this fails the deploy instead.
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const src = resolve(import.meta.dir, '..', 'src')

const sources = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return path.endsWith('.ts') ? [path] : []
})

// kernel.load('core/thread.ts'), kernel.loadMod('site/server.ts'),
// `${kernel.src}/core/shell.ts?v=…`, and the route table's `module: '…'`.
const patterns = [
    /kernel\.load(?:Mod)?\(\s*'([^']+)'/g,
    /\$\{kernel\.src\}\/([\w./-]+\.ts)/g,
    /\bmodule:\s*'([\w./-]+\.ts)'/g,
]

test('every module path handed to the loader exists', () => {
    const missing: string[] = []
    for (const file of sources(src)) {
        const text = readFileSync(file, 'utf8')
        for (const pattern of patterns) {
            for (const [, path] of text.matchAll(pattern)) {
                if (!existsSync(join(src, path))) missing.push(`${relative(src, file)} → ${path}`)
            }
        }
    }
    expect(missing).toEqual([])
})
