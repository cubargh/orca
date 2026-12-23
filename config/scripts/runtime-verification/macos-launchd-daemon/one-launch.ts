// Runs inside the real signed Orca.app (as Node) and performs one launch with the real launcher.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  getMacDaemonBundleRoot,
  materializeMacDaemonBundle
} from '../../../../src/main/daemon/executable-host/macos/macos-daemon-bundle'
import { getLastMacDaemonForkReason } from '../../../../src/main/daemon/executable-host/macos/macos-daemon-fork-reason'
import { retireOtherMacDaemonCopies, retireUnusedMacDaemonCopy } from '../../../../src/main/daemon/executable-host/macos/macos-daemon-bundle-retirement'
import { getDaemonRuntimeDir } from '../../../../src/main/daemon/launch/daemon-launch-paths'
import { createOutOfProcessLauncher } from '../../../../src/main/daemon/launch/daemon-out-of-process-launcher'
import {
  getDaemonPidPath,
  getDaemonSocketPath,
  getDaemonTokenPath
} from '../../../../src/main/daemon/launch/daemon-spawner'
import { setAppEnvironment } from '../../../../src/shared/app-lifecycle/app-environment'
import { setStagedBunAotHelperResolver } from '../../../../src/shared/runtime/desktop-bun-aot-runtime'
import { Session } from './launchd-daemon-session'
import {
  codeIdentity,
  commandLine,
  isAlive,
  launchdService,
  run,
  startTimeSkewMs
} from './macos-process-inspection'

const spec = JSON.parse(process.argv[2])
const resourcesPath = join(spec.app, 'Contents', 'Resources')
const report: Record<string, unknown> = {}
Object.assign(process, {
  type: 'browser',
  getSystemVersion: () => run('/usr/bin/sw_vers', ['-productVersion'])
})
// Electron already sets it, and makes it read-only.
if (process.resourcesPath !== resourcesPath) {
  throw new Error(`resourcesPath is ${process.resourcesPath}`)
}
setAppEnvironment({
  getPath: (name) => (name === 'userData' ? spec.userData : homedir()),
  getAppPath: () => join(resourcesPath, 'app.asar'),
  getVersion: () => spec.version,
  isPackaged: () => true,
  onWillQuit: () => {},
  exit: (code) => process.exit(code),
  getAppMetrics: () => []
})
setStagedBunAotHelperResolver(() =>
  spec.runtime === 'bun-aot' ? join(resourcesPath, 'runtime/bun-aot/orca-runtime') : null
)
const LSR =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
const copies = () =>
  run('/bin/sh', [
    '-c',
    `${LSR} -dump Bundle | grep "^path: .*/Orca Agents.app" | grep -F "${spec.userData}" || true`
  ])
    .split('\n')
    .filter(Boolean).length
const nested = () =>
  run('/bin/sh', [
    '-c',
    `${LSR} -dump Bundle | grep "^path: .*/Orca Agents.app" | grep -F "${spec.app}" || true`
  ])
    .split('\n')
    .filter(Boolean).length
const privacyLog = (since: number) =>
  run('/bin/sh', [
    '-c',
    `/usr/bin/log show --start @${since} --info --debug --style compact --predicate '(process == "tccd" OR process == "nehelper" OR process == "nesessionmanager") AND eventMessage CONTAINS "Orca Agents"' | grep "Orca Agents" || true`
  ])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(0, 300))

