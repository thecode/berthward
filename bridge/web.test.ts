// Tests for the web terminal's sign-in. The server runs for real on a free
// port; Discord is replaced by a function that records the request and
// answers with a fixed verdict. No tmux session exists, so the terminal
// itself is only tested up to "no session".
import { describe, expect, test } from 'bun:test'
import { SUPERVISOR_ADDRESS, hostName, ingressFromEnv, linksIn, localName, startWeb, type SignInAnswer, type SignInInfo, type WebHost } from './web'

function serve(over: Partial<WebHost> = {}, verdict: boolean | SignInAnswer = true) {
  const logs: string[] = []
  const asked: SignInInfo[] = []
  const host: WebHost = {
    port: 0,
    password: '',
    session: 'no-such-session-for-tests',
    ttlHours: 12,
    log: m => logs.push(m),
    approve: async info => {
      asked.push(info)
      return verdict === true ? 'allowed' : verdict === false ? 'denied' : verdict
    },
    ...over,
  }
  const srv = startWeb(host)
  const base = `http://127.0.0.1:${srv.port}`
  const login = (body: object = {}, headers: Record<string, string> = {}) =>
    fetch(`${base}/login`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  /** Polls like the page does until the request is no longer pending. */
  const settle = async (id: string, headers: Record<string, string> = {}) => {
    for (;;) {
      const res = await fetch(`${base}/login/status?id=${id}`, { headers })
      const body = (await res.json()) as { status: string }
      if (body.status !== 'pending') return { status: body.status, cookie: res.headers.get('set-cookie') ?? '' }
      await Bun.sleep(20)
    }
  }
  const cookieValue = (setCookie: string) => setCookie.split(';')[0]
  return { srv, base, logs, asked, login, settle, cookieValue }
}

/** Opens the terminal socket and resolves with the code it is closed with. */
function socketClose(base: string, cookie = ''): Promise<number> {
  return new Promise(resolve => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws', {
      headers: { origin: base, ...(cookie ? { cookie } : {}) },
    } as any)
    ws.onclose = e => resolve(e.code)
    ws.onerror = () => {}
  })
}

describe('sign-in approved on Discord', () => {
  test('the page offers no password field, and nothing works before sign-in', async () => {
    const t = serve()
    const page = await (await fetch(t.base + '/')).text()
    expect(page).toContain('Sign in with Discord approval')
    expect(page).not.toContain('type="password"')
    expect((await fetch(t.base + '/assets/term.js')).status).toBe(401)
    expect(await socketClose(t.base)).toBe(4401)
    t.srv.stop(true)
  })

  test('a request without our own origin is refused', async () => {
    const t = serve()
    expect((await t.login({}, { origin: 'http://evil.example' })).status).toBe(400)
    const noOrigin = await fetch(t.base + '/login', { method: 'POST', body: '{}' })
    expect(noOrigin.status).toBe(400)
    expect(t.asked.length).toBe(0)
    t.srv.stop(true)
  })

  test('allow: the code matches, the cookie is issued once, the terminal page opens', async () => {
    const t = serve()
    const { id, code } = (await (await t.login()).json()) as { id: string; code: string }
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}$/)
    expect(t.asked[0].code).toBe(code)
    expect(t.asked[0].where).toBe('this container')
    const first = await t.settle(id)
    expect(first.status).toBe('allowed')
    expect(first.cookie).toContain('HttpOnly')
    expect(first.cookie).toContain('SameSite=Lax')
    expect(first.cookie).toContain('Max-Age=43200')
    expect(first.cookie).not.toContain('Secure')
    // The same request cannot be collected a second time.
    expect((await t.settle(id)).status).toBe('gone')

    const cookie = t.cookieValue(first.cookie)
    expect(await (await fetch(t.base + '/', { headers: { cookie } })).text()).toContain('id="t"')
    expect((await fetch(t.base + '/assets/term.js', { headers: { cookie } })).status).toBe(200)
    // Signed in, but there is no tmux session to attach to.
    expect(await socketClose(t.base, cookie)).toBe(4404)

    // Signing out ends it.
    await fetch(t.base + '/logout', { method: 'POST', headers: { cookie } })
    expect(await (await fetch(t.base + '/', { headers: { cookie } })).text()).toContain('Sign in')
    expect(await socketClose(t.base, cookie)).toBe(4401)
    t.srv.stop(true)
  })

  test('deny: no cookie', async () => {
    const t = serve({}, false)
    const { id } = (await (await t.login()).json()) as { id: string }
    const r = await t.settle(id)
    expect(r.status).toBe('denied')
    expect(r.cookie).toBe('')
    t.srv.stop(true)
  })

  test('0 hours: a cookie without a lifetime', async () => {
    const t = serve({ ttlHours: 0 })
    const { id } = (await (await t.login()).json()) as { id: string }
    const r = await t.settle(id)
    expect(r.status).toBe('allowed')
    expect(r.cookie).not.toContain('Max-Age')
    t.srv.stop(true)
  })

  test('with a password: a wrong one never reaches Discord', async () => {
    const t = serve({ password: 'correct horse' })
    expect(await (await fetch(t.base + '/')).text()).toContain('type="password"')
    expect((await t.login({ password: 'nope' })).status).toBe(403)
    expect(t.asked.length).toBe(0)
    const ok = await t.login({ password: 'correct horse' })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('set-cookie')).toBeNull() // still needs the Discord answer
    expect(t.asked.length).toBe(1)
    t.srv.stop(true)
  })
})

