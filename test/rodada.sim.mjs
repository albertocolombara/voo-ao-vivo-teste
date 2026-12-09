// Confere que o coletor permanente (src/rodada.mjs) grava o mesmo que scripts/run.mjs.
// 48 coletas com o adsb.lol falso nos dois caminhos; compara os .ndjson, ignorando durações (ms).
// Uso: node --no-warnings --import ./test/fake-api.mjs test/rodada.sim.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { carregar, executar } from '../src/rodada.mjs';
import { decodificar } from '../src/trilha.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const out = path.join(here, 'out-rodada');
fs.rmSync(out, { recursive: true, force: true });
const T0 = Date.UTC(2026, 10, 16, 3, 0);
const N = 48;
const A = path.join(out, 'run'), B = path.join(out, 'permanente');

for (let i = 0; i < N; i++) {
  execFileSync(process.execPath, ['--no-warnings', '--import', path.join(here, 'fake-api.mjs'), path.join(root, 'scripts', 'run.mjs')],
    { env: { ...process.env, NOW: String(T0 + i * 900000), DATA_DIR: path.join(A, 'data'), OUT_DIR: path.join(A, 'public'), ADSBLOL_KEY: 'teste', GITHUB_OUTPUT: '' } });
}

const log = console.log; console.log = () => {};
const ctx = carregar({ root, dataDir: path.join(B, 'data'), outDir: path.join(B, 'public'), sdDir: null, adsbKey: 'teste', r2: null });
for (let i = 0; i < N; i++) { process.env.NOW = String(T0 + i * 900000); await executar(ctx, T0 + i * 900000); }
console.log = log;

const ler = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.ndjson')).sort().flatMap((f) =>
  fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map((l) => { const o = JSON.parse(l); delete o.ms; return JSON.stringify(o); }));
const a = ler(path.join(A, 'data')), b = ler(path.join(B, 'data'));
const kinds = (x) => x.reduce((m, l) => { const k = JSON.parse(l).k; m[k] = (m[k] || 0) + 1; return m; }, {});
if (process.env.DEBUG) { const w=(x)=>new Set(x.map(l=>JSON.parse(l)).filter(o=>o.k==='watch').map(o=>o.hex+'|'+o.first_ts+'|'+o.status)); const wa=w(a), wb=w(b); log('so run', [...wa].filter(x=>!wb.has(x)), 'so perm', [...wb].filter(x=>!wa.has(x))); log(kinds(a), kinds(b)); log(a.filter(l=>!b.includes(l)).slice(0,3)); log(b.filter(l=>!a.includes(l)).slice(0,3)); }
assert.equal(b.length, a.length, 'mesmo número de linhas');
assert.deepEqual(b, a);
for (const f of ['watch-active.json', 'snapshots-lite.json']) {
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(B, 'data', f))), JSON.parse(fs.readFileSync(path.join(A, 'data', f))), f);
}
const sa = JSON.parse(fs.readFileSync(path.join(A, 'data', 'state.json'))), sb = JSON.parse(fs.readFileSync(path.join(B, 'data', 'state.json')));
assert.deepEqual(sb.chamadasAdsb, sa.chamadasAdsb, 'registro de chamadas');
console.log(`coletor permanente = run.mjs em ${N} coletas (${a.length} linhas gravadas, ${Object.values(sa.chamadasAdsb).reduce((x, y) => x + y, 0)} chamadas registradas)`);
// Trilhas: 40 h de coletas (a agenda do adsb.lol falso dura ~50 h) com um R2 falso;
// confere cada arquivo trilhas/{regiao}.json enviado.
let arquivosDeTrilha = 0, voos = 0, pontos = 0;
const r2 = {
  enviar: async (k, corpo) => {
    if (!k.startsWith('trilhas/')) return;
    arquivosDeTrilha++;
    for (const v of Object.values(JSON.parse(corpo).voos)) {
      const p = decodificar(v.trilha);
      assert.ok(p.length >= 2 && p.every((q) => Math.abs(q.lat) <= 90 && Math.abs(q.lon) <= 180));
      voos++;
      pontos += p.length;
    }
  },
};
console.log = () => {};
const ctx2 = carregar({ root, dataDir: path.join(out, 'trilhas', 'data'), outDir: null, sdDir: null, adsbKey: 'teste', r2 });
for (let i = 0; i < 160; i++) { process.env.NOW = String(T0 + i * 900000); await executar(ctx2, T0 + i * 900000); }
console.log = log;
assert.ok(arquivosDeTrilha > 100 && voos > 0, `${arquivosDeTrilha} arquivos, ${voos} voos`);
console.log(`trilhas: ${arquivosDeTrilha} arquivos enviados · ${voos} trilhas · ${Math.round(pontos / voos)} pontos por trilha`);

fs.rmSync(out, { recursive: true, force: true });
