// The phone page: Regia in a browser tab of Orca.
//
// Orca's phone app shows the browser tabs of a workspace, not the panels of plugins. So, when the switch «Phone page»
// in the «[ prefs ]» box is on (it starts off), the worker serves the same panel (the files of `panel/`) on
// 127.0.0.1, and a button next to that switch opens the page in a browser tab of the workspace in front. The page talks to
// the worker over HTTP instead of `plugin.request`: `panel/web.js` stands in for the small part of
// `globalThis.orca` the panel uses.
//
// Who can reach it: only this computer (127.0.0.1), only with the Host this server expects (no DNS rebinding),
// and only with the token in the path, a new one at every start of the server. No cookie (cookies on 127.0.0.1
// are shared by every port), no CORS header, and a page that loads nothing from elsewhere.
// What the page can do: read, always; answer a question and open a chat (`regia.scelta`, `regia.apri`) only
// while the menu says «taps act too», checked at every request.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HOST = '127.0.0.1'
/** The port of the phone page. Fixed, so a tab opened before can be found again and pointed at the new key. */
export const PORTA_TELEFONO = 4397
/** What the page may only do while «taps act too» is on: the rest only reads. */
export const SCRITTURE: ReadonlySet<string> = new Set(['regia.scelta', 'regia.apri'])

/** Live pages (event streams) at once: a phone and a tablet, with room to spare. */
const MASSIMO_ASCOLTI = 8
/** The largest request body: a request carries a few ids and numbers. */
const MASSIMO_CORPO = 64 * 1024
/** A comment on every event stream, so nothing in between thinks it is dead. */
const BATTITO_MS = 25_000

const TIPI: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp'
}
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const SEMPRE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin' }
const SCADUTA = 'This page is from an earlier start of Regia, or the phone page is off. On the computer, in Regia\'s [ prefs ], turn on "Phone page" and press "open here".'

export type Gestore = (input: any) => unknown
export type Web = {
  readonly porta: number
  /** The page, token included. Never logged and never shown: whoever has it can use the page. */
  readonly indirizzo: string
  /** `http://127.0.0.1:<port>`, without the token: for logs, and to recognise the tab. */
  readonly origine: string
  /** Sends an event to every open page, like `orca.panels.post`. */
  avvisa(evento: string, dati?: unknown): void
  /** Open pages right now. */
  ascolti(): number
  /** The text without the token: for a log line or a message that might repeat the address. */
  nascondi(testo: string): string
  chiudi(): Promise<void>
}
export type OpzioniWeb = {
  porta: number
  /** The handlers a page may call, by name: the panel's own, minus those that change Regia's menus. */
  gestori: ReadonlyMap<string, Gestore>
  /** Whether the page may call the handlers in SCRITTURE right now («taps act too»). */
  scrive: () => boolean
  log?: (riga: string) => void
  /** The folder with the panel's files. Default: `panel/` next to `src/`. */
  cartella?: string
}

const cartellaPannello = (): string => fileURLToPath(new URL('../panel/', import.meta.url))

/** The files a page may load, by their path under the panel folder: what is there when the server starts, one level of folders down. */
async function elencoFile(cartella: string): Promise<Map<string, string>> {
  const file = new Map<string, string>()
  const giu = async (dentro: string, prefisso: string, livello: number) => {
    for (const voce of await readdir(dentro, { withFileTypes: true })) {
      if (voce.name.startsWith('.')) continue
      if (voce.isDirectory()) {
        if (livello < 1) await giu(join(dentro, voce.name), prefisso + voce.name + '/', livello + 1)
      } else if (voce.isFile() && /^[A-Za-z0-9._-]+$/.test(voce.name) && estensione(voce.name) in TIPI) {
        file.set(prefisso + voce.name, join(dentro, voce.name))
      }
    }
  }
  await giu(cartella, '', 0)
  return file
}
const estensione = (nome: string): string => (/\.[a-z0-9]+$/i.exec(nome)?.[0] ?? '').toLowerCase()

/**
 * The panel's page, for a browser tab: the touch styles and the stand-in for `globalThis.orca` go in here, and
 * only here. `panel/index.html` stays as Orca's panel loads it.
 */
export function paginaWeb(html: string): string {
  return html.replace('</head>', '    <link rel="stylesheet" href="./touch.css" />\n    <script src="./web.js"></script>\n  </head>')
}

