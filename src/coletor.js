// Coletor: roda a cada minuto (agendador da Cloudflare). Cada fonte é lida e guardada SEPARADA, com tempo máximo próprio:
// se uma fonte falha ou demora, as outras seguem e a tela mostra o último dado bom daquela fonte (com a hora da última leitura).
import { coletarSympla, eventosAbertosCache } from './fontes/sympla.js';
import { coletarZigIngressos } from './fontes/zig_ingressos.js';
import { coletarZigBar } from './fontes/zig_bar.js';
import { coletarUgo, classificarGeneroPorNome } from './fontes/ugo.js';
import { montarConsolidado, nomeEventoPadrao } from './consolidado.js';
import { somarDias, diaSemana } from './util.js';
import { envComTokens } from './auth.js';

const FONTES = ['sympla', 'zig_ingressos', 'zig_bar', 'ugo'];
const SYMPLA_CAMPOS_UGO = ['sympla_entradas', 'sympla_entradas_f', 'sympla_entradas_m', 'sympla_entradas_sem_genero',
  'sympla_cortesia_entradas', 'sympla_cortesia_f', 'sympla_cortesia_m', 'sympla_cortesia_sem_genero', 'horas_sympla'];

// Janelas de evento por dia da semana (0 = domingo). Segunda a quarta só existem como noite extra marcada no calendário (pt_noites).
const JANELAS = { 0: [19, 4], 4: [20, 5], 5: [20, 5], 6: [20, 5] };
const JANELA_EXTRA = [20, 5];

// "Agora" em horário de Brasília (UTC-3, sem horário de verão), como partes de data.
export function agoraBR(ms) {
  const d = new Date((ms || Date.now()) - 3 * 3600e3);
  return { dia: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), minuto: d.getUTCMinutes() };
}

// Decide o que fazer agora: { modo: 'evento'|'standby'|'off', dia }.
export function decidirModo(agora, extras, fechadas) {
  fechadas = fechadas || new Set();
  const janela = (dia) => fechadas.has(dia) ? null : (JANELAS[diaSemana(dia)] || (extras.has(dia) ? JANELA_EXTRA : null)); // quinta a domingo têm janela própria; o resto só se estiver no calendário
  const hoje = agora.dia, ontem = somarDias(hoje, -1);
  const jh = janela(hoje), jo = janela(ontem);
  if (jh && agora.min >= jh[0] * 60) return { modo: 'evento', dia: hoje };
  if (jo && agora.min < jo[1] * 60) return { modo: 'evento', dia: ontem };
  if (jh && agora.min >= 14 * 60) return { modo: 'standby', dia: hoje }; // dia de evento, antes da abertura: só venda antecipada mudando
  return { modo: 'off', dia: hoje };
}

// A data é uma noite de evento? (quinta a domingo, ou noite extra marcada; nunca uma noite fechada)
export function ehNoiteDeEvento(dia, cal) { return !cal.fechadas.has(dia) && !!(JANELAS[diaSemana(dia)] || cal.extras.has(dia)); }

async function lerFontes(db, dia) {
  const rows = await db.sel('pt_fontes', { noite: 'eq.' + dia });
  const m = {};
  for (const r of rows || []) m[r.fonte] = r;
  return m;
}

async function gravarFonte(db, dia, fonte, antes, resultado, erro) {
  const agora = new Date().toISOString();
  const linha = { noite: dia, fonte, tentativa_em: agora };
  if (erro) { linha.erro = String(erro).slice(0, 300); linha.dados = (antes && antes.dados) || {}; linha.atualizado_em = (antes && antes.atualizado_em) || null; }
  else { linha.erro = ''; linha.dados = resultado; linha.atualizado_em = agora; }
  await db.ins('pt_fontes', [linha], { upsert: true, conflito: 'noite,fonte' });
}

