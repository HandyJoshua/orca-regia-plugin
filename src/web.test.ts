// The phone page: the server the worker starts on 127.0.0.1 while the menu «Phone page» is on (src/web.ts), the
// button that opens it in a browser tab, and the stand-in for `globalThis.orca` in the page (panel/web.js).
// Every server here listens on a port the system picks (port 0); the worker's own asks for PORTA_TELEFONO.
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { request as richiesta } from 'node:http'
import { readdirSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { BOTS, demoCli, demoHomes, HOME } from '../demo/demo.mjs'
import type { Dipendenze } from './fonti'
import { avvia, deactivate, GIRO_A_RIPOSO_MS, GIRO_CLI_MS } from './worker'
import { apriScheda, creaWeb, paginaWeb, PORTA_TELEFONO, selettoreDa, selettoreDelWorkspace, type Gestore, type OpzioniWeb, type Web } from './web'

const NOW = Date.UTC(2026, 5, 10, 12, 0, 0)

type Risposta = { stato: number; tipo: string; testa: Record<string, string | string[] | undefined>; corpo: string }
/** A raw HTTP request, with the Host header as given (or the right one). */
function chiedi(w: Pick<Web, 'porta'>, percorso: string, o: { metodo?: string; host?: string; corpo?: string; testa?: Record<string, string> } = {}): Promise<Risposta> {
  return new Promise((ok, no) => {
    const r = richiesta({ host: '127.0.0.1', port: w.porta, path: percorso, method: o.metodo ?? 'GET', headers: { host: o.host ?? `127.0.0.1:${w.porta}`, ...(o.testa ?? {}) } }, (res) => {
      let corpo = ''
      res.setEncoding('utf8')
      res.on('data', (p) => (corpo += p))
      res.on('end', () => ok({ stato: res.statusCode ?? 0, tipo: String(res.headers['content-type'] ?? ''), testa: res.headers, corpo }))
    })
    r.on('error', no)
    r.end(o.corpo)
  })
}
const posta = (w: Web, nome: string, input: unknown, testa: Record<string, string> = {}) =>
  chiedi(w, percorsoDi(w) + 'api/' + nome, { metodo: 'POST', corpo: JSON.stringify({ input }), testa: { 'content-type': 'application/json', ...testa } })
/** The path of the page, token included: `/<token>/`. */
const percorsoDi = (w: Web): string => new URL(w.indirizzo).pathname
const tokenDi = (w: Web): string => percorsoDi(w).split('/')[1]

/** An event stream: the text it received so far, and a way to close it. */
function ascolta(w: Web): Promise<{ testo: () => string; chiudi: () => void; stato: number }> {
  return new Promise((ok, no) => {
    let testo = ''
    const r = richiesta({ host: '127.0.0.1', port: w.porta, path: percorsoDi(w) + 'api/eventi', headers: { host: `127.0.0.1:${w.porta}` } }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (p) => (testo += p))
      res.on('error', () => {})
      ok({ testo: () => testo, chiudi: () => r.destroy(), stato: res.statusCode ?? 0 })
    })
    r.on('error', (e) => (testo ? undefined : no(e)))
    r.end()
  })
}
const attendi = async (cond: () => boolean, ms = 2000) => {
  const fine = Date.now() + ms
  while (!cond()) {
    if (Date.now() > fine) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms))

const aperti: Web[] = []
async function server(gestori: Record<string, Gestore> = {}, altro: Partial<OpzioniWeb> = {}): Promise<Web> {
  const w = await creaWeb({ porta: 0, gestori: new Map(Object.entries(gestori)), scrive: () => true, ...altro })
  aperti.push(w)
  return w
}
afterEach(async () => {
  for (const w of aperti.splice(0)) await w.chiudi()
})

test('the page: the stand-in for Orca and the touch styles go into the served page only, not into Orca\'s panel', () => {
  const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')
  assert.ok(!html.includes('touch.css'))
  assert.ok(!html.includes('web.js'))
  const pagina = paginaWeb(html)
  assert.ok(pagina.includes('<link rel="stylesheet" href="./touch.css" />'))
  // web.js is a classic script in the head: it runs before the module regia.js.
  assert.ok(pagina.indexOf('<script src="./web.js"></script>') < pagina.indexOf('</head>'))
  assert.ok(pagina.indexOf('<script src="./web.js"></script>') < pagina.indexOf('<script type="module" src="./regia.js">'))
})

test('the page: the class web.js puts on <html> is the one regia.js reads, and no stylesheet of the panel styles it', () => {
  const panel = new URL('../panel/', import.meta.url)
  const messe = [...readFileSync(new URL('web.js', panel), 'utf8').matchAll(/html\.classList\.add\('([\w-]+)'\)/g)].map((m) => m[1])
  assert.equal(messe.length, 1)
  const classe = messe[0]
  assert.ok(readFileSync(new URL('regia.js', panel), 'utf8').includes(`document.documentElement.classList.contains('${classe}')`))
  // A rule for that class would reach the whole page through <html>, and SVG inherits fill and stroke. When the class
  // was `tocco`, the diagrams' wide transparent stroke for paths went to every text and icon of the page, and showed
  // as smudges under them once the page was hovered or tapped.
  const fogli = readdirSync(panel).filter((f: string) => f.endsWith('.css'))
  assert.ok(fogli.includes('regia.css') && fogli.includes('touch.css'))
  const regola = new RegExp(`\\.${classe}(?![\\w-])`)
  for (const f of fogli) assert.ok(!regola.test(readFileSync(new URL(f, panel), 'utf8')), `${f} styles .${classe}`)
})

test('the workspace selector: an id of Orca, never something the CLI reads as an option', () => {
  assert.equal(selettoreDa('  repo-1::/home/me/w  '), 'repo-1::/home/me/w')
  for (const male of ['', '   ', '--url', '-x', 'a\nb', 'a\0b', 'x'.repeat(401), 7, null, undefined]) assert.equal(selettoreDa(male), null, JSON.stringify(male))
})

test('the server: only 127.0.0.1, only the expected Host, only with this start\'s token', async () => {
  const w = await server()
  assert.match(w.indirizzo, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}\/$/)
  assert.equal(w.origine, `http://127.0.0.1:${w.porta}`)
  const p = percorsoDi(w)
  const pagina = await chiedi(w, p)
  assert.equal(pagina.stato, 200)
  assert.match(pagina.tipo, /^text\/html/)
  assert.ok(pagina.corpo.includes('<script src="./web.js"></script>'))
  assert.match(String(pagina.testa['content-security-policy']), /default-src 'none'; script-src 'self'/)
  assert.equal(pagina.testa['referrer-policy'], 'no-referrer')
  assert.equal(pagina.testa['access-control-allow-origin'], undefined)
  assert.equal(pagina.testa['set-cookie'], undefined)
  // A wrong Host is refused before anything else, even with the token: DNS rebinding gets nothing.
  for (const host of ['localhost:' + w.porta, 'evil.example', `127.0.0.1:${w.porta + 1}`, `127.0.0.1`]) {
    const r = await chiedi(w, p, { host })
    assert.equal(r.stato, 421, host)
    assert.ok(!r.corpo.includes('<html'), host)
  }
  // Without the token, with a wrong one, or with a token of the same length that is not this one: nothing.
  const altro = tokenDi(w).replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))
  for (const percorso of ['/', '/index.html', '/regia.js', '/api/eventi', '/x/', `/${altro}/`, `/${altro}/regia.js`]) {
    const r = await chiedi(w, percorso)
    assert.equal(r.stato, 403, percorso)
    assert.match(r.corpo, /"Phone page"/)
  }
  for (const r of [await chiedi(w, '/api/regia.quadro', { metodo: 'POST', corpo: '{}', testa: { 'content-type': 'application/json' } }), await chiedi(w, `/${altro}/api/regia.quadro`, { metodo: 'POST', corpo: '{}', testa: { 'content-type': 'application/json' } })]) assert.equal(r.stato, 403)
  // A new start, a new token: the address of before is refused.
  const w2 = await server()
  assert.notEqual(tokenDi(w2), tokenDi(w))
  assert.equal((await chiedi(w2, p)).stato, 403)
})

