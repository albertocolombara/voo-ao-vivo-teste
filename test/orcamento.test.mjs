// node --test test/orcamento.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { decidir, registrar, usadas, reconstruir } from '../src/orcamento.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 8, 12);
const teto = { semana: 4600, dia: 900 };

test('registra por hora e soma nas janelas de 24 h e 7 dias', () => {
  const s = {};
  registrar(s, T0, 7);
  registrar(s, T0 + 10 * 60_000, 7); // mesma hora
  registrar(s, T0 - 2 * 24 * H, 100); // 2 dias antes
  assert.deepEqual(usadas(s, T0 + 15 * 60_000), { semana: 114, dia: 14 });
});

test('horas com mais de 7 dias saem da janela; com mais de 8, do registro', () => {
  const s = {};
  registrar(s, T0 - 7 * 24 * H - 2 * H, 50);
  registrar(s, T0 - 9 * 24 * H, 50);
  registrar(s, T0, 1);
  assert.equal(usadas(s, T0).semana, 1);
  assert.equal(Object.keys(s.chamadasAdsb).length, 2);
});

test('pula quando passaria do teto semanal', () => {
  const s = {};
  for (let d = 1; d <= 6; d++) registrar(s, T0 - d * 24 * H, 750); // 4.500 nos 6 dias anteriores
  assert.equal(decidir(s, T0, 7, teto).permitir, true);
  registrar(s, T0 - 2 * H, 95); // 4.595
  const r = decidir(s, T0, 7, teto);
  assert.equal(r.permitir, false);
  assert.match(r.motivo, /teto semanal/);
});

test('pula quando passaria do teto diário', () => {
  const s = {};
  registrar(s, T0 - 3 * H, 895);
  const r = decidir(s, T0, 7, teto);
  assert.equal(r.permitir, false);
  assert.match(r.motivo, /teto diário/);
  assert.equal(decidir(s, T0 + 22 * H, 7, teto).permitir, true); // a hora de 895 saiu das 24 h
});

test('7 chamadas a cada 15 min (4.704 por semana) ficam no teto pulando poucas coletas', () => {
  const s = {};
  let feitas = 0;
  for (let t = T0; t < T0 + 14 * 24 * H; t += 15 * 60_000) {
    if (decidir(s, t, 7, teto).permitir) { registrar(s, t, 7); feitas++; }
    assert.ok(usadas(s, t).semana <= teto.semana);
  }
  const puladas = 14 * 96 - feitas;
  assert.ok(puladas > 0 && puladas / (14 * 96) < 0.03, `puladas: ${puladas}`);
});

test('reconstrói o registro a partir do histórico de coletas, só na primeira vez', () => {
  const s = {};
  const runs = [{ ts: T0 - H, metered_calls: 7 }, { ts: T0 - 3 * 24 * H, metered_calls: 7 }, { ts: T0 - 30 * 24 * H, metered_calls: 7 }];
  assert.equal(reconstruir(s, runs, T0), true);
  assert.deepEqual(usadas(s, T0), { semana: 14, dia: 7 });
  assert.equal(reconstruir(s, runs, T0), false);
});
