// Il deposito in cui l'app di Orca tiene il suo `localStorage` (LevelDB, come lo scrive Chromium), letto
// dai byte dei suoi file: il registro delle scritture (`NNNNNN.log`) e le tabelle (`NNNNNN.ldb`).
// Serve a una cosa sola: l'elenco dei bot di un server abbinato che Orca si tiene da parte per la barra
// laterale, perché la foto profilo di quei bot la CLI non la dà. Puro: né Node né Orca, solo byte.
// Di tutto quello che c'è nel deposito escono solo le voci con la chiave chiesta; il resto non si decodifica.

/** Una voce del deposito: la chiave, il valore (null: cancellata) e il numero d'ordine della scrittura. */
export type Voce = { chiave: Uint8Array; valore: Uint8Array | null; ordine: number }

/** Oltre questa misura un blocco decompresso non è di un `localStorage`: non si espande. */
const MASSIMO_BLOCCO = 8 * 1024 * 1024
const BLOCCO_LOG = 32768

/** Un intero a lunghezza variabile (7 bit per byte). Null: finisce fuori dai byte, o è troppo lungo. */
function varint(b: Uint8Array, da: number): { n: number; poi: number } | null {
  let n = 0
  for (let i = 0, peso = 1; i < 8; i++, peso *= 128) {
    if (da + i >= b.length) return null
    const x = b[da + i]
    n += (x & 0x7f) * peso
    if (x < 0x80) return { n, poi: da + i + 1 }
  }
  return null
}

/** 64 bit senza segno, little endian, come numero: i numeri d'ordine restano ben sotto 2^53. */
const u64 = (b: Uint8Array, da: number): number => {
  let n = 0
  for (let i = 7; i >= 0; i--) n = n * 256 + b[da + i]
  return n
}
const u32 = (b: Uint8Array, da: number): number => (b[da] | (b[da + 1] << 8) | (b[da + 2] << 16) | (b[da + 3] << 24)) >>> 0

function comincia(b: Uint8Array, inizio: Uint8Array | undefined): boolean {
  if (!inizio) return true
  if (b.length < inizio.length) return false
  for (let i = 0; i < inizio.length; i++) if (b[i] !== inizio[i]) return false
  return true
}

/**
 * Le scritture di un registro (`.log`), nell'ordine in cui sono state fatte. Il file è a blocchi di 32 kB;
 * ogni pezzo ha 7 byte davanti (controllo, lunghezza, tipo: intero, primo, in mezzo, ultimo) e una scrittura
 * lunga è spezzata su più blocchi. Un pezzo rotto o tagliato (Orca sta scrivendo) chiude la lettura lì:
 * quello che c'era prima resta buono. `inizio`: solo le chiavi che cominciano così.
 */
export function vociDelRegistro(b: Uint8Array, inizio?: Uint8Array): Voce[] {
  const voci: Voce[] = []
  let pezzi: Uint8Array[] | null = null
  for (let p = 0; p + 7 <= b.length; ) {
    const resto = BLOCCO_LOG - (p % BLOCCO_LOG)
    if (resto < 7) {
      p += resto
      continue
    }
    const lungo = b[p + 4] | (b[p + 5] << 8), tipo = b[p + 6]
    // Zeri: spazio riservato e non ancora scritto. Si passa al blocco dopo.
    if (tipo === 0 && lungo === 0) {
      p += resto
      continue
    }
    if (tipo < 1 || tipo > 4 || lungo > resto - 7 || p + 7 + lungo > b.length) break
    const dati = b.subarray(p + 7, p + 7 + lungo)
    p += 7 + lungo
    if (tipo === 1) pezzi = [dati]
    else if (tipo === 2) {
      pezzi = [dati]
      continue
    } else if (!pezzi) continue // Un pezzo senza il suo inizio: si aspetta la scrittura dopo.
    else pezzi.push(dati)
    if (tipo === 3) continue
    const lotto = pezzi.length === 1 ? pezzi[0] : unisci(pezzi)
    pezzi = null
    delLotto(lotto, inizio, voci)
  }
  return voci
}

function unisci(pezzi: Uint8Array[]): Uint8Array {
  const tutto = new Uint8Array(pezzi.reduce((n, x) => n + x.length, 0))
  let da = 0
  for (const x of pezzi) {
    tutto.set(x, da)
    da += x.length
  }
  return tutto
}

/** Un lotto di scritture: numero d'ordine (8 byte), quante (4), poi ognuna: 1 = messa, 0 = cancellata. */
function delLotto(lotto: Uint8Array, inizio: Uint8Array | undefined, voci: Voce[]): void {
  if (lotto.length < 12) return
  const primo = u64(lotto, 0), quante = u32(lotto, 8)
  let p = 12
  for (let i = 0; i < quante && p < lotto.length; i++) {
    const messa = lotto[p++]
    if (messa > 1) return
    const k = varint(lotto, p)
    if (!k || k.poi + k.n > lotto.length) return
    const chiave = lotto.subarray(k.poi, k.poi + k.n)
    p = k.poi + k.n
    let valore: Uint8Array | null = null
    if (messa === 1) {
      const v = varint(lotto, p)
      if (!v || v.poi + v.n > lotto.length) return
      valore = lotto.subarray(v.poi, v.poi + v.n)
      p = v.poi + v.n
    }
    if (comincia(chiave, inizio)) voci.push({ chiave, valore, ordine: primo + i })
  }
}