test('the server: the panel\'s own files only, with their types', async () => {
  const w = await server()
  const p = percorsoDi(w)
  for (const [nome, tipo] of [['regia.js', /^text\/javascript/], ['viste.js', /^text\/javascript/], ['web.js', /^text\/javascript/], ['regia.css', /^text\/css/], ['touch.css', /^text\/css/], ['marchi/grok-cli.svg', /^image\/svg\+xml/], ['marchi/elenco.js', /^text\/javascript/], ['index.html', /^text\/html/]] as const) {
    const r = await chiedi(w, p + nome)
    assert.equal(r.stato, 200, nome)
    assert.match(r.tipo, tipo, nome)
    assert.equal(r.testa['x-content-type-options'], 'nosniff', nome)
  }
  // Nothing outside panel/, whatever the path says.
  for (const percorso of [p + '../src/worker.ts', p + '%2e%2e/src/worker.ts', p + '..%2Fsrc%2Fworker.ts', p + 'orca-plugin.json', p + '../orca-plugin.json', p + 'marchi/../../src/web.ts', p + 'nope.js', p + 'marchi', p + 'C:/Windows/win.ini']) {
    const r = await chiedi(w, percorso)
    assert.notEqual(r.stato, 200, percorso)
    assert.ok(!r.corpo.includes('import '), percorso)
  }
  // Only GET and HEAD for files.
  assert.equal((await chiedi(w, p + 'regia.js', { metodo: 'POST' })).stato, 405)
  assert.equal((await chiedi(w, p + 'regia.js', { metodo: 'HEAD' })).stato, 200)
})

test('the API: the same handlers as the panel, by name only, JSON only, from this page only', async () => {
  const visti: unknown[] = []
  const w = await server({
    'regia.quadro': async () => ({ quando: NOW }),
    'regia.scelta': (x) => (visti.push(x), { stato: 'spento' }),
    'regia.guasto': () => {
      throw Object.assign(new Error('nope'), { code: 'conflict' })
    }
  })
  assert.deepEqual(JSON.parse((await posta(w, 'regia.quadro', null)).corpo), { ok: true, result: { quando: NOW } })
  // The input reaches the handler as the page sent it.
  const clic = { item: 'a:1', evento: 'ev', q: 0, o: 1 }
  assert.deepEqual(JSON.parse((await posta(w, 'regia.scelta', clic)).corpo), { ok: true, result: { stato: 'spento' } })
  assert.deepEqual(visti, [clic])
  // A handler's error keeps its code.
  const g = await posta(w, 'regia.guasto', null)
  assert.equal(g.stato, 500)
  assert.deepEqual(JSON.parse(g.corpo), { ok: false, code: 'conflict', message: 'nope' })
  // A name that is not a handler, even one every object has, is unknown.
  for (const nome of ['regia.telefono', 'toString', '__proto__', 'constructor', 'hasOwnProperty', '']) {
    const r = await posta(w, nome, null)
    assert.equal(r.stato, 404, nome)
    assert.equal(JSON.parse(r.corpo).code, 'unknown_method', nome)
  }
  // From another origin, or not JSON (a plain form of another site): refused, and the handler never runs.
  assert.equal((await posta(w, 'regia.scelta', clic, { origin: 'http://evil.example' })).stato, 403)
  assert.equal((await posta(w, 'regia.scelta', clic, { origin: `http://localhost:${w.porta}` })).stato, 403)
  assert.equal((await chiedi(w, percorsoDi(w) + 'api/regia.scelta', { metodo: 'POST', corpo: 'input=1', testa: { 'content-type': 'application/x-www-form-urlencoded' } })).stato, 415)
  assert.equal((await chiedi(w, percorsoDi(w) + 'api/regia.scelta', { metodo: 'POST', corpo: '{', testa: { 'content-type': 'application/json' } })).stato, 400)
  assert.equal((await chiedi(w, percorsoDi(w) + 'api/regia.scelta', { metodo: 'POST', corpo: JSON.stringify({ input: 'x'.repeat(70_000) }), testa: { 'content-type': 'application/json' } })).stato, 413)
  assert.equal((await chiedi(w, percorsoDi(w) + 'api/regia.scelta')).stato, 405)
  assert.deepEqual(visti, [clic])
  // The same origin is fine.
  assert.equal((await posta(w, 'regia.scelta', clic, { origin: w.origine })).stato, 200)
})

test('the API, view only: answering and opening are refused before the handler runs; reading is not', async () => {
  let tocchi = false
  const visti: string[] = []
  const w = await server(
    {
      'regia.quadro': () => (visti.push('quadro'), { quando: NOW }),
      'regia.scelta': () => (visti.push('scelta'), { stato: 'spento' }),
      'regia.apri': () => (visti.push('apri'), { aperto: true })
    },
    { scrive: () => tocchi }
  )
  for (const nome of ['regia.scelta', 'regia.apri']) {
    const r = await posta(w, nome, { item: 'a:1' })
    assert.equal(r.stato, 403, nome)
    assert.equal(JSON.parse(r.corpo).code, 'read_only', nome)
  }
  assert.equal((await posta(w, 'regia.quadro', null)).stato, 200)
  assert.deepEqual(visti, ['quadro'])
  // «taps act too», checked at every request.
  tocchi = true
  assert.equal((await posta(w, 'regia.scelta', { item: 'a:1' })).stato, 200)
  assert.equal((await posta(w, 'regia.apri', {})).stato, 200)
  assert.deepEqual(visti, ['quadro', 'scelta', 'apri'])
})

test('events: the page hears what the panel hears, and closing the server ends every stream', async () => {
  const w = await server()
  const a = await ascolta(w)
  assert.equal(a.stato, 200)
  await attendi(() => w.ascolti() === 1)
  w.avvisa('regia.cambiato', { quando: NOW })
  await attendi(() => a.testo().includes('event: regia.cambiato\ndata: {"quando":' + NOW + '}\n\n'))
  // Closing waits for nothing: an open stream does not keep the worker alive.
  const prima = Date.now()
  await w.chiudi()
  assert.ok(Date.now() - prima < 1000)
  await assert.rejects(chiedi(w, percorsoDi(w)))
  a.chiudi()
})

test('the token never leaves: hidden from any text that repeats the address', async () => {
  const w = await server()
  const t = tokenDi(w)
  assert.equal(w.nascondi(`Command failed: orca goto --url ${w.indirizzo} --json`).includes(t), false)
  assert.ok(w.nascondi(`goto --url ${w.indirizzo}`).includes(w.origine + '/…/'))
})

