import { describe, expect, test } from 'bun:test'
import {
  accepts,
  chunk,
  cleanEscapes,
  cronMatches,
  decideNotice,
  describeAddress,
  describeAgent,
  changedLines,
  describeRequest,
  formatSize,
  isQuietAnswer,
  megabytes,
  minutes,
  parseAccess,
  parseCron,
  parseIds,
  parseRunRequest,
  parseSessionHours,
  parseStreamLine,
  showRequest,
  parseTaskConfig,
  safeFileName,
  TASK_NAME,
} from './lib'

const U = '123456789012345678'
const C = '223456789012345678'

describe('parseIds / parseAccess', () => {
  test('commas, spaces and empties', () => {
    expect(parseIds(` ${U}, ${C} `, 'x')).toEqual([U, C])
    expect(parseIds(undefined, 'x')).toEqual([])
  })
  test('rejects names and short numbers', () => {
    expect(() => parseIds('someone#1234', 'x')).toThrow('not a Discord ID')
    expect(() => parseIds('12345', 'x')).toThrow()
  })
  test('no allowlist, no start', () => {
    expect(() => parseAccess({ DISCORD_CHANNELS: C })).toThrow('refusing to start')
  })
  test('mention flag', () => {
    expect(parseAccess({ DISCORD_ALLOWED_USERS: U }).requireMention).toBe(false)
    expect(parseAccess({ DISCORD_ALLOWED_USERS: U, DISCORD_REQUIRE_MENTION: 'true' }).requireMention).toBe(true)
  })
})

describe('accepts', () => {
  const access = parseAccess({ DISCORD_ALLOWED_USERS: U, DISCORD_CHANNELS: C })
  const base = { authorId: U, authorIsBot: false, isDM: false, channelId: C, mentionsBot: false }
  test('allowed user in an opted-in channel', () => expect(accepts(access, base)).toBe(true))
  test('allowed user by DM', () => expect(accepts(access, { ...base, isDM: true, channelId: 'x' })).toBe(true))
  test('other user', () => expect(accepts(access, { ...base, authorId: '999999999999999999' })).toBe(false))
  test('other user by DM', () =>
    expect(accepts(access, { ...base, authorId: '999999999999999999', isDM: true })).toBe(false))
  test('other channel', () => expect(accepts(access, { ...base, channelId: '323456789012345678' })).toBe(false))
  test('bots are ignored', () => expect(accepts(access, { ...base, authorIsBot: true })).toBe(false))
  test('mention required', () => {
    const strict = { ...access, requireMention: true }
    expect(accepts(strict, base)).toBe(false)
    expect(accepts(strict, { ...base, mentionsBot: true })).toBe(true)
    expect(accepts(strict, { ...base, isDM: true })).toBe(true)
  })
})