/**
 * Snappy, il modo in cui LevelDB comprime i blocchi di una tabella: la lunghezza, poi pezzi copiati così
 * come sono o ripresi da più indietro. Null: i byte non sono Snappy, o il risultato passerebbe la misura.
 */
export function snappy(b: Uint8Array, massimo = MASSIMO_BLOCCO): Uint8Array | null {
  const testa = varint(b, 0)
  if (!testa || testa.n > massimo) return null
  const fuori = new Uint8Array(testa.n)
  let p = testa.poi, o = 0
  while (p < b.length) {
    const t = b[p++]
    let lungo: number, indietro = 0
    if ((t & 3) === 0) {
      lungo = t >> 2
      if (lungo >= 60) {
        const quanti = lungo - 59
        if (p + quanti > b.length) return null
        lungo = 0
        for (let i = quanti - 1; i >= 0; i--) lungo = lungo * 256 + b[p + i]
        p += quanti
      }
      lungo += 1
      if (p + lungo > b.length || o + lungo > fuori.length) return null
      fuori.set(b.subarray(p, p + lungo), o)
      p += lungo
      o += lungo
      continue
    }
    if ((t & 3) === 1) {
      if (p >= b.length) return null
      lungo = ((t >> 2) & 7) + 4
      indietro = ((t >> 5) << 8) | b[p++]
    } else if ((t & 3) === 2) {
      if (p + 2 > b.length) return null
      lungo = (t >> 2) + 1
      indietro = b[p] | (b[p + 1] << 8)
      p += 2
    } else {
      if (p + 4 > b.length) return null
      lungo = (t >> 2) + 1
      indietro = u32(b, p)
      p += 4
    }
    if (indietro < 1 || indietro > o || o + lungo > fuori.length) return null
    // Un byte per volta: la copia può sovrapporsi a quello che sta scrivendo.
    for (let i = 0; i < lungo; i++, o++) fuori[o] = fuori[o - indietro]
  }
  return o === fuori.length ? fuori : null
}

/** Un blocco di una tabella, dov'è e quanto è lungo; dopo di lui un byte dice se è compresso (1: Snappy). */
function blocco(b: Uint8Array, da: number, lungo: number): Uint8Array | null {
  if (da < 0 || lungo < 0 || da + lungo + 1 > b.length) return null
  const dati = b.subarray(da, da + lungo)
  return b[da + lungo] === 0 ? dati : b[da + lungo] === 1 ? snappy(dati) : null
}

/** Le voci di un blocco: ogni chiave riprende l'inizio di quella prima (`comune`) e ne scrive solo il resto. */
function delBlocco(b: Uint8Array, ognuna: (chiave: Uint8Array, valore: Uint8Array) => void): void {
  if (b.length < 4) return
  const ripartenze = u32(b, b.length - 4)
  const fine = b.length - 4 - ripartenze * 4
  if (fine < 0) return
  let prima: Uint8Array = new Uint8Array(0)
  for (let p = 0; p < fine; ) {
    const comune = varint(b, p)
    const suo = comune && varint(b, comune.poi)
    const val = suo && varint(b, suo.poi)
    if (!comune || !suo || !val || comune.n > prima.length || val.poi + suo.n + val.n > fine) return
    const chiave = new Uint8Array(comune.n + suo.n)
    chiave.set(prima.subarray(0, comune.n))
    chiave.set(b.subarray(val.poi, val.poi + suo.n), comune.n)
    p = val.poi + suo.n + val.n
    ognuna(chiave, b.subarray(val.poi + suo.n, p))
    prima = chiave
  }
}

/** Gli ultimi 8 byte di una tabella di LevelDB. */
const FIRMA_TABELLA = [0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]

/**
 * Le voci di una tabella (`.ldb`): in fondo c'è dove sta l'indice, l'indice dice dove sta ogni blocco di
 * dati, e ogni chiave porta in coda 8 byte (numero d'ordine e tipo: 1 messa, 0 cancellata). Un file che
 * non è una tabella, o un blocco che non si legge, dà quello che si è letto fin lì.
 */
