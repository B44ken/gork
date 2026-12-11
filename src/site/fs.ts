// Dashboard file browser over the agent's own virtual filesystem (same view as its bash: /, /chat, /src, /tmp).
// No auth by owner's choice. Paths can't leave the mounts because the fs itself is rooted (ReadWriteFs).
import type { Bash, IFileSystem } from 'just-bash'

// Web shell: runs one command in the instance's virtual bash. cwd is carried by the client; a marker line reports the new cwd and exit code.
export const shell = async (request: Request, bash: Bash) => {
    const { command = '', cwd = '/' } = await request.json().catch(() => ({})) as { command?: string, cwd?: string }
    const marker = '@@clod-cwd@@'
    try {
        const result = await bash.exec(`${command}\n__rc=$?\necho "${marker}$PWD:$__rc"\nexit $__rc`, { cwd: String(cwd) })
        const found = result.stdout.lastIndexOf(marker)
        const tail = found < 0 ? '' : result.stdout.slice(found + marker.length).trim()
        const split = tail.lastIndexOf(':')
        return Response.json({ stdout: found < 0 ? result.stdout : result.stdout.slice(0, found), stderr: result.stderr,
            exitCode: found < 0 ? result.exitCode : Number(tail.slice(split + 1)), cwd: found < 0 ? cwd : tail.slice(0, split) })
    } catch (error) {
        return Response.json({ stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: 1, cwd })
    }
}

export const api = async (request: Request, fs: IFileSystem) => {
    const path = fs.resolvePath('/', new URL(request.url).searchParams.get('path') ?? '/')
    try {
        if (request.method === 'GET') {
            if ((await fs.stat(path)).isDirectory) {
                const names = await fs.readdir(path)
                const dir = await Promise.all(names.map(async name => ({ name, dir: (await fs.stat(fs.resolvePath(path, name)).catch(() => null))?.isDirectory ?? false })))
                return Response.json({ dir: dir.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)) })
            }
            return Response.json({ text: await fs.readFile(path) })
        }
        if (request.method === 'PUT') {
            await fs.mkdir(path.replace(/\/[^/]*$/, '') || '/', { recursive: true })
            await fs.writeFile(path, await request.text())
            return Response.json({ ok: true })
        }
        if (request.method === 'DELETE') {
            await fs.rm(path, { recursive: true })
            return Response.json({ ok: true })
        }
        return new Response('method not allowed', { status: 405 })
    } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 400 })
    }
}