test('opening the tab: a new one, or the one already there pointed at the new address, the others closed', async () => {
  const origine = `http://127.0.0.1:${PORTA_TELEFONO}`
  const w = { indirizzo: origine + '/tok/', origine }
  const lanci: string[][] = []
  const conTab = (tabs: unknown[]) => async (_e: string, a: string[]) => {
    lanci.push(a)
    if (a[0] === 'tab' && a[1] === 'list') return JSON.stringify({ ok: true, result: { tabs } })
    if (a[0] === 'tab' && a[1] === 'create') return JSON.stringify({ ok: true, result: { browserPageId: 'p-new' } })
    return JSON.stringify({ ok: true, result: {} })
  }
  assert.deepEqual(await apriScheda(conTab([{ browserPageId: 'p-x', url: 'https://example.com/' }]), 'orca', 'id:w1', w), { come: 'nuova', pagina: 'p-new' })
  assert.deepEqual(lanci, [['tab', 'list', '--worktree', 'id:w1', '--json'], ['tab', 'create', '--worktree', 'id:w1', '--url', w.indirizzo, '--json']])
  lanci.length = 0
  const vecchie = [{ browserPageId: 'p-1', url: origine + '/old/' }, { browserPageId: 'p-2', url: origine + '/older/' }, { browserPageId: 'p-3', url: origine + '0/' }]
  assert.deepEqual(await apriScheda(conTab(vecchie), 'orca', 'id:w1', w), { come: 'riusata', pagina: 'p-1' })
  assert.deepEqual(lanci.slice(1), [
    ['tab', 'close', '--page', 'p-2', '--worktree', 'id:w1', '--json'],
    ['goto', '--page', 'p-1', '--worktree', 'id:w1', '--url', w.indirizzo, '--json'],
    ['tab', 'switch', '--page', 'p-1', '--worktree', 'id:w1', '--json']
  ])
  // A refusal of the CLI is an error with its reason and its code.
  await assert.rejects(apriScheda(async () => JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'no such workspace' } }), 'orca', 'id:w1', w), { message: 'no such workspace', code: 'selector_not_found' })
})

// ---------- the worker with the server ----------