export function vociDellaTabella(b: Uint8Array, inizio?: Uint8Array): Voce[] {
  const voci: Voce[] = []
  if (b.length < 48 || !FIRMA_TABELLA.every((x, i) => b[b.length - 8 + i] === x)) return voci
  const piede = b.length - 48
  const m1 = varint(b, piede), m2 = m1 && varint(b, m1.poi)
  const i1 = m2 && varint(b, m2.poi), i2 = i1 && varint(b, i1.poi)
  const indice = i1 && i2 ? blocco(b, i1.n, i2.n) : null
  if (!indice) return voci
  delBlocco(indice, (_, dove) => {
    const da = varint(dove, 0), lungo = da && varint(dove, da.poi)
    const dati = da && lungo ? blocco(b, da.n, lungo.n) : null
    if (!dati) return
    delBlocco(dati, (interna, valore) => {
      if (interna.length < 8) return
      const chiave = interna.subarray(0, interna.length - 8)
      if (!comincia(chiave, inizio)) return
      const coda = u64(interna, interna.length - 8)
      const tipo = coda % 256
      voci.push({ chiave, valore: tipo === 1 ? valore : null, ordine: Math.floor(coda / 256) })
    })
  })
  return voci
}

/**
 * Un testo del `localStorage` com'è nel deposito: il primo byte dice come è scritto (1: un byte per
 * carattere, Latin-1; 0: due byte, UTF-16). Null: non è scritto in nessuno dei due modi.
 */
export function testoDelDeposito(b: Uint8Array): string | null {
  if (b.length < 1) return null
  const corpo = b.subarray(1)
  if (b[0] === 1) return new TextDecoder('latin1').decode(corpo)
  if (b[0] === 0 && corpo.length % 2 === 0) return new TextDecoder('utf-16le').decode(corpo)
  return null
}

/** La chiave con cui Orca tiene da parte i bot di un server abbinato; dopo viene la versione e quale server. */
export const CHIAVE_BOT_DEI_SERVER = 'orca.bots.pairedHostList.'
/** Di quanti server al massimo si tiene l'elenco: i server abbinati sono pochi. */
const MASSIMO_SERVER_NEL_DEPOSITO = 32

/** Di un bot di un server abbinato, quello che serve: chi è e che foto profilo ha scelto in Orca (`avatar`, com'è scritto lì). */
export type BotDiServer = { id: string; nome: string; avatar: string }

const LATIN1 = new TextDecoder('latin1')
/** Il nome della chiave, se la voce è l'elenco dei bot di un server abbinato; se no, vuoto. */
function nomeDeiServer(v: Voce): string {
  if (v.chiave.length > 300) return ''
  const nome = /^_[^\0]*\0\x01(.+)$/s.exec(LATIN1.decode(v.chiave))?.[1] ?? ''
  return nome.startsWith(CHIAVE_BOT_DEI_SERVER) ? nome : ''
}
/**
 * Di tutte le voci lette da un file, solo gli elenchi dei bot dei server, copiati: il resto del file
 * (le altre chiavi del `localStorage` di Orca) non resta in memoria.
 */
export const soloBotDeiServer = (voci: Voce[]): Voce[] => voci.filter((v) => nomeDeiServer(v)).map((v) => ({ chiave: v.chiave.slice(), valore: v.valore ? v.valore.slice() : null, ordine: v.ordine }))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * I bot dei server abbinati, dalle voci di un deposito: per ogni chiave vale la scrittura più nuova (una
 * cancellata non vale più), e da ogni valore escono solo id, nome e `avatar` dei bot. Chiave e valore sono
 * quelli del `localStorage` di Chromium: l'origine della pagina, uno zero, poi il nome della chiave.
 * Un valore che non è l'elenco che ci si aspetta non dà niente: se Orca cambia forma, i bot restano con l'icona.
 */
export function botDeiServer(voci: Voce[]): BotDiServer[] {
  const ultime = new Map<string, Voce>()
  for (const v of voci) {
    const nome = nomeDeiServer(v)
    if (!nome) continue
    if (!ultime.has(nome) && ultime.size >= MASSIMO_SERVER_NEL_DEPOSITO) continue
    const gia = ultime.get(nome)
    if (!gia || v.ordine >= gia.ordine) ultime.set(nome, v)
  }
  const bot = new Map<string, BotDiServer>()
  for (const v of ultime.values()) {
    const testo = v.valore ? testoDelDeposito(v.valore) : null
    if (!testo) continue
    let letto: any = null
    try {
      letto = JSON.parse(testo)
    } catch {
      // Una scrittura a metà, o un valore che non è JSON.
    }
    for (const b of Array.isArray(letto?.bots) ? letto.bots.slice(0, 100) : []) {
      const id = typeof b?.id === 'string' ? b.id.toLowerCase() : ''
      if (!UUID.test(id) || bot.has(id)) continue
      bot.set(id, { id, nome: typeof b.name === 'string' ? b.name.slice(0, 80) : '', avatar: typeof b.avatar === 'string' ? b.avatar.trim().slice(0, 80) : '' })
    }
  }
  return [...bot.values()]
}

/** L'inizio di ogni chiave del `localStorage` nel deposito: così le altre (i metadati) non si guardano nemmeno. */
export const INIZIO_CHIAVI = new Uint8Array([0x5f])
