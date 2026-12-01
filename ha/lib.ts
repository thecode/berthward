// What hactl's verbs share: cleaning text that comes from Home Assistant,
// arguments, tables, and the picture of the house (states with their areas
// and devices).
import { Api, HaError } from './api'

export class UsageError extends Error {}

// ── Text from Home Assistant ─────────────────────────────────────────────────

/**
 * Removes what could hide or reorder text for a reader: terminal escape
 * sequences, control characters except tab and newline, and the Unicode
 * bidi overrides and zero-width characters.
 */
export function clean(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')
    .replace(/\x1b[ -/]+[0-~]/g, '')
    .replace(/\x1b[@-~]/g, '')
    .replace(/[\u202a-\u202e\u2066-\u2069\u200b-\u200d\ufeff]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

/** One table cell: a single line, not longer than `max`. */
export function cell(value: unknown, max = 80): string {
  if (value === null || value === undefined) return ''
  const text = clean(typeof value === 'string' ? value : JSON.stringify(value)).replace(/[\n\t]+/g, ' ')
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

export function pretty(value: unknown): string {
  return clean(JSON.stringify(value, null, 2))
}

// ── Arguments ────────────────────────────────────────────────────────────────

export interface Args {
  words: string[]
  flags: Record<string, string>
}

export const VALUE_FLAGS = ['limit', 'fields', 'domain', 'area', 'state', 'hours', 'lines', 'grep', 'run', 'active', 'name', 'copy']
export const SWITCH_FLAGS = ['json', 'logbook', 'idle', 'no-backup']

export function parseArgs(argv: string[]): Args {
  const words: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      words.push(arg)
      continue
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s)
    if (SWITCH_FLAGS.includes(name)) flags[name] = 'true'
    else if (VALUE_FLAGS.includes(name)) {
      const value = inline ?? argv[++i]
      if (value === undefined) throw new UsageError(`--${name} needs a value`)
      flags[name] = value
    } else throw new UsageError(`unknown option --${name}`)
  }
  return { words, flags }
}

export function count(flag: string | undefined, fallback: number, max: number, name: string): number {
  if (flag === undefined) return fallback
  const n = Number(flag)
  if (!Number.isInteger(n) || n < 0 || n > max) throw new UsageError(`--${name} must be a whole number from 0 to ${max}`)
  return n
}

// ── Output ───────────────────────────────────────────────────────────────────

export type Row = Record<string, unknown>

/** A list as an aligned table, or as JSON; cut to --limit, with a note of what was cut. */
export function printRows(rows: Row[], columns: string[], args: Args, what: string): void {
  const limit = count(args.flags.limit, 50, 100000, 'limit')
  const shown = limit > 0 ? rows.slice(0, limit) : rows
  const fields = args.flags.fields ? args.flags.fields.split(',').map(f => f.trim()).filter(Boolean) : columns
  if (args.flags.json) {
    console.log(pretty(shown.map(r => Object.fromEntries(fields.map(f => [f, r[f] ?? null])))))
  } else if (shown.length === 0) {
    console.log(`No ${what}.`)
  } else {
    const table = [fields, ...shown.map(r => fields.map(f => cell(r[f])))]
    const widths = fields.map((_, c) => Math.max(...table.map(line => line[c].length)))
    for (const line of table) console.log(line.map((text, c) => text.padEnd(widths[c])).join('  ').trimEnd())
  }
  if (shown.length < rows.length) {
    // With --json the note goes beside the list, not into it: what is printed stays JSON a script can read.
    const say = args.flags.json ? console.error : console.log
    say(`… and ${rows.length - shown.length} more ${what} (--limit ${rows.length} shows all, or narrow the list down).`)
  }
}

export function printFacts(facts: Array<[string, unknown]>): void {
  const width = Math.max(...facts.map(([k]) => k.length))
  for (const [key, value] of facts) console.log(`${(key + ':').padEnd(width + 1)} ${cell(value, 400)}`)
}

export const localTime = (iso: unknown): string => {
  const date = new Date(String(iso))
  return Number.isNaN(date.getTime()) ? cell(iso) : date.toLocaleString('sv-SE')
}

export const gigabytes = (n: unknown): string => (typeof n === 'number' ? `${n.toFixed(1)} GB` : '?')

// ── What Home Assistant knows ────────────────────────────────────────────────

export interface State {
  entity_id: string
  state: string
  attributes: Record<string, any>
  last_changed?: string
}

export interface World {
  states: State[]
  /** entity_id → name of its area (its own, or its device's). */
  areaOf: Map<string, string>
  /** entity_id → name of its device. */
  deviceOf: Map<string, string>
  areas: any[]
  devices: any[]
}

export async function loadWorld(api: Api): Promise<World> {
  const [states, [entities, devices, areas]] = await Promise.all([
    api.core('/states') as Promise<State[]>,
    api.ws([{ type: 'config/entity_registry/list' }, { type: 'config/device_registry/list' }, { type: 'config/area_registry/list' }]),
  ])
  const areaName = new Map<string, string>(areas.map((a: any) => [a.area_id, a.name]))
  const deviceById = new Map<string, any>(devices.map((d: any) => [d.id, d]))
  const areaOf = new Map<string, string>()
  const deviceOf = new Map<string, string>()
  for (const e of entities as any[]) {
    const device = e.device_id ? deviceById.get(e.device_id) : undefined
    const area = e.area_id ?? device?.area_id
    if (area && areaName.has(area)) areaOf.set(e.entity_id, areaName.get(area)!)
    if (device) deviceOf.set(e.entity_id, device.name_by_user || device.name || '')
  }
  return { states, areaOf, deviceOf, areas, devices }
}

export const entityRow = (world: World) => (s: State): Row => ({
  entity_id: s.entity_id,
  state: s.state,
  name: s.attributes.friendly_name ?? '',
  area: world.areaOf.get(s.entity_id) ?? '',
  device: world.deviceOf.get(s.entity_id) ?? '',
})

export const domainOf = (entityId: string): string => entityId.split('.')[0]

export const HELPER_DOMAINS = ['input_boolean', 'input_number', 'input_select', 'input_text', 'input_datetime', 'input_button', 'counter', 'timer', 'schedule']

/** One entity's state; a clear message when there is no such entity. */
export async function stateOf(api: Api, entityId: string): Promise<State> {
  if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(entityId)) throw new UsageError(`"${cell(entityId, 60)}" is not an entity id (domain.name)`)
  try {
    return (await api.core(`/states/${entityId}`)) as State
  } catch (e) {
    if (e instanceof HaError && e.message.includes('no such thing')) {
      throw new HaError(`There is no entity ${entityId}. \`hactl search <text>\` finds entity ids.`)
    }
    throw e
  }
}

/** The id an automation, script or scene is stored under, from its entity id or the id itself. */
export async function storedId(api: Api, kind: string, name: string): Promise<string> {
  if (!name.includes('.')) return name
  if (domainOf(name) !== kind) throw new UsageError(`${name} is not a ${kind}`)
  const state = await stateOf(api, name)
  if (kind === 'script') return name.slice('script.'.length)
  const id = state.attributes.id
  if (!id) {
    throw new HaError(`${name} has no id: it is written in YAML without one, so Home Assistant cannot hand out its configuration or keep traces. Read it in the files under /homeassistant.`)
  }
  return String(id)
}

/** Local time to the millisecond, for the names of records and saved copies: the owner reads them. */
export function localStamp(): string {
  const d = new Date()
  const p = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}
