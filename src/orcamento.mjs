// Orçamento de chamadas ao adsb.lol.
// Limites da chave: 5.000 por semana e 1.000 por dia (entre outros). Em dez/2026 o limite
// semanal estourou porque cada execução da coleta não sabia quantas chamadas as outras já
// tinham feito. Aqui cada execução registra as chamadas em state.json, por hora, e antes de
// coletar confere a janela móvel de 7 dias e a de 24 h.
//
// A janela móvel é mais rígida que a semana de calendário: se ela fica abaixo do teto,
// qualquer semana de segunda a domingo também fica.
// Quando o teto chega perto, a coleta é pulada; as horas mais antigas saem da janela e a
// coleta volta sozinha. Na prática, o ritmo se ajusta para caber no teto.

const HORA = 3_600_000;
const DIA = 24 * HORA;
const SEMANA = 7 * DIA;

export function limites(env = process.env) {
  const numero = (nome, padrao) => {
    const v = Number(env[nome]);
    return Number.isFinite(v) && v > 0 ? v : padrao;
  };
  // Tetos com folga abaixo dos limites da chave (5.000 e 1.000).
  return { semana: numero('ADSBLOL_TETO_SEMANA', 4600), dia: numero('ADSBLOL_TETO_DIA', 900) };
}

const inicioDaHora = (ts) => Math.floor(ts / HORA) * HORA;

function soma(registro, desde) {
  let total = 0;
  for (const [hora, n] of Object.entries(registro || {})) if (Number(hora) + HORA > desde) total += n;
  return total;
}

export function usadas(state, agora) {
  const r = state.chamadasAdsb;
  return { semana: soma(r, agora - SEMANA), dia: soma(r, agora - DIA) };
}

// Pode fazer `previstas` chamadas agora?
export function decidir(state, agora, previstas, teto = limites()) {
  const u = usadas(state, agora);
  if (u.semana + previstas > teto.semana) {
    return { permitir: false, motivo: `teto semanal: ${u.semana} chamadas em 7 dias (+${previstas} passaria de ${teto.semana})`, ...u };
  }
  if (u.dia + previstas > teto.dia) {
    return { permitir: false, motivo: `teto diário: ${u.dia} chamadas em 24 h (+${previstas} passaria de ${teto.dia})`, ...u };
  }
  return { permitir: true, motivo: null, ...u };
}

// Registra chamadas feitas (todas as enviadas, inclusive as recusadas com 429) e descarta
// horas com mais de 8 dias.
export function registrar(state, agora, n) {
  const r = (state.chamadasAdsb ||= {});
  if (n > 0) {
    const h = inicioDaHora(agora);
    r[h] = (r[h] || 0) + n;
  }
  for (const hora of Object.keys(r)) if (Number(hora) < agora - SEMANA - DIA) delete r[hora];
  return state;
}

// Primeira execução com o orçamento: reconstrói o registro dos últimos 8 dias a partir do
// histórico de coletas (tabela runs, coluna metered_calls), para não começar do zero.
export function reconstruir(state, runs, agora) {
  if (state.chamadasAdsb) return false;
  state.chamadasAdsb = {};
  for (const { ts, metered_calls: n } of runs) if (ts >= agora - SEMANA - DIA) registrar(state, ts, n);
  registrar(state, agora, 0);
  return true;
}
