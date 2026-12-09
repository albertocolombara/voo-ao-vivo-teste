// Coleta em processo permanente (scripts/coletor-permanente.mjs).
// Faz o mesmo que scripts/run.mjs, mas o histórico (SQLite em memória), a base de rotas do
// VRS e o estado ficam carregados entre as coletas, em vez de serem relidos a cada 15 min.
// scripts/run.mjs continua existindo e funcionando: é o caminho de volta, se preciso.
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.mjs';
import { collect, computeStats, renderStats, flightsResponse, chamadasPrevistas, ATTRIBUTION, AREAS } from './index.js';
import { decidir, registrar, reconstruir } from './orcamento.mjs';
import { criarR2 } from './r2.mjs';
import { publicarNoR2, slug } from './publicar.mjs';
import { arquivoDeTrilhas } from './trilha.mjs';
import { createVrsRoutes } from './routes-vrs.mjs';
import { HistoricoDePosicoes, linhaDaColeta, gravarColeta, apagarAntigos, carregarDoDisco } from './posicoes.mjs';

const PUBLISH_EVERY_MS = 55 * 60000;

const lerJson = (arquivo, padrao) => (fs.existsSync(arquivo) ? JSON.parse(fs.readFileSync(arquivo, 'utf8')) : padrao);

// Data da última mudança na base de rotas (o termi-rotas a atualiza uma vez por dia).
function versaoDaBase(sdDir) {
  let maior = 0;
  for (const sub of ['routes', 'airports']) {
    const p = path.join(sdDir, sub);
    if (fs.existsSync(p)) maior = Math.max(maior, fs.statSync(p).mtimeMs);
  }
  return maior;
}