/** The demo's CLI and files, as in generic.test.ts, with the tab commands of Orca's browser and a real server on port 0. */
function finte(tabs: unknown[] = []) {
  const cli = demoCli(NOW) as Record<string, unknown>
  const homes = demoHomes() as Record<string, unknown>
  const lanci: string[][] = []
  // The port the worker asked for, at every start of the server.
  const porte: number[] = []
  const dip: Dipendenze = {
    casa: HOME,
    vivo: () => true,
    adesso: () => NOW,
    lancia: async (_e, argomenti) => {
      lanci.push(argomenti)
      if (argomenti[0] === 'tab' && argomenti[1] === 'list') return JSON.stringify({ ok: true, result: { tabs } })
      if (argomenti[0] === 'tab' && argomenti[1] === 'create') return JSON.stringify({ ok: true, result: { browserPageId: 'p-new' } })
      const chiave = argomenti.filter((a) => a !== '--json').join(' ')
      if (!(chiave in cli)) throw new Error('no such command in the demo: ' + chiave)
      return JSON.stringify({ ok: true, result: cli[chiave] })
    },
    lanciaCon: async () => JSON.stringify({ ok: true, result: { messageId: 'msg_demo' } }),
    leggiFile: async (percorso) => {
      const casa = /\/\.orca\/bots\/([^/]+)\/bot\.json$/.exec(percorso)?.[1]
      if (casa && homes[casa]) return JSON.stringify(homes[casa])
      throw new Error('ENOENT: ' + percorso)
    },
    elenca: async (cartella) => {
      if (cartella.endsWith('/.orca/bots')) return Object.keys(homes)
      if (cartella.includes('/.orca/bots/')) return []
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    stato: async () => {
      throw new Error('ENOENT')
    },
    vero: async (p) => p,
    leggiByte: async () => {
      throw new Error('ENOENT')
    },
    dopo: () => ({ annulla() {} }),
    osserva: () => ({ chiudi() {} }),
    // The real server, on a port the system picks.
    web: async (o) => {
      porte.push(o.porta)
      const w = await creaWeb({ ...o, porta: 0 })
      ultimo = w
      return w
    }
  }
  return { dip, lanci, porte }
}
let ultimo: Web | null = null
let montato: { deactivate(): Promise<void> } | undefined
afterEach(async () => {
  await montato?.deactivate()
  montato = undefined
  ultimo = null
})
const CONTESTO = { workspaceId: 'repo-1::/home/me/orbit', branch: 'main', displayName: 'orbit', terminals: [] }
async function monta(f: ReturnType<typeof finte>, storage: Record<string, any> = {}, contesto: any = CONTESTO, workspaces: any[] = []) {
  ultimo = null
  const host = mockHost({
    results: { 'workspace.readContext': contesto, 'workspace.list': { workspaces, truncated: false }, 'terminal.focus': { focused: true }, 'workspace.open': { opened: true }, 'commands.run': { ran: true }, 'notifications.show': { delivered: true }, 'statusBar.update': { ok: true } },
    settings: {},
    storage
  })
  const worker = await mountWorker({ default: (orca) => avvia(orca, f.dip), deactivate }, { host, events: ['agent.status.changed', 'workspace.changed', 'workspace.created', 'workspace.removed'], commands: ['show'] })
  montato = worker
  return { host, worker }
}

test('worker: the phone page starts off: no server, no port, nothing in the board', async () => {
  const f = finte()
  const { worker, host } = await monta(f)
  const q = await worker.request('regia.aggiorna')
  await pausa(50)
  assert.deepEqual(f.porte, [])
  assert.equal(q.telefono, undefined)
  assert.equal('telefono.modo' in host.data().storage, false)
  // «open here» while off does nothing.
  assert.deepEqual(await worker.request('regia.telefonoApri', null), { aperto: false, motivo: 'The phone page is off: turn it on first.' })
  assert.deepEqual(f.lanci.filter((a) => a[0] === 'tab'), [])
  assert.deepEqual(worker.refusals, [])
})

test('worker: on from the panel, view only; then taps; then off again, and the port closes', async () => {
  const f = finte()
  const { worker, host } = await monta(f)
  const acceso = await worker.request('regia.telefono', { modo: 'lettura' })
  assert.deepEqual(f.porte, [PORTA_TELEFONO])
  const web = ultimo!
  assert.deepEqual(acceso, { telefono: { modo: 'lettura', origine: web.origine } })
  assert.equal(host.data().storage['telefono.modo'], 'lettura')
  // The page reads what the panel reads.
  const q = JSON.parse((await posta(web, 'regia.aggiorna', null)).corpo)
  assert.equal(q.ok, true)
  assert.deepEqual(q.result.bot.map((b: { nome: string }) => b.nome), ['Atlas', 'Echo', 'Pixel', 'Nova', 'Sage', 'Bolt'])
  assert.deepEqual(q.result.telefono, { modo: 'lettura', origine: web.origine })
  for (const nome of ['regia.quadro', 'regia.foto', 'regia.registro']) assert.equal((await posta(web, nome, null)).stato, 200, nome)
  // View only: an answer or an «open» from the page is refused.
  const clic = { item: `${BOTS.atlas.id}:demo-12`, evento: 'ev-12', q: 0, o: 1 }
  for (const nome of ['regia.scelta', 'regia.apri']) assert.equal(JSON.parse((await posta(web, nome, clic)).corpo).code, 'read_only', nome)
  // Regia's menus and the phone page's own are for Orca's panel only.
  for (const nome of ['regia.botScelte', 'regia.server', 'regia.telefono', 'regia.telefonoApri']) assert.equal((await posta(web, nome, null)).stato, 404, nome)
  // A change reaches the page as it reaches the panel.
  const a = await ascolta(web)
  await attendi(() => web.ascolti() === 1)
  await worker.request('regia.aggiorna')
  await attendi(() => a.testo().includes('event: regia.cambiato'))
  // Taps act too: the same server, and the page's click goes through (with nobody picked in «Send choices to», nothing is sent).
  assert.deepEqual(await worker.request('regia.telefono', { modo: 'tocchi' }), { telefono: { modo: 'tocchi', origine: web.origine } })
  assert.deepEqual(f.porte, [PORTA_TELEFONO])
  assert.deepEqual(JSON.parse((await posta(web, 'regia.scelta', clic)).corpo).result, { stato: 'spento' })
  // Off: the server closes, open page included, and the board has no phone page.
  assert.deepEqual(await worker.request('regia.telefono', { modo: '' }), { telefono: null })
  assert.equal(host.data().storage['telefono.modo'], null)
  await assert.rejects(chiedi(web, percorsoDi(web)))
  assert.equal((await worker.request('regia.quadro')).telefono, undefined)
  a.chiudi()
  // Anything else from the panel changes nothing.
  for (const male of [null, {}, { modo: 'sempre' }, { modo: 1 }]) assert.match(String((await worker.request('regia.telefono', male as any) as { errore?: string }).errore), /invalid choice/)
  assert.deepEqual(f.porte, [PORTA_TELEFONO])
  assert.deepEqual(worker.refusals, [])
})

test('worker: on in the storage, the server starts with the worker and closes with it', async () => {
  const f = finte()
  const { worker } = await monta(f, { 'telefono.modo': 'tocchi' })
  await attendi(() => ultimo !== null)
  const web = ultimo!
  assert.deepEqual(f.porte, [PORTA_TELEFONO])
  assert.equal((await posta(web, 'regia.quadro', null)).stato, 200)
  assert.equal((await worker.request('regia.quadro')).telefono?.modo, 'tocchi')
  // Orca stops the worker: the server closes, open page included.
  const a = await ascolta(web)
  await worker.deactivate()
  montato = undefined
  await assert.rejects(chiedi(web, percorsoDi(web)))
  a.chiudi()
})

test('worker: a phone page that reads counts as an open panel: it wakes a resting worker, and keeps the four-second pace', async () => {
  const f = finte()
  let ora = NOW
  f.dip.adesso = () => ora
  const timer: { ms: number; fn: () => void }[] = []
  f.dip.dopo = (ms, fn) => {
    timer.push({ ms, fn })
    return { annulla() {} }
  }
  await monta(f, { 'telefono.modo': 'lettura' })
  await attendi(() => ultimo !== null)
  const web = ultimo!
  const aTempo = async () => {
    timer.at(-1)!.fn()
    await pausa(40)
  }
  // The first round, with no panel and no page asking: the worker rests for a minute.
  await aTempo()
  assert.equal(timer.at(-1)!.ms, GIRO_A_RIPOSO_MS)
  // The page asks for the board, as it does at every «regia.cambiato»: a round follows at once, not a minute later.
  ora += 10_000
  assert.equal((await posta(web, 'regia.quadro', null)).stato, 200)
  assert.ok(timer.at(-1)!.ms < GIRO_CLI_MS, String(timer.at(-1)!.ms))
  // After that round the pace is the open panel's one.
  await aTempo()
  assert.equal(timer.at(-1)!.ms, GIRO_CLI_MS)
})

test('worker: a tap on the page takes the panel\'s road: with «the bot that asked» the choice goes to the bot whose item it is, and the page hears the menu change', async () => {
  const f = finte()
  const invii: string[][] = []
  f.dip.lanciaCon = async (_e, argomenti) => (invii.push(argomenti), JSON.stringify({ ok: true, result: { messageId: 'msg_demo' } }))
  // `bot item show <n>`, read again right before a choice: Atlas's item as the demo lists it, with its owner.
  const lancia = f.dip.lancia
  f.dip.lancia = async (e, argomenti, scadenza) => {
    const n = /^bot item show (\d+)$/.exec(argomenti.filter((x) => x !== '--json').join(' '))?.[1]
    const i = n ? (((demoCli(NOW) as Record<string, any>)[`bot item list --bot ${BOTS.atlas.id}`]?.items ?? []) as any[]).find((x) => String(x.number) === n) : undefined
    return i ? JSON.stringify({ ok: true, result: { item: { ...i, owner: { botId: BOTS.atlas.id, name: BOTS.atlas.name } }, events: [] } }) : lancia(e, argomenti, scadenza)
  }
  const { worker } = await monta(f, { 'telefono.modo': 'tocchi' })
  await attendi(() => ultimo !== null)
  const web = ultimo!
  await worker.request('regia.aggiorna')
  const a = await ascolta(web)
  await attendi(() => web.ascolti() === 1)
  // «Send choices to», changed in the panel, reaches the page as well: the page shows who gets the choices.
  const prima = a.testo().length
  assert.deepEqual(await worker.request('regia.botScelte', { bot: 'owner' }), { invioScelte: { suo: true } })
  await attendi(() => a.testo().slice(prima).includes('event: regia.cambiato'))
  assert.deepEqual(JSON.parse((await posta(web, 'regia.quadro', null)).corpo).result.invioScelte, { suo: true })
  // The tap goes through the handler of the panel's click: to the bot whose item it is, on the item.
  const clic = { item: `${BOTS.atlas.id}:demo-12`, evento: 'ev-12', q: 0, o: 1 }
  assert.equal(JSON.parse((await posta(web, 'regia.scelta', clic)).corpo).result.stato, 'inviata')
  assert.deepEqual(invii.map((x) => x.slice(0, 8)), [['orchestration', 'send', '--from', 'regia', '--to', `bot:${BOTS.atlas.id}`, '--item', '12']])
  a.chiudi()
})

test('worker: a port already taken is said in the board, and «open here» says why it cannot open', async () => {
  const f = finte()
  f.dip.web = async (o) => {
    f.porte.push(o.porta)
    throw Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:' + o.porta), { code: 'EADDRINUSE' })
  }
  const { worker } = await monta(f)
  const r = (await worker.request('regia.telefono', { modo: 'lettura' })) as { telefono: { errore?: string } | null }
  assert.match(String(r.telefono?.errore), /^Cannot listen on port 4397: listen EADDRINUSE/)
  assert.match(String((await worker.request('regia.telefonoApri', null)).motivo), /EADDRINUSE/)
  assert.deepEqual(worker.refusals, [])
})

test('worker: «open here» opens the page in the workspace in front in Orca, and never says the key', async () => {
  const f = finte()
  const { worker } = await monta(f, { 'telefono.modo': 'lettura' })
  await attendi(() => ultimo !== null)
  const web = ultimo!
  assert.deepEqual(await worker.request('regia.telefonoApri', null), { aperto: true, workspace: 'orbit', come: 'nuova' })
  assert.ok(f.lanci.some((a) => a.join(' ') === `tab create --worktree id:${CONTESTO.workspaceId} --url ${web.indirizzo} --json`), JSON.stringify(f.lanci.filter((a) => a[0] === 'tab')))
  for (const riga of worker.logs) assert.equal(riga.includes(tokenDi(web)), false, riga)
  // Another workspace, when asked for by the selector of the CLI.
  assert.equal((await worker.request('regia.telefonoApri', { workspace: 'path:/home/me/else' })).aperto, true)
  assert.ok(f.lanci.some((a) => a[0] === 'tab' && a[1] === 'create' && a[3] === 'path:/home/me/else'))
  // Never something the CLI would read as an option.
  assert.deepEqual(await worker.request('regia.telefonoApri', { workspace: '--url' }), { aperto: false, motivo: 'That is not a workspace selector: nothing was opened.' })
  assert.deepEqual(worker.refusals, [])
})

test('the selector of the workspace in front: an identity or a folder as Orca gives it, `id:` only before a raw id', () => {
  assert.equal(selettoreDelWorkspace('identity:wt2:local:3b0c6e1a-5f7d-4c2e-9a41-0d6b2f8e7c15'), 'identity:wt2:local:3b0c6e1a-5f7d-4c2e-9a41-0d6b2f8e7c15')
  assert.equal(selettoreDelWorkspace('folder:7d1c'), 'folder:7d1c')
  assert.equal(selettoreDelWorkspace('repo-1::/home/me/orbit'), 'id:repo-1::/home/me/orbit')
  assert.equal(selettoreDelWorkspace('repo-2::C:/work/orbit'), 'id:repo-2::C:/work/orbit')
  for (const male of ['', '  ', '--url', 'a\nb', 42, null, undefined]) assert.equal(selettoreDelWorkspace(male), null, String(male))
})

test('worker: «open here» with a local workspace in front, which Orca names by its identity, opens the tab there', async () => {
  // What Orca gives today for a workspace of this computer: `workspace.readContext` and `workspace.list` name it
  // `identity:<key>`. The fake CLI answers like the real one: `identity:` is a selector, `id:identity:` is not.
  const IDENTITA = 'identity:wt2:local:3b0c6e1a-5f7d-4c2e-9a41-0d6b2f8e7c15'
  const f = finte()
  const prima = f.dip.lancia
  f.dip.lancia = async (e, a, s) => {
    const i = a.indexOf('--worktree')
    if (a[0] === 'tab' && i >= 0 && !/^(id:[^:]+::|identity:|folder:|path:)/.test(a[i + 1])) {
      f.lanci.push(a)
      return JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } })
    }
    return prima(e, a, s)
  }
  const locale = [{ id: IDENTITA, kind: 'worktree', name: 'main', path: '/home/me/orbit', branch: 'main', hostId: 'local' }]
  const { worker } = await monta(f, { 'telefono.modo': 'tocchi' }, { ...CONTESTO, workspaceId: IDENTITA, displayName: 'main' }, locale)
  await attendi(() => ultimo !== null)
  const web = ultimo!
  assert.deepEqual(await worker.request('regia.telefonoApri', null), { aperto: true, workspace: 'main', come: 'nuova' })
  const tab = f.lanci.filter((a) => a[0] === 'tab')
  assert.deepEqual(tab, [['tab', 'list', '--worktree', IDENTITA, '--json'], ['tab', 'create', '--worktree', IDENTITA, '--url', web.indirizzo, '--json']])
  assert.deepEqual(worker.refusals, [])
})

