// node --test test/trilha.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { trilhaSuave, codificar, decodificar, distanciaKm, rumo, aoLongoAtraves, pontoAoLongo, destino, arquivoDeTrilhas } from '../src/trilha.mjs';
import { HistoricoDePosicoes } from '../src/posicoes.mjs';

// Voo "verdadeiro": GRU → um ponto a 2.400 km, fazendo um arco que se afasta até 180 km do grande
// círculo (como uma aerovia que contorna um espaço aéreo). Posição a cada minuto.
const ORIGEM = { lat: -23.43, lon: -46.47 };
const FIM = destino(ORIGEM, 20, 2400);
const verdadeiro = (desvio = 0) => {
  const L = distanciaKm(ORIGEM, FIM);
  const pts = [];
  for (let k = 0; k <= 180; k++) {
    const s = (k / 180) * L;
    pts.push(pontoAoLongo(ORIGEM, FIM, s, (180 + desvio) * Math.sin((Math.PI * s) / L)));
  }
  for (let i = 0; i < pts.length; i++) pts[i].trk = rumo(pts[Math.max(0, i - 1)], pts[Math.min(pts.length - 1, i + 1)]);
  return pts;
};
// erro médio: distância de cada ponto verdadeiro até a linha poligonal da trilha
const distAteLinha = (p, linha) => {
  let m = Infinity;
  for (let i = 1; i < linha.length; i++) {
    const a = linha[i - 1], b = linha[i];
    const L = distanciaKm(a, b);
    const { s, d } = L < 0.01 ? { s: 0, d: distanciaKm(a, p) } : aoLongoAtraves(a, b, p);
    m = Math.min(m, s < 0 ? distanciaKm(a, p) : s > L ? distanciaKm(b, p) : Math.abs(d));
  }
  return m;
};
const erroMedio = (real, linha) => real.reduce((t, p) => t + distAteLinha(p, linha), 0) / real.length;

test('geometria: ao longo/através e ponto de volta', () => {
  const a = { lat: 0, lon: 0 }, b = { lat: 0, lon: 10 };
  const p = pontoAoLongo(a, b, 500, -100);
  const { s, d } = aoLongoAtraves(a, b, p);
  assert.ok(Math.abs(s - 500) < 1 && Math.abs(d + 100) < 1, `${s} ${d}`);
  assert.ok(p.lat > 0); // esquerda de um voo para leste = norte
});

test('polyline ida e volta', () => {
  const pts = [{ lat: 38.5, lon: -120.2 }, { lat: 40.7, lon: -120.95 }, { lat: 43.252, lon: -126.453 }];
  assert.equal(codificar(pts), '_p~iF~ps|U_ulLnnqC_mqNvxq`@'); // exemplo da documentação do Google
  assert.deepEqual(decodificar(codificar(pts)), pts);
});

test('com rumo, a trilha segue a curva melhor que a linha reta', () => {
  const real = verdadeiro();
  const amostras = real.filter((_, i) => i % 30 === 0 && i > 0); // uma posição a cada 30 min, sem a origem
  const e = { reta: erroMedio(real, [ORIGEM, ...amostras]), suave: erroMedio(real, trilhaSuave(ORIGEM, amostras)) };
  console.log('a cada 30 min, erro médio (km):', e);
  assert.ok(e.suave < e.reta * 0.6, JSON.stringify(e));
});

test('numa lacuna longa (avião fora da cobertura), os outros dias trazem a trilha para o caminho real', () => {
  const real = verdadeiro(150); // desvio de até 330 km do grande círculo
  // visto só perto da origem e perto do fim: lacuna de 2 h no meio
  const amostras = real.filter((_, i) => i > 0 && (i <= 30 || i >= 150) && i % 30 === 0);
  const outrosDias = [-15, -5, 0, 8, 20].map((dv) => verdadeiro(150 + dv).filter((_, i) => (i + 7 * (dv + 20)) % 25 === 0));
  const e = {
    reta: erroMedio(real, [ORIGEM, ...amostras]),
    soRumo: erroMedio(real, trilhaSuave(ORIGEM, amostras)),
    comOutrosDias: erroMedio(real, trilhaSuave(ORIGEM, amostras, outrosDias)),
  };
  console.log('lacuna de 2 h, erro médio (km):', Object.fromEntries(Object.entries(e).map(([k, v]) => [k, Math.round(v)])));
  assert.ok(e.soRumo < e.reta, JSON.stringify(e));
  // Com o rumo inteiro nas pontas, só o rumo já chega perto; os outros dias não podem piorar.
  assert.ok(e.comOutrosDias <= e.soRumo && e.comOutrosDias < e.reta * 0.1, JSON.stringify(e));
});