// Lê uma fonte e guarda. Nunca lança: erro de uma fonte vira "erro" naquela fonte e o dado anterior continua valendo.
async function atualizarFonte(env, db, dia, fonte, antes, hashes) {
  try {
    let r;
    if (fonte === 'sympla') r = await coletarSympla(env, db, dia);
    else if (fonte === 'zig_ingressos') {
      r = await coletarZigIngressos(env, dia);
      // o token da SuperTicket aponta para o evento atual do dia da semana: em noite já passada ele pode devolver "zero". Nunca troca um valor bom por zero.
      // ...salvo se o que está guardado veio de OUTRO evento (token trocado na semana): aí o zero do token certo vale.
      const ev = antes && antes.dados && String(antes.dados.evento_nome || '').match(/(\d{1,2})\/(\d{1,2})/);
      const outroEvento = ev && (ev[1].padStart(2, '0') + '/' + ev[2].padStart(2, '0')) !== (dia.slice(8, 10) + '/' + dia.slice(5, 7));
      if (r.semVendas && !outroEvento && antes && antes.dados && antes.dados.ingressos_emitidos > 0) return { ok: true, mantido: true };
    } else if (fonte === 'zig_bar') r = await coletarZigBar(env, dia);
    else if (fonte === 'ugo') {
      r = await coletarUgo(env, db, dia, hashes);
      if (r.aviso_ingressos_sympla && antes && antes.dados) for (const k of SYMPLA_CAMPOS_UGO) if (antes.dados[k] !== undefined) r[k] = antes.dados[k];
    }
    if (r && r.semEvento) { await gravarFonte(db, dia, fonte, antes, r, null); return { ok: true, semEvento: true }; }
    await gravarFonte(db, dia, fonte, antes, r, null);
    return { ok: true };
  } catch (e) {
    // token de outro evento: apaga o que veio dele (não pode continuar valendo como se fosse desta noite)
    if (e && e.eventoErrado) { await db.ins('pt_fontes', [{ noite: dia, fonte, tentativa_em: new Date().toISOString(), erro: String(e.message).slice(0, 300), dados: {}, atualizado_em: null }], { upsert: true, conflito: 'noite,fonte' }).catch(() => {}); return { ok: false, erro: e.message }; }
    await gravarFonte(db, dia, fonte, antes, null, (e && e.message) || e).catch(() => {});
    return { ok: false, erro: (e && e.message) || String(e) };
  }
}

// Junta o que está guardado das 4 fontes e grava o painel da noite (pt_painel).
// Saídas contadas pelos seguranças no Sistema Porta (tabelas pp_*, mesmo banco). Só leitura; se falhar, o painel segue sem elas.
async function saidasDaPorta(db, dia) {
  try {
    const n = await db.sel('pp_noites', { select: 'id', dia: 'eq.' + dia, treino: 'eq.false' });
    if (!n || !n[0]) return null;
    let f = 0, m = 0, off = 0;
    for (let i = 0; i < 20; i++) {
      const p = await db.sel('pp_entradas', { select: 'tipo', noite_id: 'eq.' + n[0].id, desfeita_em: 'is.null', tipo: 'in.(saida_f,saida_m)', order: 'id.asc', limit: 1000, offset: off });
      for (const x of p || []) { if (x.tipo === 'saida_f') f++; else m++; }
      if (!p || p.length < 1000) break;
      off += 1000;
    }
    return { f, m, total: f + m };
  } catch (e) { return null; }
}

