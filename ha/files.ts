// hactl edit: changes to the YAML files of the Home Assistant configuration,
// for what has no API (configuration.yaml, packages, YAML-only entities).
//
// It is the only way Claude writes there. The Edit tool is denied for the
// folder and a shell command that writes into it asks with a reason, because
// only this verb does what has to happen around such a change:
//   - the change is spelled out on standard input, old text and new text, so
//     the command the owner approves shows exactly what is replaced by what;
//   - files Home Assistant owns, and files that hold credentials, are refused;
//   - the file as it was is saved first, and `restore file` brings it back;
//   - the result must be YAML, and Home Assistant's configuration check runs
//     afterwards: if it fails, or warns of something it did not warn of
//     before, the file is put back as it was. (An integration that does not
//     exist is a warning to Home Assistant, not an error.)
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Api, HaError } from './api'
import { copiesDir, copiesOf, protectedIn, refuseProtected, saveCopy, type Copy } from './build'
import { UsageError, cell, clean, type Args } from './lib'

const configDir = (): string => resolve(process.env.HACTL_CONFIG_DIR ?? '/homeassistant')

/** Why a file is not for editing, or '' when it is. `rel` uses "/" and has no "..". */
export function refusal(rel: string): string {
  const parts = rel.split('/')
  const name = parts[parts.length - 1]
  if (parts.some(p => p === '.storage')) return 'Home Assistant owns .storage and rewrites it while running; its APIs are the way to change what is in it'
  if (parts.some(p => p.startsWith('.'))) return 'it is a hidden file or folder'
  if (name === 'secrets.yaml') return 'it holds credentials; write `!secret <name>` and ask the owner to add the value'
  if (['custom_components', 'www', 'deps', 'tts', 'backups', 'image', 'media'].includes(parts[0])) return `the ${parts[0]} folder is managed by Home Assistant or by HACS`
  if (!/\.ya?ml$/.test(name)) return 'only YAML files (.yaml, .yml) are edited'
  if (parts.length === 1 && ['automations.yaml', 'scripts.yaml', 'scenes.yaml'].includes(name)) {
    return `Home Assistant's editors manage ${name}; \`hactl set ${name.replace(/s\.yaml$/, '')} …\` changes what is in it`
  }
  return ''
}

/** The file a path names, as an absolute path inside the configuration folder and relative to it. */
function locate(path: string): { abs: string; rel: string } {
  const root = configDir()
  const abs = resolve(root, path)
  const rel = relative(root, abs).split(sep).join('/')
  if (rel === '' || rel.startsWith('..') || resolve(root, rel) !== abs) throw new UsageError(`"${cell(path, 80)}" is not inside the Home Assistant configuration (${root})`)
  // A link must not lead out of the folder, or to one of the refused files.
  const parent = existsSync(abs) ? abs : dirname(abs)
  if (existsSync(parent)) {
    const real = realpathSync(parent)
    const realRoot = realpathSync(root)
    if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new UsageError(`"${cell(path, 80)}" leads outside the Home Assistant configuration`)
    const realRel = relative(realRoot, existsSync(abs) ? real : join(real, abs.slice(dirname(abs).length + 1))).split(sep).join('/')
    return { abs, rel: realRel }
  }
  return { abs, rel }
}

export interface Block {
  old: string
  new: string
}

const OLD = '<<<<<<< OLD'
const MID = '======='
const NEW = '>>>>>>> NEW'

/** The change on standard input: one or more blocks of old text and new text. */
export function parseBlocks(text: string): Block[] {
  const blocks: Block[] = []
  let part: 'out' | 'old' | 'new' = 'out'
  let old: string[] = []
  let neu: string[] = []
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (part === 'out') {
      if (line === OLD) {
        part = 'old'
        old = []
        neu = []
      } else if (line.trim() !== '') throw new UsageError(`unexpected text outside a block: "${cell(line, 60)}"`)
    } else if (part === 'old') {
      if (line === MID) part = 'new'
      else old.push(line)
    } else if (line === NEW) {
      blocks.push({ old: old.join('\n'), new: neu.join('\n') })
      part = 'out'
    } else neu.push(line)
  }
  if (part !== 'out') throw new UsageError(`a block is not closed: every block is "${OLD}", the old text, "${MID}", the new text, "${NEW}"`)
  if (blocks.length === 0) {
    throw new UsageError(`hactl edit expects the change on standard input:\n${OLD}\n<the text as it is now, exactly>\n${MID}\n<the text it becomes>\n${NEW}\nAn empty old text adds the new text at the end of the file, or makes a new file.`)
  }
  return blocks
}

/** The file's text with the blocks applied; throws with the reason when one does not fit. */
export function applyBlocks(before: string | null, blocks: Block[]): string {
  let text = before ?? ''
  for (const [n, block] of blocks.entries()) {
    if (block.old === '') {
      text = text === '' ? block.new : text.replace(/\n*$/, '\n') + block.new
      continue
    }
    if (before === null) throw new HaError('The file does not exist yet, so there is no old text to replace. Use an empty old text to create it.')
    const count = text.split(block.old).length - 1
    if (count === 0) throw new HaError(`Block ${n + 1}: the old text is not in the file. It must match exactly, spaces included. Read the file again (it may have changed) and copy the text from it.`)
    if (count > 1) throw new HaError(`Block ${n + 1}: the old text is in the file ${count} times. Include more of the lines around it, so that it is there once.`)
    text = text.replace(block.old, () => block.new)
  }
  return text.endsWith('\n') || text === '' ? text : text + '\n'
}

