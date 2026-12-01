// hactl's verbs that build (set, remove, restore) and diff, against the
// stand-in Home Assistant.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonical, lineDiff, parseConfig, parseSetRequest } from './build'
import { TOKEN, startFakeHa, type FakeHa } from './testing/fake-ha'

let ha: FakeHa
let dir: string
let work: string

beforeAll(() => {
  ha = startFakeHa()
  dir = mkdtempSync(join(tmpdir(), 'hactl-build-'))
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

async function hactl(args: string[], stdin?: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'hactl.ts'), ...args], {
    env: { PATH: process.env.PATH ?? '', TZ: 'UTC', HACTL_SUPERVISOR_URL: ha.url, HACTL_TOKEN_FILE: join(dir, 'token'), HACTL_WORKDIR: work, HACTL_NO_WAIT: '1', ...env },
    stdin: stdin === undefined ? 'ignore' : new Response(stdin).body!,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}
const protect = (...lines: string[]) => writeFileSync(join(work, 'ha-protected.txt'), lines.join('\n') + '\n')
const copies = (kind: string, id: string) => readdirSync(join(work, 'ha-saved', kind, id)).sort()
const copy = (kind: string, id: string, n = -1) => JSON.parse(readFileSync(join(work, 'ha-saved', kind, id, copies(kind, id).at(n)!), 'utf8'))

const EVENING = `alias: Evening lights
triggers:
  - trigger: sun
    event: sunset
actions:
  - action: light.turn_on
    target:
      entity_id: light.kitchen
`

describe('the configuration on standard input', () => {
  test('JSON and YAML are both read; a time written without quotes stays a time', () => {
    expect(parseConfig('{"alias": "A", "n": 1}')).toEqual({ alias: 'A', n: 1 })
    expect(parseConfig('alias: A\nat: 07:00:00\nlist:\n  - x\n')).toEqual({ alias: 'A', at: '07:00:00', list: ['x'] })
    for (const bad of ['', '   ', '- a\n- b\n', '42', 'a: [unclosed']) expect(() => parseConfig(bad)).toThrow()
  })

  test('the same content gives the same text, whatever the order of its keys', () => {
    expect(canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } })).toBe(canonical({ a: { c: 3, d: [2, { y: 2, z: 1 }] }, b: 1 }))
  })

  test('a diff marks what goes and what comes', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual(['  a', '- b', '+ x', '  c'])
    expect(lineDiff('a', 'a\nb')).toEqual(['  a', '+ b'])
  })
})