describe('password only (no Discord)', () => {
  test('a short password is refused at start', () => {
    expect(() => serve({ approve: undefined, password: 'short' })).toThrow('at least 12 characters')
    expect(() => serve({ approve: undefined, password: '' })).toThrow()
  })

  test('the right password signs in at once', async () => {
    const t = serve({ approve: undefined, password: 'a long enough password' })
    const page = await (await fetch(t.base + '/')).text()
    expect(page).not.toContain('Discord')
    const res = await t.login({ password: 'a long enough password' })
    expect(((await res.json()) as { status: string }).status).toBe('allowed')
    const cookie = t.cookieValue(res.headers.get('set-cookie') ?? '')
    expect(await (await fetch(t.base + '/', { headers: { cookie } })).text()).toContain('id="t"')
    expect(t.logs.some(l => l.includes('signed in'))).toBe(true)
    t.srv.stop(true)
  })

  test('five wrong passwords lock the address out, even for the right one', async () => {
    const t = serve({ approve: undefined, password: 'a long enough password' })
    for (let i = 0; i < 5; i++) expect((await t.login({ password: 'wrong' })).status).toBe(403)
    const locked = await t.login({ password: 'a long enough password' })
    expect(locked.status).toBe(429)
    expect(locked.headers.get('set-cookie')).toBeNull()
    expect(t.logs.filter(l => l.includes('wrong password')).length).toBe(5)
    t.srv.stop(true)
  }, 15000)

  test('sign-in requests from one address do not use up those of other addresses', async () => {
    const t = serve({ trustProxy: true })
    const from = (ip: string) => ({ 'x-forwarded-for': ip })
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const res = await t.login({}, from('203.0.113.9'))
      statuses.push(res.status)
      if (res.status === 200) await t.settle(((await res.json()) as { id: string }).id, from('203.0.113.9'))
    }
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429])
    expect((await t.login({}, from('198.51.100.7'))).status).toBe(200)
    t.srv.stop(true)
  })

  test('wrong passwords from one address do not keep another address out', async () => {
    const t = serve({ approve: undefined, password: 'a long enough password', trustProxy: true })
    const from = (ip: string) => ({ 'x-forwarded-for': ip })
    for (let i = 0; i < 6; i++) await t.login({ password: 'wrong' }, from('203.0.113.9'))
    const mine = await t.login({ password: 'a long enough password' }, from('198.51.100.7'))
    expect(mine.status).toBe(200)
    expect(mine.headers.get('set-cookie')).toContain('HttpOnly')
    t.srv.stop(true)
  }, 15000)
})

describe('behind a reverse proxy', () => {
  const forwarded = {
    origin: 'https://term.example.com',
    'x-forwarded-host': 'term.example.com',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.9, 198.51.100.7',
  }

  test('trusted: address, host and https come from the proxy', async () => {
    const t = serve({ trustProxy: true })
    const { id } = (await (await t.login({}, forwarded)).json()) as { id: string }
    // The last entry is the one the proxy added; the first is the client's claim.
    expect(t.asked[0].ip).toBe('198.51.100.7')
    expect(t.asked[0].where).toBe('public internet')
    expect(t.asked[0].via).toBe('term.example.com')
    expect(t.asked[0].location).toBe('') // the lookup is off
    const r = await t.settle(id, forwarded)
    expect(r.status).toBe('allowed')
    expect(r.cookie).toContain('Secure')
    t.srv.stop(true)
  })

  test('a sign-in can only be collected from the address that asked', async () => {
    const t = serve({ trustProxy: true })
    const { id } = (await (await t.login({}, forwarded)).json()) as { id: string }
    await Bun.sleep(50)
    const other = await t.settle(id, { 'x-forwarded-for': '192.0.2.50' })
    expect(other.status).toBe('gone')
    expect(other.cookie).toBe('')
    t.srv.stop(true)
  })

  test('not trusted: the same headers are ignored', async () => {
    const t = serve()
    // The forwarded host does not count, so this origin is foreign.
    expect((await t.login({}, forwarded)).status).toBe(400)
    await t.login({}, { 'x-forwarded-for': '203.0.113.9' })
    expect(t.asked[0].ip).not.toBe('203.0.113.9')
    t.srv.stop(true)
  })
})