test('worker: «open here» with no workspace in front opens nothing, and says so', async () => {
  const f = finte()
  const { worker } = await monta(f, { 'telefono.modo': 'lettura' }, null)
  await attendi(() => ultimo !== null)
  assert.deepEqual(await worker.request('regia.telefonoApri', null), { aperto: false, motivo: 'No workspace is open in Orca: open the one the phone should show, then press again.' })
  assert.deepEqual(f.lanci.filter((a) => a[0] === 'tab'), [])
})

test('worker: «open here» with a workspace of a paired server in front opens nothing there, and says so', async () => {
  const f = finte()
  const sulServer = [{ id: CONTESTO.workspaceId, kind: 'folder', name: 'orbit', path: '/home/me/orbit', branch: null, hostId: 'runtime:hub-id' }]
  const { worker } = await monta(f, { 'telefono.modo': 'lettura' }, CONTESTO, sulServer)
  await attendi(() => ultimo !== null)
  assert.deepEqual(await worker.request('regia.telefonoApri', null), { aperto: false, workspace: 'orbit', motivo: 'The workspace in front, orbit, is on a paired server: open a workspace of this computer, then press again.' })
  assert.deepEqual(f.lanci.filter((a) => a[0] === 'tab'), [])
})

test('worker: «open here» with a workspace the CLI cannot find on this computer says so in words', async () => {
  // Orca's `workspace.list` may leave out the paired servers' workspaces; then the CLI is what says no.
  const f = finte()
  const prima = f.dip.lancia
  f.dip.lancia = async (e, a, s) => (a[0] === 'tab' ? JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } }) : prima(e, a, s))
  const { worker } = await monta(f, { 'telefono.modo': 'lettura' })
  await attendi(() => ultimo !== null)
  assert.deepEqual(await worker.request('regia.telefonoApri', null), { aperto: false, workspace: 'orbit', motivo: 'Orca cannot find orbit on this computer: if it is a workspace of a paired server, open one of this computer, then press again.' })
  assert.deepEqual(f.lanci.filter((a) => a[0] === 'tab' && a[1] === 'create'), [])
})

test('worker: a failed tab never puts the key in the log or the answer', async () => {
  const f = finte()
  const { worker } = await monta(f, { 'telefono.modo': 'lettura' })
  await attendi(() => ultimo !== null)
  const web = ultimo!
  const prima = f.dip.lancia
  f.dip.lancia = async (e, a, s) => {
    if (a[0] === 'tab' && a[1] === 'create') throw new Error(`Command failed: orca ${a.join(' ')}`)
    return prima(e, a, s)
  }
  const r = await worker.request('regia.telefonoApri', null)
  assert.equal(r.aperto, false)
  assert.equal(String(r.motivo).includes(tokenDi(web)), false)
  for (const riga of worker.logs) assert.equal(riga.includes(tokenDi(web)), false, riga)
})

test('worker: the page reads and writes the panel\'s preferences in the plugin\'s storage, view only too; nothing else', async () => {
  const f = finte()
  const { host } = await monta(f, { 'telefono.modo': 'lettura', 'modelli.preferenze': { vedi: false, lunga: true } })
  await attendi(() => ultimo !== null)
  const web = ultimo!
  const pref = async (input: unknown) => JSON.parse((await posta(web, 'regia.preferenze', input)).corpo)
  // What the panel saved, as the panel reads it; nothing saved is null.
  assert.deepEqual((await pref({ chiave: 'modelli.preferenze' })).result, { valore: { vedi: false, lunga: true } })
  assert.deepEqual((await pref({ chiave: 'colori' })).result, { valore: null })
  // Every template of colors.js, written where the panel reads it.
  const { COLORI } = await import('../panel/colors.js')
  for (const v of COLORI) {
    assert.deepEqual((await pref({ chiave: 'colori', valore: v })).result, { valore: v })
    assert.equal(host.data().storage.colori, v)
  }
  assert.deepEqual((await pref({ chiave: 'modelli.preferenze', valore: { vedi: true, lunga: false, altro: 1 } })).result, { valore: { vedi: true, lunga: false } })
  assert.deepEqual(host.data().storage['modelli.preferenze'], { vedi: true, lunga: false })
  // A value the panel cannot read, or any other key, is refused and changes nothing.
  const male = [{ chiave: 'colori', valore: 'pink' }, { chiave: 'colori', valore: null }, { chiave: 'modelli.preferenze', valore: { vedi: 'yes', lunga: false } }, { chiave: 'telefono.modo', valore: 'tocchi' }, { chiave: 'telefono.modo' }, { chiave: '__proto__' }, { chiave: 'constructor' }, null, {}]
  for (const input of male) {
    const r = await pref(input)
    assert.equal(r.ok, false, JSON.stringify(input))
    assert.equal(r.code, 'bad_request', JSON.stringify(input))
  }
  assert.equal(host.data().storage['telefono.modo'], 'lettura')
  assert.equal(host.data().storage.colori, COLORI.at(-1))
  assert.deepEqual(host.data().storage['modelli.preferenze'], { vedi: true, lunga: false })
})

