#!/usr/bin/env bun
// web-only — the web terminal without the Discord bridge.
//
// Started by the entrypoint when no Discord bot is configured and either the
// web terminal is on with a password set, or the container runs under Home
// Assistant, where the terminal is a sidebar panel served through ingress.
//
// On the published port nobody can be asked to approve a sign-in here, so the
// password is the only factor: it must be long, wrong tries lock an address
// out, and every sign-in is written to the container log. The ingress page
// has no sign-in of its own (see web.ts).
import { parseSessionHours } from './lib'
import { PASSWORD_ONLY_MIN, ingressFromEnv, startWeb } from './web'

const log = (msg: string) => console.log(`web: ${msg.replace(/^web: /, '')}`)
const flag = (name: string) => /^(true|1|yes)$/i.test(process.env[name] ?? '')

const password = process.env.WEB_PASSWORD ?? ''
// The password is only for this process: never hand it to Claude or its tools.
delete process.env.WEB_PASSWORD

const session = process.env.TMUX_SESSION ?? 'main'
const ingress = ingressFromEnv(process.env)
// Without ingress this process exists for the published port alone.
const wantsPort = !ingress || flag('WEB_TERMINAL')

let portOn = false
if (wantsPort && password.length < PASSWORD_ONLY_MIN) {
  log(
    `not started${ingress ? ' on its own port' : ''}: without the Discord bridge the web terminal needs "Web Terminal Password" with at least ${PASSWORD_ONLY_MIN} characters.`,
  )
  if (!ingress) process.exit(64)
} else if (wantsPort) {
  portOn = true
}

try {
  if (portOn) {
    startWeb({
      port: Number(process.env.WEB_PORT ?? 7682),
      password,
      session,
      ttlHours: parseSessionHours(process.env.WEB_SESSION_HOURS),
      log,
      trustProxy: flag('WEB_TRUST_PROXY'),
      allowedHosts: (process.env.WEB_ALLOWED_HOSTS ?? '').split(/[\s,]+/).filter(Boolean),
    })
  }
  // The entrypoint does not ask for the panel here when it needs Discord
  // approval; checked again, so that a panel that must ask is never open.
  if (ingress && flag('WEB_INGRESS_APPROVAL')) {
    log('the panel is not served: it needs Discord approval, and the Discord bridge is not running.')
  } else if (ingress) {
    startWeb({ port: ingress.port, password: '', session, ttlHours: 0, log, ingress: ingress.from })
  }
} catch (e) {
  log(`could not start: ${e instanceof Error ? e.message : e}`)
  process.exit(1)
}