// Entradas que só o Sistema Porta conhece (a catraca/UGO, a Sympla e a Zig não registraram):
//  - qualquer nome validado no Sistema Porta sem registro de catraca/Sympla (lista subida à mão, lista UGO ou ingresso Sympla
//    validado na porta em vez da catraca, cortesia autorizada na porta);
//  - contador de entrada (F+/M+, sem nome).
// Ficam de fora (já contam por outra fonte): quem a carga marcou como entrou pela catraca/Sympla, venda na porta e quem pagou na Zig.
async function entradasSoDaPorta(db, dia) {
  try {
    const noites = await db.sel('pp_noites', { select: 'id', dia: 'eq.' + dia, treino: 'eq.false' });
    if (!noites || !noites.length) return null;
    const ids = noites.map((n) => n.id).join(',');
    const todas = async (tabela, f) => { const r = []; for (let off = 0, i = 0; i < 30; i++, off += 1000) { const p = await db.sel(tabela, Object.assign({ order: 'id.asc', limit: 1000, offset: off }, f)); r.push(...(p || [])); if (!p || p.length < 1000) break; } return r; };
    const ents = await todas('pp_entradas', { select: 'id,pessoa_id,tipo', noite_id: 'in.(' + ids + ')', desfeita_em: 'is.null' });
    const pagos = new Set((await todas('pp_pagamentos', { select: 'id,pessoa_id', noite_id: 'in.(' + ids + ')' })).map((x) => x.pessoa_id));
    const r = { total: 0, f: 0, m: 0, lista: 0, cortesia: 0, contador: 0, nomes_lista: 0 };
    const manuais = await todas('pp_pessoas', { select: 'id,origem', noite_id: 'in.(' + ids + ')', fonte: 'eq.manual' }); // nomes da lista subida à mão na porta (sem cortesia)
    r.nomes_lista = manuais.filter((x) => x.origem !== 'cortesia').length;
    const pids = [...new Set(ents.filter((e) => e.pessoa_id).map((e) => e.pessoa_id))];
    const pessoas = new Map();
    for (let k = 0; k < pids.length; k += 150) {
      const p = await db.sel('pp_pessoas', { select: 'id,nome,fonte,origem,entrou_fonte', id: 'in.(' + pids.slice(k, k + 150).join(',') + ')' });
      for (const x of p || []) pessoas.set(x.id, x);
    }
    for (const x of ents) if (x.tipo === 'entrada_f' || x.tipo === 'entrada_m') { r.contador++; r.total++; if (x.tipo === 'entrada_f') r.f++; else r.m++; }
    for (const id of pids) {
      const p = pessoas.get(id);
      if (!p || p.entrou_fonte || pagos.has(id) || p.origem === 'venda_porta' || p.origem === 'bilheteria') continue;
      r.total++;
      if (p.origem === 'cortesia') r.cortesia++; else r.lista++;
      const g = /\(\+\d\)/.test(p.nome || '') ? '' : classificarGeneroPorNome(p.nome); // acompanhante (+1): gênero desconhecido
      if (g === 'F') r.f++; else if (g === 'M') r.m++;
    }
    return r;
  } catch (e) { return null; }
}

// Na casa agora. Fonte principal: a lotação ao vivo da UGO (entradas dos tablets, saídas do contador da porta, por gênero;
// quem sai e volta conta de novo, então entradas − saídas = dentro). Sem ela, vale entradas do painel − saídas
// (a maior entre o relatório da UGO e o contador do Sistema Porta, sem somar: medem as mesmas pessoas).
export async function aplicarSaidas(db, dia, painel, ugo) {
  const u = ugo || {};
  const o = u.ocupacao;
  if (o) {
    // Entradas = a mesma conta do resto da tela (Sympla + Zig + cortesia + Sistema Porta = pessoas_na_casa). Da UGO vêm só as SAÍDAS (contador da porta) e a hora.
    painel.entradas_total = painel.pessoas_na_casa || 0;
    painel.entradas_feminino = painel.na_casa_feminino || 0; painel.entradas_masculino = painel.na_casa_masculino || 0;
    painel.saidas_total = o.sairam_f + o.sairam_m;
    painel.saidas_feminino = o.sairam_f; painel.saidas_masculino = o.sairam_m;
    painel.na_casa_agora = Math.max(0, painel.entradas_total - painel.saidas_total);
    painel.na_casa_agora_feminino = Math.max(0, painel.entradas_feminino - o.sairam_f);
    painel.na_casa_agora_masculino = Math.max(0, painel.entradas_masculino - o.sairam_m);
    painel.na_casa_agora_sem_genero = Math.max(0, painel.na_casa_agora - painel.na_casa_agora_feminino - painel.na_casa_agora_masculino);
    painel.saidas_fonte = 'ugo_ao_vivo';
    painel.ocupacao_em = o.calculado_em || '';
    painel.lotacao_maxima = o.lotacao_maxima; painel.minimo_feminino = o.minimo_feminino;
    return;
  }
  const su = { f: u.saidas_ugo_f || 0, m: u.saidas_ugo_m || 0, total: u.saidas_ugo || 0 };
  const sp = await saidasDaPorta(db, dia);
  const usa = sp && sp.total > su.total ? sp : su;
  const entradas = painel.pessoas_na_casa || 0;
  painel.entradas_total = entradas;
  painel.entradas_feminino = painel.na_casa_feminino || 0; painel.entradas_masculino = painel.na_casa_masculino || 0;
  painel.saidas_total = usa.total;
  painel.saidas_feminino = usa.f; painel.saidas_masculino = usa.m;
  painel.saidas_fonte = !usa.total ? '' : (usa === sp ? 'porta' : 'ugo');
  painel.na_casa_agora = Math.max(0, entradas - usa.total);
  painel.na_casa_agora_feminino = Math.max(0, painel.entradas_feminino - usa.f);
  painel.na_casa_agora_masculino = Math.max(0, painel.entradas_masculino - usa.m);
  painel.saidas_ugo_detectada = u.campo_saida_ugo || '';
  painel.saidas_porta_lida = sp !== null;
}