export const page = (name: string) => String.raw`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>${name} fs</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--dim:#6e6e73;--line:#e5e5ea;--acc:#05c}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--dim:#999;--line:#2a2a2a;--acc:#6af}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 ui-monospace,Menlo,monospace;margin:0;display:flex;height:100vh}
#side{width:260px;border-right:1px solid var(--line);overflow:auto;padding:10px}#main{flex:1;display:flex;flex-direction:column;padding:10px;min-width:0}
a{color:var(--acc);cursor:pointer;display:block;text-decoration:none}a.d::after{content:"/"}
textarea,#view{flex:1;background:#14161a;color:#d4d7dd;font:inherit;border:1px solid var(--line);padding:8px;resize:none;margin:0;overflow:auto;min-height:0}
#view{white-space:pre;tab-size:4}#ed,.hide{display:none}
.k{color:#c586c0}.s{color:#ce9178}.c{color:#6a9955;font-style:italic}.n{color:#b5cea8}.h{color:#569cd6;font-weight:600}
#bar{display:flex;gap:8px;align-items:center;margin-bottom:8px}#path{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}button{font:inherit}
#term{margin-top:8px;border:1px solid var(--line);background:#14161a;color:#d4d7dd;display:flex;flex-direction:column;height:240px}
#out{flex:1;overflow:auto;margin:0;padding:6px 8px;white-space:pre-wrap;word-break:break-word}#out .err{color:#f48771}#out .cmd{color:#6af}#out .rc{color:#999}
#sh{display:flex;border-top:1px solid var(--line)}#sh span{padding:4px 0 4px 8px;color:#6af}#cmd{flex:1;background:none;border:0;color:inherit;font:inherit;padding:4px 8px;outline:0}
</style>
<div id=side><b id=cwd></b><div id=list></div><p><a id=nf>+ new file</a></div>
<div id=main><div id=bar><button id=back title="parent directory">&larr; back</button><span id=path>pick a file</span><span id=msg></span><button id=edit>edit</button><button id=save>save</button><button id=del>delete</button></div>
<pre id=view></pre><textarea id=ed spellcheck=false></textarea>
<div id=term><pre id=out></pre><form id=sh><span id=ps></span><input id=cmd autocomplete=off spellcheck=false placeholder="run a command"></form></div></div>
<script>
const $ = id => document.getElementById(id)
// The instance root, so the browser works from /name/fs and /name/fs/ alike.
const root = '/' + location.pathname.split('/').filter(Boolean)[0]
const api = p => root + '/fs/api?path=' + encodeURIComponent(p)
let cwd = '/', file = null
// Tiny syntax highlighter: comments, strings, numbers, keywords (ts/js/json/md/sh). Builds DOM nodes, so no HTML escaping needed.
const kw = {
  js: 'abstract as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of private protected public readonly return static super switch this throw true try type typeof undefined var void while yield',
  sh: 'if then else elif fi for while until do done case esac in function select time return exit break continue export local readonly declare unset set shift echo cd true false',
  json: 'true false null', md: ''
}
const langOf = p => { const e = (p.split('.').pop() || '').toLowerCase(); return /^(ts|tsx|js|jsx|mjs|cjs)$/.test(e) ? 'js' : e === 'json' ? 'json' : e === 'md' ? 'md' : /^(sh|bash|zsh)$/.test(e) ? 'sh' : 'plain' }
const rules = {
  js: [/\/\/.*|\/\*[\s\S]*?\*\//, /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/],
  json: [/(?!)/, /"(?:\\.|[^"\\\n])*"/],
  sh: [/(?:^|\s)#.*/, /"(?:\\.|[^"\\])*"|'[^']*'/],
  md: [/<!--[\s\S]*?-->/, /\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60\n]+\x60/]
}
function highlight(text, lang) {
  const out = document.createDocumentFragment(), add = (t, c) => { if (!t) return; if (!c) return out.append(t); out.append(Object.assign(document.createElement('span'), { className: c, textContent: t })) }
  if (!rules[lang] || text.length > 300000) return add(text), out
  const words = kw[lang] ? new RegExp('^(?:' + kw[lang].split(' ').join('|') + ')') : null
  const re = new RegExp('(' + rules[lang][0].source + ')|(' + rules[lang][1].source + ')|(\\b\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?\\b|\\b0x[0-9a-f]+\\b)|(^#{1,6} .*$)|([A-Za-z_$][\\w$]*)', 'gim')
  let last = 0
  for (const m of text.matchAll(re)) {
    add(text.slice(last, m.index)); last = m.index + m[0].length
    if (m[1]) add(m[0], 'c'); else if (m[2]) add(m[0], 's'); else if (m[3]) add(m[0], 'n')
    else if (m[4]) add(m[0], lang === 'md' ? 'h' : ''); else add(m[0], lang !== 'md' && words?.test(m[0]) ? 'k' : '')
  }
  add(text.slice(last)); return out
}
const parent = p => p.replace(/\/[^/]*\/?$/, '') + '/'
const mode = edit => { $('ed').style.display = edit ? 'block' : 'none'; $('view').style.display = edit ? 'none' : 'block'; $('edit').textContent = edit ? 'view' : 'edit' }
// View state lives in history: {dir, file}. go() renders it; push=true adds a history entry.
async function go(dir, f, push) {
  if (push) history.pushState({ dir, file: f }, '', '')
  await ls(dir); if (f) await open(f); else { file = null; $('path').textContent = 'pick a file'; $('ed').value = ''; $('view').replaceChildren() }
}
async function ls(dir) {
  const r = await fetch(api(dir)).then(r => r.json()); cwd = dir; $('cwd').textContent = dir
  const up = dir === '/' ? [] : [Object.assign(document.createElement('a'), { textContent: '..', className: 'd', onclick: () => go(parent(dir.replace(/\/$/, '') + '/x'), null, true) })]
  $('list').replaceChildren(...up, ...r.dir.map(e => Object.assign(document.createElement('a'), { textContent: e.name, className: e.dir ? 'd' : '',
    onclick: () => e.dir ? go(dir + e.name + '/', null, true) : go(dir, dir + e.name, true) })))
}
async function open(p) {
  const r = await fetch(api(p)); if (!r.ok) return msg(await r.text())
  file = p; $('path').textContent = p; const text = (await r.json()).text; $('ed').value = text; $('view').replaceChildren(highlight(text, langOf(p))); mode(false); msg('')
}
const msg = t => $('msg').textContent = t
$('back').onclick = () => file ? go(cwd, null, true) : cwd !== '/' && go(parent(cwd.replace(/\/$/, '') + '/x'), null, true)
$('edit').onclick = () => { if (file) mode($('ed').style.display === 'none') }
addEventListener('popstate', e => go(e.state?.dir ?? '/', e.state?.file ?? null, false))
$('save').onclick = async () => { if (!file) return; const r = await fetch(api(file), { method: 'PUT', body: $('ed').value }); msg(r.ok ? 'saved ' + new Date().toLocaleTimeString() : await r.text()); $('view').replaceChildren(highlight($('ed').value, langOf(file))); ls(cwd) }
$('del').onclick = async () => { if (!file || !confirm('delete ' + file + '?')) return; await fetch(api(file), { method: 'DELETE' }); go(cwd, null, false); }
$('nf').onclick = () => { const n = prompt('new file path', cwd); if (n) { file = n; $('path').textContent = n; $('ed').value = ''; mode(true); msg('unsaved') } }
addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); $('save').click() } })
// Web shell: each command runs in the instance's virtual bash; cwd is kept client-side and sent with every command.
let shcwd = '/'; const hist = []; let hi = 0
const line = (t, c) => { $('out').append(Object.assign(document.createElement('span'), { className: c, textContent: t })); $('out').scrollTop = 1e9 }
const prompt_ = () => $('ps').textContent = shcwd + ' $ '
$('sh').onsubmit = async e => {
  e.preventDefault(); const command = $('cmd').value; if (!command.trim()) return
  hist.push(command); hi = hist.length; $('cmd').value = ''; line(shcwd + ' $ ' + command + '\n', 'cmd')
  const r = await fetch(root + '/fs/shell', { method: 'POST', body: JSON.stringify({ command, cwd: shcwd }) }).then(r => r.json()).catch(err => ({ stderr: String(err), exitCode: 1, cwd: shcwd }))
  if (r.stdout) line(r.stdout, ''); if (r.stderr) line(r.stderr, 'err'); if (r.exitCode) line('[exit ' + r.exitCode + ']\n', 'rc')
  shcwd = r.cwd; prompt_(); ls(cwd)
}
$('cmd').onkeydown = e => { if (e.key === 'ArrowUp' && hi > 0) $('cmd').value = hist[--hi]; else if (e.key === 'ArrowDown') $('cmd').value = hist[++hi] ?? (hi = hist.length, '') }
prompt_(); mode(false)
history.replaceState({ dir: '/', file: null }, '')
go('/', null, false)
</script>`

