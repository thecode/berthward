// hactl's verbs that change something, against the stand-in Home Assistant:
// what reaches Home Assistant, and above all what does not.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TOKEN, startFakeHa, type FakeHa } from './testing/fake-ha'

let ha: FakeHa
let dir: string
let work: string

beforeAll(() => {
  ha = startFakeHa()
  dir = mkdtempSync(join(tmpdir(), 'hactl-op-'))
  writeFileSync(join(dir, 'token'), TOKEN)
})
afterAll(() => {
  ha.stop()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  ha.reset()
  work = mkdtempSync(join(dir, 'work-'))
})

async function hactl(args: string[], opts: { stdin?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'hactl.ts'), ...args], {
    env: { PATH: process.env.PATH ?? '', TZ: 'UTC', HACTL_SUPERVISOR_URL: ha.url, HACTL_TOKEN_FILE: join(dir, 'token'), HACTL_WORKDIR: work, HACTL_NO_WAIT: '1', ...opts.env },
    stdin: opts.stdin === undefined ? 'ignore' : new Response(opts.stdin).body!,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}
const protect = (...lines: string[]) => writeFileSync(join(work, 'ha-protected.txt'), lines.join('\n') + '\n')
const servicePosts = () => ha.posts.filter(p => p.path.startsWith('/core/api/services/'))

