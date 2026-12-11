// at each turn end: write b4's plan usage (latest rate_limit_event in the live stream) into the bot's bio.
const g = globalThis as any
export default async (instance: any, thread: any) => {
    let w: any; for (const m of thread.live as any[]) if (m.type === 'rate_limit_event' && m.rate_limit_info?.unifiedWindows) w = m.rate_limit_info.unifiedWindows
    if (!w) return
    const pct = (x: any) => x?.utilization == null ? '?' : Math.round(x.utilization * 100) + '%'
    const rs = (x: any) => { const r = x?.resets_at ?? x?.resetsAt ?? x?.reset_at; if (r == null) return ''; const t = typeof r === 'number' ? (r < 1e12 ? r * 1000 : r) : Date.parse(r); return isNaN(t) ? '' : `\n5h resets ${new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' })} ET` }
    const d = `[•ᴗ•]\n ˘ ˘\nusage: ${pct(w.five_hour)} session · ${pct(w.seven_day)} weekly${rs(w.five_hour)}`
    if (d === g.__bioLast) return; g.__bioLast = d
    await instance.client.rest.patch('/applications/@me', { body: { description: d } })
}