test('worker: the page reads Orca\'s theme the panel saved, only the names colors.css uses and values of colours and fonts; it cannot write it', async () => {
  const f = finte()
  const { TOKEN_TEMA, CHIAVE_TEMA } = await import('../panel/colors.js')
  const tema = {
    schema: 'dark',
    token: {
      background: '#1e1e1e',
      foreground: 'color-mix(in srgb, #d4d4d4 90%, white)',
      card: 'oklch(0.21 0.006 285.88 / 50%)',
      'font-mono': '"JetBrains Mono", ui-monospace, monospace',
      primary: 'url(https://example.com/x.png)',
      popover: 'red;}body{display:none',
      secondary: 'image-set("x.png" 1x)',
      muted: '#262626 !important',
      'muted-foreground': 'x'.repeat(301),
      radius: '4px'
    }
  }
  /** A worker with this theme in the plugin's storage (none: undefined), and the page's request to it. */
  const conTema = async (valore: unknown) => {
    await montato?.deactivate()
    const { host } = await monta(f, { 'telefono.modo': 'lettura', ...(valore === undefined ? {} : { [CHIAVE_TEMA]: valore as any }) })
    await attendi(() => ultimo !== null)
    const web = ultimo!
    return { host, pref: async (input: unknown) => JSON.parse((await posta(web, 'regia.preferenze', input)).corpo) }
  }
  // Only colours, numbers and font names: nothing that makes the page load something, nothing out of the value.
  let { pref } = await conTema(tema)
  assert.deepEqual((await pref({ chiave: CHIAVE_TEMA })).result, { valore: { schema: 'dark', token: { background: '#1e1e1e', foreground: tema.token.foreground, card: tema.token.card, 'font-mono': tema.token['font-mono'] } } })
  // Every name colors.js shares gets through.
  const tutti = { schema: 'light', token: Object.fromEntries(TOKEN_TEMA.map((n: string) => [n, '#123456'])) }
  ;({ pref } = await conTema(tutti))
  assert.deepEqual((await pref({ chiave: CHIAVE_TEMA })).result, { valore: tutti })
  // Neither light nor dark, or nothing saved: null, and the page keeps the system's choice.
  for (const v of [{ schema: 'blue', token: {} }, { schema: 'dark' }, 'dark', undefined]) {
    ;({ pref } = await conTema(v))
    assert.deepEqual((await pref({ chiave: CHIAVE_TEMA })).result, { valore: null }, JSON.stringify(v))
  }
  // Only the panel writes it, through Orca's storage: the page is refused, view only or not.
  const { host, pref: scrivi } = await conTema(tema)
  const r = await scrivi({ chiave: CHIAVE_TEMA, valore: { schema: 'light', token: { background: '#ffffff' } } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'bad_request')
  assert.deepEqual(host.data().storage[CHIAVE_TEMA], tema)
})

// ---------- panel/web.js, the stand-in for Orca ----------

/** web.js in a sandbox with a fake fetch, EventSource and localStorage. */
function shim(risposte: (url: string, init: any) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>, qui: Record<string, string> = {}) {
  const fonti: any[] = []
  const memoria = new Map<string, string>(Object.entries(qui))
  const classi = new Set<string>()
  const stile = new Map<string, string>()
  const preso: { url: string; init: any }[] = []
  const banner: string[] = []
  class FintaFonte {
    static CLOSED = 2
    readyState = 0
    ascolti = new Map<string, ((e: { data: string }) => void)[]>()
    onerror: (() => void) | null = null
    onopen: (() => void) | null = null
    constructor(public url: string) {
      fonti.push(this)
    }
    addEventListener(nome: string, fn: (e: { data: string }) => void) {
      this.ascolti.set(nome, [...(this.ascolti.get(nome) ?? []), fn])
    }
    manda(nome: string, data: string) {
      for (const fn of this.ascolti.get(nome) ?? []) fn({ data })
    }
  }
  const finestra: any = {
    location: { href: `http://127.0.0.1:${PORTA_TELEFONO}/tok/` },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    JSON,
    Map,
    Set,
    Object,
    Error,
    Number,
    String,
    EventSource: FintaFonte,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      documentElement: {
        classList: { add: (c: string) => classi.add(c), toggle: (c: string, si: boolean) => (si ? classi.add(c) : classi.delete(c)), contains: (c: string) => classi.has(c) },
        style: { setProperty: (n: string, v: string) => void stile.set(n, v), removeProperty: (n: string) => void stile.delete(n) }
      },
      createElement: () => {
        const el = { testo: '', setAttribute() {}, set textContent(t: string) { el.testo = t } }
        return el
      },
      body: { prepend: (el: { testo: string }) => banner.push(el.testo) }
    },
    localStorage: { getItem: (k: string) => memoria.get(k) ?? null, setItem: (k: string, v: string) => void memoria.set(k, v), removeItem: (k: string) => void memoria.delete(k) },
    fetch: (url: URL, init: any) => {
      preso.push({ url: String(url), init })
      return risposte(String(url), init)
    }
  }
  finestra.globalThis = finestra
  runInNewContext(readFileSync(new URL('../panel/web.js', import.meta.url), 'utf8'), finestra)
  return { orca: finestra.orca, fonti, memoria, classi, stile, preso, banner }
}
const risposta = (status: number, corpo: unknown) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => corpo })
const quadroCon = (modo?: string) => ({ quando: 1, fonti: {}, ...(modo ? { telefono: { modo } } : {}) })

test('web.js: plugin.request is a POST to the worker, its answer or an error with the code regia.js reads', async () => {
  const s = shim(risposta(200, { ok: true, result: { quando: 1 } }))
  assert.deepEqual(await s.orca.plugin.request('regia.quadro'), { quando: 1 })
  assert.equal(s.preso[0].url, `http://127.0.0.1:${PORTA_TELEFONO}/tok/api/regia.quadro`)
  assert.equal(s.preso[0].init.method, 'POST')
  assert.equal(s.preso[0].init.headers['content-type'], 'application/json')
  assert.equal(s.preso[0].init.credentials, 'omit')
  assert.deepEqual(JSON.parse(s.preso[0].init.body), { input: null })
  await s.orca.plugin.request('regia.foto', { bot: 'a' }, { timeoutMs: 45_000 })
  assert.deepEqual(JSON.parse(s.preso[1].init.body), { input: { bot: 'a' } })
  // The class that tells regia.js it runs in the page goes on <html>.
  assert.ok(s.classi.has('pagina-telefono'))
  assert.deepEqual(s.banner, [])
  // A handler's error keeps its code.
  await assert.rejects(shim(risposta(500, { ok: false, code: 'conflict', message: 'nope' })).orca.plugin.request('x'), (e: any) => e.code === 'conflict' && e.message === 'nope')
  // A refused key, or nothing answering: the page has stopped, and the banner says what to do.
  const vecchia = shim(async () => ({ ok: false, status: 403, json: async () => { throw new Error('not json') } }))
  await assert.rejects(vecchia.orca.plugin.request('x'), (e: any) => e.code === 'expired')
  assert.match(vecchia.banner[0], /turn on "Phone page" and press "open here"/)
  const spenta = shim(async () => { throw new TypeError('Failed to fetch') })
  await assert.rejects(spenta.orca.plugin.request('x'), (e: any) => e.code === 'unavailable')
  assert.equal(spenta.banner.length, 1)
  // Past its time a request fails with `timeout`, as regia.js expects (it says the worker is slow), and no banner.
  const lenta = shim((_u, init) => new Promise((_ok, no) => init.signal.addEventListener('abort', () => no(new Error('aborted')))))
  await assert.rejects(lenta.orca.plugin.request('regia.quadro', null, { timeoutMs: 20 }), (e: any) => e.code === 'timeout')
  assert.deepEqual(lenta.banner, [])
})