describe('host names', () => {
  test('which names count as local', () => {
    expect(hostName('NAS.Home.Arpa:7682')).toBe('nas.home.arpa')
    expect(hostName('[fe80::1]:7682')).toBe('fe80::1')
    for (const name of ['192.168.1.5', 'localhost', 'nas', 'nas.local', 'nas.home.arpa', 'fe80::1']) {
      expect(localName(name)).toBe(true)
    }
    for (const name of ['evil.example', 'claude.example.com', '']) expect(localName(name)).toBe(false)
  })

  test('without a list, a public name is served and flagged in the request', async () => {
    const t = serve()
    const plain = (await (await t.login()).json()) as { id: string }
    await t.settle(plain.id)
    expect(t.asked[0].viaUnfamiliar).toBe(false)
    const other = 'http://rebind.example.com:7682'
    const res = await t.login({}, { host: 'rebind.example.com:7682', origin: other, 'x-test': '1' })
    expect(res.status).toBe(200)
    expect(t.asked[1].viaUnfamiliar).toBe(true)
    t.srv.stop(true)
  })

  test('with a list, only listed names and plain addresses are served', async () => {
    const t = serve({ allowedHosts: ['Claude.Example.com'] })
    expect((await fetch(t.base + '/')).status).toBe(200) // by address
    const listed = await fetch(t.base + '/', { headers: { host: 'claude.example.com:7682' } })
    expect(listed.status).toBe(200)
    const refused = await t.login({}, { host: 'rebind.example.net:7682', origin: 'http://rebind.example.net:7682' })
    expect(refused.status).toBe(403)
    expect(await refused.text()).toContain('Web Terminal Host Names')
    expect(t.asked.length).toBe(0)
    expect(t.logs.some(l => l.includes('refused a request for host name "rebind.example.net"'))).toBe(true)
    t.srv.stop(true)
  })
})

describe('a request nobody answers', () => {
  test('the browser is told it was not answered, not that it was denied', async () => {
    const t = serve({}, 'expired')
    const { id } = (await (await t.login()).json()) as { id: string }
    expect((await t.settle(id)).status).toBe('expired')
    t.srv.stop(true)
  })
})