describe('set', () => {
  test('a new automation: validated, written under a fresh id, read back, with its entity', async () => {
    const r = await hactl(['set', 'automation', 'new'], EVENING)
    expect(r.code).toBe(0)
    const post = ha.posts.find(p => p.path.startsWith('/core/api/config/automation/config/'))!
    const id = post.path.split('/').pop()!
    expect(id).toMatch(/^\d{13}$/)
    expect(post.body).toEqual({ alias: 'Evening lights', triggers: [{ trigger: 'sun', event: 'sunset' }], actions: [{ action: 'light.turn_on', target: { entity_id: 'light.kitchen' } }], id })
    expect(r.out).toContain(`Created automation ${id}.`)
    expect(r.out).toContain('Read back: stored as sent.')
    expect(r.out).toContain('Entity: automation.evening_lights (on)')
    // The copy says there was nothing, so a restore removes it again.
    expect(copy('automation', id)).toMatchObject({ kind: 'automation', id, existed: false, config: null })
  })

  test('an existing automation, by entity id: the old configuration is saved first', async () => {
    const r = await hactl(['set', 'automation', 'automation.morning_lights'], EVENING.replace('Evening lights', 'Morning lights'))
    expect(r.out).toContain('Updated automation 1700000000001.')
    expect(r.out).toContain('hactl restore automation 1700000000001')
    expect(ha.stored('automation', '1700000000001').triggers[0].trigger).toBe('sun')
    const saved = copy('automation', '1700000000001')
    expect(saved.existed).toBe(true)
    expect(saved.config.triggers).toEqual([{ trigger: 'time', at: '07:00:00' }])
    expect(copies('automation', '1700000000001')[0]).toMatch(/^\d{8}-\d{6}-\d{3}\.json$/)
  })

  test('an id is never changed', async () => {
    const r = await hactl(['set', 'automation', 'automation.morning_lights'], 'id: "999"\n' + EVENING)
    expect(r.code).toBe(1)
    expect(r.err).toContain('An id is never changed')
    expect(ha.posts).toEqual([])
  })

  test('an automation Home Assistant does not accept is refused before anything is written', async () => {
    const r = await hactl(['set', 'automation', 'new'], EVENING.replace('light.turn_on', 'bogus.service'))
    expect(r.code).toBe(1)
    expect(r.err).toContain('Home Assistant does not accept this automation')
    expect(r.err).toContain('actions: Unknown action: bogus.service')
    expect((await hactl(['set', 'automation', 'new'], 'alias: Empty\n')).err).toContain('no triggers and no actions')
    expect(ha.posts).toEqual([])
  })

  test('what Home Assistant stores differently is shown, not hidden', async () => {
    const r = await hactl(['set', 'automation', 'new'], EVENING.replace('Evening lights', 'Gets a default'))
    expect(r.out).toContain('stored it differently from what was sent')
    expect(r.out).toContain('+   "mode": "single"')
  })

  test('scripts go by their name, scenes by their id; a new script needs a name', async () => {
    expect((await hactl(['set', 'script', 'bedtime'], 'alias: Bedtime\nsequence:\n  - action: light.turn_off\n    target:\n      entity_id: light.kitchen\n')).out).toContain('Created script bedtime.')
    expect(ha.stored('script', 'bedtime').alias).toBe('Bedtime')
    expect((await hactl(['set', 'script', 'script.goodnight'], '{"alias": "Goodnight", "sequence": []}')).out).toContain('Updated script goodnight.')
    expect((await hactl(['set', 'scene', 'scene.movie'], '{"name": "Movie", "entities": {}}')).out).toContain('Updated scene 1700000000002.')
    expect((await hactl(['set', 'script', 'new'], 'alias: X\n')).code).toBe(64)
    // What Home Assistant refuses is shown in its words, not as raw JSON.
    const refused = await hactl(['set', 'script', 'no_alias'], 'name: wrong key\nsequence: []\n')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain("Message malformed: required key not provided @ data['alias']")
    expect(refused.err).not.toContain('{"message"')
  })

  test('helpers: a new one, and a change to an existing one', async () => {
    const made = await hactl(['set', 'helper', 'input_boolean', 'new'], 'name: Vacation mode\nicon: mdi:beach\n')
    expect(made.out).toContain('Created input_boolean helper vacation_mode.')
    expect(made.out).toContain('Entity: input_boolean.vacation_mode (off)')
    expect(copy('helper', 'input_boolean.vacation_mode')).toMatchObject({ existed: false })
    expect(readdirSync(join(work, 'ha-saved', 'helper'))).toEqual(['input_boolean.vacation_mode'])
    const changed = await hactl(['set', 'helper', 'input_boolean', 'input_boolean.guest_mode'], '{"name": "Guests", "icon": "mdi:account"}')
    expect(changed.out).toContain('Updated input_boolean helper guest_mode.')
    expect(ha.posts.at(-1)).toEqual({ path: 'WS input_boolean/update', body: { input_boolean_id: 'guest_mode', name: 'Guests', icon: 'mdi:account' } })
    expect(copy('helper', 'input_boolean.guest_mode').config.name).toBe('Guest mode')
    expect((await hactl(['set', 'helper', 'input_boolean', 'nope'], 'name: X\n')).err).toContain('There is no input_boolean helper nope')
    expect((await hactl(['set', 'helper', 'light', 'x'], 'name: X\n')).code).toBe(64)
  })

  test('without a configuration, or with something that is not one, nothing is sent', async () => {
    for (const input of ['', '- a list\n', 'just text: [']) expect((await hactl(['set', 'automation', 'new'], input)).code).toBe(64)
    expect((await hactl(['set', 'thermostat', 'x'], EVENING)).code).toBe(64)
    expect(ha.posts).toEqual([])
  })

  test('the read-only switch stops every build verb', async () => {
    for (const args of [['set', 'automation', 'new'], ['remove', 'automation', 'automation.morning_lights'], ['restore', 'automation', '1700000000001']]) {
      const r = await hactl(args, EVENING, { HACTL_READONLY: '1' })
      expect(r.code).toBe(1)
      expect(r.err).toContain('This run is read-only')
    }
    expect(ha.posts).toEqual([])
  })
})

