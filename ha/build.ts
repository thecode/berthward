// hactl's verbs that build: writing, removing and restoring automations,
// scripts, scenes and helpers, through Home Assistant's own configuration
// APIs (the ones its editors use), never by editing its files.
//
// The new configuration comes on standard input, so the command the owner
// approves contains all of it. Around every write:
//   - the id of an existing thing is never changed;
//   - an automation's triggers, conditions and actions are validated first;
//   - a configuration that names a protected entity is refused;
//   - the configuration as it was is saved first, and `restore` brings it back;
//   - afterwards it is read back and compared with what was sent.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Api, HaError } from './api'
import { HELPER_DOMAINS, UsageError, cell, clean, localStamp, pretty, printRows, storedId, type Args, type State } from './lib'
import { matcher, protectedPatterns, workdir } from './operate'

const KINDS = ['automation', 'script', 'scene', 'helper']
const KEPT_COPIES = 20

// ── The configuration on standard input ──────────────────────────────────────

/** JSON or YAML, whichever it is; always one mapping. */
export function parseConfig(text: string): Record<string, unknown> {
  if (!text.trim()) throw new UsageError('the configuration is expected on standard input, as JSON or YAML')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    try {
      value = (Bun as any).YAML.parse(text)
    } catch (e) {
      throw new UsageError(`the configuration on standard input is neither JSON nor YAML: ${e instanceof Error ? e.message.split('\n')[0] : e}`)
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UsageError('the configuration must be one mapping (not a list, not a single value)')
  return value as Record<string, unknown>
}

/** The same content gives the same text: keys sorted, at every depth. */
export function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, sort((v as any)[k])])) : v
  return JSON.stringify(sort(value), null, 2)
}

/** Lines of `before` and `after` with "-", "+" or two spaces in front. */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split('\n')
  const b = after.split('\n')
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out: string[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) out.push('  ' + a[i++]), j++
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push('- ' + a[i++])
    else out.push('+ ' + b[j++])
  }
  while (i < a.length) out.push('- ' + a[i++])
  while (j < b.length) out.push('+ ' + b[j++])
  return out
}

// ── Protected entities inside a configuration ────────────────────────────────

/** The protected entities a configuration names, anywhere in it. */
export function protectedIn(config: unknown): string[] {
  const patterns = protectedPatterns()
  if (patterns.length === 0) return []
  const isProtected = matcher(patterns)
  const hit = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const word of v.toLowerCase().split(/[^a-z0-9_.]+/)) if (/^[a-z0-9_]+\.[a-z0-9_]+$/.test(word) && isProtected(word)) hit.add(word)
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      for (const [key, value] of Object.entries(v)) {
        walk(key)
        walk(value)
      }
    }
  }
  walk(config)
  return [...hit].sort()
}

export function refuseProtected(hit: string[], what: string): number {
  console.error(
    `Refused: ${what} names ${hit.map(h => cell(h)).join(', ')}, which ${hit.length === 1 ? 'is' : 'are'} on the owner's list of protected entities.\n` +
      'Nothing was sent to Home Assistant. Only the owner can take an entity off that list.',
  )
  return 1
}

/**
 * Whether starting this script, automation or scene would reach a protected
 * entity. With protected entities set, one whose configuration cannot be
 * read (written in YAML without an id) is refused as well: nobody can say
 * what it switches.
 */
export async function refuseIfReachesProtected(api: Api, entityIds: string[]): Promise<number> {
  if (protectedPatterns().length === 0) return 0
  for (const entityId of entityIds) {
    const kind = entityId.split('.')[0]
    if (!['script', 'automation', 'scene'].includes(kind)) continue
    let config: unknown
    try {
      config = await api.core(`/config/${kind}/config/${encodeURIComponent(await storedId(api, kind, entityId))}`)
    } catch (e) {
      // One that does not exist is said to not exist, not to be hidden.
      if (e instanceof HaError && e.message.startsWith('There is no entity')) throw e
      console.error(`Refused: ${cell(entityId)} cannot be inspected (it is written in YAML without an id), and protected entities are set, so hactl cannot tell whether it switches one of them. Nothing was sent.`)
      return 1
    }
    const hit = protectedIn(config)
    if (hit.length) return refuseProtected(hit, `${cell(entityId)}`)
  }
  return 0
}

// ── Saved copies ─────────────────────────────────────────────────────────────