describe('call', () => {
  test('a service call with entities and data, and what the entities are afterwards', async () => {
    const r = await hactl(['call', 'light.turn_off', 'light.kitchen', 'transition=2'])
    expect(r.code).toBe(0)
    expect(ha.posts).toEqual([{ path: '/core/api/services/light/turn_off', body: { transition: 2, entity_id: ['light.kitchen'] } }])
    expect(r.out).toContain('Called light.turn_off on 1 entity.')
    expect(r.out).toMatch(/light\.kitchen\s+on\s+off\s+yes/)
  })

  test('when nothing changed it says so and does not claim success', async () => {
    const r = await hactl(['call', 'light.turn_on', 'light.bedroom'])
    expect(r.out).toMatch(/light\.bedroom\s+unavailable\s+unavailable\s+no/)
    expect(r.out).toContain('No state changed.')
  })

  test('values: numbers, booleans and lists are taken as such; a JSON object can come on standard input', async () => {
    await hactl(['call', 'light.turn_on', 'light.kitchen', 'brightness=200', 'flash=short', 'rgb_color=[255,0,0]', '-'], { stdin: '{"transition": 1.5}' })
    expect(ha.posts[0].body).toEqual({ brightness: 200, flash: 'short', rgb_color: [255, 0, 0], transition: 1.5, entity_id: ['light.kitchen'] })
    expect((await hactl(['call', 'light.turn_on', '-'], { stdin: 'not json' })).code).toBe(64)
    expect((await hactl(['call', 'light.turn_on', '-'], { stdin: '[1]' })).code).toBe(64)
  })

  test('an entity that does not exist is not sent; a malformed call is a usage error', async () => {
    const r = await hactl(['call', 'light.turn_on', 'light.nope'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('There is no entity light.nope')
    expect((await hactl(['call'])).code).toBe(64)
    expect((await hactl(['call', 'turn_on', 'light.kitchen'])).code).toBe(64)
    expect((await hactl(['call', 'light.turn_on', 'Kitchen Light'])).code).toBe(64)
    expect(ha.posts).toEqual([])
  })

  test('the file for protected entities is made, with its explanation, on the first call', async () => {
    await hactl(['call', 'light.turn_off', 'light.kitchen'])
    expect(readFileSync(join(work, 'ha-protected.txt'), 'utf8')).toContain('Entities Berthward must never act on')
    expect((await hactl(['list', 'protected'])).out).toContain('No protected entities.')
  })
})

describe('protected entities', () => {
  test('a call on a protected entity is refused and nothing is sent', async () => {
    protect('# the panel feeds', 'switch.panel_feed', 'lock.*   # every lock')
    for (const args of [
      ['call', 'switch.turn_off', 'switch.panel_feed'],
      ['call', 'lock.unlock', 'lock.front_door'],
      ['call', 'switch.turn_off', 'SWITCH.PANEL_FEED'.toLowerCase(), 'light.kitchen'],
      ['call', 'homeassistant.turn_off', 'entity_id=["light.kitchen","switch.panel_feed"]'],
    ]) {
      const r = await hactl(args)
      expect(r.code).toBe(1)
      expect(r.err).toContain("on the owner's list of protected entities")
      expect(r.err).toContain('Nothing was sent')
    }
    expect(ha.posts).toEqual([])
  })

  test('it is caught however the call names its target: "all", an area, a device, a target object', async () => {
    protect('light.kitchen')
    for (const args of [
      ['call', 'light.turn_off', 'all'],
      ['call', 'light.turn_off', 'area_id=kitchen'],
      ['call', 'light.turn_off', 'device_id=dev1'],
      ['call', 'light.turn_off', 'target={"entity_id":"light.kitchen"}'],
      ['call', 'homeassistant.turn_off', 'all'],
    ]) {
      const r = await hactl(args)
      expect(r.err).toContain('light.kitchen')
      expect(r.code).toBe(1)
    }
    // A target hactl cannot resolve is refused while anything is protected.
    expect((await hactl(['call', 'light.turn_off', 'label_id=downstairs'])).err).toContain('cannot target by label_id')
    expect(ha.posts).toEqual([])
  })

  test('other entities are not affected, and the list can be read', async () => {
    protect('switch.panel_*')
    expect((await hactl(['call', 'light.turn_off', 'light.kitchen'])).code).toBe(0)
    expect(servicePosts().length).toBe(1)
    expect((await hactl(['list', 'protected'])).out).toBe('entity\nswitch.panel_*\n')
  })
})

describe('the read-only switch', () => {
  test('no verb that changes something runs, and nothing is sent', async () => {
    const before = ha.requests.length
    for (const args of [['call', 'light.turn_off', 'light.kitchen'], ['reload', 'all'], ['restart', '--idle'], ['update', 'core'], ['backup', 'create'], ['app', 'stop', 'core_mosquitto']]) {
      const r = await hactl(args, { env: { HACTL_READONLY: '1' } })
      expect(r.code).toBe(1)
      expect(r.err).toContain('This run is read-only')
    }
    expect(ha.requests.length).toBe(before)
    expect(ha.posts).toEqual([])
  })

  test('reading still works', async () => {
    expect((await hactl(['get', 'state', 'light.kitchen'], { env: { HACTL_READONLY: '1' } })).code).toBe(0)
    expect((await hactl(['check', 'restart'], { env: { HACTL_READONLY: '1' } })).code).toBe(0)
  })
})

describe('reload', () => {
  test('checks the configuration, then reloads what was named', async () => {
    expect((await hactl(['reload', 'automation'])).out).toContain('Reloaded automation (automation.reload)')
    expect((await hactl(['reload', 'all'])).out).toContain('homeassistant.reload_all')
    expect((await hactl(['reload', 'core'])).out).toContain('homeassistant.reload_core_config')
    expect(ha.posts.map(p => p.path)).toEqual(['/core/api/services/automation/reload', '/core/api/services/homeassistant/reload_all', '/core/api/services/homeassistant/reload_core_config'])
  })

  test('an invalid configuration stops it', async () => {
    ha.invalidConfig = true
    const r = await hactl(['reload', 'automation'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('the configuration is not valid')
    expect(r.err).toContain('Integration not found')
    expect(ha.posts).toEqual([])
  })

  test('a domain without a reload says which have one', async () => {
    const r = await hactl(['reload', 'light'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('Reloadable: all, core, automation, script.')
    expect(r.err).toContain('only a restart loads it')
    expect((await hactl(['reload'])).code).toBe(64)
    expect(ha.posts).toEqual([])
  })
})

describe('restart', () => {
  test('check restart: nothing active, and the command to use', async () => {
    const r = await hactl(['check', 'restart'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('Nothing is active that a restart would interrupt')
    expect(r.out).toContain('  hactl restart --idle')
    expect(r.out).not.toContain('send the owner a message')
    expect(ha.posts).toEqual([])
  })

  test('check restart: what is active goes into the command, so the approval shows it', async () => {
    ha.garageMoving = true
    const r = await hactl(['check', 'restart'])
    expect(r.out).toContain('  cover.garage=opening')
    expect(r.out).toContain('  hactl restart --active "cover.garage=opening"')
    // Claude is told to say it in words first; the command alone is not the telling.
    expect(r.out).toContain('First, before any restart command: send the owner a message of its own')
    expect(r.out.indexOf('send the owner a message')).toBeLessThan(r.out.indexOf('hactl restart --active'))
  })

  test('a restart that does not say what it interrupts is not started', async () => {
    const r = await hactl(['restart'])
    expect(r.code).toBe(64)
    expect(r.err).toContain('Run `hactl check restart` first')
    expect((await hactl(['restart', '--idle', '--active', 'x=y'])).code).toBe(64)
    expect(ha.posts).toEqual([])
  })

  test('a restart whose claim is no longer true is refused, with what is true now', async () => {
    ha.garageMoving = true
    const idle = await hactl(['restart', '--idle'])
    expect(idle.code).toBe(1)
    expect(idle.err).toContain('what is active has changed since the check')
    expect(idle.err).toContain('hactl restart --active "cover.garage=opening"')
    ha.garageMoving = false
    const stale = await hactl(['restart', '--active', 'cover.garage=opening'])
    expect(stale.code).toBe(1)
    expect(stale.err).toContain('Nothing is active now.')
    expect(stale.err).toContain('hactl restart --idle')
    expect(ha.posts).toEqual([])
  })

  test('an invalid configuration stops it', async () => {
    ha.invalidConfig = true
    const r = await hactl(['restart', '--idle'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('the configuration is not valid')
    expect(ha.posts).toEqual([])
  })

  test('it keeps a record first, restarts, and reports only what changed', async () => {
    ha.unavailableAfterRestart = ['light.kitchen']
    const r = await hactl(['restart', '--idle'])
    expect(ha.posts.map(p => p.path)).toEqual(['/core/restart'])
    expect(r.out).toContain('Before the restart: 1 entities unavailable; the Core log is saved in')
    expect(r.out).toContain('Home Assistant Core is running again.')
    expect(r.out).toContain('unavailable before: 1, now: 2')
    // light.bedroom was unavailable before and is not news.
    expect(r.out).toContain('newly unavailable (1): light.kitchen')
    expect(r.out).not.toMatch(/newly unavailable.*light\.bedroom/)
    const records = readdirSync(join(work, 'ha-restarts'))
    expect(records.length).toBe(1)
    expect(records[0]).toMatch(/^\d{8}-\d{6}-\d{3}$/)
    expect(readFileSync(join(work, 'ha-restarts', records[0], 'unavailable.txt'), 'utf8')).toBe('light.bedroom\n')
    const log = readFileSync(join(work, 'ha-restarts', records[0], 'core.log'), 'utf8')
    expect(log).toContain('Bridge unreachable')
    expect(log).not.toContain('\x1b')
  })

  test('with the moving door named, it restarts', async () => {
    ha.garageMoving = true
    const r = await hactl(['restart', '--active', 'cover.garage=opening'])
    expect(r.code).toBe(0)
    expect(ha.posts.map(p => p.path)).toEqual(['/core/restart'])
  })

  test('check after-restart can be asked again later, and says when there is no record', async () => {
    expect((await hactl(['check', 'after-restart'])).out).toContain('No restart by hactl is on record')
    await hactl(['restart', '--idle'])
    const r = await hactl(['check', 'after-restart'])
    expect(r.out).toContain('nothing became unavailable that was available before')
    expect(ha.posts.map(p => p.path)).toEqual(['/core/restart'])
  })

  test('two restarts never share a record', async () => {
    await hactl(['restart', '--idle'])
    await hactl(['restart', '--idle'])
    expect(readdirSync(join(work, 'ha-restarts')).length).toBe(2)
  })
})

describe('update, backup, app', () => {
  test('update: Core and apps with a backup unless told otherwise; Core only with a valid configuration', async () => {
    expect((await hactl(['update', 'core'])).out).toContain('with a backup first')
    await hactl(['update', 'app', 'core_mosquitto', '--no-backup'])
    await hactl(['update', 'supervisor'])
    await hactl(['update', 'os'])
    expect(ha.posts).toEqual([
      { path: '/core/update', body: { backup: true } },
      { path: '/addons/core_mosquitto/update', body: { backup: false } },
      { path: '/supervisor/update', body: {} },
      { path: '/os/update', body: {} },
    ])
    ha.posts.length = 0
    ha.invalidConfig = true
    expect((await hactl(['update', 'core'])).code).toBe(1)
    expect(ha.posts).toEqual([])
    expect((await hactl(['update', 'everything'])).code).toBe(64)
    expect((await hactl(['update', 'app'])).code).toBe(64)
  })

  test('backup create makes a full backup; restoring is not offered', async () => {
    const r = await hactl(['backup', 'create', '--name', 'Before the change'])
    expect(r.out).toContain('Done (slug cccc3333)')
    expect(ha.posts).toEqual([{ path: '/backups/new/full', body: { name: 'Before the change' } }])
    expect((await hactl(['backup', 'restore', 'cccc3333'])).code).toBe(64)
    expect((await hactl(['backup', 'create'])).code).toBe(0)
    expect(ha.posts[1].body.name).toMatch(/^Berthward \d{4}-\d\d-\d\d \d\d:\d\d$/)
  })

  test('app start, stop, restart; never this app itself', async () => {
    expect((await hactl(['app', 'restart', 'core_mosquitto'])).out).toContain('Restarted core_mosquitto: it is now started.')
    expect(ha.posts).toEqual([{ path: '/addons/core_mosquitto/restart', body: {} }])
    for (const slug of ['self', 'local_berthward']) {
      const r = await hactl(['app', 'stop', slug])
      expect(r.code).toBe(1)
      expect(r.err).toContain('that is this app')
    }
    expect(ha.posts.length).toBe(1)
    expect((await hactl(['app', 'stop', 'nope'])).err).toContain('Addon does not exist')
    expect((await hactl(['app', 'uninstall', 'core_mosquitto'])).code).toBe(64)
    expect(existsSync(join(work, 'ha-restarts'))).toBe(false)
  })
})
