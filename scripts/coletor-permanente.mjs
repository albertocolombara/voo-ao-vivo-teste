// Coletor em processo permanente (serviço termi-coletor na VM da Oracle).
// Carrega o histórico e a base de rotas uma vez e coleta nos mesmos horários do timer antigo
// (:00, :15, :30 e :45 UTC). Ver src/rodada.mjs.
//
// Variáveis: as mesmas de scripts/run.mjs (DATA_DIR, OUT_DIR, STANDING_DATA_DIR, ADSBLOL_KEY, R2_*,
// ADSBLOL_TETO_SEMANA, ADSBLOL_TETO_DIA) e, para a validação de voos:
//   TERMI_VALIDAR_MODULO  caminho do validar.mjs (ex.: /opt/termi/validacao-voos/validar.mjs)
//   TERMI_VALIDACAO_DIR   pasta de saída da validação
//   TERMI_INICIO_VALIDACAO data ISO a partir da qual validar
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { carregar, executar } from '../src/rodada.mjs';

const INTERVALO = 15 * 60000;
const ATRASO = 5000; // alguns segundos depois da virada, como o timer antigo

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const t0 = Date.now();
const ctx = carregar({
  root,
  dataDir: process.env.DATA_DIR || path.join(root, 'data'),
  outDir: process.env.OUT_DIR || path.join(root, 'public'),
  sdDir: process.env.STANDING_DATA_DIR || path.join(root, 'standing-data'),
  adsbKey: process.env.ADSBLOL_KEY || '',
  // A base inteira do VRS fica na memória (~150 MB): a coleta não lê o disco para achar rotas.
  precarregarRotas: process.env.TERMI_PRECARREGAR_ROTAS !== '0',
});
console.log(`coletor permanente: histórico e rotas carregados em ${Date.now() - t0} ms (${ctx.maxRun} coletas, ${ctx.posicoes.posicoes} posições em ${ctx.posicoes.pernas} pernas, ${Math.round(process.memoryUsage().rss / 1048576)} MB)`);

let validar = null;
if (process.env.TERMI_VALIDAR_MODULO && process.env.TERMI_VALIDACAO_DIR) {
  const inicio = Date.parse(process.env.TERMI_INICIO_VALIDACAO || '1970-01-01');
  const { validarRodada } = await import(process.env.TERMI_VALIDAR_MODULO);
  validar = (voos, agora) => (agora >= inicio ? validarRodada(voos, agora, process.env.TERMI_VALIDACAO_DIR) : null);
  console.log('coletor permanente: validação de voos ligada');
}

let parar = false;
let acordar = null;
for (const sinal of ['SIGTERM', 'SIGINT']) {
  process.on(sinal, () => {
    parar = true;
    console.log(`coletor permanente: ${sinal} recebido, encerrando depois da coleta em andamento`);
    acordar?.();
  });
}
const dormir = (ms) => new Promise((ok) => {
  const t = setTimeout(ok, ms);
  acordar = () => { clearTimeout(t); ok(); };
});

while (!parar) {
  const proxima = Math.floor(Date.now() / INTERVALO) * INTERVALO + INTERVALO + ATRASO;
  await dormir(proxima - Date.now());
  if (parar) break;
  const agora = Date.now();
  try {
    await executar(ctx, agora, { validar });
  } catch (e) {
    console.error(`coleta falhou: ${e?.stack || e}`);
  }
  const mem = process.memoryUsage();
  console.log(`memória: ${Math.round(mem.rss / 1048576)} MB (heap ${Math.round(mem.heapUsed / 1048576)} MB) · posições: ${ctx.posicoes.posicoes} em ${ctx.posicoes.pernas} pernas · coleta em ${Math.round((Date.now() - agora) / 1000)} s`);
}
process.exit(0);