export interface Copy {
  saved_at: string
  kind: string
  id: string
  /** False: there was nothing under this id, so restoring this copy removes it. */
  existed: boolean
  config: unknown
}

const savedRoot = (): string => join(workdir(), 'ha-saved')
const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
export const copiesDir = (kind: string, id: string): string => join(savedRoot(), kind, safe(id))

/** Writes the configuration as it is now, before it changes. Returns the file. */
export function saveCopy(kind: string, id: string, config: unknown | null): string {
  const dir = copiesDir(kind, id)
  mkdirSync(dir, { recursive: true })
  const stamp = localStamp()
  let file = join(dir, `${stamp}.json`)
  for (let n = 2; existsSync(file); n++) file = join(dir, `${stamp}-${n}.json`)
  const copy: Copy = { saved_at: new Date().toISOString(), kind, id, existed: config !== null, config }
  writeFileSync(file, JSON.stringify(copy, null, 2) + '\n')
  const all = readdirSync(dir).sort()
  for (const name of all.slice(0, Math.max(0, all.length - KEPT_COPIES))) rmSync(join(dir, name), { force: true })
  return file
}

export function copiesOf(kind: string, id: string): string[] {
  const dir = copiesDir(kind, id)
  return existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json')).sort() : []
}

export function listSaved(args: Args): void {
  const rows: Array<Record<string, unknown>> = []
  if (existsSync(savedRoot())) {
    for (const kind of readdirSync(savedRoot()).sort()) {
      if (!statSync(join(savedRoot(), kind)).isDirectory()) continue
      for (const id of readdirSync(join(savedRoot(), kind)).sort()) {
        for (const name of copiesOf(kind, id).reverse()) {
          let existed = '?'
          try {
            existed = (JSON.parse(readFileSync(join(savedRoot(), kind, id, name), 'utf8')) as Copy).existed ? (kind === 'file' ? 'the file before a change' : 'the configuration before a change') : 'nothing (it did not exist yet)'
          } catch {
            // a file somebody else put there
          }
          rows.push({ kind, id: kind === 'file' ? id.replace(/__/g, '/') : id, copy: name.replace(/\.json$/, ''), holds: existed })
        }
      }
    }
  }
  const [kind, id] = args.words.slice(1)
  const shown = rows.filter(r => (!kind || r.kind === kind) && (!id || r.id === (kind === 'file' ? id : safe(id))))
  printRows(shown, ['kind', 'id', 'copy', 'holds'], args, 'saved copies')
}

// ── What is stored now ───────────────────────────────────────────────────────

interface Item {
  kind: string
  /** For a helper: its domain. */
  domain?: string
  id: string
}

const label = (item: Item): string => (item.kind === 'helper' ? `${item.domain} helper ${cell(item.id)}` : `${item.kind} ${cell(item.id)}`)
const copyKey = (item: Item): [string, string] => (item.kind === 'helper' ? ['helper', `${item.domain}.${item.id}`] : [item.kind, item.id])

async function current(api: Api, item: Item): Promise<Record<string, unknown> | null> {
  if (item.kind === 'helper') {
    const [list] = await api.ws([{ type: `${item.domain}/list` }])
    return (list as any[]).find(h => String(h.id) === item.id) ?? null
  }
  try {
    return await api.core(`/config/${item.kind}/config/${encodeURIComponent(item.id)}`)
  } catch (e) {
    if (e instanceof HaError && e.message.includes('no such thing')) return null
    throw e
  }
}

async function write(api: Api, item: Item, config: Record<string, unknown>, exists: boolean): Promise<string> {
  if (item.kind === 'helper') {
    const { id: _id, ...fields } = config
    if (exists) {
      await api.ws([{ type: `${item.domain}/update`, [`${item.domain}_id`]: item.id, ...fields }])
      return item.id
    }
    const [created] = await api.ws([{ type: `${item.domain}/create`, ...fields }])
    return String(created?.id ?? item.id)
  }
  await api.core(`/config/${item.kind}/config/${encodeURIComponent(item.id)}`, config)
  return item.id
}

async function erase(api: Api, item: Item): Promise<void> {
  if (item.kind === 'helper') await api.ws([{ type: `${item.domain}/delete`, [`${item.domain}_id`]: item.id }])
  else await api.coreDelete(`/config/${item.kind}/config/${encodeURIComponent(item.id)}`)
}