describe('Home Assistant ingress', () => {
  // The tests reach the server from 127.0.0.1, which stands in for the Supervisor.
  const supervisor = { ingress: '127.0.0.1', approve: undefined }

  test('the Supervisor gets the terminal at once, with no sign-in and no sign-out', async () => {
    const t = serve(supervisor)
    const res = await fetch(t.base + '/')
    const page = await res.text()
    expect(page).toContain('id="t"')
    expect(page).not.toContain('Sign out')
    expect(page).not.toContain('Sign in')
    expect((await fetch(t.base + '/assets/term.js')).status).toBe(200)
    expect(t.logs.join('\n')).toContain('Home Assistant ingress')
    t.srv.stop(true)
  })

  test('the page may be shown in a frame of the same origin, and only there', async () => {
    const t = serve(supervisor)
    const res = await fetch(t.base + '/')
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    t.srv.stop(true)
    const plain = serve()
    const other = await fetch(plain.base + '/')
    expect(other.headers.get('x-frame-options')).toBe('DENY')
    expect(other.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    plain.srv.stop(true)
  })

  test('any other address is refused, whatever it asks for', async () => {
    const t = serve({ ingress: '172.30.32.2', approve: undefined })
    for (const path of ['/', '/assets/term.js', '/assets/xterm.js', '/ws']) {
      expect((await fetch(t.base + path)).status).toBe(403)
    }
    expect(t.logs.join('\n')).toContain('only Home Assistant may use it')
    t.srv.stop(true)
  })

  test('there is no sign-in to attack', async () => {
    const t = serve(supervisor)
    expect((await t.login({ password: 'x' })).status).toBe(404)
    expect((await fetch(t.base + '/login/status?id=x')).status).toBe(404)
    t.srv.stop(true)
  })

  test('the terminal socket opens for the Supervisor and still checks the origin', async () => {
    const t = serve(supervisor)
    // 4404: accepted as signed in; the tmux session of the tests does not exist.
    expect(await socketClose(t.base)).toBe(4404)
    const foreign = await fetch(t.base + '/ws', { headers: { origin: 'https://evil.example.com' } })
    expect(foreign.status).toBe(403)
    t.srv.stop(true)
  })

  test('the origin is compared with the host Home Assistant was opened under', async () => {
    const t = serve(supervisor)
    const code = await new Promise<number>(resolve => {
      const ws = new WebSocket(t.base.replace('http', 'ws') + '/ws', {
        headers: { origin: 'http://homeassistant.local:8123', 'x-forwarded-host': 'homeassistant.local:8123' },
      } as any)
      ws.onclose = e => resolve(e.code)
      ws.onerror = () => {}
    })
    expect(code).toBe(4404)
    t.srv.stop(true)
  })

  test('the listener is only started when a port is given', () => {
    expect(ingressFromEnv({})).toBeUndefined()
    expect(ingressFromEnv({ WEB_INGRESS_PORT: 'abc' })).toBeUndefined()
    expect(ingressFromEnv({ WEB_INGRESS_PORT: '0' })).toBeUndefined()
    expect(ingressFromEnv({ WEB_INGRESS_PORT: '7683' })).toEqual({ port: 7683, from: SUPERVISOR_ADDRESS })
    expect(ingressFromEnv({ WEB_INGRESS_PORT: '7683', WEB_INGRESS_FROM: '10.0.0.1' })).toEqual({ port: 7683, from: '10.0.0.1' })
  })
})

describe('the page names what it loads by relative path', () => {
  test('so it works under the path a proxy or ingress serves it at', async () => {
    const t = serve()
    const signIn = await (await fetch(t.base + '/')).text()
    expect(signIn).toContain('href="assets/xterm.css"')
    expect(signIn).toContain('src="assets/login.js"')
    expect(signIn).not.toMatch(/(src|href)="\//)
    const script = await (await fetch(t.base + '/assets/login.js')).text()
    expect(script).toContain("fetch('login'")
    expect(script).not.toMatch(/fetch\('\//)
    t.srv.stop(true)
  })
})

describe('links on the screen', () => {
  test('a link broken at the right edge is put together again', () => {
    const screen = [
      " Browser didn't open? Use the url below to sign in (c to copy)",
      'https://example.com/oauth/authorize?code=true&client_id=9d1c&scope=org%3A',
      'create_api_key+user%3Aprofile+user%3Ainference&code_challenge=1CSWloGipIL',
      'nge_method=S256&state=abc',
      ' Paste code here if prompted >',
    ].join('\n')
    expect(linksIn(screen, 73)).toEqual([
      'https://example.com/oauth/authorize?code=true&client_id=9d1c&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=1CSWloGipILnge_method=S256&state=abc',
    ])
  })

  test('a link that ends before the edge takes nothing from the next line', () => {
    expect(linksIn('see https://example.com/a\nnext line', 80)).toEqual(['https://example.com/a'])
    // Exactly as wide as the screen, but the next line starts with a space.
    expect(linksIn('https://example.com/abcd\n and more', 24)).toEqual(['https://example.com/abcd'])
  })

  test('punctuation after a link is not part of it, and a link is listed once', () => {
    expect(linksIn('Docs (https://example.com/x). Again: https://example.com/x, and http://nas.lan:8080/', 200)).toEqual([
      'https://example.com/x',
      'http://nas.lan:8080/',
    ])
  })

  test('only web links, and without the width nothing is joined', () => {
    expect(linksIn('file:///etc/passwd javascript:alert(1) ftp://x/y', 80)).toEqual([])
    expect(linksIn('https://example.com/abcd\nefgh', 0)).toEqual(['https://example.com/abcd'])
  })

  test('the list is only given to a signed-in browser, and the page has the button', async () => {
    const t = serve()
    expect((await fetch(t.base + '/links')).status).toBe(401)
    const { id } = (await (await t.login()).json()) as { id: string }
    const cookie = t.cookieValue((await t.settle(id)).cookie)
    const res = await fetch(t.base + '/links', { headers: { cookie } })
    expect(res.status).toBe(200)
    // The tmux session of the tests does not exist, so there is no screen to read.
    expect(await res.json()).toEqual({ links: [] })
    expect(await (await fetch(t.base + '/', { headers: { cookie } })).text()).toContain('id="lk" hidden')
    const script = await (await fetch(t.base + '/assets/term.js', { headers: { cookie } })).text()
    expect(script).toContain("fetch('links')")
    expect(script).toContain('term.onData(closeLinks)')
    expect(script).toContain('registerOscHandler(52')
    // The script is served from inside a template: it must still be valid JavaScript.
    expect(() => new Function('Terminal', 'FitAddon', 'document', 'WebSocket', 'location', 'addEventListener', script)).not.toThrow()
    t.srv.stop(true)
  })

  test('under ingress the list is there without a sign-in', async () => {
    const t = serve({ ingress: '127.0.0.1', approve: undefined })
    expect((await fetch(t.base + '/links')).status).toBe(200)
    t.srv.stop(true)
  })
})

describe('Home Assistant ingress with Discord approval', () => {
  // What Home Assistant and the Supervisor add to a request for the panel.
  const viaIngress = {
    origin: 'http://homeassistant.local:8123',
    'x-forwarded-host': 'homeassistant.local:8123',
    'x-forwarded-for': '192.168.1.50, 172.30.32.1',
    'x-ingress-path': '/api/hassio_ingress/tok_EN-1',
    'x-remote-user-name': 'pat',
    'x-remote-user-display-name': 'Pat <admin>',
  }

  test('the panel asks first, and the request names the browser and the Home Assistant user', async () => {
    const t = serve({ ingress: '127.0.0.1' })
    const page = await (await fetch(t.base + '/', { headers: viaIngress })).text()
    expect(page).toContain('Sign in with Discord approval')
    expect(page).not.toContain('id="t"')
    expect((await fetch(t.base + '/assets/term.js', { headers: viaIngress })).status).toBe(401)
    expect((await fetch(t.base + '/links', { headers: viaIngress })).status).toBe(401)
    expect(await socketClose(t.base)).toBe(4401)

    const { id, code } = (await (await t.login({}, viaIngress)).json()) as { id: string; code: string }
    expect(t.asked[0].code).toBe(code)
    // The browser's address is the entry Home Assistant added, not the Supervisor's.
    expect(t.asked[0].ip).toBe('192.168.1.50')
    expect(t.asked[0].user).toBe('Pat admin')
    expect(t.asked[0].via).toBe('homeassistant.local:8123')
    expect(t.asked[0].viaUnfamiliar).toBe(false)
    expect(t.logs.join('\n')).toContain('Home Assistant ingress, Discord approval')
    t.srv.stop(true)
  })

  test('after Allow the terminal opens, with Sign out, and the cookie is for this panel only', async () => {
    const t = serve({ ingress: '127.0.0.1' })
    const { id } = (await (await t.login({}, viaIngress)).json()) as { id: string }
    const settled = await t.settle(id, viaIngress)
    expect(settled.status).toBe('allowed')
    expect(settled.cookie).toContain('Path=/api/hassio_ingress/tok_EN-1;')
    const cookie = t.cookieValue(settled.cookie)
    const page = await (await fetch(t.base + '/', { headers: { ...viaIngress, cookie } })).text()
    expect(page).toContain('id="t"')
    expect(page).toContain('Sign out')
    const out = await fetch(t.base + '/logout', { method: 'POST', headers: { ...viaIngress, cookie } })
    expect(out.headers.get('set-cookie')).toContain('Path=/api/hassio_ingress/tok_EN-1;')
    expect(await (await fetch(t.base + '/', { headers: { ...viaIngress, cookie } })).text()).toContain('Sign in')
    t.srv.stop(true)
  })

  test('Deny leaves the panel closed', async () => {
    const t = serve({ ingress: '127.0.0.1' }, false)
    const { id } = (await (await t.login({}, viaIngress)).json()) as { id: string }
    const settled = await t.settle(id, viaIngress)
    expect(settled.status).toBe('denied')
    expect(settled.cookie).toBe('')
    t.srv.stop(true)
  })

  test('a path that is not an ingress path is not used for the cookie', async () => {
    const t = serve({ ingress: '127.0.0.1' })
    const odd = { ...viaIngress, 'x-ingress-path': '/x; Domain=example.com' }
    const { id } = (await (await t.login({}, odd)).json()) as { id: string }
    expect((await t.settle(id, odd)).cookie).toContain('Path=/;')
    t.srv.stop(true)
  })

  test('other addresses are still refused before any sign-in', async () => {
    const t = serve({ ingress: '172.30.32.2' })
    expect((await fetch(t.base + '/', { headers: viaIngress })).status).toBe(403)
    expect((await t.login({}, viaIngress)).status).toBe(403)
    expect(t.asked.length).toBe(0)
    t.srv.stop(true)
  })
})