export async function consolidarNoite(db, dia) {
  const f = await lerFontes(db, dia);
  const d = (n) => (f[n] && f[n].dados) || null;
  let nomeEvento = '';
  try { const nn = await db.sel('pt_noites', { select: 'evento', dia: 'eq.' + dia }); if (nn && nn[0]) { const x = String(nn[0].evento || '').trim(); nomeEvento = /^BOSQUE\s*-/i.test(x) ? x : nomeEventoPadrao(dia); } } catch (e) { /* sem calendário */ }
  const painel = montarConsolidado(dia, d('sympla'), d('zig_ingressos'), d('zig_bar'), d('ugo'), nomeEvento);
  const frescor = {};
  for (const n of FONTES) frescor[n] = f[n] ? { atualizado_em: f[n].atualizado_em, tentativa_em: f[n].tentativa_em, erro: f[n].erro || '' } : null;
  painel.fontes = frescor;
  const xp = await entradasSoDaPorta(db, dia);
  if (xp) painel.origem_sistema_porta_lista_nomes = xp.nomes_lista;
  if (xp && xp.total) {
    painel.origem_sistema_porta = xp.total; painel.origem_sistema_porta_f = xp.f; painel.origem_sistema_porta_m = xp.m;
    painel.origem_sistema_porta_lista = xp.lista; painel.origem_sistema_porta_cortesia = xp.cortesia; painel.origem_sistema_porta_contador = xp.contador;
    painel.pessoas_na_casa = (painel.pessoas_na_casa || 0) + xp.total;
    painel.na_casa_feminino = (painel.na_casa_feminino || 0) + xp.f; painel.na_casa_masculino = (painel.na_casa_masculino || 0) + xp.m;
  }
  try { const somaH = Object.values(painel.entradas_por_hora || {}).reduce((a, v) => a + (Number(v) || 0), 0); painel.entradas_sem_horario = Math.max(0, (painel.pessoas_na_casa || 0) - somaH); } catch (e) { /* sem conferência de horário */ }
  try { await aplicarSaidas(db, dia, painel, d('ugo')); } catch (e) { /* sem saídas */ }
  // correção manual da bilheteria (estorno etc.): a Annie informa o total certo na administração; a porta fica com a diferença para a Sympla
  try {
    const c = await db.sel('pt_config', { select: 'valor', chave: 'eq.correcao_bilheteria_' + dia });
    const v = c && c[0] ? Number(c[0].valor) : NaN;
    if (isFinite(v) && v >= 0) {
      painel.bilheteria_original = painel.bilheteria_total;
      painel.bilheteria_total = v;
      painel.bilheteria_porta = Math.max(0, v - (painel.bilheteria_sympla || 0));
      painel.bilheteria_corrigida = true;
    }
  } catch (e) { /* sem correção */ }
  const agora = new Date().toISOString();
  painel.atualizado_em = agora;
  await db.ins('pt_painel', [{ noite: dia, dados: painel, atualizado_em: agora }], { upsert: true, conflito: 'noite' });
  return painel;
}

