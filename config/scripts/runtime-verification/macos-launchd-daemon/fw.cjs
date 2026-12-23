// node fv.cjs fl <dir> <1.4.320> <final> <rounds>; appbun = previous signed Bun build
const { join } = require('path'); const fs = require('fs'); const { spawnSync, execFileSync } = require('child_process')
const o = require('./orchestrate.fl.cjs'); const rounds = Number(process.argv[6]); const P = join(__dirname, '..')
const files = ['1MB', '8MB', '23MB'].map((n, k) => { const p = join(o.base, `f${n}`); if (!fs.existsSync(p)) fs.writeFileSync(p, Array.from({ length: [145000, 1000000, 2640000][k] }, (_, i) => i + 1).join('\n') + '\n'); return [n, p] })
const ARMS = [['node', 'before', o.next], ['node', 'after', o.next]]
const mem = (pid) => { const m = /Footprint: ([\d.]+) (\w)B/i.exec(spawnSync('footprint', [String(pid)], { encoding: 'utf8' }).stdout); return m && +(m[1] * ({ K: 1 / 1024, M: 1, G: 1024 })[m[2]]).toFixed(2) }
for (let i = 0; i < rounds; i++) for (let k = 0; k < 2; k++) {
  const [rt, when, app] = ARMS[i % 2 ? 1 - k : k]
  const u = o.fresh(); const spec = { userData: u, version: '1', runtime: rt }
  const cold = o.launch('drv', app, { ...spec, stop: true }); 
  // Both arms go through one wrapper, so only the takeover differs.
  for (const c of fs.readdirSync(join(u, 'daemon-host/macos')).filter((n) => n.startsWith('terminal-host-'))) { const h = join(u, 'daemon-host/macos', c, 'app.noindex/Orca Agents.app/Contents/MacOS/orca-terminal-host'); fs.renameSync(h, h + '.real'); fs.writeFileSync(h, `#!/bin/sh\nexec "$0.real" "$@"${when === 'before' ? ' --responsible-for-terminals' : ''}\n`, { mode: 0o755 }) }
  const a = o.launch('drv', app, { ...spec, terminal: true })
  if (a.error || cold.error) { console.log('[flood-error] ' + JSON.stringify([cold.error, a.error])); o.drop(u); continue }
  const d = join(u, 'daemon'); const v = /^daemon-v(\d+)\.pid$/.exec(fs.readdirSync(d).filter((n) => /^daemon-v\d+\.pid$/.test(n)).pop())[1]
  const host = JSON.parse(fs.readFileSync(join(d, 'pty-host-v2.pid'), 'utf8')).pid
  const cmd = (p) => execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(p)], { encoding: 'utf8' })
  const tag = { i, rt, when, ran: cmd(a.pid).includes('orca-internal-child') ? 'bun' : 'node', own: +/responsible=(\d+)/.exec(execFileSync(join(P, 'hv/csop'), [String(host)], { encoding: 'utf8' }))[1] === host, load: +require('os').loadavg()[0].toFixed(1), cold: cold.readyMs, warm: a.readyMs, daemonMb: mem(a.pid), hostMb: mem(host) }
  const r = spawnSync(join(o.next, 'Contents/MacOS/Orca'), [join(__dirname, 'flood.cjs'), JSON.stringify({ socket: join(d, `daemon-v${v}.sock`), token: join(d, `daemon-v${v}.token`), pid: a.pid, dir: u, files: files.slice(2), reps: 6, tag })], { env: o.env(), encoding: 'utf8', timeout: 400000 })
  console.log((r.stdout || '').trim() || '[flood-error] ' + r.status + r.stderr.slice(-400))
  console.log('[after] ' + JSON.stringify({ i, rt, when, daemonMb: mem(a.pid), hostMb: mem(host) }))
  const c = o.launch('drv', app, { ...spec, stop: true }); if (c.error) console.log('[flood-error] stop', c.error)
  o.drop(u)
}