/** The entity that belongs to a stored thing, once Home Assistant has loaded it. */
async function entityOf(api: Api, item: Item): Promise<State | undefined> {
  const states = (await api.core('/states')) as State[]
  if (item.kind === 'helper') return states.find(s => s.entity_id === `${item.domain}.${item.id}`)
  if (item.kind === 'script') return states.find(s => s.entity_id === `script.${item.id}`)
  return states.find(s => s.entity_id.startsWith(item.kind + '.') && String(s.attributes.id ?? '') === item.id)
}

/** `automation <id>`, `script <id>`, `scene <id>`, `helper <domain> <id>`; "new" asks for a fresh id. */
async function itemFrom(api: Api, words: string[], verb: string): Promise<{ item: Item; fresh: boolean }> {
  const [kind, a, b] = words
  if (!KINDS.includes(kind ?? '')) throw new UsageError(`hactl ${verb} needs a kind: automation, script, scene or helper`)
  if (kind === 'helper') {
    if (!HELPER_DOMAINS.includes(a ?? '')) throw new UsageError(`hactl ${verb} helper needs its domain (${HELPER_DOMAINS.join(', ')}) and its id`)
    if (!b) throw new UsageError(`hactl ${verb} helper ${a} needs an id${verb === 'set' ? ', or "new"' : ''} (see hactl list helpers)`)
    const id = b.startsWith(a + '.') ? b.slice(a.length + 1) : b
    return { item: { kind, domain: a, id }, fresh: b === 'new' }
  }
  if (!a) throw new UsageError(`hactl ${verb} ${kind} needs an entity id or an id${verb === 'set' ? ', or "new"' : ''}`)
  if (a === 'new') {
    if (kind === 'script') throw new UsageError('a new script needs its name: hactl set script <object_id>, for example hactl set script goodnight')
    return { item: { kind, id: String(Date.now()) }, fresh: true }
  }
  const id = await storedId(api, kind, a)
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new UsageError(`"${cell(id, 60)}" cannot be an id (letters, digits, _ and - only)`)
  return { item: { kind, id }, fresh: false }
}

// ── Verbs ────────────────────────────────────────────────────────────────────

/** Home Assistant's own check of an automation's parts; the errors, if any. */
async function automationErrors(api: Api, config: Record<string, unknown>): Promise<string[]> {
  const parts: Record<string, unknown> = {}
  for (const [name, old] of [['triggers', 'trigger'], ['conditions', 'condition'], ['actions', 'action']]) {
    const value = config[name] ?? config[old]
    if (value !== undefined) parts[name] = value
  }
  if (Object.keys(parts).length === 0) return ['it has no triggers and no actions']
  const [result] = await api.ws([{ type: 'validate_config', ...parts }])
  return Object.entries(result ?? {})
    .filter(([, r]: [string, any]) => r && r.valid === false)
    .map(([name, r]: [string, any]) => `${name}: ${clean(String(r.error ?? 'not valid'))}`)
}

async function readBack(api: Api, item: Item, sent: Record<string, unknown>): Promise<void> {
  const stored = await current(api, item)
  if (!stored) {
    console.log('Read back: Home Assistant does not have it. Something went wrong; check `hactl logs core --grep error`.')
    return
  }
  // A helper comes back with fields Home Assistant adds; compare what was sent.
  const compare = item.kind === 'helper' ? Object.fromEntries(Object.keys(sent).map(k => [k, (stored as any)[k]])) : stored
  if (canonical(compare) === canonical(sent)) console.log('Read back: stored as sent.')
  else {
    console.log('Read back: Home Assistant stored it differently from what was sent (- sent, + stored):')
    console.log(lineDiff(canonical(sent), canonical(compare)).filter(l => !l.startsWith('  ')).map(l => clean(l)).join('\n'))
  }
  const entity = await entityOf(api, item)
  console.log(entity ? `Entity: ${cell(entity.entity_id)} (${cell(entity.state)})` : 'Entity: none yet. Home Assistant may need a moment; `hactl list ' + (item.kind === 'helper' ? 'helpers' : item.kind + 's') + '` shows it.')
}

