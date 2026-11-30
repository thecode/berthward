// hactl edit and hactl restore file, with a configuration folder of the
// tests' own and the stand-in Home Assistant for the configuration check.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyBlocks, parseBlocks, refusal } from './files'
import { TOKEN, startFakeHa, type FakeHa } from './testing/fake-ha'

let ha: FakeHa
let dir: string
let work: string
let config: string

const CONFIGURATION = `default_config:

recorder:
  purge_keep_days: 10

logger:
  default: warning
`

beforeAll(() => {
  ha = startFakeHa()
  dir = mkdtempSync(join(tmpdir(), 'hactl-files-'))
  writeFileSync(join(dir, 'token'), TOKEN)
})
afterAll(() => {
  ha.stop()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  ha.reset()
  work = mkdtempSync(join(dir, 'work-'))
  config = mkdtempSync(join(dir, 'config-'))
  writeFileSync(join(config, 'configuration.yaml'), CONFIGURATION)
  writeFileSync(join(config, 'secrets.yaml'), 'mqtt_password: hunter2\n')
  writeFileSync(join(config, 'automations.yaml'), '[]\n')
  mkdirSync(join(config, '.storage'))
  writeFileSync(join(config, '.storage', 'core.config_entries'), '{}')
})

async function hactl(args: string[], stdin?: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'hactl.ts'), ...args], {
    env: { PATH: process.env.PATH ?? '', TZ: 'UTC', HACTL_SUPERVISOR_URL: ha.url, HACTL_TOKEN_FILE: join(dir, 'token'), HACTL_WORKDIR: work, HACTL_CONFIG_DIR: config, HACTL_NO_WAIT: '1', ...env },
    stdin: stdin === undefined ? 'ignore' : new Response(stdin).body!,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}
const block = (old: string, neu: string) => `<<<<<<< OLD\n${old}\n=======\n${neu}\n>>>>>>> NEW\n`
const file = (name: string) => readFileSync(join(config, name), 'utf8')
const KEEP_30 = block('  purge_keep_days: 10', '  purge_keep_days: 30')

describe('the change on standard input', () => {
  test('blocks of old and new text, one or several', () => {
    expect(parseBlocks(block('a', 'b'))).toEqual([{ old: 'a', new: 'b' }])
    expect(parseBlocks(block('a\n  b', 'c') + '\n' + block('', 'd\ne'))).toEqual([{ old: 'a\n  b', new: 'c' }, { old: '', new: 'd\ne' }])
    for (const bad of ['', 'purge_keep_days: 30', '<<<<<<< OLD\na\n=======\nb\n', block('a', 'b') + 'stray']) expect(() => parseBlocks(bad)).toThrow()
  })

  test('the old text must be in the file exactly once', () => {
    expect(applyBlocks('a: 1\nb: 2\n', [{ old: 'b: 2', new: 'b: 3' }])).toBe('a: 1\nb: 3\n')
    expect(() => applyBlocks('a: 1\n', [{ old: 'b: 2', new: 'x' }])).toThrow(/not in the file/)
    expect(() => applyBlocks('a: 1\na: 1\n', [{ old: 'a: 1', new: 'x' }])).toThrow(/2 times/)
    // "$&" in the new text is text, not a pattern.
    expect(applyBlocks('a: 1\n', [{ old: 'a: 1', new: 'a: "$&"' }])).toBe('a: "$&"\n')
  })

  test('an empty old text adds at the end, or makes the file', () => {
    expect(applyBlocks('a: 1\n', [{ old: '', new: 'b: 2' }])).toBe('a: 1\nb: 2\n')
    expect(applyBlocks(null, [{ old: '', new: 'b: 2' }])).toBe('b: 2\n')
    expect(() => applyBlocks(null, [{ old: 'a', new: 'b' }])).toThrow(/does not exist yet/)
  })
})

