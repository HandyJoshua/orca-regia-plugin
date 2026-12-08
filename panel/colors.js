// I template di colore del pannello: Classic (quello di sempre, in regia.css), Orca, Terminal e High contrast
// (in colors.css). Il template scelto sta su <html> come `data-colori`; il CSS fa il resto, quindi il cambio si
// vede subito, senza ricaricare.
//
// Dove si salva la scelta:
//   - nell'impostazione `colors` del plugin, se il manifest la dichiara (così si sceglie anche da Settings →
//     Plugins di Orca);
//   - se no, nello storage del plugin, chiave `colori`, come le corsie chiuse della coda: niente di nuovo nel
//     manifest, quindi nessuna nuova approvazione per chi aggiorna.
// In tutti e due i casi la sezione «colors» del riquadro «[ prefs ]» la cambia (regia.js la monta con prefs.js), e una
// scelta fatta altrove (Settings, un'altra finestra del pannello) arriva qui da sola.
//
// Pura all'import, come viste.js: niente DOM e niente `orca` finché non si chiama `avviaColori`.

/** I template, nell'ordine del menu. */
export const COLORI = ['classic', 'orca', 'terminal', 'contrast']
/** Il template di chi non ne ha scelto uno: quello di sempre, così chi aggiorna non vede cambiare niente. */
export const COLORI_PREDEFINITI = 'classic'
/** La chiave nello storage del plugin. */
export const CHIAVE_COLORI = 'colori'
/** La chiave dell'impostazione, se il manifest la dichiara. */
export const IMPOSTAZIONE_COLORI = 'colors'

export const coloreValido = (v) => typeof v === 'string' && COLORI.includes(v)

// Il tema di Orca per la pagina per il telefono. Nel pannello la cornice di Orca passa le variabili `--orca-*` del tema
// in uso e mette `light` o `dark` su <html>. La pagina, aperta in un browser senza Orca intorno, non le ha: il template
// Orca ripiegava sui valori di partenza di Orca, un grigio diverso da quello del pannello, e il chiaro o scuro lo
// decideva il telefono. Allora il pannello salva nello storage del plugin le variabili che colors.css usa, con chiaro o
// scuro; la pagina le legge dal worker (web.js) e le mette su <html>.

/** Le variabili `--orca-<nome>` che colors.css usa: le sole che il pannello salva e la pagina mette. */
export const TOKEN_TEMA = ['background', 'foreground', 'card', 'popover', 'primary', 'secondary', 'muted', 'muted-foreground', 'font-mono']
/** La chiave nello storage del plugin. Solo il pannello la scrive; la pagina la legge e basta. */
export const CHIAVE_TEMA = 'colori.tema'

/**
 * Il tema di Orca come lo vede il pannello: `{ schema: 'light' | 'dark', token: { <nome>: <valore> } }`, con le sole
 * variabili che Orca passa. null fuori dalla cornice di Orca (niente `#orca-design-tokens`) o senza chiaro né scuro.
 */
export function temaDelPannello(doc = globalThis.document) {
  const html = doc?.documentElement
  if (!html || !doc.getElementById?.('orca-design-tokens')) return null
  const schema = html.classList.contains('light') ? 'light' : html.classList.contains('dark') ? 'dark' : null
  if (!schema) return null
  const stile = (doc.defaultView ?? globalThis).getComputedStyle(html)
  const token = {}
  for (const nome of TOKEN_TEMA) {
    const v = stile.getPropertyValue('--orca-' + nome).trim()
    if (v) token[nome] = v
  }
  return { schema, token }
}

/**
 * Solo nel pannello di Orca: salva il tema all'avvio e a ogni cambio (l'evento `theme` della cornice arriva dopo che ha
 * riscritto le variabili). Scrive solo quando è diverso da quello salvato, una scrittura alla volta. Senza `orca.on`
 * (la pagina per il telefono, dove web.js fa le veci di Orca) non fa niente. Restituisce la prima scrittura.
 */