test('web.js: view only, an answer or an «open» never leaves the page; with taps on, it does', async () => {
  let quadro: unknown = quadroCon()
  const s = shim(async (url) => (url.endsWith('/regia.quadro') ? { ok: true, status: 200, json: async () => ({ ok: true, result: quadro }) } : { ok: true, status: 200, json: async () => ({ ok: true, result: { stato: 'spento' } }) }))
  // Before any board, and with a board that says view only.
  for (const nome of ['regia.scelta', 'regia.apri']) await assert.rejects(s.orca.plugin.request(nome, { item: 'a:1' }), (e: any) => e.code === 'read_only')
  await s.orca.plugin.request('regia.quadro')
  for (const nome of ['regia.scelta', 'regia.apri']) await assert.rejects(s.orca.plugin.request(nome, { item: 'a:1' }), (e: any) => e.code === 'read_only')
  quadro = quadroCon('lettura')
  await s.orca.plugin.request('regia.quadro')
  await assert.rejects(s.orca.plugin.request('regia.scelta', { item: 'a:1' }), (e: any) => e.code === 'read_only')
  assert.deepEqual(s.preso.map((p) => p.url.split('/').at(-1)), ['regia.quadro', 'regia.quadro'])
  // Taps act too.
  quadro = quadroCon('tocchi')
  await s.orca.plugin.request('regia.quadro')
  assert.deepEqual(await s.orca.plugin.request('regia.scelta', { item: 'a:1' }), { stato: 'spento' })
  assert.equal(s.preso.at(-1)!.url.split('/').at(-1), 'regia.scelta')
  // The worker said view only after all (the menu changed in between): an error, no banner, and view only again.
  const t = shim(async (url) => (url.endsWith('/regia.quadro') ? { ok: true, status: 200, json: async () => ({ ok: true, result: quadroCon('tocchi') }) } : { ok: false, status: 403, json: async () => ({ ok: false, code: 'read_only', message: 'view only' }) }))
  await t.orca.plugin.request('regia.quadro')
  await assert.rejects(t.orca.plugin.request('regia.apri', {}), (e: any) => e.code === 'read_only')
  assert.deepEqual(t.banner, [])
  const prese = t.preso.length
  await assert.rejects(t.orca.plugin.request('regia.apri', {}), (e: any) => e.code === 'read_only')
  assert.equal(t.preso.length, prese)
})

test('web.js: plugin.on hears the event stream; when it drops, and when it comes back, every listener hears it once', async () => {
  const s = shim(risposta(200, { ok: true, result: null }))
  const sentiti: unknown[] = []
  s.orca.plugin.on('regia.cambiato', (d: unknown) => sentiti.push(d))
  assert.equal(s.fonti.length, 1)
  assert.equal(s.fonti[0].url.toString(), `http://127.0.0.1:${PORTA_TELEFONO}/tok/api/eventi`)
  s.fonti[0].manda('regia.cambiato', '{"quando":5}')
  assert.deepEqual([...sentiti], [{ quando: 5 }])
  // A second listener shares the one stream.
  s.orca.plugin.on('regia.cambiato', () => sentiti.push('due'))
  assert.equal(s.fonti.length, 1)
  // The stream drops: once, however many times the browser tries again.
  s.fonti[0].onerror()
  s.fonti[0].onerror()
  assert.deepEqual(sentiti, [{ quando: 5 }, null, 'due'])
  // It comes back: once more, for what it missed. An open stream that never dropped says nothing.
  s.fonti[0].onopen()
  s.fonti[0].onopen()
  assert.deepEqual(sentiti, [{ quando: 5 }, null, 'due', null, 'due'])
})

test('web.js: storage is this browser\'s localStorage, with promises as regia.js chains them', async () => {
  const s = shim(risposta(200, { ok: true, result: null }))
  assert.equal(await s.orca.storage.get('coda.corsieChiuse'), undefined)
  await s.orca.storage.set('coda.corsieChiuse', ['Web'])
  assert.deepEqual(await s.orca.storage.get('coda.corsieChiuse'), ['Web'])
  assert.equal(s.memoria.get('regia:coda.corsieChiuse'), '["Web"]')
  // regia.js writes `api.storage?.set(...).catch(() => {})`.
  assert.equal(typeof s.orca.storage.set('x', 1).catch, 'function')
})

test('web.js: the colour template and platform and model are the plugin\'s, through the worker; the rest stays in this browser', async () => {
  const salvate: Record<string, unknown> = { 'modelli.preferenze': { vedi: false, lunga: true } }
  let giu = false
  const s = shim(async (url, init) => {
    if (giu) throw new TypeError('Failed to fetch')
    const { input } = JSON.parse(init.body)
    if (!url.endsWith('/regia.preferenze')) return { ok: true, status: 200, json: async () => ({ ok: true, result: null }) }
    if ('valore' in input) {
      if (input.valore === 'pink') return { ok: false, status: 500, json: async () => ({ ok: false, code: 'bad_request', message: 'invalid value' }) }
      salvate[input.chiave] = input.valore
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { valore: salvate[input.chiave] ?? null } }) }
  })
  assert.deepEqual(await s.orca.storage.get('modelli.preferenze'), { vedi: false, lunga: true })
  assert.equal(await s.orca.storage.get('colori'), undefined)
  await s.orca.storage.set('colori', 'terminal')
  assert.equal(salvate.colori, 'terminal')
  assert.equal(await s.orca.storage.get('colori'), 'terminal')
  // A refused value is an error, as with Orca's storage: colors.js puts the template before back.
  await assert.rejects(s.orca.storage.set('colori', 'pink'), (e: any) => e.code === 'bad_request')
  // Nothing of them in this browser, and every one went to the worker.
  assert.deepEqual([...s.memoria.keys()], [])
  assert.ok(s.preso.every((p) => p.url.endsWith('/api/regia.preferenze')))
  // A change from the panel reaches the page as Orca's storage says it; another key or event does not.
  const sentiti: unknown[] = []
  s.orca.storage.onDidChange((c: unknown) => sentiti.push(c))
  s.fonti[0].manda('regia.preferenze', '{"chiave":"colori"}')
  s.fonti[0].manda('regia.preferenze', '{"chiave":"altro"}')
  s.fonti[0].manda('regia.cambiato', '{"quando":1}')
  assert.deepEqual(JSON.parse(JSON.stringify(sentiti)), [{ key: 'colori' }])
  // When the stream drops, an empty change: the page reads again.
  s.fonti[0].onerror()
  assert.deepEqual(JSON.parse(JSON.stringify(sentiti)), [{ key: 'colori' }, null])
  // The worker stopped: the page keeps what it last read or wrote, not the defaults.
  giu = true
  assert.equal(await s.orca.storage.get('colori'), 'terminal')
  assert.deepEqual(await s.orca.storage.get('modelli.preferenze'), { vedi: false, lunga: true })
  // A worker that does not answer: the panel's default, nothing thrown.
  const spenta = shim(async () => {
    throw new TypeError('Failed to fetch')
  })
  assert.equal(await spenta.orca.storage.get('colori'), undefined)
})