async function set(api: Api, args: Args): Promise<number> {
  const { item, fresh } = await itemFrom(api, args.words, 'set')
  const config = parseConfig(await Bun.stdin.text())
  if (item.kind !== 'script' && item.kind !== 'helper') {
    if (config.id !== undefined && String(config.id) !== item.id) {
      console.error(`Refused: the configuration says id "${cell(config.id)}" but this is ${label(item)}. An id is never changed: traces, history and the entity are attached to it.`)
      return 1
    }
    config.id = item.id
  }
  const hit = protectedIn(config)
  if (hit.length) return refuseProtected(hit, 'the configuration')
  const before = fresh ? null : await current(api, item)
  if (item.kind === 'helper' && !fresh && !before) throw new HaError(`There is no ${label(item)}. \`hactl list helpers\` shows them; "new" makes one.`)
  if (item.kind === 'automation') {
    const errors = await automationErrors(api, config)
    if (errors.length) {
      console.error(`Refused: Home Assistant does not accept this automation.\n${errors.map(e => '  ' + e).join('\n')}\nNothing was changed.`)
      return 1
    }
  }
  // A new helper gets its id from Home Assistant, so its note is filed once the id is known.
  let copy = item.kind === 'helper' && fresh ? '' : saveCopy(...copyKey(item), before)
  const id = await write(api, item, config, before !== null)
  const stored: Item = { ...item, id }
  if (!copy) copy = saveCopy(...copyKey(stored), null)
  console.log(`${before ? 'Updated' : 'Created'} ${label(stored)}.`)
  console.log(`Saved first: ${copy} (${before ? 'the configuration as it was' : 'a note that it did not exist'}). \`hactl restore ${item.kind}${item.kind === 'helper' ? ' ' + item.domain : ''} ${id}\` brings that back.`)
  await readBack(api, stored, config)
  return 0
}

async function remove(api: Api, args: Args): Promise<number> {
  const { item } = await itemFrom(api, args.words, 'remove')
  const before = await current(api, item)
  if (!before) throw new HaError(`There is no ${label(item)}, so there is nothing to remove.`)
  const copy = saveCopy(...copyKey(item), before)
  await erase(api, item)
  console.log(`Removed ${label(item)}.`)
  console.log(`Saved first: ${copy}. \`hactl restore ${item.kind}${item.kind === 'helper' ? ' ' + item.domain : ''} ${item.id}\` brings it back.`)
  console.log((await current(api, item)) ? 'Read back: it is STILL there. Check `hactl logs core --grep error`.' : 'Read back: it is gone.')
  return 0
}

async function restore(api: Api, args: Args): Promise<number> {
  const { item } = await itemFrom(api, args.words, 'restore')
  const [kind, key] = copyKey(item)
  const copies = copiesOf(kind, key)
  if (copies.length === 0) throw new HaError(`There is no saved copy of ${label(item)}. \`hactl list saved\` shows what there is.`)
  const wanted = args.flags.copy ? `${args.flags.copy.replace(/\.json$/, '')}.json` : copies[copies.length - 1]
  if (!copies.includes(wanted)) throw new HaError(`There is no copy "${cell(args.flags.copy)}" of ${label(item)}. Copies: ${copies.map(c => c.replace(/\.json$/, '')).join(', ')}`)
  const copy = JSON.parse(readFileSync(join(copiesDir(kind, key), wanted), 'utf8')) as Copy
  const now = await current(api, item)
  // What is there now is saved too, so a restore can itself be taken back.
  const saved = saveCopy(kind, key, now)
  if (!copy.existed) {
    if (now) await erase(api, item)
    console.log(`Restored ${label(item)} to copy ${wanted.replace(/\.json$/, '')}: it did not exist then, so it is removed now.`)
  } else {
    const config = copy.config as Record<string, unknown>
    const hit = protectedIn(config)
    if (hit.length) return refuseProtected(hit, 'the saved copy')
    await write(api, item, config, now !== null)
    console.log(`Restored ${label(item)} to copy ${wanted.replace(/\.json$/, '')}.`)
    await readBack(api, item, item.kind === 'helper' ? Object.fromEntries(Object.entries(config).filter(([k]) => k !== 'id')) : config)
  }
  console.log(`Saved first: ${saved} (what was there before the restore).`)
  return 0
}