test('sem quina: a linha muda pouco de rumo ao passar por cada posição medida', () => {
  const real = verdadeiro(150);
  const amostras = real.filter((_, i) => i > 0 && i % 30 === 0);
  const t = trilhaSuave(ORIGEM, amostras);
  let pior = 0;
  for (let i = 1; i < t.length - 1; i++) {
    if (distanciaKm(t[i - 1], t[i]) < 5 || distanciaKm(t[i], t[i + 1]) < 5) continue;
    const giro = Math.abs((((rumo(t[i], t[i + 1]) - rumo(t[i - 1], t[i])) + 540) % 360) - 180);
    pior = Math.max(pior, giro);
  }
  assert.ok(pior < 8, `maior giro entre dois pedaços: ${pior.toFixed(1)}°`);
});

test('lacuna longa da origem: a chegada na primeira posição não faz quina', () => {
  // ~4.500 km sem posição (como Doha → Bélgica) e depois posições num rumo ~24° diferente da corda.
  const origem = { lat: 25.27, lon: 51.6 };
  const p1 = { lat: 50.9, lon: 4.0, trk: 262 };
  const p2 = destino(p1, 262, 350); p2.trk = 264;
  const p3 = destino(p2, 264, 350); p3.trk = 262;
  const t = trilhaSuave(origem, [p1, p2, p3]);
  let pior = 0;
  for (let i = 1; i < t.length - 1; i++) {
    const giro = Math.abs((((rumo(t[i], t[i + 1]) - rumo(t[i - 1], t[i])) + 540) % 360) - 180);
    pior = Math.max(pior, giro);
  }
  assert.ok(pior < 8, `maior giro: ${pior.toFixed(1)}°`);
});

test('rumo absurdo (espera, curva de 180°) não faz a trilha dar laço', () => {
  const a = { lat: 0, lon: 0, trk: 270 }, b = { lat: 0, lon: 3, trk: 90 };
  const t = trilhaSuave(null, [a, b]);
  for (const p of t) assert.ok(Math.abs(p.lat) < 0.01);
});

test('rota prevista: com outros dias, o trecho que falta segue o caminho deles, não a linha reta', () => {
  const H = new HistoricoDePosicoes();
  const DIA = 86_400_000;
  const T = Date.UTC(2026, 11, 9, 12);
  const caminho = verdadeiro(150);
  // 5 dias anteriores do mesmo voo, posição a cada 15 min
  for (let d = 5; d >= 1; d--) {
    caminho.forEach((p, i) => {
      if (i % 15 === 0) H.adicionar({ t: Math.floor((T - d * DIA + i * 60_000) / 1000), v: [['h' + d, 'TAM1', 'SBGR', 'SBRF', p.lat, p.lon, 35000, 450, Math.round(p.trk)]] });
    });
  }
  // hoje: visto só no começo
  for (const i of [10, 30]) H.adicionar({ t: Math.floor((T + i * 60_000) / 1000), v: [['hoje', 'TAM1', 'SBGR', 'SBRF', caminho[i].lat, caminho[i].lon, 35000, 450, Math.round(caminho[i].trk)]] });
  const voo = { hex: 'hoje', cs: 'TAM1', o: { icao: 'SBGR', ...ORIGEM }, d: { icao: 'SBRF', lat: FIM.lat, lon: FIM.lon } };
  const arq = arquivoDeTrilhas('sao-paulo', [voo], T + 31 * 60_000, H);
  const v = arq.voos.hoje;
  assert.equal(v.diasDeGuia, 5);
  assert.ok(v.restanteComGuia);
  const resto = caminho.slice(30);
  const e = { previsto: erroMedio(resto, decodificar(v.restante)), reta: erroMedio(resto, [caminho[30], FIM]) };
  console.log('rota prevista, erro médio (km):', Object.fromEntries(Object.entries(e).map(([k, x]) => [k, Math.round(x)])), '·', v.restanteKm, 'km pelo caminho,', v.restanteRetaKm, 'em linha reta');
  assert.ok(e.previsto < e.reta * 0.5, JSON.stringify(e));
  assert.ok(v.restanteKm > v.restanteRetaKm);
});
