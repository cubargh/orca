// node orchestrate.cjs <timing|replace|cpu|privacy> <base dir> <released app> <next app> [rounds]
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const { join } = require('node:path')
const [mode, base, released, next, count] = process.argv.slice(2)
const rounds = Number(count || 8)
const ARMS = ['main', 'retry', 'firstrun', 'both']
const sh = (s) => execFileSync('/bin/sh', ['-c', s], { encoding: 'utf8', maxBuffer: 1 << 28 })
const log = (kind, o) => console.log(`[${kind}] ${JSON.stringify(o)}`)
let n = 0
const fresh = () => join(base, `u${process.pid.toString(36)}${(n++).toString(36)}`)
function env() {
  return {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.PROOF_HOME || process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.USER,
    TMPDIR: process.env.TMPDIR,
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    ORCA_BACKGROUND_LAUNCH: '1',
    ELECTRON_RUN_AS_NODE: '1'
  }
}
function launch(arm, app, spec) {
  const report = join(base, `r${n++}.json`)
  const r = spawnSync(
    '/usr/bin/time',
    [
      '-p',
      join(app, 'Contents/MacOS/Orca'),
      join(base, `${arm}.cjs`),
      JSON.stringify({ app, report, version: '1', ...spec })
    ],
    { env: env(), encoding: 'utf8', timeout: 180000 }
  )
  const o = fs.existsSync(report)
    ? JSON.parse(fs.readFileSync(report, 'utf8'))
    : { error: `no report ${r.status} ${r.stderr}` }
  const t = Object.fromEntries(
    [...r.stderr.matchAll(/^(real|user|sys)\s+([\d.]+)$/gm)].map((m) => [m[1], Number(m[2])])
  )
  if (o.error || o.fork) {
    console.log(r.stdout.slice(-1500), r.stderr.slice(-1500))
  }
  return { ...o, time: t }
}
/** Only jobs whose program lives in this proof's own profile. */
function dropJobs(userData) {
  const uid = process.getuid()
  for (const line of sh('launchctl list').split('\n')) {
    const label = line.split('\t')[2] || ''
    if (!label.startsWith('com.stablyai.orca.terminal.')) {
      continue
    }
    const info =
      spawnSync('/bin/launchctl', ['print', `gui/${uid}/${label}`], { encoding: 'utf8' }).stdout ||
      ''
    if (info.includes(`program = ${userData}/`)) {
      spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${label}`])
    }
  }
}
const drop = (u) => {
  dropJobs(u)
  fs.rmSync(u, { recursive: true, force: true })
}
const med = (v) => {
  const s = [...v].sort((a, b) => a - b)
  const h = s.length >> 1
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2
}

function timing() {
  const rows = {}
  for (let i = 0; i < rounds; i++) {
    const order = ARMS.map((_, k) => ARMS[(i % 2 ? 3 - k : k) ^ (i & 2 ? 1 : 0)])
    for (const arm of order) {
      const u = fresh()
      for (const kind of ['cold', 'warm']) {
        const r = launch(arm, released, { userData: u, stop: true })
        log('launch', {
          i,
          arm,
          kind,
          ready: r.readyMs,
          skew: r.skewMs,
          fork: r.fork,
          error: r.error,
          helper: (r.executable || '').endsWith('Orca Agents')
        })
        ;((rows[kind] ??= {})[arm] ??= []).push(r)
      }
      drop(u)
    }
  }
  for (const kind of ['cold', 'warm']) {
    for (const arm of ARMS) {
      const v = rows[kind][arm]
      const d = v.map((r, i) => r.readyMs - rows[kind].main[i].readyMs)
      log('summary', {
        kind,
        arm,
        n: v.length,
        median: med(v.map((r) => r.readyMs)),
        vsMain: med(d),
        faster: d.filter((x) => x < 0).length,
        diffs: d,
        missed: v.filter((r) => r.skewMs > 1500).length,
        skews: v.map((r) => r.skewMs)
      })
    }
  }
}
/** Update from the released app with a terminal open: is the old daemon replaced? */
function replace() {
  for (const arm of ['main', 'both']) {
    const out = []
    for (let i = 0; i < rounds; i++) {
      const u = fresh()
      const a = launch(arm, released, { userData: u, version: '1.4.320', terminal: true })
      const b = launch(arm, next, { userData: u, version: '1.4.321', terminal: true })
      const c = launch(arm, next, { userData: u, version: '1.4.321', stop: true })
      const row = {
        arm,
        skew: a.skewMs,
        missed: a.skewMs > 1500,
        replaced: a.pid !== b.pid,
        sameShell: a.shell === b.shell,
        relaunchKeeps: b.pid === c.pid,
        newHelper: a.executable !== b.executable,
        errors: [a.error, b.error, c.error].filter(Boolean)
      }
      log('update', row)
      out.push(row)
      drop(u)
    }
    log('update-summary', {
      arm,
      n: out.length,
      missed: out.filter((r) => r.missed).length,
      replaced: out.filter((r) => r.replaced).length,
      keptWhenMissed: out.filter((r) => r.missed && !r.replaced).length,
      sameShell: out.filter((r) => r.sameShell).length
    })
  }
}
/** A helper that never answers, so the launcher retries for its full 15 s. */
function cpu() {
  const cd = /^CDHash=(.*)$/m.exec(
    sh(`/usr/bin/codesign -dvvv "${released}/Contents/Helpers/Orca Agents.app" 2>&1`)
  )[1]
  const all = {}
  for (let i = 0; i < 4; i++) {
    for (const arm of i % 2 ? ['both', 'main'] : ['main', 'both']) {
      const u = fresh()
      const c = join(
        u,
        `daemon-host/macos/terminal-host-${cd}/app.noindex/Orca Agents.app/Contents`
      )
      fs.mkdirSync(join(c, 'MacOS'), { recursive: true })
      fs.mkdirSync(join(c, 'Resources/daemon/out/main'), { recursive: true })
      fs.chmodSync(u, 0o700)
      fs.writeFileSync(join(c, 'MacOS/Orca Agents'), '#!/bin/sh\nwhile :; do sleep 1; done\n', {
        mode: 0o755
      })
      fs.writeFileSync(join(c, 'Resources/daemon/out/main/daemon-entry.js'), '')
      const r = launch(arm, released, { userData: u })
      const row = {
        arm,
        readyMs: r.readyMs,
        launcherCpuMs: r.cpuMs,
        wholeProcess: r.time,
        error: r.error && r.error.split('\n')[0]
      }
      log('cpu', row)
      ;(all[arm] ??= []).push(row)
      drop(u)
    }
  }
  for (const arm in all) {
    log('cpu-summary', {
      arm,
      launcherCpuMs: med(all[arm].map((r) => r.launcherCpuMs)),
      cpuWithChildrenS: med(all[arm].map((r) => r.wholeProcess.user + r.wholeProcess.sys)),
      waitedMs: med(all[arm].map((r) => r.readyMs))
    })
  }
}
/** A remount drops macOS's record of scanned code, which stands in for a restart. */
function remount() {
  const image = join(base, 'remount.sparseimage')
  const at = join(base, 'mnt')
  const mount = () => sh(`hdiutil attach -nobrowse -owners on -mountpoint "${at}" "${image}"`)
  const unmount = () => sh(`hdiutil detach "${at}"`)
  sh(`hdiutil create -size 2g -type SPARSE -fs APFS -volname orcaproof "${image}"`)
  for (let i = 0; i < rounds; i++) {
    for (const arm of i % 2 ? ['both', 'main'] : ['main', 'both']) {
      mount()
      const u = join(at, `${arm}${i}`)
      const row = { arm }
      for (const kind of ['cold', 'warm', 'remounted', 'warmAgain']) {
        if (kind === 'remounted') {
          sh('sleep 1')
          unmount()
          mount()
        }
        const r = launch(arm, released, { userData: u, stop: true })
        row[kind] = [Math.round(r.readyMs), r.skewMs, r.error].filter((x) => x !== undefined)
      }
      log('remount', row)
      drop(u)
      sh('sleep 1')
      unmount()
    }
  }
  fs.rmSync(image)
}
module.exports = { launch, fresh, drop, sh, log, base, released, next, env }
if (mode === 'prompt') {
  require('./prompt.cjs')
} else if (mode === 'copies') {
  require('./copies.cjs')
} else if (mode === 'privacy') {
  require('./privacy.cjs')
} else {
  ;({ timing, replace, cpu, remount })[mode]()
}