describe('which files', () => {
  test('YAML files of the configuration, and nothing Home Assistant owns or that holds credentials', () => {
    for (const ok of ['configuration.yaml', 'packages/heating.yaml', 'blueprints/automation/x/y.yaml', 'esphome/device.yml', 'automations/yaml_only.yaml']) expect(refusal(ok)).toBe('')
    expect(refusal('.storage/core.config_entries')).toContain('.storage')
    expect(refusal('secrets.yaml')).toContain('credentials')
    expect(refusal('esphome/secrets.yaml')).toContain('credentials')
    expect(refusal('custom_components/x/manifest.yaml')).toContain('managed')
    expect(refusal('www/x.yaml')).toContain('managed')
    expect(refusal('.cloud/x.yaml')).toContain('hidden')
    expect(refusal('home-assistant_v2.db')).toContain('only YAML')
    expect(refusal('automations.yaml')).toContain('hactl set automation')
    expect(refusal('scripts.yaml')).toContain('hactl set script')
    expect(refusal('packages/automations.yaml')).toBe('')
  })

  test('a refused file is not touched, however it is named', async () => {
    const secret = file('secrets.yaml')
    for (const path of ['secrets.yaml', './secrets.yaml', 'packages/../secrets.yaml', '.storage/core.config_entries', 'automations.yaml']) {
      const r = await hactl(['edit', path], block('', 'x: 1'))
      expect(r.code).toBe(1)
      expect(r.err).toContain('is not edited')
    }
    expect(file('secrets.yaml')).toBe(secret)
    expect(file('.storage/core.config_entries')).toBe('{}')
  })

  test('a path that leaves the configuration folder is refused, directly or through a link', async () => {
    for (const path of ['../outside.yaml', '/etc/passwd.yaml', '..']) expect((await hactl(['edit', path], block('', 'x: 1'))).code).toBe(64)
    writeFileSync(join(dir, 'outside.yaml'), 'a: 1\n')
    symlinkSync(join(dir, 'outside.yaml'), join(config, 'link.yaml'))
    const linked = await hactl(['edit', 'link.yaml'], block('a: 1', 'a: 2'))
    expect(linked.code).toBe(64)
    expect(readFileSync(join(dir, 'outside.yaml'), 'utf8')).toBe('a: 1\n')
    // A link to a refused file inside the folder is the refused file.
    symlinkSync(join(config, 'secrets.yaml'), join(config, 'alias.yaml'))
    expect((await hactl(['edit', 'alias.yaml'], block('', 'x: 1'))).err).toContain('credentials')
  })
})

