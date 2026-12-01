// Access to Home Assistant for hactl: the Supervisor API, and through the
// Supervisor's proxy the Core REST API and the Core WebSocket API. All three
// take the app's own token, which the Supervisor gives to every app.
import { readFileSync } from 'node:fs'

/** An answer that is an error, worded for the person reading the terminal. */
export class HaError extends Error {}

const TIMEOUT_MS = 30_000

/** Where the start script keeps the token, out of the environment. */
export const TOKEN_FILE = '/run/berthward/supervisor-token'

export function readToken(env: Record<string, string | undefined> = process.env): string {
  const file = env.HACTL_TOKEN_FILE ?? TOKEN_FILE
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (token) return token
  } catch {
    // Falls through to the environment: a shell opened into the container
    // from outside still has the variable the Supervisor set.
  }
  const token = (env.SUPERVISOR_TOKEN ?? '').trim()
  if (!token) throw new HaError('No Supervisor token: hactl only works inside the Home Assistant app.')
  return token
}

export class Api {
  constructor(
    /** http://supervisor in the app; a stand-in in the tests. */
    private readonly base: string,
    private readonly token: string,
  ) {}

  private async request(path: string, init: RequestInit = {}, timeout = TIMEOUT_MS): Promise<Response> {
    let res: Response
    try {
      res = await fetch(this.base + path, {
        ...init,
        headers: { authorization: `Bearer ${this.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
        signal: AbortSignal.timeout(timeout),
      })
    } catch (e) {
      throw new HaError(`Home Assistant did not answer (${path}): ${e instanceof Error ? e.message : e}`)
    }
    return res
  }

  /** A Supervisor endpoint; the answer's `data`. */
  async supervisor(path: string): Promise<any> {
    const res = await this.request(path)
    const body = (await res.json().catch(() => null)) as { result?: string; message?: string; data?: unknown } | null
    if (!res.ok || body?.result !== 'ok') {
      throw new HaError(`Supervisor refused ${path}: ${body?.message || `HTTP ${res.status}`}`)
    }
    return body.data
  }

  /** A Supervisor action; the answer's `data`. Some take minutes, hence the time limit. */
  async supervisorPost(path: string, body: unknown, timeout = TIMEOUT_MS): Promise<any> {
    const res = await this.request(path, { method: 'POST', body: JSON.stringify(body ?? {}) }, timeout)
    const answer = (await res.json().catch(() => null)) as { result?: string; message?: string; data?: unknown } | null
    if (!res.ok || answer?.result !== 'ok') {
      throw new HaError(`Supervisor refused ${path}: ${answer?.message || `HTTP ${res.status}`}`)
    }
    return answer.data
  }

  /** A Supervisor endpoint that answers with text (logs). */
  async supervisorText(path: string): Promise<string> {
    const res = await this.request(path, { headers: { accept: 'text/plain' } })
    const text = await res.text()
    if (!res.ok) throw new HaError(`Supervisor refused ${path}: ${text.slice(0, 200) || `HTTP ${res.status}`}`)
    return text
  }

  /** A Core REST endpoint, by its path below /api. */
  async core(path: string, body?: unknown): Promise<any> {
    const res = await this.request('/core/api' + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) })
    const text = await res.text()
    if (res.status === 404) throw new HaError(`Home Assistant has no such thing: ${path}`)
    if (!res.ok) {
      // Home Assistant words its refusal as {"message": "…"}.
      let why = text
      try {
        why = String(JSON.parse(text).message ?? text)
      } catch {
        // not JSON: shown as it came
      }
      throw new HaError(`Home Assistant refused ${path}: ${why.slice(0, 300) || `HTTP ${res.status}`}`)
    }
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }

  /** Removes what a Core REST path names. */
  async coreDelete(path: string): Promise<void> {
    const res = await this.request('/core/api' + path, { method: 'DELETE' })
    if (res.status === 404) throw new HaError(`Home Assistant has no such thing: ${path}`)
    if (!res.ok) throw new HaError(`Home Assistant refused to remove ${path}: ${(await res.text()).slice(0, 300) || `HTTP ${res.status}`}`)
  }

  /**
   * Core WebSocket commands, sent together on one connection. Resolves with
   * each command's result, in order; a command Home Assistant refuses fails
   * the whole call with its message.
   */
  ws(commands: Array<Record<string, unknown>>): Promise<any[]> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.base.replace(/^http/, 'ws') + '/core/websocket')
      const results: any[] = new Array(commands.length)
      let pending = commands.length
      let done = false
      const finish = (err?: Error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try {
          socket.close()
        } catch {
          // already closed
        }
        if (err) reject(err)
        else resolve(results)
      }
      const timer = setTimeout(() => finish(new HaError('Home Assistant did not answer in time (WebSocket).')), TIMEOUT_MS)
      socket.onerror = () => finish(new HaError('Could not open the WebSocket to Home Assistant.'))
      socket.onclose = () => finish(new HaError('Home Assistant closed the WebSocket early.'))
      socket.onmessage = event => {
        let msg: any
        try {
          msg = JSON.parse(String(event.data))
        } catch {
          return
        }
        if (msg.type === 'auth_required') {
          socket.send(JSON.stringify({ type: 'auth', access_token: this.token }))
        } else if (msg.type === 'auth_invalid') {
          finish(new HaError(`Home Assistant refused the token: ${msg.message ?? ''}`))
        } else if (msg.type === 'auth_ok') {
          if (commands.length === 0) finish()
          commands.forEach((command, i) => socket.send(JSON.stringify({ id: i + 1, ...command })))
        } else if (msg.type === 'result' && Number.isInteger(msg.id) && msg.id >= 1 && msg.id <= commands.length) {
          if (!msg.success) {
            finish(new HaError(`Home Assistant refused ${commands[msg.id - 1].type}: ${msg.error?.message ?? 'unknown error'}`))
            return
          }
          results[msg.id - 1] = msg.result
          if (--pending === 0) finish()
        }
      }
    })
  }
}
