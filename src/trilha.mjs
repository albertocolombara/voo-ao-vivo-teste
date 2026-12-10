// Trilha suave do voo: o caminho provável entre as posições coletadas (uma a cada ~30 min por região).
//
// Para cada trecho entre duas posições A → B (e da origem até a primeira posição):
// 1. Curva de Hermite num sistema "ao longo × através" do grande círculo A → B: sai de A no rumo
//    medido em A e chega em B no rumo medido em B. Rumo que discorda muito do grande círculo
//    (> 75°, ex.: espera antes do pouso) é ignorado e o trecho fica reto naquela ponta.
// 2. Guia pelos outros dias: posições do mesmo voo (indicativo, origem e destino) em dias
//    anteriores que caem entre A e B. Com pelo menos 3 dias diferentes, a mediana do desvio
//    lateral delas puxa o meio do trecho para o caminho que o voo costuma fazer (aerovias,
//    desvios de espaço aéreo). Nas pontas, vale a posição medida.
// Saída: pontos a cada ~25 km, codificados em polyline (precisão 1e-5).

const R = 6371; // km
const rad = (g) => (g * Math.PI) / 180;
const graus = (r) => (r * 180) / Math.PI;

export function distanciaKm(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function rumo(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (graus(Math.atan2(y, x)) + 360) % 360;
}

export function destino(p, rumoGraus, km) {
  const d = km / R;
  const t = rad(rumoGraus);
  const la = rad(p.lat);
  const lat = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(t));
  const lon = rad(p.lon) + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(lat));
  return { lat: graus(lat), lon: ((graus(lon) + 540) % 360) - 180 };
}

const difAngulo = (a, b) => ((a - b + 540) % 360) - 180;

/** Posição (ao longo, através) de p em relação ao grande círculo a → b, em km. */
export function aoLongoAtraves(a, b, p) {
  const d13 = distanciaKm(a, p) / R;
  const t13 = rad(rumo(a, p));
  const t12 = rad(rumo(a, b));
  const xt = Math.asin(Math.sin(d13) * Math.sin(t13 - t12));
  const at = Math.acos(Math.max(-1, Math.min(1, Math.cos(d13) / Math.cos(xt))));
  const sinal = Math.cos(t13 - t12) < 0 ? -1 : 1;
  return { s: sinal * at * R, d: xt * R };
}

/** Ponto a `s` km ao longo de a → b e `d` km para a direita (negativo = esquerda). */
export function pontoAoLongo(a, b, s, d) {
  const base = destino(a, rumo(a, b), s);
  if (Math.abs(d) < 1e-6) return base;
  // rumo local do grande círculo no ponto base: o rumo de base até b (ou o inverso de base até a)
  const r = s < distanciaKm(a, b) - 1 ? rumo(base, b) : (rumo(base, a) + 180) % 360;
  return destino(base, (r + (d >= 0 ? 90 : 270)) % 360, Math.abs(d));
}

// Hermite cúbica na coordenada "através", com a "ao longo" linear (o trecho não volta para trás).
const h10 = (u) => u ** 3 - 2 * u ** 2 + u;
const h11 = (u) => u ** 3 - u ** 2;

/** Desvio lateral típico dos outros dias ao longo de a → b: função s → d, ou null. */
export function guiaDosOutrosDias(a, b, pernasAnteriores, { faixas = 8, minimoDias = 3 } = {}) {
  const L = distanciaKm(a, b);
  if (L < 60 || !pernasAnteriores.length) return null;
  const porFaixa = Array.from({ length: faixas }, () => []);
  const dias = new Set();
  const limiteLateral = Math.max(80, 0.35 * L);
  pernasAnteriores.forEach((pontos, k) => {
    for (const p of pontos) {
      const { s, d } = aoLongoAtraves(a, b, p);
      if (s <= 0.05 * L || s >= 0.95 * L || Math.abs(d) > limiteLateral) continue;
      porFaixa[Math.min(faixas - 1, Math.floor((s / L) * faixas))].push(d);
      dias.add(k);
    }
  });
  if (dias.size < minimoDias) return null;
  const mediana = (v) => {
    const o = [...v].sort((x, y) => x - y);
    return o.length % 2 ? o[(o.length - 1) / 2] : (o[o.length / 2 - 1] + o[o.length / 2]) / 2;
  };
  // faixas sem dado: interpola entre as vizinhas; pontas tendem a zero
  const valores = porFaixa.map((v) => (v.length ? mediana(v) : null));
  const centros = valores.map((_, i) => ((i + 0.5) / faixas) * L);
  const conhecidos = [{ s: 0, d: 0 }, ...valores.map((d, i) => (d === null ? null : { s: centros[i], d })).filter(Boolean), { s: L, d: 0 }];
  if (conhecidos.length < 4) return null;
  return (s) => {
    for (let i = 1; i < conhecidos.length; i++) {
      if (s <= conhecidos[i].s) {
        const p = conhecidos[i - 1];
        const q = conhecidos[i];
        return p.d + ((q.d - p.d) * (s - p.s)) / Math.max(1e-6, q.s - p.s);
      }
    }
    return 0;
  };
}