async function main(): Promise<void> {
  mkdirSync(spec.userData, { recursive: true, mode: 0o700 })
  if (spec.observeFirstRun) {
    const since = Math.floor(Date.now() / 1000)
    const before = [copies(), nested()]
    await materializeMacDaemonBundle(
      getMacDaemonBundleRoot(spec.userData),
      AbortSignal.timeout(60_000)
    )
    await delay(2_000)
    report.firstRun = { before, after: [copies(), nested()], log: privacyLog(since) }
  }
  const dir = getDaemonRuntimeDir()
  const launcher = createOutOfProcessLauncher(dir, { macosLoginSessionWatch: true })
  const cpu = process.cpuUsage()
  const startedAt = performance.now()
  let handle
  try {
    handle = await launcher(
      getDaemonSocketPath(dir),
      getDaemonTokenPath(dir),
      getDaemonPidPath(dir)
    )
  } finally {
    report.readyMs = Math.round(performance.now() - startedAt)
    const used = process.cpuUsage(cpu)
    report.cpuMs = Math.round((used.user + used.system) / 1000)
  }
  const session = new Session(handle)
  await session.client.ensureConnected()
  const { pid } = session
  const identity = session.client.getDaemonIdentity()
  report.pid = pid
  report.skewMs = Math.round(startTimeSkewMs(pid, identity?.startedAtMs ?? 0))
  report.fork = getLastMacDaemonForkReason()
  report.service = launchdService(pid)
  try {
    report.executable = codeIdentity(pid).executable
  } catch {
    report.executable = commandLine(pid)
  }
  if (spec.terminal) await session.openShell('kept')
  const hostFile = join(dir, 'pty-host-v2.pid')
  const hostPid = existsSync(hostFile) ? JSON.parse(readFileSync(hostFile, 'utf8')).pid : 999999
  report.ran = commandLine(pid).includes('orca-internal-child') ? 'bun' : 'node'
  report.host = { pid: hostPid, own: isAlive(hostPid) && commandLine(hostPid).includes('--responsible-for-terminals') }
  report.command = commandLine(pid).slice(0, 80)
  if (spec.terminal) {
    await session.openShell('kept')
    report.shell = await session.shell('kept', 'echo $PPID $$')
    if (spec.command) {
      session.client.notify('write', { sessionId: 'kept', data: `${spec.command}\r` })
      await delay(2_000)
    }
    if (spec.probe) {
      await session.openShell('fresh')
      for (const id of ['kept', 'fresh']) {
        const answer = join(spec.userData, `${id}-${spec.version}.json`)
        report[`${id}Status`] = await session.shell(id, `"${spec.probe}" > "${answer}"; echo $?`)
        report[id] = JSON.parse(readFileSync(answer, 'utf8'))
      }
      report.app = JSON.parse(execFileSync(spec.probe, { encoding: 'utf8' }))
      report.copiesAfterAsking = copies()
    }
  }
  if (spec.access) {
    const root = getMacDaemonBundleRoot(spec.userData)
    const own = String(report.executable).slice(root.length + 1).split('/')[0]
    const list = () => run('/bin/ls', [root]).split('\n').filter((n) => n.startsWith('terminal-host-')).map((n) => n.slice(14, 22))
    if (spec.cleanup) {
      const before = list()
      await retireOtherMacDaemonCopies(root, join(root, own), 'terminal-host-')
      report.cleanup = { current: own.slice(14, 22), before, after: list() }
    }
    const fresh = `new-${Date.now()}`
    await session.openShell('kept')
    await session.openShell(fresh)
    report.host = { pid: hostPid, own: commandLine(hostPid).includes('--responsible-for-terminals'), copy: /terminal-host-(\w{8})/.exec(commandLine(hostPid))?.[1], alive: isAlive(hostPid) }
    report.access = {}
    for (const [name, id] of [['old', 'kept'], ['new', fresh]]) {
      ;(report.access as Record<string, string>)[name] = await session.shell(id, `/bin/sh ${spec.access} ${spec.touch}`)
    }
  }
  if (spec.stop) {
    await session.client.request('shutdown', { killSessions: true }).catch(() => {})
    session.release()
    for (let i = 0; i < 150 && isAlive(pid); i++) {
      await delay(100)
    }
    report.stopped = !isAlive(pid)
    const t = performance.now()
    while (isAlive(hostPid) && performance.now() - t < 90_000) await delay(100)
    report.hostExitMs = isAlive(hostPid) ? 'still alive' : Math.round(performance.now() - t)
    await delay(1_000)
    if (spec.probe) {
      const copy = dirname(dirname(dirname(dirname(dirname(String(report.executable))))))
      if (dirname(copy) === getMacDaemonBundleRoot(spec.userData)) {
        await retireUnusedMacDaemonCopy(copy)
        report.copiesAfterRetiring = [copies(), existsSync(copy)]
      }
    }
  } else {
    session.release()
  }
}
main()
  .catch((error) => {
    report.error = String(error?.stack ?? error).slice(0, 600)
  })
  .finally(() => {
    writeFileSync(spec.report, JSON.stringify(report))
    process.exit()
  })