/** Read-only: what a `set` with this configuration would change. */
export async function diff(api: Api, args: Args): Promise<number> {
  const { item, fresh } = await itemFrom(api, args.words, 'diff')
  const config = parseConfig(await Bun.stdin.text())
  if (item.kind !== 'script' && item.kind !== 'helper') config.id = config.id ?? item.id
  const before = fresh ? null : await current(api, item)
  if (!before) {
    console.log(`There is no ${label(item)} yet: a set would create it with this configuration.`)
    console.log(clean(canonical(config)).split('\n').map(l => '+ ' + l).join('\n'))
    return 0
  }
  const old = item.kind === 'helper' ? Object.fromEntries(Object.keys(config).map(k => [k, (before as any)[k]])) : before
  const lines = lineDiff(canonical(old), canonical(config))
  if (lines.every(l => l.startsWith('  '))) console.log(`No difference: ${label(item)} is already like this.`)
  else console.log(`${label(item)}, - as stored, + as it would become:\n${clean(lines.join('\n'))}`)
  return 0
}

/**
 * A request for `hactl set`, taken apart without running it: the words after
 * `set` and the configuration. Only the one plain form is read: one command,
 * one here-document, nothing before or after it. Anything else is null, and
 * then nothing is previewed.
 */
export function parseSetRequest(command: string): { words: string[]; body: string } | null {
  const lines = command.replace(/\n+$/, '').split('\n')
  const first = /^\s*hactl\s+set((?:\s+[A-Za-z0-9][A-Za-z0-9_.-]*){2,3})\s+<<(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2\s*$/.exec(lines[0])
  if (!first || lines.length < 3) return null
  // The closing word must be the last line, and must not come earlier.
  if (lines.indexOf(first[3], 1) !== lines.length - 1) return null
  const body = lines.slice(1, -1).join('\n')
  // Without quotes around the word, the shell fills in $… and `…` first: not the text that would be written.
  if (first[2] === '' && /[$`\\]/.test(body)) return null
  return { words: first[1].trim().split(/\s+/), body }
}

/** Sorted like `canonical`, written as YAML: that is how a configuration is usually sent. */
function readable(value: unknown): string {
  const sorted = JSON.parse(canonical(value))
  try {
    return String((Bun as any).YAML.stringify(sorted, null, 2)).replace(/\n+$/, '')
  } catch {
    return canonical(value)
  }
}

/** The changed lines of a diff with `context` unchanged lines around them, and "…" where lines are left out. */
function changedOnly(lines: string[], context = 2): string[] {
  const keep = lines.map((_, n) => lines.slice(Math.max(0, n - context), n + context + 1).some(l => !l.startsWith('  ')))
  const out: string[] = []
  lines.forEach((l, n) => {
    if (keep[n]) out.push(l)
    else if (n === 0 || keep[n - 1]) out.push('…')
  })
  return out
}

/**
 * Read-only, for the bridge: what a `hactl set` request would change, to show
 * above the request. The request's text comes on standard input and is only
 * read, never run. Prints nothing when it is not a plain `hactl set`.
 */
export async function preview(api: Api): Promise<number> {
  const request = parseSetRequest(await Bun.stdin.text())
  if (!request) return 0
  const { item, fresh } = await itemFrom(api, request.words, 'set')
  const config = parseConfig(request.body)
  if (item.kind !== 'script' && item.kind !== 'helper') config.id = config.id ?? item.id
  const before = fresh ? null : await current(api, item)
  if (!before) {
    console.log(fresh ? `New: this creates ${item.kind === 'helper' ? `a ${item.domain} helper` : `a new ${item.kind}`}.` : `New: there is no ${label(item)} yet, this creates it.`)
    return 0
  }
  const old = item.kind === 'helper' ? Object.fromEntries(Object.keys(config).map(k => [k, (before as any)[k]])) : before
  const lines = lineDiff(readable(old), readable(config))
  if (lines.every(l => l.startsWith('  '))) console.log(`No difference: ${label(item)} is already like this.`)
  else console.log(clean(changedOnly(lines).join('\n')))
  return 0
}

/** Read-only: a helper's stored settings. */
export async function getHelper(api: Api, domain: string | undefined, id: string | undefined): Promise<void> {
  const { item } = await itemFrom(api, ['helper', domain ?? '', id ?? ''], 'get')
  const found = await current(api, item)
  if (!found) throw new HaError(`There is no ${label(item)}. \`hactl list helpers\` shows them.`)
  console.log(pretty(found))
}

export async function build(api: Api, verb: string, args: Args): Promise<number> {
  if (verb === 'set') return set(api, args)
  if (verb === 'remove') return remove(api, args)
  return restore(api, args)
}
