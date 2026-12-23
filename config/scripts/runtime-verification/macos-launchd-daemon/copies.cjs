// CI only: grants permissions to the real Orca identity once, then updates from 1.4.320 and back.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
const { sh, log, base, released, next, env, drop } = require('./orchestrate.cjs')
const LSR =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
const SYS = '/Library/Application Support/com.apple.TCC/TCC.db',
  USER = join(homedir(), 'Library/Application Support/com.apple.TCC/TCC.db')
const sql = (db, q) => execFileSync('sudo', ['/usr/bin/sqlite3', db, q], { encoding: 'utf8' })
const blob = (t) => {
  const r = sh(`/usr/bin/codesign -d -r- "${t}" 2>/dev/null`).split('designated => ')[1].trim()
  const f = join(base, 'csreq.bin')
  execFileSync('/usr/bin/csreq', ['-r', `=${r}`, '-b', f])
  return fs.readFileSync(f).toString('hex')
}
const rows = () =>
  [SYS, USER].flatMap((db) =>
    sql(
      db,
      "SELECT service, client, auth_value, hex(csreq) FROM access WHERE client LIKE '%orca%' ORDER BY 1,2;"
    )
      .split('\n')
      .filter(Boolean)
  )
const login = () => {
  const d = sh('sudo /usr/bin/sfltool dumpbtm')
  assert.match(d, /Records for UID/)
  return d
    .split('\n')
    .filter((l) => /orca/i.test(l))
    .map((l) => l.trim())
    .sort()
}
const installed = '/Applications/Orca.app',
  probe = join(base, 'probe')
let k = 0
/** The app runs as its own launchd job, so macOS does not judge it as the CI runner. */
function asApp(arm, layout, spec) {
  sh(
    `rm -rf "${installed}"; cp -cR "${layout}" "${installed}"; ${LSR} -f "${installed}"`
  )
  const report = join(base, `p${k}.json`),
    label = `orca-proof.${process.pid}.${k++}`,
    plist = `${report}.plist`
  fs.writeFileSync(
    plist,
    JSON.stringify({
      Label: label,
      RunAtLoad: true,
      EnvironmentVariables: env(),
      StandardErrorPath: `${report}.log`,
      StandardOutPath: `${report}.log`,
      ProgramArguments: [
        join(installed, 'Contents/MacOS/Orca'),
        join(base, `${arm}.cjs`),
        JSON.stringify({ app: installed, report, probe, terminal: true, ...spec })
      ]
    })
  )
  const g = `gui/${process.getuid()}`
  sh(`plutil -convert xml1 "${plist}"; launchctl bootstrap ${g} "${plist}"`)
  for (let i = 0; i < 240 && !fs.existsSync(report); i++) {
    sh('sleep 0.5')
  }
  sh(`sleep 1; launchctl bootout ${g}/${label} 2>/dev/null || true`)
  assert(fs.existsSync(report), fs.readFileSync(`${report}.log`, 'utf8').slice(-2000))
  return JSON.parse(fs.readFileSync(report, 'utf8'))
}
sh(`swiftc -O -o "${probe}" "${process.env.PROBE_SOURCE}"`)
for (const a of [released, next]) {
  sh(`${LSR} -u "${a}" || true`)
}
const older = join(base, 'older/Orca.app')
const APPS = { new: next, mid: older, '1.4.320': released }
for (const a of [older]) sh(`${LSR} -u "${a}" || true`)
sh(`mkdir -p ~/Desktop ~/Documents ~/Downloads; cp ${process.env.ACC} ${base}/acc.sh`)
const orca = blob(released)
assert.equal(orca, blob(next)); assert.equal(orca, blob(older))
const grant = (o) => {
  for (const [svc, v] of Object.entries(o)) {
    const db = ['ScreenCapture', 'SystemPolicyAllFiles'].includes(svc) ? SYS : USER
    sql(db, `INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, flags, indirect_object_identifier) VALUES ('kTCCService${svc}', 'com.stablyai.orca', 0, ${v}, 4, 1, X'${orca}', 0, 'UNUSED')`)
  }
  sh('sudo killall tccd || true; sleep 2')
}
const F = { SystemPolicyAllFiles: 0, SystemPolicyDesktopFolder: 2, SystemPolicyDocumentsFolder: 0, SystemPolicyDownloadsFolder: 2, Microphone: 2, ScreenCapture: 2 }
let ver = 400
function scenario(name, f) {
  const u = `${base}/v${k++}`
  const step = (label, app, touch, extra = {}) => {
    const r = asApp('drv', APPS[app], { userData: u, version: extra.same ? `1.4.${ver}` : `1.4.${++ver}`, access: `${base}/acc.sh`, touch, ...extra })
    log('copy', { name, label, app, daemon: r.pid, ran: r.ran, host: r.host, cleanup: r.cleanup, access: r.access, error: r.error })
    return r
  }
  const remove = (r) => { const d = `${u}/daemon-host/macos/terminal-host-${r.host.copy}`; const full = sh(`ls -d ${d}*`).trim(); sh(`rm -rf "${full}"`); log('deleted', { name, copy: r.host.copy, left: sh(`ls ${u}/daemon-host/macos`).trim().split('\n') }) }
  try { f(step, remove) } catch (e) { log('scenario-error', { name, e: String(e.stack).slice(0, 600) }) }
  try { step('stop', 'new', '', { same: true, stop: true }) } catch {}
  drop(u)
}
for (const [first, second, third] of [['new', 'mid', '1.4.320'], ['1.4.320', 'mid', 'new']]) {
  const T = `host from ${first}: `
  for (const [kind, grants, touch, late] of [['folders', F, 'desk docs', 'desk docs dl'], ['full disk access', { ...F, SystemPolicyAllFiles: 2 }, 'fda', 'fda docs dl']]) {
    grant(grants)
    scenario(`${T}${kind}`, (step, remove) => {
      const a = step('1 start', first, touch)
      step('2 handover', second, touch)
      step('3 second handover', third, touch)
      step('4 after cleanup', third, touch, { cleanup: true, same: true })
      remove(a)
      step('5 copy deleted by hand', third, late, { same: true })
      step('6 next launch', third, late, { same: true })
    })
    grant(grants)
    scenario(`${T}${kind}, no update, first access after deletion`, (step, remove) => {
      const a = step('1 start', first, '')
      remove(a)
      step('2 copy deleted by hand', first, `${late} desk`, { same: true })
    })
  }
  grant({ ...F, SystemPolicyDownloadsFolder: 0 })
  scenario(`${T}granted while running`, (step) => {
    step('1 refused', first, 'fda docs dl')
    grant({ ...F, SystemPolicyAllFiles: 2, SystemPolicyDocumentsFolder: 2 })
    step('2 after granting', first, 'fda docs dl', { same: true })
    step('3 handover', second, 'fda docs dl')
    grant({ ...F, SystemPolicyDownloadsFolder: 0 })
    step('4 after revoking', second, 'fda docs dl', { same: true })
    step('5 handover', third, 'fda docs dl')
  })
  grant({ ...F, SystemPolicyDownloadsFolder: 0 })
  scenario(`${T}folder granted while running`, (step) => {
    step('1 refused', first, 'docs dl')
    grant({ ...F, SystemPolicyDocumentsFolder: 2 })
    step('2 after granting', first, 'docs dl', { same: true })
    step('3 handover', second, 'docs dl')
  })
}
log('copy-done', {})