describe('edit', () => {
  test('changes the file, saves it first, and has Home Assistant check the result', async () => {
    const r = await hactl(['edit', 'configuration.yaml'], KEEP_30)
    expect(r.code).toBe(0)
    expect(file('configuration.yaml')).toBe(CONFIGURATION.replace('10', '30'))
    expect(r.out).toContain('Changed ')
    expect(r.out).toContain('The configuration check passes with the change in it.')
    expect(r.out).toContain('Read back: the file reads as intended.')
    expect(r.out).toContain('Nothing is loaded yet.')
    const saved = readdirSync(join(work, 'ha-saved', 'file', 'configuration.yaml'))
    expect(saved.length).toBe(1)
    const copy = JSON.parse(readFileSync(join(work, 'ha-saved', 'file', 'configuration.yaml', saved[0]), 'utf8'))
    expect(copy).toMatchObject({ kind: 'file', existed: true, config: { path: 'configuration.yaml', content: CONFIGURATION } })
    // Checked before the change and after it.
    expect(ha.requests.slice(-2)).toEqual(['POST /core/api/config/core/check_config', 'POST /core/api/config/core/check_config'])
  })

  test('when the configuration check fails, the file is put back', async () => {
    ha.invalidConfig = true
    const r = await hactl(['edit', 'configuration.yaml'], KEEP_30)
    expect(r.code).toBe(1)
    expect(r.err).toContain('the file was put back as it was')
    expect(r.err).toContain('Integration not found')
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
  })

  test('a warning the change brings puts the file back too; one that was there before does not', async () => {
    // Home Assistant calls an integration it does not know a warning, not an error.
    ha.configWarnings = () => (file('configuration.yaml').includes('no_such_integration') ? "Integration error: no_such_integration - Integration 'no_such_integration' not found." : null)
    const r = await hactl(['edit', 'configuration.yaml'], block('', 'no_such_integration:\n  option: 1'))
    expect(r.code).toBe(1)
    expect(r.err).toContain('warns about the configuration with this change in it, and did not before')
    expect(r.err).toContain("Integration 'no_such_integration' not found")
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
    // An old warning is the owner's business, not a reason to refuse an unrelated change.
    ha.configWarnings = () => 'Some older warning.'
    const ok = await hactl(['edit', 'configuration.yaml'], KEEP_30)
    expect(ok.code).toBe(0)
    expect(ok.out).toContain('already warned of before the change')
    expect(file('configuration.yaml')).toContain('purge_keep_days: 30')
  })

  test('a result that is not YAML is not written', async () => {
    const r = await hactl(['edit', 'configuration.yaml'], block('  purge_keep_days: 10', '  purge_keep_days: [30'))
    expect(r.code).toBe(1)
    expect(r.err).toContain('would not be valid YAML')
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
    expect(existsSync(join(work, 'ha-saved'))).toBe(false)
  })

  test('old text that is not there, or there twice, changes nothing and says why', async () => {
    const missing = await hactl(['edit', 'configuration.yaml'], block('purge_keep_days: 99', 'x'))
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('the old text is not in the file')
    writeFileSync(join(config, 'twice.yaml'), 'a: 1\nb:\n  a: 1\n')
    expect((await hactl(['edit', 'twice.yaml'], block('a: 1', 'a: 2'))).err).toContain('2 times')
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
  })

  test('several blocks in one command; tags of Home Assistant are fine', async () => {
    const r = await hactl(['edit', 'configuration.yaml'], KEEP_30 + block('  default: warning', '  default: info') + block('', 'mqtt:\n  password: !secret mqtt_password\nautomation yaml: !include_dir_merge_list automations/'))
    expect(r.code).toBe(0)
    expect(r.out).toContain('(3 blocks)')
    const text = file('configuration.yaml')
    expect(text).toContain('purge_keep_days: 30')
    expect(text).toContain('default: info')
    expect(text.endsWith('automation yaml: !include_dir_merge_list automations/\n')).toBe(true)
  })

  test('a new file in a new folder, and a change that changes nothing', async () => {
    const r = await hactl(['edit', 'packages/heating.yaml'], block('', 'input_boolean:\n  heating_holiday:\n    name: Heating holiday'))
    expect(r.out).toContain('Created ')
    expect(file('packages/heating.yaml')).toBe('input_boolean:\n  heating_holiday:\n    name: Heating holiday\n')
    const same = await hactl(['edit', 'configuration.yaml'], block('  purge_keep_days: 10', '  purge_keep_days: 10'))
    expect(same.out).toContain('No change')
  })

  test('new text that names a protected entity is refused', async () => {
    writeFileSync(join(work, 'ha-protected.txt'), 'switch.panel_feed\n')
    const r = await hactl(['edit', 'configuration.yaml'], block('', 'switch:\n  - platform: template\n    switches:\n      x:\n        turn_on:\n          action: switch.turn_off\n          target:\n            entity_id: switch.panel_feed'))
    expect(r.code).toBe(1)
    expect(r.err).toContain('protected entities')
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
  })

  test('the read-only switch stops it; without a change on standard input nothing happens', async () => {
    expect((await hactl(['edit', 'configuration.yaml'], KEEP_30, { HACTL_READONLY: '1' })).err).toContain('This run is read-only')
    expect((await hactl(['edit', 'configuration.yaml'], '')).code).toBe(64)
    expect((await hactl(['edit'], KEEP_30)).code).toBe(64)
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
  })
})

describe('restore file', () => {
  test('brings the file back as it was, and that can be taken back too', async () => {
    await hactl(['edit', 'configuration.yaml'], KEEP_30)
    const r = await hactl(['restore', 'file', 'configuration.yaml'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('Restored ')
    expect(file('configuration.yaml')).toBe(CONFIGURATION)
    await hactl(['restore', 'file', 'configuration.yaml'])
    expect(file('configuration.yaml')).toContain('purge_keep_days: 30')
  })

  test('a file that was created is removed again; one without a copy says so', async () => {
    await hactl(['edit', 'packages/new.yaml'], block('', 'a: 1'))
    expect((await hactl(['restore', 'file', 'packages/new.yaml'])).out).toContain('did not exist then, so it is removed now')
    expect(existsSync(join(config, 'packages', 'new.yaml'))).toBe(false)
    expect((await hactl(['restore', 'file', 'configuration.yaml'])).err).toContain('There is no saved copy')
    expect((await hactl(['restore', 'file', 'secrets.yaml'])).err).toContain('is not edited')
  })

  test('list saved shows file copies by their path', async () => {
    await hactl(['edit', 'packages/heating.yaml'], block('', 'a: 1'))
    await hactl(['edit', 'packages/heating.yaml'], block('a: 1', 'a: 2'))
    const out = (await hactl(['list', 'saved', 'file'])).out
    expect(out).toMatch(/file\s+packages\/heating\.yaml\s+\d{8}-\d{6}-\d{3}\s+the file before a change/)
    expect(out).toMatch(/file\s+packages\/heating\.yaml\s+\d{8}-\d{6}-\d{3}\s+nothing \(it did not exist yet\)/)
  })
})
