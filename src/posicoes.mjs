// Histórico de posições dos voos: 30 dias, em disco e na memória do coletor permanente.
//
// Disco: DATA_DIR/posicoes/AAAA-MM-DD.ndjson (dia UTC), uma linha por coleta:
//   {"t":<epoch s>,"v":[[hex, indicativo, origem, destino, lat, lon, altPés, velNós, rumo], ...]}
//   lat/lon com 4 casas (~11 m). Arquivos com mais de 31 dias são apagados.
// Memória: as posições ficam em arrays tipados (classe Colunas) e cada perna de voo (mesmo avião,
// indicativo, origem e destino, sem intervalo maior que 3 h) aponta para as suas. Um índice por rota
// (indicativo|origem|destino) junta as pernas de dias diferentes do mesmo voo, que a trilha suave
// usa como guia para o caminho entre duas posições.
import fs from 'node:fs';
import path from 'node:path';

export const DIAS = 30;
const DIA_MS = 86_400_000;
const NOVA_PERNA_MS = 3 * 3_600_000;

const codigo = (a) => (a?.icao || a?.iata || '').toUpperCase();
const arred = (x, casas) => Math.round(x * 10 ** casas) / 10 ** casas;
const inteiro = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : null);

/** Uma linha do arquivo do dia a partir dos voos coerentes da coleta (sem repetir avião). */
export function linhaDaColeta(agora, flightsByPoint) {
  const vistos = new Set();
  const v = [];
  for (const voos of flightsByPoint.values()) {
    for (const f of voos) {
      if (vistos.has(f.hex) || !Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
      vistos.add(f.hex);
      v.push([f.hex, f.cs, codigo(f.o), codigo(f.d), arred(f.lat, 4), arred(f.lon, 4), inteiro(f.alt), inteiro(f.gs), inteiro(f.track)]);
    }
  }
  return { t: Math.floor(agora / 1000), v };
}

// Armazenamento em colunas: todas as posições em arrays tipados globais, ligadas por perna
// (cada posição aponta para a próxima da mesma perna). ~22 bytes por posição: 30 dias
// (~3 milhões de posições) cabem em ~100 MB.
class Colunas {
  constructor(cap = 1 << 16) {
    this.n = 0;
    this.t = new Uint32Array(cap); // epoch em segundos
    this.lat = new Float32Array(cap);
    this.lon = new Float32Array(cap);
    this.alt = new Int16Array(cap); // centenas de pés; -1 = sem
    this.gs = new Int16Array(cap); // nós; -1 = sem
    this.trk = new Int16Array(cap); // graus; -1 = sem
    this.prox = new Int32Array(cap); // próxima posição da mesma perna; -1 = última
  }

  adicionar(t, lat, lon, alt, gs, trk) {
    if (this.n === this.t.length) {
      for (const k of ['t', 'lat', 'lon', 'alt', 'gs', 'trk', 'prox']) {
        const novo = new this[k].constructor(this.n * 2);
        novo.set(this[k]);
        this[k] = novo;
      }
    }
    const i = this.n++;
    this.t[i] = t;
    this.lat[i] = lat;
    this.lon[i] = lon;
    this.alt[i] = alt == null ? -1 : Math.max(0, Math.min(32000, Math.round(alt / 100)));
    this.gs[i] = gs == null ? -1 : Math.max(0, Math.min(32000, gs));
    this.trk[i] = trk == null ? -1 : ((trk % 360) + 360) % 360;
    this.prox[i] = -1;
    return i;
  }
}

/** Uma perna de voo: mesmo avião, indicativo, origem e destino, sem intervalo maior que 3 h. */
class Perna {
  constructor(col, hex, cs, orig, dest, primeira) {
    Object.assign(this, { col, hex, cs, orig, dest });
    this.primeira = primeira;
    this.ultima = primeira;
    this.n = 1;
  }

  get inicio() {
    return this.col.t[this.primeira] * 1000;
  }

  get fim() {
    return this.col.t[this.ultima] * 1000;
  }

  /** Posições como objetos, em ordem de tempo. */
  pontos() {
    const c = this.col;
    const p = [];
    for (let i = this.primeira; i >= 0; i = c.prox[i]) {
      p.push({
        t: c.t[i] * 1000, lat: c.lat[i], lon: c.lon[i],
        alt: c.alt[i] < 0 ? null : c.alt[i] * 100, gs: c.gs[i] < 0 ? null : c.gs[i], trk: c.trk[i] < 0 ? null : c.trk[i],
      });
    }
    return p;
  }
}

export class HistoricoDePosicoes {
  constructor({ dias = DIAS } = {}) {
    this.dias = dias;
    this.col = new Colunas();
    this.ativas = new Map(); // hex -> perna em andamento
    this.porRota = new Map(); // indicativo|origem|destino -> pernas, da mais antiga à mais nova
    this.pernas = 0;
  }

  get posicoes() {
    return this.col.n;
  }

  static rota(cs, orig, dest) {
    return `${cs}|${orig}|${dest}`;
  }

  /** Acrescenta uma coleta (formato da linha do arquivo). */
  adicionar({ t, v }) {
    for (const [hex, cs, orig, dest, lat, lon, alt, gs, trk] of v) {
      let p = this.ativas.get(hex);
      if (p && (p.cs !== cs || p.orig !== orig || p.dest !== dest || t * 1000 - p.fim > NOVA_PERNA_MS)) p = null;
      if (p && t <= this.col.t[p.ultima]) continue;
      const i = this.col.adicionar(t, lat, lon, alt, gs, trk);
      if (p) {
        this.col.prox[p.ultima] = i;
        p.ultima = i;
        p.n++;
      } else {
        p = new Perna(this.col, hex, cs, orig, dest, i);
        this.ativas.set(hex, p);
        const chave = HistoricoDePosicoes.rota(cs, orig, dest);
        const lista = this.porRota.get(chave);
        if (lista) lista.push(p);
        else this.porRota.set(chave, [p]);
        this.pernas++;
      }
    }
  }

  /** A perna em andamento deste avião, se for o mesmo voo. */
  pernaAtual(hex, cs, orig, dest) {
    const p = this.ativas.get(hex);
    return p && p.cs === cs && p.orig === orig && p.dest === dest ? p : null;
  }

  /** Pernas anteriores do mesmo voo (mesmo indicativo e rota), sem a atual. */
  pernasAnteriores(cs, orig, dest, atual = null) {
    return (this.porRota.get(HistoricoDePosicoes.rota(cs, orig, dest)) || []).filter((p) => p !== atual);
  }
}

const diaUtc = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Grava a coleta no arquivo do dia. */
export function gravarColeta(pasta, linha) {
  fs.mkdirSync(pasta, { recursive: true });
  fs.appendFileSync(path.join(pasta, `${diaUtc(linha.t * 1000)}.ndjson`), JSON.stringify(linha) + '\n');
}

/** Apaga os arquivos com mais de `dias` + 1 dias. */
export function apagarAntigos(pasta, agora, dias = DIAS) {
  if (!fs.existsSync(pasta)) return 0;
  const limite = diaUtc(agora - (dias + 1) * DIA_MS);
  let n = 0;
  for (const f of fs.readdirSync(pasta)) {
    if (/^\d{4}-\d{2}-\d{2}\.ndjson$/.test(f) && f.slice(0, 10) < limite) {
      fs.rmSync(path.join(pasta, f));
      n++;
    }
  }
  return n;
}

/** Lê os arquivos dos últimos `dias` para a memória. */
export function carregarDoDisco(pasta, agora, historico = new HistoricoDePosicoes()) {
  if (!fs.existsSync(pasta)) return historico;
  const limite = diaUtc(agora - historico.dias * DIA_MS);
  for (const f of fs.readdirSync(pasta).filter((f) => /^\d{4}-\d{2}-\d{2}\.ndjson$/.test(f) && f.slice(0, 10) >= limite).sort()) {
    for (const l of fs.readFileSync(path.join(pasta, f), 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try {
        historico.adicionar(JSON.parse(l));
      } catch {
        // linha cortada (a VM desligou no meio da gravação): ignora
      }
    }
  }
  return historico;
}
