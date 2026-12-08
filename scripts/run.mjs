// Uma coleta. Roda no GitHub Actions a cada 15 min (ou no seu computador: node scripts/run.mjs).
// 1. carrega o histórico de data/ num SQLite em memória
// 2. faz a coleta (src/index.js)
// 3. acrescenta as linhas novas em data/AAAA-MM-DD.ndjson e regrava data/watch-active.json
// 4. uma vez por hora, gera o painel em public/ para o GitHub Pages
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { collect, computeStats, renderStats, flightsResponse, chamadasPrevistas, ATTRIBUTION, AREAS } from '../src/index.js';
import { decidir, registrar, reconstruir } from '../src/orcamento.mjs';
import { criarR2 } from '../src/r2.mjs';
import { publicarNoR2 } from '../src/publicar.mjs';
import { createVrsRoutes } from '../src/routes-vrs.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.DATA_DIR || path.join(root, 'data');
const OUT = process.env.OUT_DIR || path.join(root, 'public');
const ACTIVE = path.join(DATA, 'watch-active.json');
const STATE = path.join(DATA, 'state.json');
const LITE = path.join(DATA, 'snapshots-lite.json'); // última foto de cada região: [hex, tempo até o pouso]
const PUBLISH_EVERY_MS = 55 * 60000;
const now = Number(process.env.NOW || Date.now());

fs.mkdirSync(DATA, { recursive: true });
const { DB, insert, all } = openDb(path.join(root, 'schema.sql'));

// 1. histórico
const finished = new Set();
for (const f of fs.readdirSync(DATA).filter((f) => f.endsWith('.ndjson')).sort()) {
  for (const line of fs.readFileSync(path.join(DATA, f), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const { k, ...row } = JSON.parse(line);
    if (k === 'run') insert('runs', row);
    else if (k === 'ps') insert('point_stats', row);
    else if (k === 'watch') {
      insert('watch', row);
      finished.add(`${row.hex}|${row.first_ts}`);
    }
  }
}
if (fs.existsSync(ACTIVE)) for (const row of JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))) insert('watch', row);
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const maxRun = all('SELECT COALESCE(MAX(id), 0) AS m FROM runs')[0].m;

// 2. coleta (respeita Retry-After gravado em state.json para evitar revogação da chave em 429)
if (state.retryUntil && now < state.retryUntil) {
  console.log(`coleta pausada por cota (429) até ${new Date(state.retryUntil).toISOString()} — nenhuma chamada enviada ao adsb.lol`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'publish=false\n');
  process.exit(0);
}
const env = { DB, ADSBLOL_KEY: process.env.ADSBLOL_KEY || '', snapshotsLite: fs.existsSync(LITE) ? JSON.parse(fs.readFileSync(LITE, 'utf8')) : {} };
// Rotas: base aberta do VRS se a pasta existir (o workflow baixa uma vez por dia); senão, routeset do adsb.lol.
const sdDir = process.env.STANDING_DATA_DIR || path.join(root, 'standing-data');
let vrs = null;
if (fs.existsSync(sdDir)) {
  vrs = createVrsRoutes(sdDir);
  env.routeLookup = vrs.lookup;
}
// 2a. orçamento semanal e diário de chamadas (ver src/orcamento.mjs)
if (reconstruir(state, all('SELECT ts, metered_calls FROM runs'), now)) {
  console.log('orçamento: registro de chamadas reconstruído a partir do histórico de coletas');
}
const previstas = chamadasPrevistas(env, now);
const orcamento = decidir(state, now, previstas);
if (!orcamento.permitir) {
  registrar(state, now, 0);
  fs.writeFileSync(STATE, JSON.stringify(state), "utf8");
  console.log(`coleta pulada por orçamento — ${orcamento.motivo}. Nenhuma chamada enviada ao adsb.lol.`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'publish=false\n');
  process.exit(0);
}
const result = await collect(env, now);
registrar(state, now, result.metered);
const deuQuota = result.rows.some((r) => r.status === 'quota');
if (deuQuota) {
  state.quotaStreak = (state.quotaStreak || 0) + 1;
  // Permite até 2 novas tentativas (3 execuções seguidas com 429) antes de pausar por janela longa.
  if (state.quotaStreak >= 3) {
    if (result.retryUntil) {
      state.retryUntil = result.retryUntil;
    } else {
      // Fallback: próxima segunda-feira 00:00 UTC
      const d = new Date(now);
      const diasAteSegunda = ((8 - d.getUTCDay()) % 7) || 7;
      state.retryUntil = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diasAteSegunda, 0, 0, 0);
    }
    console.log(`cota (429) por ${state.quotaStreak} execuções seguidas — pausando chamadas até ${new Date(state.retryUntil).toISOString()}`);
  } else {
    console.log(`cota (429) tentativa ${state.quotaStreak}/3 — tentará novamente na próxima execução`);
  }
} else {
  delete state.quotaStreak;
  delete state.retryUntil;
}

