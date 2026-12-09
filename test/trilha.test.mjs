// node --test test/trilha.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { trilhaSuave, codificar, decodificar, distanciaKm, rumo, aoLongoAtraves, pontoAoLongo, destino } from '../src/trilha.mjs';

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
  assert.ok(e.comOutrosDias < e.soRumo * 0.5, JSON.stringify(e));
});

test('rumo absurdo (espera, curva de 180°) não faz a trilha dar laço', () => {
  const a = { lat: 0, lon: 0, trk: 270 }, b = { lat: 0, lon: 3, trk: 90 };
  const t = trilhaSuave(null, [a, b]);
  for (const p of t) assert.ok(Math.abs(p.lat) < 0.01);
});