describe('protected entities', () => {
  test('a configuration that names one is refused, wherever it names it', async () => {
    protect('switch.panel_feed', 'lock.*')
    for (const body of [
      EVENING.replace('light.kitchen', 'switch.panel_feed'),
      EVENING.replace('entity_id: light.kitchen', 'entity_id:\n        - light.kitchen\n        - lock.front_door'),
      EVENING + 'conditions:\n  - condition: template\n    value_template: "{{ is_state(\'lock.front_door\', \'locked\') }}"\n',
    ]) {
      const r = await hactl(['set', 'automation', 'new'], body)
      expect(r.code).toBe(1)
      expect(r.err).toContain("on the owner's list of protected entities")
    }
    expect(ha.posts).toEqual([])
    expect((await hactl(['set', 'automation', 'new'], EVENING)).code).toBe(0)
  })

  test('starting a script, automation or scene that switches one is refused', async () => {
    protect('switch.panel_feed')
    for (const args of [['call', 'script.turn_on', 'script.panel_reset'], ['call', 'script.panel_reset']]) {
      const r = await hactl(args)
      expect(r.code).toBe(1)
      expect(r.err).toContain('names switch.panel_feed')
    }
    // One that cannot be inspected is refused too, while anything is protected.
    const blind = await hactl(['call', 'automation.trigger', 'automation.yaml_only'])
    expect(blind.code).toBe(1)
    expect(blind.err).toContain('cannot be inspected')
    expect(ha.posts).toEqual([])
    // One that does not exist is not there, which is a different answer from "cannot be inspected".
    for (const args of [['call', 'script.turn_on', 'script.nope'], ['call', 'script.nope']]) {
      const gone = await hactl(args)
      expect(gone.err).toContain('There is no entity script.nope')
      expect(gone.err).not.toContain('cannot be inspected')
    }
    // Others still start.
    expect((await hactl(['call', 'script.turn_on', 'script.goodnight'])).code).toBe(0)
    expect((await hactl(['call', 'automation.trigger', 'automation.morning_lights'])).code).toBe(0)
  })

  test('with nothing protected, nothing is inspected or refused', async () => {
    expect((await hactl(['call', 'script.turn_on', 'script.panel_reset'])).code).toBe(0)
    expect((await hactl(['call', 'automation.trigger', 'automation.yaml_only'])).code).toBe(0)
  })
})

