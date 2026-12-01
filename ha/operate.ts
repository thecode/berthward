// hactl's verbs that change something: calling a service, reloading,
// restarting, updating, making a backup, starting and stopping apps.
//
// None of them is on the allow list, so each one asks the owner first, and
// what the owner approves is the command as written. That is why a restart
// carries what is active in its own arguments: the approval shows it, and
// the restart is refused if it is no longer true when it runs.
//
// Three things can refuse a change before Home Assistant hears of it:
//   - the read-only switch (HACTL_READONLY), set for scheduled prompt tasks;
//   - the owner's list of protected entities, which no service call touches;
//   - an invalid configuration, before a reload or a restart.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Api, HaError } from './api'
import { build, refuseIfReachesProtected } from './build'
import { editFile, restoreFile } from './files'
import { UsageError, cell, clean, domainOf, loadWorld, localStamp, printRows, type Args, type State, type World } from './lib'

export const OPERATE_VERBS = ['call', 'reload', 'restart', 'update', 'backup', 'app']
/** In build.ts: writing, removing and restoring automations, scripts, scenes and helpers. */
export const BUILD_VERBS = ['set', 'remove', 'restore']

export const workdir = (): string => process.env.HACTL_WORKDIR ?? '/workspace'
/** Tests do not wait for a Home Assistant that is not there. */
const pause = (ms: number): Promise<void> => (process.env.HACTL_NO_WAIT ? Promise.resolve() : Bun.sleep(ms))
const LONG_MS = 9 * 60_000

// ── Protected entities ───────────────────────────────────────────────────────

export const PROTECTED_FILE = 'ha-protected.txt'

const PROTECTED_HEADER = `# Entities Berthward must never act on, one per line.
# "hactl call" refuses a service call that targets one of them, also after it
# was approved on Discord, until the line is removed here.
# A * stands for any characters: switch.panel_* covers every panel switch.
# A script, automation or scene that names one of them cannot be started or
# written by Berthward either. One that builds the entity's name in a template
# is not caught.
`