// Lê as 4 fontes da noite `dia` (em paralelo, cada uma com o seu tempo máximo) e consolida.
// `agoraMs` e `minimo` permitem respeitar o intervalo de 1–2 min da UGO.
export async function coletarNoite(env, db, dia, opcoes) {
  const o = opcoes || {};
  env = await envComTokens(env, db); // tokens colados na tela de admin valem mais que as variáveis antigas
  const antes = await lerFontes(db, dia);
  const hashes = antes.sympla && antes.sympla.dados && antes.sympla.dados.hash_emails_pagos
    ? { pagos: antes.sympla.dados.hash_emails_pagos, cortesia: antes.sympla.dados.hash_emails_cortesia, semLista: antes.sympla.dados.hash_pedidos_sem_lista || [], idsPedidos: antes.sympla.dados.ids_pedidos || [], idsIngressos: antes.sympla.dados.ids_ingressos || [] } : null;
  const agora = Date.now();
  const pular = (fonte, segundos) => !o.forcar && antes[fonte] && antes[fonte].tentativa_em && (agora - new Date(antes[fonte].tentativa_em).getTime()) < segundos * 1000;

  const quais = o.fontes || FONTES;
  const resultados = {};
  // Leitura forçada: Sympla primeiro, para a UGO cruzar com os e-mails (hash) desta mesma leitura.
  let h = hashes;
  if (o.forcar && quais.includes('sympla')) {
    resultados.sympla = await atualizarFonte(env, db, dia, 'sympla', antes.sympla, null);
    const novo = await lerFontes(db, dia);
    const d = novo.sympla && novo.sympla.dados;
    if (d && d.hash_emails_pagos) h = { pagos: d.hash_emails_pagos, cortesia: d.hash_emails_cortesia, semLista: d.hash_pedidos_sem_lista || [], idsPedidos: d.ids_pedidos || [], idsIngressos: d.ids_ingressos || [] };
  }
  return coletarRestante(env, db, dia, antes, quais.filter((n) => !resultados[n]), h, pular, resultados);
}

async function coletarRestante(env, db, dia, antes, quais, hashes, pular, resultados) {
  await Promise.all(quais.map(async (fonte) => {
    if (fonte === 'ugo' && pular('ugo', 100)) { resultados.ugo = { ok: true, pulada: 'intervalo da UGO' }; return; }
    resultados[fonte] = await atualizarFonte(env, db, dia, fonte, antes[fonte], hashes);
  }));
  const painel = await consolidarNoite(db, dia);
  return { painel, resultados };
}