describe('remove and restore', () => {
  test('remove saves a copy first and checks that it is gone', async () => {
    const r = await hactl(['remove', 'automation', 'automation.morning_lights'])
    expect(r.out).toContain('Removed automation 1700000000001.')
    expect(r.out).toContain('Read back: it is gone.')
    expect(ha.posts).toEqual([{ path: 'DELETE /core/api/config/automation/config/1700000000001', body: null }])
    expect(ha.stored('automation', '1700000000001')).toBeUndefined()
    expect(copy('automation', '1700000000001').config.alias).toBe('Morning lights')
    expect((await hactl(['remove', 'automation', '1700000000001'])).err).toContain('nothing to remove')
  })

  test('restore brings a removed automation back as it was', async () => {
    await hactl(['remove', 'automation', 'automation.morning_lights'])
    const r = await hactl(['restore', 'automation', '1700000000001'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('Restored automation 1700000000001 to copy')
    expect(r.out).toContain('Read back: stored as sent.')
    expect(ha.stored('automation', '1700000000001').triggers).toEqual([{ trigger: 'time', at: '07:00:00' }])
  })

  test('restore undoes a change, and the restore can itself be undone', async () => {
    await hactl(['set', 'automation', 'automation.morning_lights'], EVENING.replace('Evening lights', 'Morning lights'))
    await hactl(['restore', 'automation', '1700000000001'])
    expect(ha.stored('automation', '1700000000001').triggers[0].trigger).toBe('time')
    // Two copies now: before the set, and before the restore.
    expect(copies('automation', '1700000000001').length).toBe(2)
    await hactl(['restore', 'automation', '1700000000001'])
    expect(ha.stored('automation', '1700000000001').triggers[0].trigger).toBe('sun')
  })

  test('restoring the copy of something that did not exist removes it', async () => {
    const made = await hactl(['set', 'automation', 'new'], EVENING)
    const id = /Created automation (\d+)/.exec(made.out)![1]
    const r = await hactl(['restore', 'automation', id])
    expect(r.out).toContain('it did not exist then, so it is removed now')
    expect(ha.stored('automation', id)).toBeUndefined()
  })

  test('a named copy, and what happens when there is none', async () => {
    await hactl(['set', 'automation', 'automation.morning_lights'], EVENING.replace('Evening lights', 'First change'))
    await hactl(['set', 'automation', 'automation.morning_lights'], EVENING.replace('Evening lights', 'Second change'))
    const first = copies('automation', '1700000000001')[0].replace('.json', '')
    expect((await hactl(['restore', 'automation', '1700000000001', '--copy', first])).out).toContain(`to copy ${first}`)
    expect(ha.stored('automation', '1700000000001').alias).toBe('Morning lights')
    expect((await hactl(['restore', 'automation', '1700000000001', '--copy', 'nope'])).err).toContain('There is no copy "nope"')
    expect((await hactl(['restore', 'scene', 'scene.movie'])).err).toContain('There is no saved copy')
  })

  test('helpers are removed and restored too', async () => {
    expect((await hactl(['remove', 'helper', 'input_boolean', 'guest_mode'])).out).toContain('Removed input_boolean helper guest_mode.')
    expect(ha.posts.at(-1)).toEqual({ path: 'WS input_boolean/delete', body: { input_boolean_id: 'guest_mode' } })
    expect((await hactl(['restore', 'helper', 'input_boolean', 'guest_mode'])).out).toContain('Restored input_boolean helper guest_mode')
    expect(ha.posts.at(-1)).toEqual({ path: 'WS input_boolean/create', body: { name: 'Guest mode', icon: null } })
  })

  test('list saved shows the copies, newest first', async () => {
    expect((await hactl(['list', 'saved'])).out).toBe('No saved copies.\n')
    await hactl(['set', 'automation', 'automation.morning_lights'], EVENING.replace('Evening lights', 'Morning lights'))
    await hactl(['remove', 'script', 'script.goodnight'])
    const all = (await hactl(['list', 'saved'])).out
    expect(all).toMatch(/automation\s+1700000000001\s+\d{8}-\d{6}-\d{3}\s+the configuration before a change/)
    expect(all).toMatch(/script\s+goodnight/)
    expect((await hactl(['list', 'saved', 'script'])).out).not.toContain('automation')
  })
})

describe('diff', () => {
  test('shows what a set would change, and changes nothing', async () => {
    const r = await hactl(['diff', 'automation', 'automation.morning_lights'], EVENING.replace('Evening lights', 'Morning lights'))
    expect(r.code).toBe(0)
    expect(r.out).toContain('- as stored, + as it would become')
    expect(r.out).toContain('-       "trigger": "time"')
    expect(r.out).toContain('+       "trigger": "sun"')
    expect(r.out).toContain('    "alias": "Morning lights"')
    expect(ha.posts).toEqual([])
    expect(ha.stored('automation', '1700000000001').triggers[0].trigger).toBe('time')
  })

  test('no difference, and something that does not exist yet', async () => {
    const same = JSON.stringify(ha.stored('automation', '1700000000001'))
    expect((await hactl(['diff', 'automation', '1700000000001'], same)).out).toContain('No difference')
    const fresh = await hactl(['diff', 'automation', 'new'], EVENING)
    expect(fresh.out).toContain('a set would create it')
    expect(fresh.out).toContain('+   "alias": "Evening lights"')
    expect((await hactl(['diff', 'helper', 'input_boolean', 'guest_mode'], 'name: Guests\n')).out).toContain('+   "name": "Guests"')
    expect(ha.posts).toEqual([])
  })

  test('it works with the read-only switch on, because it only reads', async () => {
    expect((await hactl(['diff', 'automation', '1700000000001'], EVENING, { HACTL_READONLY: '1' })).code).toBe(0)
  })
})

describe('preview: what a request for hactl set would change, for the bridge', () => {
  const request = (words: string, body: string, open = "<<'EOF'") => `hactl set ${words} ${open}\n${body.replace(/\n$/, '')}\nEOF`

  test('only one plain hactl set with one here-document is read', () => {
    expect(parseSetRequest(request('automation automation.morning_lights', EVENING))).toEqual({ words: ['automation', 'automation.morning_lights'], body: EVENING.trimEnd() })
    expect(parseSetRequest(request('helper input_boolean new', 'name: A', '<<"EOF"'))?.words).toEqual(['helper', 'input_boolean', 'new'])
    expect(parseSetRequest(request('scene new', 'name: A', '<<EOF'))?.body).toBe('name: A')
    for (const other of [
      'hactl set automation new',
      'hactl set automation new < /tmp/a.yaml',
      'cat a.yaml | hactl set automation new',
      request('automation new', 'a: 1') + ' && rm -rf /tmp/x',
      request('automation new', 'a: 1') + '\nhactl restart --idle',
      'true; ' + request('automation new', 'a: 1'),
      request('automation $(id)', 'a: 1'),
      request('automation new --flag', 'a: 1'),
      request('automation new', 'a: 1\nEOF\nrm -rf /tmp/x'),
      // Without quotes the shell would fill this in before hactl sees it.
      request('automation new', 'alias: $HOME', '<<EOF'),
      "hactl diff automation new <<'EOF'\na: 1\nEOF",
      '',
    ]) {
      expect(parseSetRequest(other)).toBeNull()
    }
  })

  test('a change to something that exists: the changed lines as YAML, with a little around them', async () => {
    const r = await hactl(['preview'], request('automation automation.morning_lights', 'alias: Morning lights\ntriggers:\n  - trigger: time\n    at: "08:30:00"\nactions:\n  - action: light.turn_on\n    target:\n      entity_id: light.kitchen\n'))
    expect(r.code).toBe(0)
    expect(r.out).toContain('-   - at: 07:00:00')
    expect(r.out).toContain('+   - at: 08:30:00')
    expect(r.out).toContain('…')
    expect(r.out).not.toContain('light.kitchen') // unchanged and far from the change
    expect(ha.posts).toEqual([])
    expect(readdirSync(work)).toEqual([]) // no saved copy: nothing was set
  })

  test('nothing to change, something new, and a helper', async () => {
    const same = JSON.stringify(ha.stored('automation', '1700000000001'))
    expect((await hactl(['preview'], request('automation 1700000000001', same))).out).toContain('No difference')
    expect((await hactl(['preview'], request('automation new', EVENING))).out).toBe('New: this creates a new automation.\n')
    expect((await hactl(['preview'], request('script bedtime', 'alias: Bedtime\nsequence: []'))).out).toContain('there is no script bedtime yet')
    const helper = await hactl(['preview'], request('helper input_boolean guest_mode', 'name: Guests'))
    expect(helper.out).toBe('- name: Guest mode\n+ name: Guests\n')
    expect(ha.posts).toEqual([])
  })

  test('any other command gets no answer, and is not run', async () => {
    for (const other of ['docker restart plex', 'hactl restart --idle', 'hactl call light.turn_off light.kitchen', request('automation new', 'a: 1') + ' ; hactl restart --idle']) {
      const r = await hactl(['preview'], other)
      expect(r.out).toBe('')
      expect(r.code).toBe(0)
    }
    expect(ha.posts).toEqual([])
  })

  test('a request that cannot be read gives an error and no text to show; the read-only switch does not stop it', async () => {
    const bad = await hactl(['preview'], request('automation automation.nothing_like_this', EVENING))
    expect(bad.out).toBe('')
    expect(bad.code).not.toBe(0)
    expect((await hactl(['preview'], request('automation new', '- a list'))).out).toBe('')
    expect((await hactl(['preview'], request('automation new', EVENING), { HACTL_READONLY: '1' })).out).toContain('New:')
  })
})