/** Pontos de um trecho a → b (sem o ponto a; com b). */
export function trecho(a, b, { trkA = null, trkB = null, guia = null, passoKm = 25 } = {}) {
  const L = distanciaKm(a, b);
  if (L < 0.5) return [{ lat: b.lat, lon: b.lon }];
  const tangente = (trk, rumoLocal) => {
    if (trk === null || trk === undefined) return 0;
    const ang = difAngulo(trk, rumoLocal);
    if (Math.abs(ang) > 75) return 0;
    // Inclinação inteira, limitada a 40°: a linha chega e sai de cada posição no mesmo rumo,
    // sem quina. O limite evita que um rumo instantâneo (curva curta) faça a linha passar do ponto.
    return Math.tan(rad(Math.max(-40, Math.min(40, ang)))) * L;
  };
  const m0 = tangente(trkA, rumo(a, b));
  const m1 = tangente(trkB, (rumo(b, a) + 180) % 360);
  const n = Math.max(1, Math.min(400, Math.ceil(L / passoKm)));
  const out = [];
  for (let k = 1; k <= n; k++) {
    const u = k / n;
    let d = h10(u) * m0 + h11(u) * m1; // os termos de posição somem: desvio zero nas pontas
    if (guia) {
      // Em trechos curtos (até ~300 km) o rumo medido basta; quanto mais longa a lacuna, mais o
      // caminho dos outros dias pesa (até 80% no meio do trecho).
      const w = Math.min(0.8, Math.max(0, (L - 300) / 600)) * Math.sin(Math.PI * u);
      d = d * (1 - w) + guia(u * L) * w;
    }
    out.push(k === n ? { lat: b.lat, lon: b.lon } : pontoAoLongo(a, b, u * L, d));
  }
  return out;
}

/** Comprimento de uma linha de pontos, em km. */
export function comprimento(pontos) {
  let km = 0;
  for (let i = 1; i < pontos.length; i++) km += distanciaKm(pontos[i - 1], pontos[i]);
  return km;
}

/** Recorta das pernas anteriores só os pontos de cada uma (para o guia). */
const pontosDasPernas = (pernas) => pernas.map((p) => p.pontos());

/**
 * Rumo usado em cada posição, o mesmo para o trecho que chega e o que sai (assim a linha não
 * quebra). O medido, quando concorda com o caminho (até 60° da média das duas cordas); senão,
 * a média das cordas, como numa curva de Catmull-Rom.
 */
function rumosNasPosicoes(origem, posicoes) {
  return posicoes.map((p, i) => {
    const antes = i > 0 ? posicoes[i - 1] : origem && distanciaKm(origem, p) > 30 ? origem : null;
    const depois = posicoes[i + 1] ?? null;
    const cordas = [];
    if (antes && distanciaKm(antes, p) > 1) cordas.push((rumo(p, antes) + 180) % 360);
    if (depois && distanciaKm(p, depois) > 1) cordas.push(rumo(p, depois));
    let media = null;
    if (cordas.length === 2) media = (cordas[0] + difAngulo(cordas[1], cordas[0]) / 2 + 360) % 360;
    else if (cordas.length === 1) media = cordas[0];
    const medido = Number.isFinite(p.trk) && p.trk >= 0 ? p.trk : null;
    if (medido === null) return media;
    if (media === null || Math.abs(difAngulo(medido, media)) <= 60) return medido;
    return media;
  });
}

/**
 * Trilha suave da origem até a última posição conhecida.
 * `posicoes`: posições desta perna em ordem de tempo ({lat, lon, trk}).
 * `anteriores`: listas de posições do mesmo voo em outros dias.
 */