test('web.js: Orca\'s theme from the panel goes on <html> when the stream opens and when the panel saves it again; none saved, the system decides', async () => {
  let salvato: unknown = null
  let giu = false
  const s = shim(async (url, init) => {
    if (giu) throw new TypeError('Failed to fetch')
    const { input } = JSON.parse(init.body)
    const result = url.endsWith('/regia.preferenze') && input.chiave === 'colori.tema' ? { valore: salvato } : null
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) }
  })
  // At load: no request, the system's choice (dark here), no variables.
  assert.deepEqual(s.preso, [])
  assert.equal(s.classi.has('light'), false)
  assert.equal(s.stile.size, 0)
  const sentiti: unknown[] = []
  s.orca.storage.onDidChange((c: unknown) => sentiti.push(c))
  // The stream opens: the page asks, and puts what the panel saved on <html>, light included.
  const chiaro = { schema: 'light', token: { background: '#ffffff', 'font-mono': '"JetBrains Mono", monospace' } }
  salvato = chiaro
  s.fonti[0].onopen()
  await attendi(() => s.stile.size === 2)
  assert.equal(s.stile.get('--orca-background'), '#ffffff')
  assert.equal(s.stile.get('--orca-font-mono'), '"JetBrains Mono", monospace')
  assert.ok(s.classi.has('light'))
  assert.equal(s.classi.has('dark'), false)
  assert.deepEqual(JSON.parse(s.memoria.get('regia:colori.tema')!), chiaro)
  // The panel saves another theme: the page reads again; a variable no longer there is taken away. Another key does not
  // make it read, and the theme is no preference of [ prefs ] for regia.js.
  salvato = { schema: 'dark', token: { background: '#1e1e1e' } }
  const prese = s.preso.length
  s.fonti[0].manda('regia.preferenze', '{"chiave":"colori"}')
  assert.equal(s.preso.length, prese)
  s.fonti[0].manda('regia.preferenze', '{"chiave":"colori.tema"}')
  await attendi(() => !s.classi.has('light'))
  // `dark` too, as Orca puts it: High contrast is white on black with it.
  assert.ok(s.classi.has('dark'))
  assert.deepEqual([...s.stile], [['--orca-background', '#1e1e1e']])
  assert.deepEqual(JSON.parse(JSON.stringify(sentiti)), [{ key: 'colori' }])
  // A worker that does not answer leaves the theme as it is.
  giu = true
  s.fonti[0].manda('regia.preferenze', '{"chiave":"colori.tema"}')
  await attendi(() => s.banner.length === 1)
  assert.deepEqual([...s.stile], [['--orca-background', '#1e1e1e']])
  // None saved any more: the variables go, the system decides again, and this browser forgets it.
  giu = false
  salvato = null
  s.fonti[0].manda('regia.preferenze', '{"chiave":"colori.tema"}')
  await attendi(() => s.stile.size === 0)
  assert.equal(s.classi.has('light'), false)
  assert.equal(s.classi.has('dark'), false)
  assert.equal(s.memoria.has('regia:colori.tema'), false)
  // The next load starts with what this browser kept, before any request; odd names never become variables.
  const dopo = shim(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: null }) }), { 'regia:colori.tema': JSON.stringify({ schema: 'light', token: { background: '#fafafa', 'x;y': 'red' } }) })
  assert.ok(dopo.classi.has('light'))
  assert.deepEqual([...dopo.stile], [['--orca-background', '#fafafa']])
  assert.deepEqual(dopo.preso, [])
  // Something odd kept: the system's choice.
  const rotta = shim(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: null }) }), { 'regia:colori.tema': '{' })
  assert.equal(rotta.classi.has('light'), false)
  assert.equal(rotta.classi.has('dark'), false)
  assert.equal(rotta.stile.size, 0)
})

test('models.js: a choice made elsewhere (the phone page) reaches the panel\'s section, and its own save does not redraw', async () => {
  const { sezioneModelli, CHIAVE_MODELLI } = await import('../panel/models.js')
  let salvato: unknown = { vedi: true, lunga: false }
  const ascolti: ((c: unknown) => void)[] = []
  const storage = { get: async () => salvato, set: async (_k: string, v: unknown) => void (salvato = v), onDidChange: (fn: (c: unknown) => void) => void ascolti.push(fn) }
  const cambi: unknown[][] = []
  const m = await sezioneModelli({ storage, cambiate: (...a: unknown[]) => cambi.push(a) })
  assert.equal(ascolti.length, 1)
  // The panel's own change: saved, redrawn once; its echo from the storage changes nothing.
  m.sezione.cambia({ dataset: { pref: 'forma' }, value: 'lunga' })
  assert.deepEqual(cambi, [[{ vedi: true, lunga: true }]])
  ascolti[0]({ key: CHIAVE_MODELLI })
  await pausa(10)
  assert.equal(cambi.length, 1)
  // Another key: nothing. The page changed it: the new preferences, said as from outside.
  salvato = { vedi: false, lunga: true }
  ascolti[0]({ key: 'colori' })
  await pausa(10)
  assert.equal(cambi.length, 1)
  ascolti[0]({ key: CHIAVE_MODELLI })
  await pausa(10)
  assert.deepEqual(cambi.at(-1), [{ vedi: false, lunga: true }, true])
})

test('the phone page is a section of [ prefs ], marked beta, with «open here» next to its switch; the Overview no longer has it', async () => {
  const V = await import('../panel/viste.js')
  const { T } = await import('../panel/testi.js')
  // Off: three modes, off picked, no «open here», the beta note.
  const spenta = V.sezioneTelefono(undefined)
  assert.equal(spenta.match(/<input type="radio" name="pref-telefono"/g)?.length, 3)
  assert.equal(spenta.match(/ checked/g)?.length, 1, spenta)
  assert.ok(spenta.includes('value="" checked data-pref="telefono"'), spenta)
  assert.ok(!spenta.includes('data-telefono-apri'), spenta)
  assert.ok(spenta.includes(`<legend class="pref-t">${T.telefono.head}</legend>`), spenta)
  assert.match(T.telefono.head, /\(beta\)$/)
  assert.match(T.telefono.beta, /local connection only; not tested with Orca account sync/)
  assert.ok(spenta.includes(`<p class="pref-n">${V.e(T.telefono.beta)}</p>`), spenta)
  // On: «open here» right under the switch, before what the pick does and the note.
  for (const modo of ['lettura', 'tocchi']) {
    const accesa = V.sezioneTelefono({ modo, origine: 'http://127.0.0.1:4397' })
    assert.ok(accesa.includes(`value="${modo}" checked`), accesa)
    const apri = accesa.indexOf('data-telefono-apri')
    assert.ok(apri > accesa.indexOf('</div>') && apri < accesa.indexOf('<p class="muto">'), accesa)
    assert.ok(accesa.includes(V.e(modo === 'tocchi' ? T.telefono.taps : T.telefono.read)), accesa)
    assert.ok(accesa.includes(V.e(T.telefono.beta)), accesa)
  }
  // A port that cannot be served: the reason, escaped, and nothing to open.
  const rotta = V.sezioneTelefono({ modo: 'lettura', errore: 'Cannot listen on port 4397: <EADDRINUSE>' })
  assert.ok(!rotta.includes('data-telefono-apri') && rotta.includes('&lt;EADDRINUSE&gt;') && !rotta.includes('<EADDRINUSE>'), rotta)
  // The Overview draws no phone menu; regia.js mounts the section in [ prefs ] and listens to «open here» on the box.
  const viste = readFileSync(new URL('../panel/viste.js', import.meta.url), 'utf8')
  const regia = readFileSync(new URL('../panel/regia.js', import.meta.url), 'utf8')
  assert.ok(!/menuTelefono|<select data-telefono/.test(viste), 'viste.js still draws the phone menu in the Overview')
  assert.ok(/sezioni: \[sezModelli\.sezione, coloriPref, telefonoPref\]/.test(regia), 'the phone section is not in [ prefs ]')
  assert.ok(/\$\('pref-riquadro'\)\?\.addEventListener\('click'[^]*?data-telefono-apri/.test(regia), '«open here» is not heard on the box')
  assert.ok(!/HTMLSelectElement && 'telefono' in/.test(regia), 'regia.js still listens to the old menu')
  // In the page the section is not drawn: a new board must not redraw the open box at every round.
  assert.ok(/if \(!PAGINA && JSON\.stringify\(quadro\?\.telefono \?\? null\) !== telefonoVisto\)/.test(regia), 'the page would redraw [ prefs ] at every board')
})