describe('chunk', () => {
  test('short text is one piece', () => expect(chunk('hello')).toEqual(['hello']))
  test('empty text is nothing', () => expect(chunk('  \n ')).toEqual([]))
  test('every piece fits and nothing is lost', () => {
    const text = Array.from({ length: 400 }, (_, i) => `line ${i} of some output`).join('\n')
    const parts = chunk(text, 500)
    expect(parts.length).toBeGreaterThan(1)
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(504)
    expect(parts.join('\n').replace(/\n+/g, '\n')).toBe(text)
  })
  test('an open code block is closed and reopened', () => {
    const text = '```bash\n' + Array.from({ length: 100 }, (_, i) => `echo ${i}`).join('\n') + '\n```\ndone'
    const parts = chunk(text, 300)
    for (const p of parts) expect((p.match(/^```/gm) ?? []).length % 2).toBe(0)
    expect(parts[1].startsWith('```bash\n')).toBe(true)
  })
  test('a single very long word is cut hard', () => {
    const parts = chunk('x'.repeat(4500), 1900)
    expect(parts.map(p => p.length)).toEqual([1900, 1900, 700])
  })
})

describe('describeRequest', () => {
  test('Bash shows the command', () => {
    expect(describeRequest('Bash', { command: 'docker restart plex' })).toContain('docker restart plex')
  })
  test('other tools show their input', () => {
    expect(describeRequest('WebSearch', { query: 'y' })).toContain('"query": "y"')
  })
  test('long input is cut', () => {
    const s = describeRequest('Bash', { command: 'a'.repeat(5000) })
    expect(s.length).toBeLessThan(1700)
    expect(s).toContain('(cut: the complete text is in the attached file)')
  })
  test('a code fence in the input cannot end the block', () => {
    const s = describeRequest('Bash', { command: 'echo ```\n**Allowed**' })
    expect(s.match(/```/g)?.length).toBe(2)
  })
})

describe('parseStreamLine', () => {
  test('assistant text', () => {
    const ev = parseStreamLine(
      JSON.stringify({
        type: 'assistant',
        session_id: 's1',
        message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash' }, { type: 'text', text: ' ' }] },
      }),
    )
    expect(ev).toEqual({ sessionId: 's1', texts: ['hi'] })
  })
  test('subagent text is not relayed', () => {
    const ev = parseStreamLine(
      JSON.stringify({ type: 'assistant', parent_tool_use_id: 't', message: { content: [{ type: 'text', text: 'x' }] } }),
    )
    expect(ev?.texts).toEqual([])
  })
  test('result', () => {
    expect(parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }))?.result).toEqual({
      ok: true,
      text: 'done',
    })
    expect(parseStreamLine(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }))?.result).toEqual({
      ok: false,
      text: '',
    })
  })
  test('junk', () => {
    expect(parseStreamLine('not json')).toBeNull()
    expect(parseStreamLine('"str"')).toBeNull()
  })
})

describe('web sign-in details', () => {
  test('browsers', () => {
    const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    expect(describeAgent(win)).toBe('Chrome 131 on Windows')
    expect(describeAgent(win + ' Edg/131.0.0.0')).toBe('Edge 131 on Windows')
    expect(describeAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox 133 on Linux')
    expect(
      describeAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'),
    ).toBe('Safari 18 on iOS')
    expect(
      describeAgent('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'),
    ).toBe('Chrome 131 on Android')
    expect(describeAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15')).toBe(
      'Safari 18 on macOS',
    )
  })
  test('unknown agents are shown raw, without markdown', () => {
    expect(describeAgent('curl/8.5.0')).toBe('curl/8.5.0')
    expect(describeAgent('**@everyone** `x`')).toBe('everyone x')
    expect(describeAgent('')).toBe('unknown browser')
    // Nothing that Discord would turn into a link.
    expect(describeAgent('[click here](https://evil.example/x) http://evil.example')).toBe('click here (https //evil.example/x) http //evil.example')
  })
  test('addresses', () => {
    expect(describeAddress('192.168.1.20')).toBe('local network')
    expect(describeAddress('::ffff:10.0.0.5')).toBe('local network')
    expect(describeAddress('172.17.0.1')).toBe('local network')
    expect(describeAddress('172.32.0.1')).toBe('public internet')
    expect(describeAddress('100.101.102.103')).toBe('VPN or carrier-shared range')
    expect(describeAddress('8.8.8.8')).toBe('public internet')
    expect(describeAddress('127.0.0.1')).toBe('this container')
    expect(describeAddress('fd12:3456::1')).toBe('local network')
    expect(describeAddress('2001:db8::1')).toBe('public internet')
    expect(describeAddress('unknown')).toBe('unknown')
  })
})

describe('files', () => {
  test('safeFileName', () => {
    expect(safeFileName('report.txt')).toBe('report.txt')
    expect(safeFileName('../../etc/passwd')).toBe('passwd')
    expect(safeFileName('C:\\Users\\me\\my file (1).log')).toBe('my_file_1_.log')
    expect(safeFileName('.env')).toBe('env')
    expect(safeFileName('..')).toBe('file')
    expect(safeFileName('')).toBe('file')
    expect(safeFileName(null)).toBe('file')
    const long = safeFileName('x'.repeat(200) + '.tar.gz')
    expect(long.length).toBe(80)
    expect(long.endsWith('.gz')).toBe(true)
  })
  test('formatSize', () => {
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(3500)).toBe('3.4 KB')
    expect(formatSize(8 * 1024 * 1024)).toBe('8.0 MB')
  })
  test('megabytes', () => {
    expect(megabytes(undefined, 25)).toBe(25 * 1024 * 1024)
    expect(megabytes('8', 25)).toBe(8 * 1024 * 1024)
    expect(megabytes('0', 25)).toBe(25 * 1024 * 1024)
    expect(megabytes('lots', 25)).toBe(25 * 1024 * 1024)
  })
})

test('minutes', () => {
  expect(minutes(undefined, 60)).toBe(3_600_000)
  expect(minutes('', 60)).toBe(3_600_000)
  expect(minutes('5', 60)).toBe(300_000)
  expect(minutes('0', 60)).toBe(0) // no limit
  expect(minutes('0.5', 60)).toBe(30_000)
  expect(minutes('-1', 60)).toBe(3_600_000)
  expect(minutes('soon', 60)).toBe(3_600_000)
})

test('parseSessionHours', () => {
  expect(parseSessionHours(undefined)).toBe(12)
  expect(parseSessionHours('')).toBe(12)
  expect(parseSessionHours('0')).toBe(0)
  expect(parseSessionHours('1')).toBe(1)
  expect(parseSessionHours('0.5')).toBe(0.5)
  expect(parseSessionHours('72')).toBe(72)
  expect(parseSessionHours('100000')).toBe(168)
  expect(parseSessionHours('-3')).toBe(12)
  expect(parseSessionHours('forever')).toBe(12)
})

describe('cron', () => {
  const at = (s: string) => new Date(s)
  test('every hour on the hour', () => {
    const c = parseCron('0 * * * *')
    expect(cronMatches(c, at('2026-03-04T10:00:30'))).toBe(true)
    expect(cronMatches(c, at('2026-03-04T10:01:00'))).toBe(false)
  })
  test('steps, ranges and lists', () => {
    const c = parseCron('*/15 8-10,20 * * *')
    expect(cronMatches(c, at('2026-03-04T08:45:00'))).toBe(true)
    expect(cronMatches(c, at('2026-03-04T20:30:00'))).toBe(true)
    expect(cronMatches(c, at('2026-03-04T11:00:00'))).toBe(false)
    expect(cronMatches(c, at('2026-03-04T09:20:00'))).toBe(false)
  })
  test('weekday, with 7 as Sunday', () => {
    // 2026-03-08 is a Sunday.
    expect(cronMatches(parseCron('30 3 * * 7'), at('2026-03-08T03:30:00'))).toBe(true)
    expect(cronMatches(parseCron('30 3 * * 0'), at('2026-03-08T03:30:00'))).toBe(true)
    expect(cronMatches(parseCron('30 3 * * 1-5'), at('2026-03-08T03:30:00'))).toBe(false)
  })
  test('day of month OR weekday when both are set', () => {
    const c = parseCron('0 0 1 * 1') // the 1st, or any Monday
    expect(cronMatches(c, at('2026-03-01T00:00:00'))).toBe(true) // Sunday the 1st
    expect(cronMatches(c, at('2026-03-09T00:00:00'))).toBe(true) // Monday the 9th
    expect(cronMatches(c, at('2026-03-10T00:00:00'))).toBe(false)
  })
  test('aliases', () => {
    expect(cronMatches(parseCron('@daily'), at('2026-03-04T00:00:00'))).toBe(true)
    expect(cronMatches(parseCron('@hourly'), at('2026-03-04T07:00:00'))).toBe(true)
  })
  test('rejects bad schedules', () => {
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', 'a * * * *', '*/0 * * * *', '5-1 * * * *', '* * 0 * *', '']) {
      expect(() => parseCron(bad)).toThrow()
    }
  })
})

describe('task config', () => {
  test('defaults', () => {
    const t = parseTaskConfig('{"kind":"script","schedule":"@hourly"}')
    expect(t).toMatchObject({ kind: 'script', enabled: true, timeout: 300, remind: 24 })
    expect(parseTaskConfig('{"kind":"prompt","schedule":"0 8 * * *"}').timeout).toBe(900)
  })
  test('disabled and custom values', () => {
    const t = parseTaskConfig('{"kind":"script","schedule":"@hourly","enabled":false,"timeout":10,"remind":0}')
    expect(t).toMatchObject({ enabled: false, timeout: 10, remind: 0 })
  })
  test('errors name the problem', () => {
    expect(() => parseTaskConfig('{')).toThrow('not valid JSON')
    expect(() => parseTaskConfig('{"kind":"x","schedule":"@hourly"}')).toThrow('"kind"')
    expect(() => parseTaskConfig('{"kind":"script"}')).toThrow('"schedule"')
    expect(() => parseTaskConfig('{"kind":"script","schedule":"nope"}')).toThrow('schedule')
    expect(() => parseTaskConfig('{"kind":"script","schedule":"@hourly","timeout":99999}')).toThrow('"timeout"')
  })
  test('highlight is one of a fixed list, and only for a script task', () => {
    expect(parseTaskConfig('{"kind":"script","schedule":"@hourly"}').highlight).toBe('')
    expect(parseTaskConfig('{"kind":"script","schedule":"@hourly","highlight":"diff"}').highlight).toBe('diff')
    for (const bad of ['"bash"', '"diff\\n```"', '""', '7', 'null']) {
      expect(() => parseTaskConfig(`{"kind":"script","schedule":"@hourly","highlight":${bad}}`)).toThrow('"highlight" must be one of diff, ansi')
    }
    expect(() => parseTaskConfig('{"kind":"prompt","schedule":"@hourly","highlight":"diff"}')).toThrow('script task')
  })
  test('task names', () => {
    expect(TASK_NAME.test('pool-health')).toBe(true)
    for (const bad of ['', '../x', 'Pool', '-x', 'a b', 'x'.repeat(41)]) expect(TASK_NAME.test(bad)).toBe(false)
  })
})

describe('cleanEscapes', () => {
  const ESC = '\x1b'
  test('text without escapes is left alone', () => {
    expect(cleanEscapes('+ ok\n- bad [31m', true)).toBe('+ ok\n- bad [31m')
  })
  test('without colours, every sequence goes', () => {
    expect(cleanEscapes(`${ESC}[1;31mhot${ESC}[0m ${ESC}[2Kdone`, false)).toBe('hot done')
  })
  test('with colours, only colour sequences stay', () => {
    const text = `${ESC}[1;31mhot${ESC}[0m${ESC}[2J${ESC}[10;5H${ESC}]0;title\x07${ESC}]8;;http://x${ESC}\\link${ESC}c${ESC}(B`
    expect(cleanEscapes(text, true)).toBe(`${ESC}[1;31mhot${ESC}[0mlink`)
  })
  test('a sequence cut short and a lone escape character go too', () => {
    expect(cleanEscapes(`ok${ESC}[3\n… (cut)`, true)).toBe('ok\n… (cut)')
    expect(cleanEscapes(`a${ESC}`, true)).toBe('a')
    expect(cleanEscapes(`a${ESC}\nb`, true)).toBe('a\nb')
  })
})

describe('decideNotice', () => {
  const H = 3600_000
  test('quiet success', () => expect(decideNotice(undefined, { ok: true, output: '' }, 0, 24)).toBeNull())
  test('success with output is a report every time', () => {
    expect(decideNotice({ status: 'ok' }, { ok: true, output: 'x' }, 0, 24)).toBe('report')
  })
  test('first failure alerts', () => expect(decideNotice({ status: 'ok' }, { ok: false, output: 'bad' }, 0, 24)).toBe('alert'))
  test('same failure stays quiet until the reminder', () => {
    const prev = { status: 'failing' as const, lastOutput: 'bad', lastNotified: 0 }
    expect(decideNotice(prev, { ok: false, output: 'bad' }, 23 * H, 24)).toBeNull()
    expect(decideNotice(prev, { ok: false, output: 'bad' }, 24 * H, 24)).toBe('alert')
    expect(decideNotice(prev, { ok: false, output: 'bad' }, 500 * H, 0)).toBeNull()
  })
  test('a different failure alerts at once', () => {
    const prev = { status: 'failing' as const, lastOutput: 'bad', lastNotified: 0 }
    expect(decideNotice(prev, { ok: false, output: 'worse' }, H, 24)).toBe('alert')
  })
  test('recovery', () => {
    expect(decideNotice({ status: 'failing', lastOutput: 'bad' }, { ok: true, output: '' }, 0, 24)).toBe('recovered')
  })
})

test('isQuietAnswer', () => {
  for (const s of ['OK', 'ok', ' Ok. \n']) expect(isQuietAnswer(s)).toBe(true)
  for (const s of ['OK, but disk 2 is warm', 'All good', '']) expect(isQuietAnswer(s)).toBe(false)
})

test('parseRunRequest', () => {
  expect(parseRunRequest('Disk-Health')).toEqual({ name: 'disk-health', args: [] })
  expect(parseRunRequest('  ssd-writes   --dry-run  Limit=5 ')).toEqual({ name: 'ssd-writes', args: ['--dry-run', 'Limit=5'] })
  expect(parseRunRequest('')).toEqual({ name: '', args: [] })
  // A slash command pasted as text keeps its field labels.
  const report = { name: 'disk-health', args: ['--report'] }
  expect(parseRunRequest('disk-health arguments: --report')).toEqual(report)
  expect(parseRunRequest('name:disk-health arguments:--report')).toEqual(report)
  expect(parseRunRequest('name: disk-health')).toEqual({ name: 'disk-health', args: [] })
  expect(parseRunRequest('disk-health --note arguments: x')).toEqual({ name: 'disk-health', args: ['--note', 'arguments:', 'x'] })
  expect(() => parseRunRequest('t ' + 'a '.repeat(11))).toThrow('At most 10 arguments')
  expect(() => parseRunRequest('t ' + 'x'.repeat(101))).toThrow('at most 100 characters')
  expect(() => parseRunRequest('t café')).toThrow('plain letters')
})

describe('how a permission request is shown', () => {
  const blocks = (s: string) => [...s.matchAll(/```([a-z]*)\n([\s\S]*?)\n```/g)].map(m => ({ lang: m[1], text: m[2] }))

  test('a command without a here-document is one plain block', () => {
    expect(blocks(describeRequest('Bash', { command: 'docker restart plex' }))).toEqual([{ lang: '', text: 'docker restart plex' }])
  })

  test('hactl set: the command, then its configuration coloured as YAML', () => {
    const command = "hactl set automation new <<'EOF'\nalias: Lamp at 07:00\ntriggers:\n  - trigger: time\n    at: \"07:00:00\"\nEOF"
    expect(blocks(describeRequest('Bash', { command }))).toEqual([
      { lang: '', text: "hactl set automation new <<'EOF'" },
      { lang: 'yaml', text: 'alias: Lamp at 07:00\ntriggers:\n  - trigger: time\n    at: "07:00:00"' },
    ])
  })

  test('a JSON configuration is coloured as JSON; hactl diff is treated like set', () => {
    expect(blocks(describeRequest('Bash', { command: 'hactl diff scene scene.movie <<EOF\n{"name": "Movie"}\nEOF' }))[1]).toEqual({ lang: 'json', text: '{"name": "Movie"}' })
  })

  test('hactl edit: old text in red, new text in green, the markers still there', () => {
    const command = "hactl edit configuration.yaml <<'EOF'\n<<<<<<< OLD\n  purge_keep_days: 10\n=======\n  purge_keep_days: 30\n  commit_interval: 5\n>>>>>>> NEW\nEOF"
    expect(blocks(describeRequest('Bash', { command }))).toEqual([
      { lang: '', text: "hactl edit configuration.yaml <<'EOF'" },
      { lang: 'diff', text: '<<<<<<< OLD\n-   purge_keep_days: 10\n=======\n+   purge_keep_days: 30\n+   commit_interval: 5\n>>>>>>> NEW' },
    ])
  })

  test('a Python here-document is coloured as Python, and what follows it is shown too', () => {
    const command = "host smartctl -j -a /dev/sdb | python3 - <<'PY'\nimport json, sys\nprint(json.load(sys.stdin)['model_name'])\nPY\necho done"
    expect(blocks(describeRequest('Bash', { command }))).toEqual([
      { lang: '', text: "host smartctl -j -a /dev/sdb | python3 - <<'PY'" },
      { lang: 'python', text: "import json, sys\nprint(json.load(sys.stdin)['model_name'])" },
      { lang: '', text: 'PY\necho done' },
    ])
  })

  test('a here-document with nothing to colour stays in the one block', () => {
    const command = 'cat > /workspace/note.txt <<EOF\nhello\nEOF'
    expect(blocks(describeRequest('Bash', { command }))).toEqual([{ lang: '', text: command }])
    // One that is never closed is shown as it is.
    expect(blocks(describeRequest('Bash', { command: 'python3 - <<PY\nprint(1)' }))).toEqual([{ lang: '', text: 'python3 - <<PY\nprint(1)' }])
  })

  test('every character of the command is in what is shown, except a closing word at the very end', () => {
    const command = "a=1\npython3 - <<'PY'\nx = 1\nPY\nhactl set script s <<EOF\nalias: S\nEOF\n"
    const shown = blocks(describeRequest('Bash', { command }))
    expect(shown.map(b => b.text).join('\n')).toBe("a=1\npython3 - <<'PY'\nx = 1\nPY\nhactl set script s <<EOF\nalias: S")
    expect(shown.map(b => b.lang)).toEqual(['', 'python', '', 'yaml'])
  })

  test('an edit is shown as a diff under the file it changes', () => {
    const s = describeRequest('Edit', { file_path: '/workspace/tasks/disk/check.sh', old_string: 'limit=80\necho a', new_string: 'limit=90\necho a' })
    expect(blocks(s)).toEqual([
      { lang: '', text: '/workspace/tasks/disk/check.sh' },
      { lang: 'diff', text: '- limit=80\n- echo a\n+ limit=90\n+ echo a' },
    ])
    expect(describeRequest('Edit', { file_path: '/x', old_string: 'a', new_string: 'b', replace_all: true })).toContain('/x  (every occurrence)')
  })

  test('several edits of one file are a diff each', () => {
    const s = describeRequest('MultiEdit', { file_path: '/x.py', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] })
    expect(blocks(s)).toEqual([
      { lang: '', text: '/x.py  (2 edits)' },
      { lang: 'diff', text: '- a\n+ b' },
      { lang: 'diff', text: '- c\n+ d' },
    ])
  })

  test('a new file is shown in its own language', () => {
    expect(blocks(describeRequest('Write', { file_path: '/workspace/tasks/t/check.py', content: 'print(1)' }))).toEqual([
      { lang: '', text: '/workspace/tasks/t/check.py' },
      { lang: 'python', text: 'print(1)' },
    ])
    expect(blocks(describeRequest('Write', { file_path: '/workspace/tasks/t/task.json', content: '{}' }))[1].lang).toBe('json')
    expect(blocks(describeRequest('Write', { file_path: '/workspace/notes', content: 'x' }))[1].lang).toBe('')
  })

  test('anything else is shown as its input, as before', () => {
    expect(describeRequest('Read', { file_path: '/etc/hosts' })).toContain('/etc/hosts')
    expect(describeRequest('WebFetch', { url: 'https://example.com', prompt: 'p' })).toContain('"url": "https://example.com"')
  })

  test('what a request would change goes above it; the request stays complete below', () => {
    const command = "hactl set automation automation.lamp <<'EOF'\nalias: Lamp at 08:30\nEOF"
    const shown = showRequest('Bash', { command }, 1500, '- alias: Lamp at 07:00\n+ alias: Lamp at 08:30\n')
    expect(shown.cut).toBe(false)
    expect(shown.text).toBe(
      '🔐 **Permission needed: Bash**\n**What changes** (`-` as it is now, `+` as it would become)\n```diff\n- alias: Lamp at 07:00\n+ alias: Lamp at 08:30\n```\n' +
        "**The request**\n```\nhactl set automation automation.lamp <<'EOF'\n```\n```yaml\nalias: Lamp at 08:30\n```",
    )
    // No preview, or an empty one: exactly as without.
    expect(showRequest('Bash', { command }, 1500, ' \n').text).toBe(showRequest('Bash', { command }).text)
  })

  test('a preview that is a sentence is not coloured as a diff, and cannot end its block', () => {
    const text = describeRequest('Bash', { command: 'x' }, 1500, 'New: this creates a new automation. ```@everyone')
    expect(text).toContain('**What changes**\n```\nNew: this creates a new automation. `')
    expect(text).not.toContain('```@everyone')
  })

  test('a long preview is cut and says where the rest is; the request keeps its room and its own cut', () => {
    const big = Array.from({ length: 200 }, (_, n) => `- old ${n}\n+ new ${n}`).join('\n')
    const short = showRequest('Bash', { command: 'hactl call light.turn_on' }, 1500, big)
    expect(short.cut).toBe(false) // the request itself is complete
    expect(short.text).toContain('(more changes: the request below is complete)')
    expect(short.text).toContain('hactl call light.turn_on')
    expect(short.text.length).toBeLessThan(1000)
    const long = showRequest('Bash', { command: "hactl set automation new <<'EOF'\n" + 'a: 1\n'.repeat(600) + 'EOF' }, 1500, big)
    expect(long.cut).toBe(true)
    expect(long.text.length).toBeLessThan(1900)
  })

  test('a long request is cut inside its block, and says so once', () => {
    const shown = showRequest('Bash', { command: "hactl set automation new <<'EOF'\n" + 'a: 1\n'.repeat(600) + 'EOF' })
    expect(shown.cut).toBe(true)
    expect(shown.text.length).toBeLessThan(1700)
    expect(shown.text.match(/cut: the complete text is in the attached file/g)?.length).toBe(1)
    expect(shown.text.match(/```/g)!.length % 2).toBe(0)
    expect(showRequest('Bash', { command: 'ls' }).cut).toBe(false)
  })

  test('a diff that only fits because of its markers is still called cut when it is', () => {
    // 1490 characters of old text fit; with "- " in front of 300 lines they do not.
    const shown = showRequest('Edit', { file_path: '/x', old_string: 'abc\n'.repeat(300), new_string: 'z' })
    expect(shown.cut).toBe(true)
  })

  test('a code fence inside any block cannot end it', () => {
    const s = describeRequest('Edit', { file_path: '/x.md', old_string: '```\ncode\n```', new_string: 'none' })
    expect(s.match(/```/g)!.length).toBe(4)
  })

  test('what changed between two texts, with a little of what did not', () => {
    const before = 'a\nb\nc\nd\ne\nf\ng\nh'
    const after = 'a\nb\nc\nD\ne\nf\ng\nh\ni'
    expect(changedLines(before, after, 1)).toBe('…\n  c\n- d\n+ D\n  e\n…\n  h\n+ i')
    expect(changedLines('same', 'same')).toBe('…')
  })
})
