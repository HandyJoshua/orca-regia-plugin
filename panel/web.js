// The phone page only: the panel in a browser tab of Orca, served by the worker (src/web.ts) while the menu
// «Phone page» is on. In Orca's panel `globalThis.orca` comes from Orca and this file is never loaded; here it
// stands in for the small part of it that regia.js uses: plugin.request (a POST to the worker), plugin.on (an
// event stream) and storage (the panel's preferences through the worker, the rest in this browser's localStorage).
// It is a classic script loaded before regia.js, so
// `globalThis.orca` is there when regia.js starts. Every address is relative to the page, whose path carries the key.
;(() => {
  const base = new URL('./', location.href)
  const html = document.documentElement
  // The class that tells regia.js it runs in the page: touch styles (touch.css) and the tap that opens a tooltip.
  // On the phone the taps reach this tab as mouse clicks, so it applies always. No stylesheet may style this class:
  // on <html> a rule reaches the whole page, and SVG inherits fill and stroke (web.test.ts checks it).
  html.classList.add('pagina-telefono')
  // The colours of Orca's theme. In the panel, Orca's frame passes the `--orca-*` variables of the theme in use and
  // puts `light` or `dark` on <html>. Here there is no Orca around: the template Orca fell back to Orca's starting
  // colours, another grey than the panel's, and the phone chose light or dark. The panel saves them in the plugin's
  // storage (colors.js, condividiTema); the page reads them from the worker when its event stream opens and whenever
  // the panel saves them again, and puts them on <html>, light or dark included, for every template. Until they come
  // (or if the panel never saved them) the system's choice decides. This browser keeps the last ones, so the next
  // load starts with them.
  const TEMA = 'colori.tema'
  const TEMA_QUI = 'regia:' + TEMA
  const chiaro = matchMedia('(prefers-color-scheme: light)')
  let temaOrca = null
  let messe = new Set()
  // `dark` only from Orca's theme (High contrast turns white on black with it): without one, as before, never.
  const tema = () => {
    html.classList.toggle('light', temaOrca ? temaOrca.schema === 'light' : chiaro.matches)
    html.classList.toggle('dark', temaOrca ? temaOrca.schema === 'dark' : false)
  }
  /** Puts Orca's theme on <html>, or takes it away (null): the variables one by one, never CSS text. */
  function mettiTema(t) {
    const buono = t && typeof t === 'object' && (t.schema === 'light' || t.schema === 'dark') && t.token && typeof t.token === 'object'
    temaOrca = buono ? t : null
    const nuove = new Set()
    if (buono) {
      for (const [nome, valore] of Object.entries(t.token)) {
        if (!/^[a-z][a-z-]*$/.test(nome) || typeof valore !== 'string') continue
        html.style.setProperty('--orca-' + nome, valore)
        nuove.add(nome)
      }
    }
    for (const nome of messe) if (!nuove.has(nome)) html.style.removeProperty('--orca-' + nome)
    messe = nuove
    tema()
  }
  try {
    mettiTema(JSON.parse(localStorage.getItem(TEMA_QUI) ?? 'null'))
  } catch {
    tema()
  }
  chiaro.addEventListener?.('change', tema)

  /** A banner that stays: the phone page was turned off, or Regia started again with a new key. */
  let banner = null
  function ferma() {
    if (banner) return
    banner = document.createElement('div')
    banner.className = 'scaduta'
    banner.setAttribute('role', 'alert')
    banner.textContent = 'This page has stopped: the phone page was turned off, or Regia started again. On the computer, in Regia\'s [ prefs ], turn on "Phone page" and press "open here".'
    document.body.prepend(banner)
  }

  const errore = (code, message) => Object.assign(new Error(message || code), { code })

  // What the page may only do while «taps act too» is on. The worker refuses them too; here they do not even leave.
  const SCRITTURE = new Set(['regia.scelta', 'regia.apri'])
  // The menu «Phone page» as the last board from the worker said it: until one arrives, view only.
  let tocchi = false

  /** Like `orca.plugin.request`: the same handler of the worker, its answer or an error with a `code`. */
  async function request(nome, input, opzioni) {
    if (SCRITTURE.has(nome) && !tocchi) throw errore('read_only', 'view only: taps are off in Regia on the computer')
    const ms = Number(opzioni && opzioni.timeoutMs) > 0 ? Number(opzioni.timeoutMs) : 30_000
    const fermo = new AbortController()
    const tempo = setTimeout(() => fermo.abort(), ms)
    try {
      let r
      try {
        r = await fetch(new URL('api/' + nome, base), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: input === undefined ? null : input }),
          cache: 'no-store',
          credentials: 'omit',
          signal: fermo.signal
        })
      } catch {
        if (fermo.signal.aborted) throw errore('timeout', 'the worker did not answer in time')
        // Nothing answers on this port: the phone page was turned off, or Regia stopped.
        ferma()
        throw errore('unavailable', 'the phone page does not answer')
      }
      let corpo = null
      try {
        corpo = await r.json()
      } catch {
        // Not JSON: the key of an earlier start (403), or something in between.
      }
      if (r.ok && corpo && corpo.ok) {
        // The board says whether taps act: `regia.quadro` and `regia.aggiorna` answer with it.
        if (corpo.result && typeof corpo.result === 'object' && 'fonti' in corpo.result) tocchi = corpo.result.telefono?.modo === 'tocchi'
        return corpo.result
      }
      if (corpo && corpo.code === 'read_only') {
        tocchi = false
        throw errore('read_only', corpo.message)
      }
      if (r.status === 403) {
        ferma()
        throw errore('expired', 'this page is from an earlier start of Regia')
      }
      throw errore((corpo && corpo.code) || 'unavailable', (corpo && corpo.message) || 'HTTP ' + r.status)
    } catch (e) {
      if (fermo.signal.aborted && e && e.code !== 'timeout') throw errore('timeout', 'the worker did not answer in time')
      throw e
    } finally {
      clearTimeout(tempo)
    }
  }

  // Events: one stream for the page. When it drops, the listeners hear an empty event once, so the panel asks
  // again and shows the banner if nothing answers; when it comes back, once more, for what it missed.
  const ascolti = new Map()
  const tutti = () => {
    for (const fns of ascolti.values()) for (const fn of fns) fn(null)
  }
  let fonte = null
  let giu = false
  function collega() {
    if (fonte) return
    fonte = new EventSource(new URL('api/eventi', base))
    fonte.onopen = () => {
      void leggiTema()
      if (!giu) return
      giu = false
      tutti()
    }
    fonte.onerror = () => {
      if (giu) return
      giu = true
      tutti()
    }
    for (const nome of ascolti.keys()) aggancia(nome)
  }
  const agganciati = new Set()
  function aggancia(nome) {
    if (!fonte || agganciati.has(nome)) return
    agganciati.add(nome)
    fonte.addEventListener(nome, (evento) => {
      let dati = null
      try {
        dati = JSON.parse(evento.data)
      } catch {
        // An event without data is still an event.
      }
      for (const fn of ascolti.get(nome) ?? []) fn(dati)
    })
  }
  function on(nome, fn) {
    if (!ascolti.has(nome)) ascolti.set(nome, new Set())
    ascolti.get(nome).add(fn)
    collega()
    aggancia(nome)
    return { dispose: () => ascolti.get(nome)?.delete(fn) }
  }

  // Orca's theme, from the worker: when the stream opens (again) and when the panel saves it. Of reads that cross,
  // the last one started wins; a worker that does not answer leaves the theme as it is.
  let giroTema = 0
  async function leggiTema() {
    const mio = ++giroTema
    let t
    try {
      const r = await request('regia.preferenze', { chiave: TEMA })
      t = r && r.valore ? r.valore : null
    } catch {
      return
    }
    if (mio !== giroTema) return
    mettiTema(t)
    try {
      if (temaOrca) localStorage.setItem(TEMA_QUI, JSON.stringify(temaOrca))
      else localStorage.removeItem(TEMA_QUI)
    } catch {
      // No storage: the next load starts with the system's choice.
    }
  }
  on('regia.preferenze', (dati) => {
    if (dati && dati.chiave === TEMA) void leggiTema()
  })

  // Storage. The preferences of [ prefs ] (colour template; platform and model) are the plugin's, the same ones
  // Orca's panel reads, and go through the worker; so the page and the panel show the same. The rest (closed lanes)
  // is this browser's, under a prefix.
  const CONDIVISE = new Set(['colori', 'modelli.preferenze'])
  // The last value read or written of each: when the worker stops (the page drops its stream and reads again), the
  // page keeps showing what it showed, under the banner, instead of going back to the defaults.
  const ultime = new Map()
  const PREFISSO = 'regia:'
  const storage = {
    async get(chiave) {
      if (CONDIVISE.has(chiave)) {
        try {
          const r = await request('regia.preferenze', { chiave })
          const v = r && r.valore !== null && r.valore !== undefined ? r.valore : undefined
          ultime.set(chiave, v)
          return v
        } catch {
          // The worker does not answer: the last value known, or the panel's default if none was read yet.
          return ultime.get(chiave)
        }
      }
      try {
        const v = localStorage.getItem(PREFISSO + chiave)
        return v === null ? undefined : JSON.parse(v)
      } catch {
        return undefined
      }
    },
    async set(chiave, valore) {
      // A refused value, or a worker that does not answer, is an error, as with Orca's storage: colors.js puts the
      // template before back.
      if (CONDIVISE.has(chiave)) {
        await request('regia.preferenze', { chiave, valore })
        ultime.set(chiave, valore)
        return
      }
      try {
        localStorage.setItem(PREFISSO + chiave, JSON.stringify(valore))
      } catch {
        // No storage: it lasts until the page closes.
      }
    },
    /** A preference changed in the panel, as Orca's storage says it: from the worker's event. When the stream drops
     *  or comes back, an empty change, so the page reads again what it may have missed. */
    onDidChange(fn) {
      return on('regia.preferenze', (dati) => {
        if (dati && !CONDIVISE.has(dati.chiave)) return
        fn(dati ? { key: dati.chiave } : null)
      })
    }
  }

  globalThis.orca = { plugin: { request, on }, storage }
})()