export function condividiTema(api, { doc = globalThis.document } = {}) {
  if (typeof api?.on !== 'function' || typeof api?.storage?.set !== 'function') return Promise.resolve()
  let salvato
  let fila = Promise.resolve()
  const salva = () => {
    fila = fila
      .then(async () => {
        const tema = temaDelPannello(doc)
        if (!tema) return
        if (salvato === undefined) {
          try {
            salvato = JSON.stringify((await api.storage.get(CHIAVE_TEMA)) ?? null)
          } catch {
            salvato = null
          }
        }
        const testo = JSON.stringify(tema)
        if (testo === salvato) return
        await api.storage.set(CHIAVE_TEMA, tema)
        salvato = testo
      })
      .catch(() => {
        // Lo storage non risponde: la pagina tiene il tema di prima, o i ripieghi, fino al prossimo cambio.
      })
    return fila
  }
  const prima = salva()
  try {
    api.on('theme', () => void salva())
  } catch {
    // Un Orca senza l'evento: il tema si salva alla prossima apertura del pannello.
  }
  return prima
}

const e = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * La sezione «colors» del riquadro «[ prefs ]»: un radio per template, come la sezione «platform and model» accanto.
 * `t` è il blocco `colori` di testi.js. Ogni radio ha `data-pref="colori"`, così dopo un ridisegno il focus torna su
 * quello scelto (prefs.js).
 */
export function sezioneColori(attuale, t) {
  const scelto = coloreValido(attuale) ? attuale : COLORI_PREDEFINITI
  const voce = (v) =>
    `<label class="pref-r"><input type="radio" name="pref-colori" value="${v}"${v === scelto ? ' checked' : ''} data-pref="colori"><span>${e(t.nomi[v])} <span class="muto">${e(t.brevi[v])}</span></span></label>`
  return `<fieldset class="pref" title="${e(t.hint)}"><legend class="pref-t">${e(t.head)}</legend><div class="pref-colori" role="radiogroup" aria-label="${e(t.label)}">${COLORI.map(voce).join('')}</div></fieldset>`
}

/**
 * Legge la scelta, la mette su <html>, segue i cambi fatti altrove e dà `scegli`, che il menu chiama.
 * `cambiato(v)` si chiama quando il template cambia senza `scegli`: da fuori, o alla prima lettura (anche se arriva
 * tardi, dopo il primo disegno).
 * Restituisce `{ pronto, attuale, scegli }`: `pronto` si risolve quando la prima lettura è finita.
 */
export function avviaColori(api, { radice = globalThis.document?.documentElement, cambiato = () => {} } = {}) {
  let attuale = COLORI_PREDEFINITI
  // 'impostazione' se il manifest dichiara `colors` (get ne dà il valore), 'storage' se no.
  let fonte = 'storage'
  const metti = (v) => {
    attuale = coloreValido(v) ? v : COLORI_PREDEFINITI
    if (radice) radice.dataset.colori = attuale
  }
  const leggi = async () => {
    try {
      const v = await api?.settings?.get?.(IMPOSTAZIONE_COLORI)
      if (coloreValido(v)) {
        fonte = 'impostazione'
        return v
      }
    } catch {
      // Nessuna impostazione da leggere: si guarda lo storage.
    }
    fonte = 'storage'
    try {
      const v = await api?.storage?.get?.(CHIAVE_COLORI)
      if (coloreValido(v)) return v
    } catch {
      // Lo storage non risponde: il template di sempre.
    }
    return COLORI_PREDEFINITI
  }
  // Più letture possono incrociarsi (un cambio da Settings mentre si sceglie dal menu): vale l'ultima partita.
  let giro = 0
  const rileggi = async () => {
    const mio = ++giro
    const v = await leggi()
    if (mio !== giro) return
    const prima = attuale
    metti(v)
    if (attuale !== prima) cambiato(attuale)
  }
  const pronto = rileggi()
  const segui = (chiave) => (cambio) => {
    if (cambio && typeof cambio.key === 'string' && cambio.key !== chiave) return
    void rileggi()
  }
  try {
    api?.settings?.onDidChange?.(segui(IMPOSTAZIONE_COLORI))
    api?.storage?.onDidChange?.(segui(CHIAVE_COLORI))
  } catch {
    // Un Orca senza questi eventi: la scelta fatta altrove arriva alla prossima apertura del pannello.
  }

  /** Mette subito il template scelto e lo salva; se il salvataggio non riesce torna quello di prima. */
  async function scegli(v) {
    if (!coloreValido(v)) return { ok: false, errore: String(v) }
    const prima = attuale
    ++giro
    metti(v)
    try {
      if (fonte === 'impostazione') await api.settings.set(IMPOSTAZIONE_COLORI, v)
      else await api.storage.set(CHIAVE_COLORI, v)
      return { ok: true }
    } catch (errore) {
      metti(prima)
      return { ok: false, errore: errore?.code || errore?.message || String(errore) }
    }
  }
  return { pronto, attuale: () => attuale, scegli }
}