// Chamado pelo agendador a cada minuto.
// Calendário marcado no admin: noites extras (ativa) e noites fechadas (ativa = false; valem também para quinta a domingo).
export async function calendarioDb(db) {
  const extras = new Set(), fechadas = new Set();
  try { for (const x of (await db.sel('pt_noites', { select: 'dia,ativa' })) || []) (x.ativa ? extras : fechadas).add(x.dia); } catch (e) { /* sem calendário: só as noites normais */ }
  return { extras, fechadas };
}
export async function rodarAgendado(env, db) {
  const agora = agoraBR();
  const cal = await calendarioDb(db);
  const dec = decidirModo(agora, cal.extras, cal.fechadas);
  if (dec.modo === 'off') return { modo: 'off' };
  if (dec.modo === 'standby' && agora.minuto % 30 !== 0) return { modo: 'standby', pulou: true }; // standby: 1 leitura a cada 30 min

  // trava simples: se a leitura anterior ainda não terminou (menos de 90 s), esta passa a vez
  const chave = 'trava_coleta';
  try {
    const t = await db.sel('pt_config', { select: 'valor', chave: 'eq.' + chave });
    if (t && t[0] && Date.now() - Number(t[0].valor) < 90000) return { modo: dec.modo, pulou: 'leitura anterior em andamento' };
    await db.ins('pt_config', [{ chave, valor: String(Date.now()), atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' });
  } catch (e) { /* sem trava: segue */ }

  const r = await coletarNoite(env, db, dec.dia, {});
  return { modo: dec.modo, dia: dec.dia, resultados: r.resultados };
}

// ---------- noites que ainda vão acontecer: venda antecipada e lista, de hora em hora ----------
const NOITES_A_FRENTE = 3; // ex.: na quinta já aparecem sexta, sábado e domingo
export function proximasNoites(agora, cal, modoAtual) {
  const saida = [];
  for (let i = 0; i <= NOITES_A_FRENTE; i++) {
    const dia = somarDias(agora.dia, i);
    if (cal.fechadas.has(dia)) continue;
    if (!(JANELAS[diaSemana(dia)] || cal.extras.has(dia))) continue;
    if (modoAtual && modoAtual.modo !== 'off' && modoAtual.dia === dia) continue; // a noite em andamento já tem a leitura própria
    saida.push(dia);
  }
  return saida;
}
// Noites mais distantes (além das próximas 3) que têm evento aberto na Sympla: só a venda antecipada, poucas por rodada.
const HORIZONTE_FUTURAS = 120, POR_RODADA_FUTURAS = 3, VELHA_FUTURAS_MS = 3 * 3600e3;
export async function rodarFuturas(env, db) {
  if (!env.SYMPLA_TOKEN) return { pulou: 'sem token da Sympla' };
  const agora = agoraBR(), cal = await calendarioDb(db), modo = decidirModo(agora, cal.extras, cal.fechadas);
  const proximas = new Set(proximasNoites(agora, cal, modo));
  const limite = somarDias(agora.dia, HORIZONTE_FUTURAS);
  const { itens } = await eventosAbertosCache(env.SYMPLA_TOKEN, db, somarDias(agora.dia, 1));
  const datas = [...new Set(itens.map((e) => e.inicio.substring(0, 10)))].filter((d) => d > agora.dia && d <= limite && !proximas.has(d) && !cal.fechadas.has(d) && !(modo && modo.modo !== 'off' && modo.dia === d)).sort();
  if (!datas.length) return { dias: [] };
  const existentes = {};
  try { for (const x of (await db.sel('pt_painel', { select: 'noite,atualizado_em', noite: 'in.(' + datas.join(',') + ')' })) || []) existentes[x.noite] = new Date(x.atualizado_em).getTime(); } catch (e) { return { pulou: 'sem acesso ao painel' }; }
  const fila = datas.filter((d) => !existentes[d] || Date.now() - existentes[d] > VELHA_FUTURAS_MS)
    .sort((a, b) => (existentes[a] || 0) - (existentes[b] || 0) || (a > b ? 1 : -1)).slice(0, POR_RODADA_FUTURAS);
  const resultados = {};
  for (const dia of fila) {
    try { resultados[dia] = (await coletarNoite(env, db, dia, { forcar: true, fontes: ['sympla'] })).resultados; }
    catch (e) { resultados[dia] = { erro: String((e && e.message) || e).slice(0, 120) }; }
  }
  return { dias: fila, resultados };
}
export async function rodarAntecipado(env, db) {
  const agora = agoraBR();
  const cal = await calendarioDb(db);
  let dias = proximasNoites(agora, cal, decidirModo(agora, cal.extras, cal.fechadas));
  if (!dias.length) return { dias: [] };
  if (agora.minuto !== 0) {
    // fora da virada da hora só lê as noites que ainda não têm painel (primeira leitura, sem esperar a próxima hora)
    let ja = new Set();
    try { ja = new Set(((await db.sel('pt_painel', { select: 'noite' })) || []).map((x) => x.noite)); } catch (e) { return { pulou: 'só na virada da hora' }; }
    dias = dias.filter((d) => !ja.has(d));
    if (!dias.length) return { pulou: 'só na virada da hora' };
  }
  try {
    const t = await db.sel('pt_config', { select: 'valor', chave: 'eq.trava_antecipado' });
    if (t && t[0] && Date.now() - Number(t[0].valor) < 600000) return { pulou: 'rodada anterior ainda em andamento' };
    await db.ins('pt_config', [{ chave: 'trava_antecipado', valor: String(Date.now()), atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' });
  } catch (e) { /* sem trava: segue */ }
  const resultados = {};
  for (const dia of dias) {
    try { resultados[dia] = (await coletarNoite(env, db, dia, { forcar: true, fontes: ['sympla', 'ugo'] })).resultados; }
    catch (e) { resultados[dia] = { erro: String((e && e.message) || e) }; }
  }
  return { dias, resultados };
}