export function carregar({ root, dataDir, outDir, sdDir, adsbKey = '', r2 = criarR2(), precarregarRotas = false }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const ctx = {
    root, dataDir, outDir, sdDir, r2, precarregarRotas,
    ACTIVE: path.join(dataDir, 'watch-active.json'),
    STATE: path.join(dataDir, 'state.json'),
    LITE: path.join(dataDir, 'snapshots-lite.json'),
    finished: new Set(),
    vrs: null,
    vrsVersao: 0,
  };
  const { DB, insert, all } = openDb(path.join(root, 'schema.sql'));
  Object.assign(ctx, { DB, insert, all });

  // histórico de todas as coletas (data/AAAA-MM-DD.ndjson)
  for (const f of fs.readdirSync(dataDir).filter((f) => f.endsWith('.ndjson')).sort()) {
    for (const line of fs.readFileSync(path.join(dataDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { k, ...row } = JSON.parse(line);
      if (k === 'run') insert('runs', row);
      else if (k === 'ps') insert('point_stats', row);
      else if (k === 'watch') {
        insert('watch', row);
        ctx.finished.add(`${row.hex}|${row.first_ts}`);
      }
    }
  }
  for (const row of lerJson(ctx.ACTIVE, [])) insert('watch', row);
  ctx.state = lerJson(ctx.STATE, {});
  ctx.maxRun = all('SELECT COALESCE(MAX(id), 0) AS m FROM runs')[0].m;
  ctx.env = { DB, ADSBLOL_KEY: adsbKey, snapshotsLite: lerJson(ctx.LITE, {}) };
  atualizarRotas(ctx, Date.now());
  // posições dos últimos 30 dias (src/posicoes.mjs)
  ctx.pastaPosicoes = path.join(dataDir, 'posicoes');
  ctx.posicoes = carregarDoDisco(ctx.pastaPosicoes, Date.now(), new HistoricoDePosicoes());
  ctx.ultimaLimpeza = 0;
  return ctx;
}

// Carrega a base do VRS na primeira vez e de novo quando ela muda. Espera 5 min depois da
// mudança, para não ler a pasta no meio da atualização.
export function atualizarRotas(ctx, agora) {
  if (!ctx.sdDir || !fs.existsSync(ctx.sdDir)) return;
  const versao = versaoDaBase(ctx.sdDir);
  if (ctx.vrs && versao === ctx.vrsVersao) return;
  if (ctx.vrs && agora - versao < 5 * 60000) return;
  try {
    const vrs = createVrsRoutes(ctx.sdDir);
    const rotas = ctx.precarregarRotas ? vrs.preload() : null;
    ctx.vrs = vrs;
    ctx.vrsVersao = versao;
    ctx.env.routeLookup = vrs.lookup;
    console.log(`rotas: base VRS carregada (${vrs.airportCount} aeroportos${rotas ? `, ${rotas} rotas na memória` : ''})`);
  } catch (e) {
    console.warn(`rotas: falha ao carregar a base VRS (${e.message}); mantém a anterior`);
  }
}

// Posições da coleta: arquivo do dia e memória. Uma vez por dia, apaga o que passou de 30 dias.
function guardarPosicoes(ctx, now, flightsByPoint) {
  try {
    const linha = linhaDaColeta(now, flightsByPoint);
    gravarColeta(ctx.pastaPosicoes, linha);
    ctx.posicoes.adicionar(linha);
    // Uma vez por dia: apaga os arquivos com mais de 30 dias e remonta a memória a partir do disco
    // (é mais simples que remover posições do meio dos arrays; leva alguns segundos).
    if (now - ctx.ultimaLimpeza > 86_400_000) {
      apagarAntigos(ctx.pastaPosicoes, now);
      if (ctx.ultimaLimpeza) ctx.posicoes = carregarDoDisco(ctx.pastaPosicoes, now, new HistoricoDePosicoes());
      ctx.ultimaLimpeza = now;
    }
  } catch (e) {
    console.warn(`posições: falha ao guardar (${e.message})`);
  }
}

// Trilha suave de cada voo, um arquivo por região (src/trilha.mjs). Erros não param a coleta.
async function publicarTrilhas(ctx, voosPorRegiao, now) {
  const t0 = Date.now();
  const r = { ok: 0, voos: 0, falhas: [], ms: 0 };
  for (const [regiao, voos] of voosPorRegiao) {
    try {
      const arq = arquivoDeTrilhas(slug(regiao), voos, now, ctx.posicoes);
      r.voos += Object.keys(arq.voos).length;
      await ctx.r2.enviar(`trilhas/${arq.regiao}.json`, JSON.stringify(arq));
      r.ok++;
    } catch (e) {
      r.falhas.push(`trilhas ${regiao}: ${e.message || e}`);
    }
  }
  r.ms = Date.now() - t0;
  return r;
}

// Uma coleta, como scripts/run.mjs. Devolve o resultado da coleta, ou null se ela foi pulada.
export async function executar(ctx, now, { validar = null, forcePublish = false } = {}) {
  const { state, env, all } = ctx;
  atualizarRotas(ctx, now);

  if (state.retryUntil && now < state.retryUntil) {
    console.log(`coleta pausada por cota (429) até ${new Date(state.retryUntil).toISOString()} — nenhuma chamada enviada ao adsb.lol`);
    return null;
  }
  if (reconstruir(state, all('SELECT ts, metered_calls FROM runs'), now)) {
    console.log('orçamento: registro de chamadas reconstruído a partir do histórico de coletas');
  }
  const orcamento = decidir(state, now, chamadasPrevistas(env, now));
  if (!orcamento.permitir) {
    registrar(state, now, 0);
    fs.writeFileSync(ctx.STATE, JSON.stringify(state));
    console.log(`coleta pulada por orçamento — ${orcamento.motivo}. Nenhuma chamada enviada ao adsb.lol.`);
    return null;
  }

  if (ctx.vrs) Object.assign(ctx.vrs.stats, { asked: 0, found: 0, notAirline: 0, missingAirport: 0 });
  const result = await collect(env, now);
  registrar(state, now, result.metered);
  guardarPosicoes(ctx, now, result.flightsByPoint);
  if (result.rows.some((r) => r.status === 'quota')) {
    state.quotaStreak = (state.quotaStreak || 0) + 1;
    if (state.quotaStreak >= 3) {
      if (result.retryUntil) state.retryUntil = result.retryUntil;
      else {
        const d = new Date(now);
        const diasAteSegunda = ((8 - d.getUTCDay()) % 7) || 7;
        state.retryUntil = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diasAteSegunda);
      }
      console.log(`cota (429) por ${state.quotaStreak} execuções seguidas — pausando chamadas até ${new Date(state.retryUntil).toISOString()}`);
    } else {
      console.log(`cota (429) tentativa ${state.quotaStreak}/3 — tentará novamente na próxima execução`);
    }
  } else {
    delete state.quotaStreak;
    delete state.retryUntil;
  }

  let r2Resumo = 'R2: sem credenciais';
  if (ctx.r2) {
    const vazias = new Set(result.rows.filter((r) => r.status === 'ok' && r.seen === 0).map((r) => r.point));
    const publicaveis = new Map([...result.flightsByPoint].filter(([p]) => !vazias.has(p)));
    const { indice, falhas } = await publicarNoR2(ctx.r2, publicaveis, now, ATTRIBUTION, state.indiceR2, AREAS);
    state.indiceR2 = indice;
    r2Resumo = `R2: ${publicaveis.size - falhas.filter((f) => !f.includes('indice') && !f.startsWith('histórico')).length}/${result.flightsByPoint.size} regiões enviadas`;
    const trilhas = await publicarTrilhas(ctx, publicaveis, now);
    r2Resumo += ` · trilhas: ${trilhas.ok}/${publicaveis.size} regiões (${trilhas.voos} voos, ${trilhas.ms} ms)`;
    falhas.push(...trilhas.falhas);
    if (vazias.size) r2Resumo += ` · sem aviões na resposta (mantidas): ${[...vazias].join(', ')}`;
    if (falhas.length) r2Resumo += `\nERROS R2:\n${falhas.join('\n')}`;
  }

  // grava o que é novo (mesmo formato de scripts/run.mjs)
  const novosWatch = all("SELECT * FROM watch WHERE status != 'active'").filter((w) => !ctx.finished.has(`${w.hex}|${w.first_ts}`));
  const lines = [
    ...all('SELECT * FROM runs WHERE id > ?', ctx.maxRun).map((r) => ({ k: 'run', ...r })),
    ...all('SELECT * FROM point_stats WHERE run_id > ?', ctx.maxRun).map((r) => ({ k: 'ps', ...r })),
    ...novosWatch.map((w) => ({ k: 'watch', ...w })),
  ];
  const day = new Date(now - 3 * 3600000).toISOString().slice(0, 10);
  if (lines.length) fs.appendFileSync(path.join(ctx.dataDir, `${day}.ndjson`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  for (const w of novosWatch) ctx.finished.add(`${w.hex}|${w.first_ts}`);
  ctx.maxRun = all('SELECT COALESCE(MAX(id), 0) AS m FROM runs')[0].m;
  fs.writeFileSync(ctx.LITE, JSON.stringify(env.snapshotsLite));
  fs.writeFileSync(ctx.ACTIVE, JSON.stringify(all("SELECT * FROM watch WHERE status = 'active'")));

  const publish = forcePublish || !state.lastPublish || now - state.lastPublish >= PUBLISH_EVERY_MS;
  if (publish && ctx.outDir) {
    fs.mkdirSync(ctx.outDir, { recursive: true });
    const stats = await computeStats(env, 14, now);
    fs.writeFileSync(path.join(ctx.outDir, 'index.html'), renderStats(stats, { json: 'stats.json', flights: 'flights.json' }));
    fs.writeFileSync(path.join(ctx.outDir, 'stats.json'), JSON.stringify(stats));
    const flights = await (await flightsResponse(env, new URL('https://local/flights'))).text();
    fs.writeFileSync(path.join(ctx.outDir, 'flights.json'), flights);
    state.lastPublish = now;
  }
  fs.writeFileSync(ctx.STATE, JSON.stringify(state));

  if (validar) {
    try {
      await validar(result.flightsByPoint, now);
    } catch (erro) {
      console.warn('Falha na validação de voos:', erro.message);
    }
  }

  const pts = result.rows.map((r) => `${r.point}: ${r.status} ${r.coherent}/${r.airborne}`).join(' · ');
  if (ctx.vrs) console.log(`rotas: base VRS · ${ctx.vrs.stats.asked} indicativos · ${ctx.vrs.stats.found} com rota · ${ctx.vrs.stats.notAirline} sem formato de companhia · ${ctx.vrs.stats.missingAirport} com aeroporto desconhecido`);
  if (result.failures?.length) console.log('ERROS:\n' + result.failures.join('\n'));
  console.log(`chamadas ao adsb.lol: ${result.metered} nesta coleta · ${orcamento.semana + result.metered} em 7 dias · ${orcamento.dia + result.metered} em 24 h`);
  console.log(`coleta ${result.runId} · rotas ${result.routeCalls} chamadas · erros ${result.errors}\n${pts}\npainel: ${publish ? 'gerado' : 'não'}\n${r2Resumo}`);
  return result;
}