export function trilhaSuave(origem, posicoes, anteriores = [], opcoes = {}) {
  if (!posicoes.length) return [];
  const rumos = rumosNasPosicoes(origem, posicoes);
  const pontos = [];
  const primeiro = posicoes[0];
  if (origem && distanciaKm(origem, primeiro) > 30) {
    pontos.push({ lat: origem.lat, lon: origem.lon });
    const guia = guiaDosOutrosDias(origem, primeiro, anteriores, opcoes);
    pontos.push(...trecho(origem, primeiro, { trkB: rumos[0], guia, ...opcoes }));
  } else {
    pontos.push({ lat: primeiro.lat, lon: primeiro.lon });
  }
  for (let i = 1; i < posicoes.length; i++) {
    const a = posicoes[i - 1];
    const b = posicoes[i];
    const guia = guiaDosOutrosDias(a, b, anteriores, opcoes);
    pontos.push(...trecho(a, b, { trkA: rumos[i - 1], trkB: rumos[i], guia, ...opcoes }));
  }
  return pontos;
}

/** Polyline (algoritmo do Google, precisão 1e-5). */
export function codificar(pontos, precisao = 5) {
  const f = 10 ** precisao;
  let out = '';
  let pLat = 0;
  let pLon = 0;
  const num = (v) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (x >= 0x20) {
      s += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>= 5;
    }
    return s + String.fromCharCode(x + 63);
  };
  for (const p of pontos) {
    const lat = Math.round(p.lat * f);
    const lon = Math.round(p.lon * f);
    out += num(lat - pLat) + num(lon - pLon);
    pLat = lat;
    pLon = lon;
  }
  return out;
}

export function decodificar(s, precisao = 5) {
  const f = 10 ** precisao;
  const pontos = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const num = () => {
    let r = 0;
    let sh = 0;
    let b;
    do {
      b = s.charCodeAt(i++) - 63;
      r |= (b & 0x1f) << sh;
      sh += 5;
    } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < s.length) {
    lat += num();
    lon += num();
    pontos.push({ lat: lat / f, lon: lon / f });
  }
  return pontos;
}

export { pontosDasPernas };

const codigoAeroporto = (a) => (a?.icao || a?.iata || '').toUpperCase();

/**
 * Arquivo `trilhas/{regiao}.json` para o app: a trilha suave de cada voo da região, da origem
 * até a posição atual. `historico` é o HistoricoDePosicoes do coletor permanente.
 * Formato (proposta, versão 1):
 *   { versao, regiao, geradoEm, precisao: 5,
 *     voos: { [hex]: { callsign, desde, posicoes, diasDeGuia, trilha: "<polyline>",
 *       restante?: "<polyline>", restanteKm?, restanteRetaKm?, restanteComGuia? } } }
 *   `trilha` vai da origem até a última posição medida; `restante`, dessa posição até o destino.
 */
export function arquivoDeTrilhas(regiaoSlug, voos, agora, historico, { maxDiasDeGuia = 10 } = {}) {
  const saida = {};
  for (const f of voos) {
    const orig = codigoAeroporto(f.o);
    const dest = codigoAeroporto(f.d);
    const perna = historico.pernaAtual(f.hex, f.cs, orig, dest);
    if (!perna) continue;
    const posicoes = perna.pontos();
    const anteriores = historico
      .pernasAnteriores(f.cs, orig, dest, perna)
      .filter((p) => p.fim < perna.inicio)
      .slice(-maxDiasDeGuia)
      .map((p) => p.pontos());
    const origem = Number.isFinite(f.o?.lat) && Number.isFinite(f.o?.lon) ? { lat: f.o.lat, lon: f.o.lon } : null;
    const pontos = trilhaSuave(origem, posicoes, anteriores);
    if (pontos.length < 2) continue;
    const item = {
      callsign: f.cs,
      desde: new Date(posicoes[0].t).toISOString(),
      posicoes: posicoes.length,
      diasDeGuia: anteriores.length,
      trilha: codificar(pontos),
    };
    // Rota prevista: da última posição até o destino, saindo no rumo atual e seguindo o caminho
    // que o voo costuma fazer (com 3 dias ou mais de histórico); sem histórico, curva suave até
    // o grande círculo.
    const ultima = posicoes[posicoes.length - 1];
    const chegada = Number.isFinite(f.d?.lat) && Number.isFinite(f.d?.lon) ? { lat: f.d.lat, lon: f.d.lon } : null;
    if (chegada && distanciaKm(ultima, chegada) > 30) {
      const guia = guiaDosOutrosDias(ultima, chegada, anteriores);
      const restante = [{ lat: ultima.lat, lon: ultima.lon }, ...trecho(ultima, chegada, { trkA: ultima.trk, guia })];
      item.restante = codificar(restante);
      item.restanteKm = Math.round(comprimento(restante));
      item.restanteRetaKm = Math.round(distanciaKm(ultima, chegada));
      item.restanteComGuia = !!guia;
    }
    saida[f.hex] = item;
  }
  return { versao: 1, regiao: regiaoSlug, geradoEm: new Date(agora).toISOString(), precisao: 5, voos: saida };
}