/** The owner's list: entity ids and patterns, without comments. */
export function protectedPatterns(): string[] {
  const file = join(workdir(), PROTECTED_FILE)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .map(line => line.replace(/#.*/, '').trim().toLowerCase())
    .filter(Boolean)
}

export function matcher(patterns: string[]): (entityId: string) => boolean {
  const tests = patterns.map(p => new RegExp('^' + p.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'))
  return id => tests.some(t => t.test(id.toLowerCase()))
}

export function listProtected(args: Args): void {
  const patterns = protectedPatterns()
  if (patterns.length === 0) {
    console.log(`No protected entities. The owner can list entities Berthward must never act on in ${join(workdir(), PROTECTED_FILE)}, one per line.`)
    return
  }
  printRows(patterns.map(p => ({ entity: p })), ['entity'], args, 'protected entities')
}

/** Makes the file, with its explanation, the first time something is protected-checked. */
function seedProtectedFile(): void {
  const file = join(workdir(), PROTECTED_FILE)
  try {
    if (!existsSync(file) && existsSync(workdir())) writeFileSync(file, PROTECTED_HEADER)
  } catch {
    // A read-only workspace: the list is simply empty.
  }
}

// ── call ─────────────────────────────────────────────────────────────────────

const asList = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)])

/** Every entity a service call would act on, as far as its target says. */
function targets(world: World, service: string, data: Record<string, any>): string[] {
  const target = { ...data, ...(data.target ?? {}) }
  const ids = new Set<string>()
  for (const id of asList(target.entity_id)) {
    if (id === 'all') {
      const domain = domainOf(service)
      for (const s of world.states) if (domain === 'homeassistant' || domainOf(s.entity_id) === domain) ids.add(s.entity_id)
    } else ids.add(id.toLowerCase())
  }
  const areas = new Set(asList(target.area_id))
  const devices = new Set(asList(target.device_id))
  if (areas.size || devices.size) {
    const areaIdByName = new Map<string, string>(world.areas.map((a: any) => [a.name, a.area_id]))
    const deviceIdByName = new Map<string, string>(world.devices.map((d: any) => [d.name_by_user || d.name || '', d.id]))
    for (const s of world.states) {
      const area = world.areaOf.get(s.entity_id)
      const device = world.deviceOf.get(s.entity_id)
      if (area !== undefined && areas.has(areaIdByName.get(area) ?? '')) ids.add(s.entity_id)
      if (device !== undefined && devices.has(deviceIdByName.get(device) ?? '')) ids.add(s.entity_id)
    }
  }
  return [...ids]
}

/** key=value arguments; a value that reads as JSON (a number, true, a list) is taken as that. */
function parseData(words: string[]): { entities: string[]; data: Record<string, unknown>; stdin: boolean } {
  const entities: string[] = []
  const data: Record<string, unknown> = {}
  let stdin = false
  for (const word of words) {
    const eq = word.indexOf('=')
    if (word === '-') stdin = true
    else if (eq > 0) {
      const raw = word.slice(eq + 1)
      let value: unknown = raw
      try {
        value = JSON.parse(raw)
      } catch {
        // plain text
      }
      data[word.slice(0, eq)] = value
    } else if (/^[a-z0-9_]+\.[a-z0-9_]+$/.test(word) || word === 'all') entities.push(word)
    else throw new UsageError(`"${cell(word, 60)}" is neither an entity id nor key=value`)
  }
  return { entities, data, stdin }
}

async function call(api: Api, args: Args): Promise<number> {
  const [service, ...rest] = args.words
  if (!service || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(service)) {
    throw new UsageError('hactl call needs a service: hactl call light.turn_on light.kitchen brightness=200')
  }
  const { entities, data, stdin } = parseData(rest)
  if (stdin) {
    let extra: unknown
    try {
      extra = JSON.parse(await Bun.stdin.text())
    } catch {
      throw new UsageError('the data on standard input is not JSON')
    }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new UsageError('the data on standard input must be a JSON object')
    Object.assign(data, extra)
  }
  if (entities.length) data.entity_id = [...new Set([...asList(data.entity_id), ...entities])]

  seedProtectedFile()
  const patterns = protectedPatterns()
  const world = await loadWorld(api)
  const acted = targets(world, service, data as Record<string, any>)
  if (patterns.length) {
    const isProtected = matcher(patterns)
    const hit = acted.filter(isProtected)
    if (hit.length) {
      console.error(
        `Refused: ${hit.map(h => cell(h)).join(', ')} ${hit.length === 1 ? 'is' : 'are'} on the owner's list of protected entities (${join(workdir(), PROTECTED_FILE)}).\n` +
          'Nothing was sent to Home Assistant. Only the owner can take an entity off that list.',
      )
      return 1
    }
    const blind = ['label_id', 'floor_id'].filter(k => data[k] !== undefined || (data.target as any)?.[k] !== undefined)
    if (blind.length) {
      console.error(`Refused: with protected entities set, a call cannot target by ${blind.join(' or ')}, because hactl cannot tell which entities that covers. Name the entities or an area.`)
      return 1
    }
  }
  const unknown = acted.filter(id => !world.states.some(s => s.entity_id === id))
  if (unknown.length) throw new HaError(`There is no entity ${unknown.map(u => cell(u)).join(', ')}. \`hactl search <text>\` finds entity ids.`)
  // Starting a script, an automation or a scene acts on whatever is inside it.
  const [serviceDomain, serviceName] = service.split('.')
  const started = serviceDomain === 'script' && !['turn_on', 'turn_off', 'toggle', 'reload'].includes(serviceName) ? [...acted, service] : acted
  const refused = await refuseIfReachesProtected(api, started)
  if (refused) return refused

  const [domain, name] = service.split('.')
  const before = new Map(world.states.map(s => [s.entity_id, s.state]))
  await api.core(`/services/${domain}/${name}`, data)
  console.log(`Called ${service}${acted.length ? ` on ${acted.length} ${acted.length === 1 ? 'entity' : 'entities'}` : ''}.`)
  if (acted.length === 0) return 0
  // Read back: what the call said and what happened are two things.
  await pause(1500)
  const after = (await api.core('/states')) as State[]
  const rows = after
    .filter(s => acted.includes(s.entity_id))
    .map(s => ({ entity_id: s.entity_id, before: before.get(s.entity_id) ?? '', now: s.state, changed: before.get(s.entity_id) === s.state ? 'no' : 'yes' }))
  printRows(rows, ['entity_id', 'before', 'now', 'changed'], args, 'entities')
  if (rows.every(r => r.changed === 'no')) console.log('No state changed. If one should have: some devices answer late, and `hactl get state <entity>` shows it now.')
  return 0
}

// ── reload ───────────────────────────────────────────────────────────────────

/** Refuses with the errors when the configuration is not valid. */
async function requireValidConfig(api: Api, before: string): Promise<boolean> {
  const result = await api.core('/config/core/check_config', {})
  if (result.result === 'valid') return true
  console.error(`Refused: the configuration is not valid, so ${before} would fail or leave Home Assistant broken.\n${clean(String(result.errors ?? result.result))}`)
  return false
}

async function reload(api: Api, args: Args): Promise<number> {
  const what = args.words[0]
  if (!what) throw new UsageError('hactl reload needs what to reload: all, core, or a domain such as automation, script, scene, template')
  if (!(await requireValidConfig(api, 'a reload'))) return 1
  let service: string
  if (what === 'all') service = 'homeassistant.reload_all'
  else if (what === 'core') service = 'homeassistant.reload_core_config'
  else {
    if (!/^[a-z0-9_]+$/.test(what)) throw new UsageError(`"${cell(what, 40)}" is not a domain`)
    const domains = (await api.core('/services')) as Array<{ domain: string; services: Record<string, unknown> }>
    const reloadable = domains.filter(d => 'reload' in d.services).map(d => d.domain).sort()
    if (!reloadable.includes(what)) {
      console.error(
        `"${what}" cannot be reloaded on its own. Reloadable: all, core, ${reloadable.join(', ')}.\n` +
          'If its section in the configuration is new, the integration is not loaded yet, and only a restart loads it (`hactl check restart`).',
      )
      return 1
    }
    service = `${what}.reload`
  }
  const [domain, name] = service.split('.')
  await api.core(`/services/${domain}/${name}`, {})
  console.log(`Reloaded ${what} (${service}). The configuration was checked first and is valid.`)
  return 0
}

// ── restart ──────────────────────────────────────────────────────────────────

/** What a restart would interrupt, as "entity_id=state", sorted. */
function activeNow(states: State[]): string[] {
  const busy: Record<string, string[]> = {
    cover: ['opening', 'closing'],
    valve: ['opening', 'closing'],
    lock: ['locking', 'unlocking', 'opening'],
    timer: ['active'],
    script: ['on'],
    vacuum: ['cleaning', 'returning'],
    lawn_mower: ['mowing', 'returning'],
    alarm_control_panel: ['arming', 'pending', 'triggered'],
  }
  const active: string[] = []
  for (const s of states) {
    const domain = domainOf(s.entity_id)
    if (busy[domain]?.includes(s.state)) active.push(`${s.entity_id}=${s.state}`)
    else if (domain === 'automation' && Number(s.attributes.current) > 0) active.push(`${s.entity_id}=running`)
    else if (domain === 'update' && s.attributes.in_progress) active.push(`${s.entity_id}=installing`)
  }
  return active.sort()
}

const restartCommand = (active: string[]): string => (active.length ? `hactl restart --active "${active.join(' ')}"` : 'hactl restart --idle')

/** Read-only: what is active, and the restart command that says so. */
export async function checkRestart(api: Api): Promise<number> {
  const config = await api.core('/config/core/check_config', {})
  const active = activeNow((await api.core('/states')) as State[])
  console.log(config.result === 'valid' ? 'The configuration is valid.' : `The configuration is NOT valid, so a restart would be refused:\n${clean(String(config.errors ?? config.result))}`)
  if (active.length) {
    console.log(`Active now, and interrupted by a restart:\n${active.map(a => `  ${cell(a)}`).join('\n')}`)
    console.log('First, before any restart command: send the owner a message of its own that names what is active and says the restart will interrupt it.')
    console.log('The approval shows the list too, but inside a command; the owner should read it in plain words first.')
    console.log('Only then, if the restart is still wanted, use this command. It carries the list, and it is refused if the list is no longer true:')
  } else {
    console.log('Nothing is active that a restart would interrupt (covers, valves, locks, timers, scripts, running automations, vacuums, mowers, alarms, updates).')
    console.log('To restart:')
  }
  console.log(`  ${restartCommand(active)}`)
  return config.result === 'valid' ? 0 : 1
}

const restartsDir = (): string => join(workdir(), 'ha-restarts')

/** A folder name no other restart has: time to the millisecond, and a counter if needed. */
function newRecordDir(): string {
  const stamp = localStamp()
  let dir = join(restartsDir(), stamp)
  for (let n = 2; existsSync(dir); n++) dir = join(restartsDir(), `${stamp}-${n}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const unavailableOf = (states: State[]): string[] => states.filter(s => s.state === 'unavailable').map(s => s.entity_id).sort()

function latestRecord(): string | null {
  if (!existsSync(restartsDir())) return null
  const dirs = readdirSync(restartsDir()).sort()
  return dirs.length ? join(restartsDir(), dirs[dirs.length - 1]) : null
}

/** Read-only: unavailable now against unavailable before the last restart. */
export async function checkAfterRestart(api: Api): Promise<number> {
  const dir = latestRecord()
  if (!dir || !existsSync(join(dir, 'unavailable.txt'))) {
    console.log('No restart by hactl is on record, so there is nothing to compare with.')
    return 0
  }
  const before = readFileSync(join(dir, 'unavailable.txt'), 'utf8').split('\n').filter(Boolean)
  let states: State[]
  try {
    states = (await api.core('/states')) as State[]
  } catch {
    console.log('Home Assistant Core does not answer yet. It may still be starting: try again in a moment.')
    return 1
  }
  const now = unavailableOf(states)
  const lost = now.filter(id => !before.includes(id))
  const back = before.filter(id => !now.includes(id))
  console.log(`Compared with the record of the last restart (${dir}):`)
  console.log(`  unavailable before: ${before.length}, now: ${now.length}`)
  console.log(lost.length ? `  newly unavailable (${lost.length}): ${lost.map(l => cell(l)).join(', ')}` : '  nothing became unavailable that was available before')
  if (back.length) console.log(`  available again (${back.length}): ${back.map(b => cell(b)).join(', ')}`)
  if (lost.length) console.log('Some integrations need a minute after a start. Run `hactl check after-restart` again before calling it a problem.')
  return 0
}

async function restart(api: Api, args: Args): Promise<number> {
  const claimed = args.flags.idle ? [] : args.flags.active !== undefined ? args.flags.active.split(/[\s,]+/).filter(Boolean).sort() : null
  if (claimed === null || (args.flags.idle && args.flags.active !== undefined)) {
    console.error('A restart must say what it interrupts, so that the owner sees it when approving.\nRun `hactl check restart` first: it lists what is active and prints the restart command to use.')
    return 64
  }
  if (!(await requireValidConfig(api, 'a restart'))) return 1
  const states = (await api.core('/states')) as State[]
  const active = activeNow(states)
  if (active.join(' ') !== claimed.join(' ')) {
    console.error(
      'Refused: what is active has changed since the check, so the owner approved something else.\n' +
        (active.length ? `Active now:\n${active.map(a => `  ${cell(a)}`).join('\n')}` : 'Nothing is active now.') +
        `\nTell the owner, and if they still want it:\n  ${restartCommand(active)}`,
    )
    return 1
  }

  // The record: what was unavailable, and the log, which a restart clears.
  const dir = newRecordDir()
  writeFileSync(join(dir, 'unavailable.txt'), unavailableOf(states).join('\n') + '\n')
  const log = await api.supervisorText('/core/logs?lines=2000').catch(() => '')
  writeFileSync(join(dir, 'core.log'), clean(log))
  const old = readdirSync(restartsDir()).sort()
  for (const name of old.slice(0, Math.max(0, old.length - 10))) rmSync(join(restartsDir(), name), { recursive: true, force: true })
  console.log(`Before the restart: ${unavailableOf(states).length} entities unavailable; the Core log is saved in ${dir}.`)

  console.log('Restarting Home Assistant Core…')
  // The request may end with the connection, which is the restart doing its work.
  await api.supervisorPost('/core/restart', {}, LONG_MS).catch(() => undefined)
  let running = false
  for (let i = 0; i < 48 && !running; i++) {
    await pause(5000)
    running = await api.core('/config').then(c => c.state === 'RUNNING', () => false)
  }
  if (!running) {
    console.log('Home Assistant Core has not come back yet. `hactl get info` shows its state; `hactl check after-restart` compares once it runs.')
    return 1
  }
  console.log('Home Assistant Core is running again.')
  await pause(20000)
  return checkAfterRestart(api)
}

// ── update, backup, app ──────────────────────────────────────────────────────

async function update(api: Api, args: Args): Promise<number> {
  const [what, slug] = args.words
  const backup = !args.flags['no-backup']
  let path: string
  let label: string
  let body: Record<string, unknown> = {}
  if (what === 'core') {
    if (!(await requireValidConfig(api, 'an update of Core'))) return 1
    path = '/core/update'
    label = 'Home Assistant Core'
    body = { backup }
  } else if (what === 'supervisor') {
    path = '/supervisor/update'
    label = 'the Supervisor'
  } else if (what === 'os') {
    path = '/os/update'
    label = 'the operating system (the host restarts)'
  } else if (what === 'app') {
    if (!slug) throw new UsageError('hactl update app needs the slug of an app (see hactl list apps)')
    path = `/addons/${encodeURIComponent(slug)}/update`
    label = `the app ${cell(slug, 60)}`
    body = { backup }
  } else {
    throw new UsageError('hactl update needs core, supervisor, os or app <slug>')
  }
  console.log(`Updating ${label}${'backup' in body ? (backup ? ', with a backup first' : ', without a backup') : ''}…`)
  try {
    await api.supervisorPost(path, body, LONG_MS)
  } catch (e) {
    if (e instanceof HaError && /did not answer/.test(e.message)) {
      console.log('The update is still running, or it restarted what answers. `hactl get info` and `hactl list updates` show where it is.')
      return 0
    }
    throw e
  }
  console.log('Done. `hactl get info` shows the versions now.')
  return 0
}

async function backup(api: Api, args: Args): Promise<number> {
  if (args.words[0] !== 'create') throw new UsageError('hactl backup create [--name "…"] makes a full backup; restoring one is not something hactl does')
  const name = args.flags.name ?? `Berthward ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`
  console.log(`Making a full backup "${cell(name)}"…`)
  try {
    const data = await api.supervisorPost('/backups/new/full', { name }, LONG_MS)
    console.log(`Done${data?.slug ? ` (slug ${cell(data.slug)})` : ''}. \`hactl list backups\` shows it.`)
  } catch (e) {
    if (e instanceof HaError && /did not answer/.test(e.message)) {
      console.log('The backup is still being made. `hactl list backups` shows it when it is done.')
      return 0
    }
    throw e
  }
  return 0
}

