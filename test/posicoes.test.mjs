// node --test test/posicoes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HistoricoDePosicoes, linhaDaColeta, gravarColeta, apagarAntigos, carregarDoDisco } from '../src/posicoes.mjs';

const T0 = Date.UTC(2026, 11, 9, 12);
const M = 60_000;
const voo = (hex, cs, lat, lon, o = 'SBGR', d = 'SBRF') => ({ hex, cs, o: { icao: o }, d: { icao: d }, lat, lon, alt: 35000, gs: 450, track: 30 });

test('uma linha por coleta, sem repetir avião visto em duas regiões', () => {
  const l = linhaDaColeta(T0, new Map([['A', [voo('aa', 'TAM1', -20.123456, -45.1)]], ['B', [voo('aa', 'TAM1', -20.1, -45.1), voo('bb', 'GLO2', -10, -40)]]]));
  assert.equal(l.t, T0 / 1000);
  assert.deepEqual(l.v.map((x) => x[0]), ['aa', 'bb']);
  assert.equal(l.v[0][4], -20.1235);
});

test('separa pernas por rota e por intervalo maior que 3 h, e junta dias pelo indicativo', () => {
  const h = new HistoricoDePosicoes();
  const col = (t, ...v) => h.adicionar(linhaDaColeta(t, new Map([['R', v]])));
  col(T0, voo('aa', 'TAM1', -23, -46));
  col(T0 + 30 * M, voo('aa', 'TAM1', -20, -44));
  col(T0 + 5 * 60 * M, voo('aa', 'TAM9', -15, -40, 'SBRF', 'SBGR')); // mesmo avião, outro voo
  col(T0 + 86_400_000, voo('cc', 'TAM1', -22, -45)); // TAM1 no dia seguinte, outro avião
  assert.equal(h.pernas, 3);
  assert.equal(h.posicoes, 4);
  const atual = h.pernaAtual('cc', 'TAM1', 'SBGR', 'SBRF');
  assert.equal(atual.n, 1);
  const anteriores = h.pernasAnteriores('TAM1', 'SBGR', 'SBRF', atual);
  assert.equal(anteriores.length, 1);
  assert.deepEqual(anteriores[0].pontos().map((p) => Math.round(p.lat)), [-23, -20]);
});

test('grava, recarrega do disco e esquece o que passou de 30 dias', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-'));
  for (const d of [0, 10, 31, 40]) gravarColeta(pasta, linhaDaColeta(T0 - d * 86_400_000, new Map([['R', [voo('h' + d, 'X' + d, 0, 0)]]])));
  const h = carregarDoDisco(pasta, T0);
  assert.equal(h.pernas, 2); // 0 e 10 dias; 31 e 40 ficam de fora da memória
  assert.equal(apagarAntigos(pasta, T0), 1); // 40 dias sai; 31 fica no disco (margem de 1 dia)
  assert.equal(fs.readdirSync(pasta).length, 3);
  fs.rmSync(pasta, { recursive: true });
});