// 2b. publica os voos no R2 para o app (só se os segredos R2_* existirem)
const r2 = criarR2();
let r2Resumo = 'R2: sem credenciais';
if (r2) {
  // O adsb.lol às vezes responde 200 sem nenhum avião (19/11, 23:40 UTC, nas 6 regiões).
  // Nesse caso a região não é publicada e o app continua com o arquivo anterior.
  const vazias = new Set(result.rows.filter((r) => r.status === 'ok' && r.seen === 0).map((r) => r.point));
  const publicaveis = new Map([...result.flightsByPoint].filter(([p]) => !vazias.has(p)));
  const { indice, falhas } = await publicarNoR2(r2, publicaveis, now, ATTRIBUTION, state.indiceR2, AREAS);
  state.indiceR2 = indice;
  r2Resumo = `R2: ${publicaveis.size - falhas.filter((f) => !f.includes('indice') && !f.startsWith('histórico')).length}/${result.flightsByPoint.size} regiões enviadas`;
  if (vazias.size) r2Resumo += ` · sem aviões na resposta (mantidas): ${[...vazias].join(', ')}`;
  if (falhas.length) r2Resumo += `\nERROS R2:\n${falhas.join('\n')}`;
}

// 3. grava o que é novo
const lines = [
  ...all('SELECT * FROM runs WHERE id > ?', maxRun).map((r) => ({ k: 'run', ...r })),
  ...all('SELECT * FROM point_stats WHERE run_id > ?', maxRun).map((r) => ({ k: 'ps', ...r })),
  ...all("SELECT * FROM watch WHERE status != 'active'")
    .filter((w) => !finished.has(`${w.hex}|${w.first_ts}`))
    .map((w) => ({ k: 'watch', ...w })),
];
const day = new Date(now - 3 * 3600000).toISOString().slice(0, 10); // dia em Brasília
fs.appendFileSync(path.join(DATA, `${day}.ndjson`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
fs.writeFileSync(LITE, JSON.stringify(env.snapshotsLite));
fs.writeFileSync(ACTIVE, JSON.stringify(all("SELECT * FROM watch WHERE status = 'active'")));

// 4. painel (uma vez por hora, ou sempre com FORCE_PUBLISH=1)
const publish = process.env.FORCE_PUBLISH === '1' || !state.lastPublish || now - state.lastPublish >= PUBLISH_EVERY_MS;
if (publish) {
  fs.mkdirSync(OUT, { recursive: true });
  const stats = await computeStats(env, 14, now);
  fs.writeFileSync(path.join(OUT, 'index.html'), renderStats(stats, { json: 'stats.json', flights: 'flights.json' }));
  fs.writeFileSync(path.join(OUT, 'stats.json'), JSON.stringify(stats));
  const flights = await (await flightsResponse(env, new URL('https://local/flights'))).text();
  fs.writeFileSync(path.join(OUT, 'flights.json'), flights);
  state.lastPublish = now;
}
fs.writeFileSync(STATE, JSON.stringify(state));

// resumo no log
const pts = result.rows.map((r) => `${r.point}: ${r.status} ${r.coherent}/${r.airborne}`).join(' · ');
if (vrs) console.log(`rotas: base VRS · ${vrs.stats.asked} indicativos · ${vrs.stats.found} com rota · ${vrs.stats.notAirline} sem formato de companhia · ${vrs.stats.missingAirport} com aeroporto desconhecido`);
else console.log('rotas: routeset do adsb.lol');
if (result.failures?.length) console.log('ERROS:\n' + result.failures.join('\n'));
console.log(`chamadas ao adsb.lol: ${result.metered} nesta coleta · ${orcamento.semana + result.metered} em 7 dias · ${orcamento.dia + result.metered} em 24 h`);
console.log(`coleta ${result.runId} · rotas ${result.routeCalls} chamadas · erros ${result.errors}\n${pts}\npainel: ${publish ? 'gerado' : 'não'}\n${r2Resumo}`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\n`);