const fileId = (rel: string): string => rel.replace(/\//g, '__')

export async function editFile(api: Api, args: Args): Promise<number> {
  const path = args.words[0]
  if (!path) throw new UsageError('hactl edit needs a file: hactl edit configuration.yaml, with the change on standard input')
  const { abs, rel } = locate(path)
  const why = refusal(rel)
  if (why) {
    console.error(`Refused: ${cell(rel)} is not edited: ${why}.`)
    return 1
  }
  const blocks = parseBlocks(await Bun.stdin.text())
  const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null
  const after = applyBlocks(before, blocks)
  if (after === before) {
    console.log(`No change: ${cell(rel)} already reads like that.`)
    return 0
  }
  try {
    ;(Bun as any).YAML.parse(after)
  } catch (e) {
    console.error(`Refused: with this change ${cell(rel)} would not be valid YAML (${e instanceof Error ? clean(e.message.split('\n')[0]) : e}). Nothing was written.`)
    return 1
  }
  const hit = protectedIn(blocks.map(b => b.new))
  if (hit.length) return refuseProtected(hit, 'the new text')

  // What Home Assistant says about the configuration as it is, to tell a new
  // complaint from an old one.
  const check = (): Promise<any> =>
    api.core('/config/core/check_config', {}).catch(e => ({ result: 'unknown', errors: e instanceof Error ? e.message : String(e) }))
  const baseline = await check()

  const copy = saveCopy('file', fileId(rel), before === null ? null : { path: rel, content: before })
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, after)
  console.log(`${before === null ? 'Created' : 'Changed'} ${abs} (${blocks.length} ${blocks.length === 1 ? 'block' : 'blocks'}).`)
  console.log(`Saved first: ${copy}. \`hactl restore file ${rel}\` brings that back.`)

  // Home Assistant's own judgement of the whole configuration, with the change in it.
  const result = await check()
  const newWarning = result.result === 'valid' && result.warnings && result.warnings !== baseline.warnings
  if (result.result === 'invalid' || newWarning) {
    if (before === null) rmSync(abs, { force: true })
    else writeFileSync(abs, before)
    console.error(
      result.result === 'invalid'
        ? `The configuration check failed with this change, so the file was put back as it was:\n${clean(String(result.errors))}`
        : `Home Assistant warns about the configuration with this change in it, and did not before, so the file was put back as it was:\n${clean(String(result.warnings))}`,
    )
    return 1
  }
  if (result.result !== 'valid') console.log(`The configuration could not be checked (${clean(String(result.errors))}). Run \`hactl check\` before any reload or restart.`)
  else console.log(`The configuration check passes with the change in it.${result.warnings ? ' (It warns of something it already warned of before the change; `hactl check` shows it.)' : ''}`)
  console.log(readFileSync(abs, 'utf8') === after ? 'Read back: the file reads as intended.' : 'Read back: the file does NOT read as intended; something else wrote to it.')
  console.log(
    'Nothing is loaded yet. `hactl reload <domain>` applies it where a reload is enough. A reload only reaches what is already loaded: ' +
      'the first section of an integration (the first `template:`, `mqtt:` …) and settings such as `recorder` or `logger` need `hactl restart`. ' +
      'Afterwards, check that the entity or the setting is really there.',
  )
  return 0
}

export async function restoreFile(api: Api, args: Args): Promise<number> {
  const path = args.words[1]
  if (!path) throw new UsageError('hactl restore file needs the file: hactl restore file configuration.yaml')
  const { abs, rel } = locate(path)
  const why = refusal(rel)
  if (why) {
    console.error(`Refused: ${cell(rel)} is not edited: ${why}.`)
    return 1
  }
  const copies = copiesOf('file', fileId(rel))
  if (copies.length === 0) throw new HaError(`There is no saved copy of ${cell(rel)}. \`hactl list saved file\` shows what there is.`)
  const wanted = args.flags.copy ? `${args.flags.copy.replace(/\.json$/, '')}.json` : copies[copies.length - 1]
  if (!copies.includes(wanted)) throw new HaError(`There is no copy "${cell(args.flags.copy)}" of ${cell(rel)}. Copies: ${copies.map(c => c.replace(/\.json$/, '')).join(', ')}`)
  const copy = JSON.parse(readFileSync(join(copiesDir('file', fileId(rel)), wanted), 'utf8')) as Copy
  const now = existsSync(abs) ? readFileSync(abs, 'utf8') : null
  const saved = saveCopy('file', fileId(rel), now === null ? null : { path: rel, content: now })
  if (!copy.existed) {
    rmSync(abs, { force: true })
    console.log(`Restored ${abs} to copy ${wanted.replace(/\.json$/, '')}: the file did not exist then, so it is removed now.`)
  } else {
    writeFileSync(abs, String((copy.config as any).content))
    console.log(`Restored ${abs} to copy ${wanted.replace(/\.json$/, '')}.`)
  }
  console.log(`Saved first: ${saved} (what was there before the restore).`)
  const result = await api.core('/config/core/check_config', {}).catch(() => ({ result: 'unknown' }))
  console.log(result.result === 'valid' ? 'The configuration check passes.' : `The configuration check says: ${clean(String(result.errors ?? result.result))}`)
  console.log('Nothing is loaded yet. `hactl reload <domain>` or `hactl restart` applies it.')
  return 0
}