async function app(api: Api, args: Args): Promise<number> {
  const [action, slug] = args.words
  if (!['start', 'stop', 'restart'].includes(action ?? '') || !slug) throw new UsageError('hactl app start|stop|restart <slug> (see hactl list apps)')
  const self = await api.supervisor('/addons/self/info').then(a => String(a.slug), () => '')
  if (slug === 'self' || slug === self) {
    console.error('Refused: that is this app. Stopping or restarting it from inside would cut the conversation off; the owner can do it from the app\'s page.')
    return 1
  }
  await api.supervisorPost(`/addons/${encodeURIComponent(slug)}/${action}`, {}, LONG_MS)
  const info = await api.supervisor(`/addons/${encodeURIComponent(slug)}/info`).catch(() => null)
  console.log(`${action === 'stop' ? 'Stopped' : action === 'start' ? 'Started' : 'Restarted'} ${cell(slug)}${info ? `: it is now ${cell(info.state)}` : ''}.`)
  return 0
}

// ── Start ────────────────────────────────────────────────────────────────────

export async function operate(api: () => Api, verb: string, args: Args): Promise<number> {
  if (/^(1|true|yes)$/i.test(process.env.HACTL_READONLY ?? '')) {
    console.error(`hactl ${verb}: refused. This run is read-only (a scheduled task with nobody to ask), so it cannot change Home Assistant. Report what you found instead.`)
    return 1
  }
  switch (verb) {
    case 'call':
      return call(api(), args)
    case 'reload':
      return reload(api(), args)
    case 'restart':
      return restart(api(), args)
    case 'update':
      return update(api(), args)
    case 'backup':
      return backup(api(), args)
    case 'app':
      return app(api(), args)
  }
  if (verb === 'edit') return editFile(api(), args)
  if (verb === 'restore' && args.words[0] === 'file') return restoreFile(api(), args)
  if (BUILD_VERBS.includes(verb)) return build(api(), verb, args)
  return 64
}