export default { api, page, shell, get shellPage() { return shellPage } }
export const shellPage = (name: string) => String.raw`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${name} shell</title>
<style>body{margin:0;background:#111;color:#ddd;font:14px ui-monospace,monospace;display:flex;flex-direction:column;height:100vh}#o{flex:1;overflow:auto;padding:10px;white-space:pre-wrap}.e{color:#f77}.p{color:#7cf}form{display:flex;border-top:1px solid #333}#c{flex:1;background:#111;color:#ddd;border:0;padding:10px;font:inherit;outline:0}</style>
<div id=o></div><form id=f><span class=p id=pr style="padding:10px"></span><input id=c autofocus autocomplete=off></form>
<script>let cwd='/',h=[],hi=0;const root='/'+location.pathname.split('/').filter(Boolean)[0],o=document.getElementById('o'),c=document.getElementById('c'),pr=document.getElementById('pr');const P=()=>pr.textContent=cwd+' $';P()
const add=(t,k)=>{const d=document.createElement('div');if(k)d.className=k;d.textContent=t;o.append(d);o.scrollTop=o.scrollHeight}
document.getElementById('f').onsubmit=async e=>{e.preventDefault();const command=c.value;if(!command)return;h.push(command);hi=h.length;c.value='';add(cwd+' $ '+command,'p')
if(command==='clear'){o.innerHTML='';return}
try{const r=await(await fetch(root+'/shell',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command,cwd})})).json();if(r.stdout)add(r.stdout.replace(/\n$/,''));if(r.stderr)add(r.stderr.replace(/\n$/,''),'e');if(r.exitCode)add('[exit '+r.exitCode+']','e');if(r.cwd)cwd=r.cwd;P()}catch(x){add(String(x),'e')}}
c.onkeydown=e=>{if(e.key==='ArrowUp'&&hi>0){c.value=h[--hi];e.preventDefault()}if(e.key==='ArrowDown'){hi=Math.min(h.length,hi+1);c.value=h[hi]??''}}</script>`