const uguali = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function testo(res: ServerResponse, stato: number, corpo: string): void {
  res.writeHead(stato, { ...SEMPRE, 'content-type': 'text/plain; charset=utf-8' })
  res.end(corpo)
}
function json(res: ServerResponse, stato: number, corpo: unknown): void {
  res.writeHead(stato, { ...SEMPRE, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(corpo))
}

function leggiCorpo(req: IncomingMessage): Promise<string> {
  return new Promise((ok, no) => {
    // Past the limit the rest is read and dropped, so the answer (413) still arrives; far past it, the connection goes.
    const pezzi: Buffer[] = []
    let byte = 0
    req.on('data', (pezzo: Buffer) => {
      byte += pezzo.length
      if (byte > 64 * MASSIMO_CORPO) req.destroy()
      else if (byte <= MASSIMO_CORPO) pezzi.push(pezzo)
    })
    req.on('end', () => (byte > MASSIMO_CORPO ? no(Object.assign(new Error('request too large'), { stato: 413 })) : ok(Buffer.concat(pezzi).toString('utf8'))))
    req.on('error', no)
  })
}

/** Starts the server; resolves once it listens, rejects if it cannot (a port already taken, say). */
export async function creaWeb(o: OpzioniWeb): Promise<Web> {
  const log = o.log ?? (() => {})
  const file = await elencoFile(o.cartella ?? cartellaPannello())
  const token = randomBytes(24).toString('base64url')
  const flussi = new Set<ServerResponse>()
  let porta = o.porta

  const server: Server = createServer((req, res) => {
    void rispondi(req, res).catch((e) => {
      log('phone page: ' + String((e as Error)?.message ?? e).slice(0, 160))
      if (!res.headersSent) json(res, 500, { ok: false, code: 'error', message: 'internal error' })
      else res.destroy()
    })
  })

  async function rispondi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origine = `http://${HOST}:${porta}`
    // 1. Only the Host this server listens on: a page of another site that points a name of its own at
    //    127.0.0.1 (DNS rebinding) sends its own name here, and gets nothing.
    if (req.headers.host !== `${HOST}:${porta}`) return testo(res, 421, 'Wrong host.')
    // 2. The token, first part of the path. Without it (or with the one of an earlier start) nothing is served.
    const url = new URL(req.url ?? '/', origine)
    const [, primo = '', ...resto] = url.pathname.split('/')
    if (!uguali(primo, token)) return testo(res, 403, SCADUTA)
    // 3. Then the route.
    const percorso = resto.join('/')
    if (percorso === 'api/eventi') {
      if (req.method !== 'GET') return testo(res, 405, 'Method not allowed.')
      return ascolta(req, res)
    }
    if (percorso.startsWith('api/')) {
      if (req.method !== 'POST') return testo(res, 405, 'Method not allowed.')
      return chiama(percorso.slice(4), req, res, origine)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return testo(res, 405, 'Method not allowed.')
    const nome = percorso === '' ? 'index.html' : percorso
    const vero = file.get(nome)
    if (!vero) return testo(res, 404, 'Not found.')
    let corpo: Buffer | string = await readFile(vero)
    if (nome === 'index.html') corpo = paginaWeb(corpo.toString('utf8'))
    res.writeHead(200, { ...SEMPRE, 'content-type': TIPI[estensione(nome)], ...(nome.endsWith('.html') ? { 'content-security-policy': CSP } : {}) })
    res.end(req.method === 'HEAD' ? undefined : corpo)
  }

  async function chiama(nome: string, req: IncomingMessage, res: ServerResponse, origine: string): Promise<void> {
    // A request from a page of another origin is refused even with the token; and only JSON is read, so
    // a plain form of another site cannot even reach a handler.
    const da = req.headers.origin
    if (da !== undefined && da !== origine) return json(res, 403, { ok: false, code: 'forbidden', message: 'wrong origin' })
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return json(res, 415, { ok: false, code: 'bad_request', message: 'JSON only' })
    const gestore = o.gestori.get(nome)
    if (!gestore) return json(res, 404, { ok: false, code: 'unknown_method', message: 'unknown method' })
    // View only: answering a question or opening a chat is refused here too, not only hidden in the page.
    if (SCRITTURE.has(nome) && !o.scrive()) return json(res, 403, { ok: false, code: 'read_only', message: 'view only: taps are off in Regia on the computer' })
    let input: unknown
    try {
      const corpo = await leggiCorpo(req)
      input = corpo.trim() ? (JSON.parse(corpo) as { input?: unknown })?.input ?? null : null
    } catch (e) {
      return json(res, (e as { stato?: number })?.stato ?? 400, { ok: false, code: 'bad_request', message: 'unreadable request' })
    }
    try {
      json(res, 200, { ok: true, result: (await gestore(input)) ?? null })
    } catch (e) {
      const errore = e as { code?: unknown; message?: unknown }
      json(res, 500, { ok: false, code: typeof errore?.code === 'string' ? errore.code : 'error', message: String(errore?.message ?? e).slice(0, 300) })
    }
  }

  function ascolta(req: IncomingMessage, res: ServerResponse): void {
    if (flussi.size >= MASSIMO_ASCOLTI) return testo(res, 503, 'Too many open pages.')
    res.writeHead(200, { ...SEMPRE, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' })
    res.write('retry: 3000\n\n')
    flussi.add(res)
    const battito = setInterval(() => res.write(': \n\n'), BATTITO_MS)
    battito.unref?.()
    const via = () => {
      clearInterval(battito)
      flussi.delete(res)
    }
    req.on('close', via)
    res.on('error', via)
  }

  await new Promise<void>((ok, no) => {
    const errore = (e: Error) => no(e)
    server.once('error', errore)
    server.listen(o.porta, HOST, () => {
      server.off('error', errore)
      ok()
    })
  })
  porta = (server.address() as { port: number }).port
  server.on('error', (e) => log('phone page: ' + String(e?.message ?? e).slice(0, 160)))
  const origine = `http://${HOST}:${porta}`

  return {
    porta,
    indirizzo: `${origine}/${token}/`,
    origine,
    avvisa(evento, dati) {
      const riga = `event: ${evento.replace(/[\r\n]/g, '')}\ndata: ${JSON.stringify(dati ?? null)}\n\n`
      for (const f of flussi) f.write(riga)
    },
    ascolti: () => flussi.size,
    nascondi: (t) => String(t).split(token).join('…'),
    chiudi: () =>
      new Promise<void>((ok) => {
        for (const f of flussi) f.end()
        flussi.clear()
        server.close(() => ok())
        server.closeAllConnections?.()
      })
  }
}

/** A workspace selector for the CLI from a workspace id of Orca, or null: never something the CLI would read as an option. */
export function selettoreDa(valore: unknown): string | null {
  const s = typeof valore === 'string' ? valore.trim() : ''
  if (!s || s.length > 400 || s.startsWith('-') || /[\r\n\0]/.test(s)) return null
  return s
}

/**
 * The CLI selector (`--worktree`) for the id that `workspace.readContext` and `workspace.list` give a workspace.
 * A workspace with an identity comes as `identity:<key>` and a folder workspace as `folder:<id>`: both are selectors
 * of the CLI already. Only a raw id (`<repo-id>::<path>`, for a workspace with no identity) takes `id:`. With `id:` in
 * front of an identity the CLI answers `selector_not_found`, so «open here» opened nothing for a local workspace.
 */
export function selettoreDelWorkspace(id: unknown): string | null {
  const s = selettoreDa(id)
  if (!s) return null
  return /^(identity|folder):/.test(s) ? s : `id:${s}`
}

/** What the CLI answers, or an error with its reason and its `code`. */
function risposta(testo: string): any {
  let dati: any
  try {
    dati = JSON.parse(testo)
  } catch {
    throw new Error('the Orca CLI answered something that is not JSON')
  }
  if (!dati?.ok) throw Object.assign(new Error(String(dati?.error?.message ?? dati?.error?.code ?? 'the Orca CLI refused')), { code: dati?.error?.code })
  return dati.result
}

export type Lancia = (eseguibile: string, argomenti: string[], scadenzaMs?: number) => Promise<string>

/**
 * Opens the page in a browser tab of the workspace: the tab Regia already has there (one at the same address
 * without the token) is pointed at the new address, so the phone stays on it; any other copy is closed.
 * Without one, a new tab. Through Orca's CLI, like everything else Regia does.
 */
export async function apriScheda(lancia: Lancia, eseguibile: string, workspace: string, web: Pick<Web, 'indirizzo' | 'origine'>): Promise<{ come: 'riusata' | 'nuova'; pagina: string }> {
  const elenco = risposta(await lancia(eseguibile, ['tab', 'list', '--worktree', workspace, '--json'], 20_000))
  const nostre = ((elenco?.tabs ?? []) as any[]).filter((t) => typeof t?.url === 'string' && typeof t?.browserPageId === 'string' && t.url.startsWith(web.origine + '/'))
  const [prima, ...altre] = nostre
  for (const t of altre) await lancia(eseguibile, ['tab', 'close', '--page', t.browserPageId, '--worktree', workspace, '--json'], 20_000).catch(() => '')
  if (prima) {
    risposta(await lancia(eseguibile, ['goto', '--page', prima.browserPageId, '--worktree', workspace, '--url', web.indirizzo, '--json'], 30_000))
    await lancia(eseguibile, ['tab', 'switch', '--page', prima.browserPageId, '--worktree', workspace, '--json'], 20_000).catch(() => '')
    return { come: 'riusata', pagina: prima.browserPageId }
  }
  const nuova = risposta(await lancia(eseguibile, ['tab', 'create', '--worktree', workspace, '--url', web.indirizzo, '--json'], 30_000))
  return { come: 'nuova', pagina: String(nuova?.browserPageId ?? '') }
}
