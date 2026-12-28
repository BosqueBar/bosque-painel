// Rotas da tela e da administração (acesso por pessoa). Respostas em JSON; nada de dado pessoal em log.
import { MODELOS, ehSocio, ehAdmin, novaChaveLink, hashLink, pinAleatorio, pinValido, hashPin, conferePin, criarCookie, cookieSair,
  pessoaDaSessao, podeVerNoite, permissoes, filtrarPainel, guardarTokenZig, guardarTokenIngresso, guardarLink, lerLink, marcarProvisorio, ehProvisorio, PROV, aguardaTroca, lerTokens, DIAS_TOKEN, rotuloAparelho, envComTokens } from './auth.js';
import { agoraBR, decidirModo, calendarioDb } from './coletor.js';
import { somarDias, diaSemana } from './util.js';
import { converterLinha } from './historico.js';
import { noitesParaRefazer, noitesAnteriores, lerConferido, enviarParaPlanilha, exportarConfigurado } from './exportar.js';
import { eventosDaData, eventosAbertosCache, idsGuardados, eventoPorId, varreduraSympla } from './fontes/sympla.js';
import { coletarNoite, consolidarNoite, rodarFuturas } from './coletor.js';
import { coletarZigBar } from './fontes/zig_bar.js';

const json = (obj, status, extra) => new Response(JSON.stringify(obj), {
  status: status || 200,
  headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {})
});
const DATA = /^\d{4}-\d{2}-\d{2}$/;
const BLOQUEIO_FIM = '2099-12-31T00:00:00Z';

function chaveTeste(url, env) { // chave de EMERGÊNCIA: só serve para recriar o acesso da administradora (/api/admin/iniciar). Guardar em segredo.
  const c = url.searchParams.get('chave') || '', k = String(env.TESTE_CHAVE || '');
  if (!k || c.length !== k.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= c.charCodeAt(i) ^ k.charCodeAt(i);
  return d === 0;
}
async function corpo(request) { try { return await request.json(); } catch (e) { return {}; } }

export async function noiteAtual(db) {
  const agora = agoraBR();
  const cal = await calendarioDb(db);
  const dec = decidirModo(agora, cal.extras, cal.fechadas);
  return { hoje: dec.modo !== 'off' ? dec.dia : null, agora: agora.dia };
}

// ---------- resposta de pessoa (sem hashes) ----------
const publica = (p) => ({
  id: p.id, nome: p.nome, modelo: p.modelo, dias: p.dias || [], datas: p.datas || [],
  perm_contagem: p.perm_contagem, perm_bilheteria: p.perm_bilheteria, perm_bar: p.perm_bar,
  ativo: p.ativo, aguardando_troca: aguardaTroca(p), validade: p.validade, bloqueado: !!(p.bloqueado_ate && new Date(p.bloqueado_ate) > new Date()), criado_em: p.criado_em
});

function normalizar(d, atual) {
  const modelo = (d.modelo !== undefined ? d.modelo : (atual && atual.modelo)) || 'outro';
  if (!MODELOS[modelo] || modelo === 'admin' && !(atual && atual.modelo === 'admin')) throw new Error('Modelo inválido.');
  const base = MODELOS[modelo];
  const pick = (k, padrao) => (d[k] !== undefined ? d[k] : (atual ? atual[k] : padrao));
  const dias = (pick('dias', base.dias) || []).map(Number).filter((n) => n >= 0 && n <= 6);
  const datas = (pick('datas', []) || []).filter((x) => DATA.test(x));
  const out = {
    nome: String(pick('nome', '') || '').trim().slice(0, 80), modelo,
    dias: [...new Set(dias)], datas: [...new Set(datas)],
    perm_contagem: !!pick('perm_contagem', base.contagem),
    perm_bilheteria: !!pick('perm_bilheteria', base.bilheteria),
    perm_bar: !!pick('perm_bar', base.bar),
    validade: pick('validade', null) || null,
    ativo: pick('ativo', true) !== false
  };
  if (!out.nome) throw new Error('Informe o nome.');
  if (out.validade && !DATA.test(out.validade)) throw new Error('Validade inválida.');
  if (ehSocio(modelo)) out.perm_bar = false; // sócio de noite nunca vê o bar
  if (modelo === 'admin') { out.perm_contagem = out.perm_bilheteria = out.perm_bar = true; }
  return out;
}

// ---------- entrar / sair / eu ----------
async function entrar(request, env, db) {
  const b = await corpo(request);
  const k = String(b.k || ''), pin = String(b.pin || '');
  if (!k || !pinValido(pin)) return json({ erro: 'Digite os 6 números do PIN.' }, 400);
  const r = await db.sel('pt_pessoas', { chave_hash: 'eq.' + (await hashLink(k)) });
  const p = r && r[0];
  if (!p || !p.ativo) return json({ erro: 'Link inválido ou desativado. Peça um novo à Annie.' }, 403);
  if (p.bloqueado_ate && new Date(p.bloqueado_ate) > new Date()) return json({ erro: 'Acesso bloqueado por muitos erros de PIN. Peça à Annie para liberar.' }, 423);
  if (!(await conferePin(pin, p.pin_hash))) {
    const prov0 = aguardaTroca(p), antes = (p.erros_pin || 0) >= PROV ? p.erros_pin - PROV : Math.max(0, p.erros_pin || 0);
    const erros = antes + 1;
    const dados = { erros_pin: (prov0 ? PROV : 0) + erros };
    if (erros >= 5) dados.bloqueado_ate = BLOQUEIO_FIM;
    await db.upd('pt_pessoas', { id: 'eq.' + p.id }, dados);
    return json({ erro: erros >= 5 ? 'PIN errado 5 vezes: acesso bloqueado. Peça à Annie para liberar.' : 'PIN incorreto. Restam ' + (5 - erros) + ' tentativa(s).' }, 403);
  }
  if (p.validade && p.validade < agoraBR().dia) return json({ erro: 'Este acesso venceu.' }, 403);
  if (p.erros_pin > 0 && p.erros_pin !== PROV) await db.upd('pt_pessoas', { id: 'eq.' + p.id }, { erros_pin: aguardaTroca(p) ? PROV : 0 });
  const { hoje, agora } = await noiteAtual(db);
  await db.ins('pt_acessos', [{ pessoa_id: p.id, aparelho: await rotuloAparelho(request), noite: hoje || agora }]);
  const prov = !ehAdmin(p) && (aguardaTroca(p) || (await ehProvisorio(db, p.id)));
  const cookie = await criarCookie(env, p, new URL(request.url).protocol === 'https:', prov);
  return json({ ok: true, admin: ehAdmin(p), trocar_pin: prov }, 200, { 'Set-Cookie': cookie });
}

// A pessoa escolhe o próprio PIN (primeiro acesso, ou quando quiser)
async function trocarPin(request, env, db, p) {
  const b = await corpo(request);
  const pin = String(b.pin || '');
  if (!pinValido(pin)) return json({ erro: 'O PIN precisa ter 6 números.' }, 400);
  if (await conferePin(pin, p.pin_hash)) return json({ erro: 'Escolha um PIN diferente do atual.' }, 400);
  if (/^(\d)\1{5}$/.test(pin) || pin === '123456' || pin === '654321') return json({ erro: 'Esse PIN é fácil demais. Escolha outro.' }, 400);
  const novo = await db.upd('pt_pessoas', { id: 'eq.' + p.id }, { pin_hash: await hashPin(pin), erros_pin: 0, bloqueado_ate: null });
  await marcarProvisorio(db, p.id, false);
  const cookie = await criarCookie(env, novo[0], new URL(request.url).protocol === 'https:', false); // o PIN novo derruba a sessão antiga: entra de novo já com a nova
  return json({ ok: true, admin: ehAdmin(novo[0]) }, 200, { 'Set-Cookie': cookie });
}

// ---------- tela ----------
async function painelDaPessoa(request, url, env, db, p, legado) {
  const { hoje, agora } = await noiteAtual(db);
  const ref = hoje || somarDias(agora, -1); // noites depois disso ainda não começaram
  const perm = legado ? { contagem: true, bilheteria: true, bar: true } : permissoes(p);
  const pede = url.searchParams.get('noite') || '';
  let noite = pede;
  if (pede && !DATA.test(pede)) return json({ erro: 'Noite inválida.' }, 400);
  if (!noite) {
    const todas = ((await db.sel('pt_painel', { select: 'noite', order: 'noite.desc', limit: 250 })) || []).map((x) => x.noite).filter((n) => legado || podeVerNoite(p, n));
    if (hoje && todas.includes(hoje)) noite = hoje;
    else {
      const proximas = todas.filter((n) => n > ref).sort(); // a mais próxima que a pessoa pode ver
      noite = proximas[0] || todas.find((n) => n <= ref) || '';
    }
  }
  if (!noite) return json({ hoje: hoje || agora, noite: null, painel: null, sem_noite: true, nome: legado ? 'Teste' : p.nome, admin: legado || ehAdmin(p) });
  if (!legado && !podeVerNoite(p, noite)) return json({ erro: 'Seu acesso não inclui essa noite.' }, 403);
  const r = await db.sel('pt_painel', { select: 'dados', noite: 'eq.' + noite });
  if (!legado) await db.ins('pt_config', [{ chave: 'visto_' + p.id, valor: String(Date.now()), atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' }).catch(() => {});
  return json({ hoje: hoje || agora, ao_vivo: !!hoje && noite === hoje, proxima: noite > ref, noite, painel: filtrarPainel((r && r[0] && r[0].dados) || null, perm), nome: legado ? 'Teste' : p.nome, admin: legado || ehAdmin(p) });
}
async function noitesDaPessoa(db, p, legado) {
  const { hoje, agora } = await noiteAtual(db);
  const ref = hoje || somarDias(agora, -1);
  const r = await db.sel('pt_painel', { select: 'noite,evento:dados->>evento', order: 'noite.desc', limit: 400 });
  const todas = (r || []).filter((x) => legado || podeVerNoite(p, x.noite)).map((x) => ({ data: x.noite, evento: x.evento || '' }));
  // a noite em andamento (ou de hoje, depois das 14h) não é "passada": aparece em "Hoje"
  const domingo = domingoDaSemana(hoje || agora);
  return json({ hoje: todas.filter((x) => hoje && x.data === hoje), noites: todas.filter((x) => x.data <= ref && x.data !== hoje), proximas: todas.filter((x) => x.data > ref && x.data <= domingo).sort((a, b) => (a.data > b.data ? 1 : -1)), semana_ate: domingo });
}
// "Semana" = até domingo; "futuros" = a partir da segunda seguinte.
function domingoDaSemana(dia) { const d = diaSemana(dia); return somarDias(dia, d === 0 ? 0 : 7 - d); }
async function eventosFuturos(env, db, p, legado) {
  const { hoje, agora } = await noiteAtual(db);
  const segunda = somarDias(domingoDaSemana(hoje || agora), 1);
  if (!env.SYMPLA_TOKEN) return json({ erro: 'Falta o token da Sympla na Cloudflare.' }, 500);
  const { itens, em } = await eventosAbertosCache(env.SYMPLA_TOKEN, db, segunda);
  const doPeriodo = itens.filter((x) => x.inicio.substring(0, 10) >= segunda && (legado || podeVerNoite(p, x.inicio.substring(0, 10))));
  let comPainel = new Set();
  const datas = [...new Set(doPeriodo.map((x) => x.inicio.substring(0, 10)))];
  if (datas.length) { try { comPainel = new Set(((await db.sel('pt_painel', { select: 'noite', noite: 'in.(' + datas.join(',') + ')' })) || []).map((x) => x.noite)); } catch (e) { /* sem painel */ } }
  return json({ desde: segunda, eventos: doPeriodo.map((x) => ({ id: x.id, nome: x.nome, inicio: x.inicio, local: x.local, privado: x.privado, noite: x.inicio.substring(0, 10), tem_painel: comPainel.has(x.inicio.substring(0, 10)) })), atualizado_em: new Date(em).toISOString() });
}

// ---------- administração ----------
async function admin(request, url, env, db, p) {
  const rota = url.pathname.replace('/api/admin/', '');
  const b = request.method === 'POST' ? await corpo(request) : {};
  const origem = url.origin;

  if (rota === 'pessoas' && request.method === 'GET') {
    const r = await db.sel('pt_pessoas', { order: 'nome.asc' });
    return json({ pessoas: (r || []).map(publica), modelos: Object.fromEntries(Object.entries(MODELOS).filter(([k]) => k !== 'admin').map(([k, v]) => [k, v])) });
  }
  if (rota === 'pessoas' && request.method === 'POST') {
    const d = normalizar(b);
    if (d.modelo === 'admin') throw new Error('Modelo inválido.');
    const pin = b.pin ? String(b.pin) : pinAleatorio();
    if (!pinValido(pin)) throw new Error('O PIN precisa ter 6 números.');
    const chave = novaChaveLink();
    const novo = await db.ins('pt_pessoas', [Object.assign(d, { chave_hash: await hashLink(chave), pin_hash: await hashPin(pin), erros_pin: PROV })], { retorna: true });
    await guardarLink(env, db, novo[0].id, chave);
    await marcarProvisorio(db, novo[0].id, true);
    return json({ pessoa: publica(novo[0]), link: origem + '/a/' + chave, pin });
  }
  if (rota === 'pessoas-exigir-troca' && request.method === 'POST') {
    const todos = ((await db.sel('pt_pessoas', { select: 'id', modelo: 'neq.admin' })) || []);
    if (todos.length) {
      await db.upd('pt_pessoas', { modelo: 'neq.admin' }, { erros_pin: PROV });
      await db.ins('pt_config', todos.map((x) => ({ chave: 'pinprov_' + x.id, valor: '1', atualizado_em: new Date().toISOString() })), { upsert: true, conflito: 'chave' });
    }
    return json({ ok: true, total: todos.length });
  }
  if (rota === 'historico' && request.method === 'POST') {
    const linhas = (Array.isArray(b.linhas) ? b.linhas : []).slice(0, 500);
    if (!linhas.length) throw new Error('Nenhuma linha para importar.');
    const { hoje, agora } = await noiteAtual(db);
    const ref = hoje || somarDias(agora, -1);
    const itens = [], puladas = [];
    for (const l of linhas) {
      const c = converterLinha(l || {});
      if (!c) continue;
      if (hoje ? c.noite >= hoje : c.noite > ref) { puladas.push(c.noite); continue; } // não mexe na noite em andamento nem nas futuras
      itens.push({ noite: c.noite, dados: c.dados, atualizado_em: c.dados.atualizado_em || new Date().toISOString() });
    }
    if (itens.length) await db.ins('pt_painel', itens, { upsert: true, conflito: 'noite' });
    return json({ ok: true, importadas: itens.length, noites: itens.map((x) => x.noite).sort(), puladas });
  }
  if (rota === 'pessoas-data-extra' && request.method === 'POST') { // libera (ou tira) uma data avulsa para todas as pessoas ativas de um modelo (ex.: sócios BSQNT numa quarta de feriado)
    const modelo = String(b.modelo || ''), data = String(b.data || '');
    if (!MODELOS[modelo] || modelo === 'admin') throw new Error('Escolha um grupo de acesso.');
    if (!DATA.test(data)) throw new Error('Data inválida.');
    const todas = ((await db.sel('pt_pessoas', { select: 'id,nome,datas,ativo', modelo: 'eq.' + modelo })) || []).filter((x) => x.ativo);
    const feitas = [], ja = [];
    for (const x of todas) {
      const atual = Array.isArray(x.datas) ? x.datas : [];
      const tem = atual.includes(data);
      if (b.remover ? !tem : tem) { ja.push(x.nome); continue; }
      const novas = b.remover ? atual.filter((d) => d !== data) : [...atual, data].sort();
      await db.upd('pt_pessoas', { id: 'eq.' + x.id }, { datas: novas });
      feitas.push(x.nome);
    }
    return json({ ok: true, data, modelo, feitas, ja_estavam: ja });
  }
  if (rota === 'pessoas-lote' && request.method === 'POST') {
    const lista = Array.isArray(b.pessoas) ? b.pessoas.slice(0, 100) : [];
    if (!lista.length) throw new Error('Nenhuma pessoa para cadastrar.');
    const existentes = new Set(((await db.sel('pt_pessoas', { select: 'nome' })) || []).map((x) => String(x.nome).trim().toLowerCase()));
    const saida = [];
    for (const it of lista) {
      try {
        const nome = String(it.nome || '').trim();
        if (existentes.has(nome.toLowerCase())) { saida.push({ nome, ok: false, erro: 'já cadastrada(o): pulei' }); continue; }
        const d = normalizar({ nome, modelo: it.modelo, dias: it.dias });
        if (d.modelo === 'admin') throw new Error('Modelo inválido.');
        const pin = it.pin ? String(it.pin) : pinAleatorio();
        if (!pinValido(pin)) throw new Error('PIN precisa ter 6 números.');
        const chave = novaChaveLink();
        const novo = await db.ins('pt_pessoas', [Object.assign(d, { chave_hash: await hashLink(chave), pin_hash: await hashPin(pin), erros_pin: PROV })], { retorna: true });
        await guardarLink(env, db, novo[0].id, chave);
        await marcarProvisorio(db, novo[0].id, true);
        existentes.add(nome.toLowerCase());
        saida.push({ nome, ok: true, id: novo[0].id, link: origem + '/a/' + chave, pin });
      } catch (e) { saida.push({ nome: String(it.nome || ''), ok: false, erro: String((e && e.message) || e) }); }
    }
    return json({ resultados: saida });
  }
  let m = rota.match(/^pessoas\/(\d+)\/(atualizar|novo-link|novo-pin|desbloquear|excluir|ver-link|exigir-troca)$/);
  if (m && request.method === 'POST') {
    const id = Number(m[1]), acao = m[2];
    const r = await db.sel('pt_pessoas', { id: 'eq.' + id });
    const alvo = r && r[0];
    if (!alvo) return json({ erro: 'Pessoa não encontrada.' }, 404);
    if (acao === 'exigir-troca') {
      if (alvo.modelo === 'admin') return json({ erro: 'O administrador escolhe o próprio PIN em "Trocar PIN".' }, 400);
      await db.upd('pt_pessoas', { id: 'eq.' + id }, { erros_pin: PROV }); await marcarProvisorio(db, id, true);
      return json({ ok: true });
    }
    if (acao === 'ver-link') { const k = await lerLink(env, db, id); return json({ link: k ? origem + '/a/' + k : null }); }
    if (acao === 'atualizar') {
      const d = normalizar(b, alvo);
      if (alvo.modelo === 'admin') d.modelo = 'admin';
      const novo = await db.upd('pt_pessoas', { id: 'eq.' + id }, d);
      return json({ pessoa: publica(novo[0]) });
    }
    if (acao === 'novo-link') {
      if (alvo.modelo === 'admin' && alvo.id !== p.id) return json({ erro: 'Só o próprio administrador troca o seu link.' }, 403);
      const chave = novaChaveLink();
      const dados = { chave_hash: await hashLink(chave), erros_pin: 0, bloqueado_ate: null };
      if (b.novo_pin !== false && alvo.modelo !== 'admin') dados.erros_pin = PROV;
      let pin = null;
      if (b.novo_pin !== false) { pin = pinAleatorio(); dados.pin_hash = await hashPin(pin); }
      await db.upd('pt_pessoas', { id: 'eq.' + id }, dados);
      await guardarLink(env, db, id, chave);
      if (pin && alvo.modelo !== 'admin') await marcarProvisorio(db, id, true);
      return json({ link: origem + '/a/' + chave, pin });
    }
    if (acao === 'novo-pin') {
      const pin = b.pin ? String(b.pin) : pinAleatorio();
      if (!pinValido(pin)) throw new Error('O PIN precisa ter 6 números.');
      await db.upd('pt_pessoas', { id: 'eq.' + id }, { pin_hash: await hashPin(pin), erros_pin: alvo.modelo !== 'admin' ? PROV : 0, bloqueado_ate: null });
      if (alvo.modelo !== 'admin') await marcarProvisorio(db, id, true);
      return json({ pin });
    }
    if (acao === 'desbloquear') { await db.upd('pt_pessoas', { id: 'eq.' + id }, { erros_pin: aguardaTroca(alvo) ? PROV : 0, bloqueado_ate: null }); return json({ ok: true }); }
    if (acao === 'excluir') {
      if (alvo.modelo === 'admin') return json({ erro: 'O administrador não pode ser excluído.' }, 403);
      await db.del('pt_pessoas', { id: 'eq.' + id }); await db.del('pt_config', { chave: 'eq.link_' + id }).catch(() => {}); await marcarProvisorio(db, id, false).catch(() => {}); return json({ ok: true });
    }
  }
  if (rota === 'acessos' && request.method === 'GET') {
    const [pessoas, acessos, vistos] = await Promise.all([
      db.sel('pt_pessoas', { select: 'id,nome,modelo' }),
      db.sel('pt_acessos', { order: 'em.desc', limit: 150 }),
      db.sel('pt_config', { select: 'chave,valor', chave: 'like.visto_*' })
    ]);
    const nome = {}; for (const x of pessoas || []) nome[x.id] = x;
    const online = (vistos || []).filter((v) => Date.now() - Number(v.valor) < 90000).map((v) => nome[Number(v.chave.slice(6))]).filter(Boolean).map((x) => ({ id: x.id, nome: x.nome }));
    const aparelhos = {};
    for (const a of acessos || []) { (aparelhos[a.pessoa_id] = aparelhos[a.pessoa_id] || new Set()).add(a.aparelho); }
    return json({
      online,
      aparelhos_por_pessoa: Object.fromEntries(Object.entries(aparelhos).map(([k, v]) => [k, v.size])),
      recentes: (acessos || []).slice(0, 80).map((a) => ({ pessoa: (nome[a.pessoa_id] || {}).nome || '?', em: a.em, aparelho: a.aparelho, noite: a.noite }))
    });
  }
  if (rota === 'noites' && request.method === 'GET') {
    const r = await db.sel('pt_noites', { order: 'dia.desc', limit: 60 });
    return json({ noites: r || [] });
  }
  if (rota === 'noites' && request.method === 'POST') {
    if (!DATA.test(String(b.dia || ''))) throw new Error('Data inválida.');
    await db.ins('pt_noites', [{ dia: b.dia, evento: String(b.evento || '').slice(0, 80), extra: true, ativa: b.ativa !== false }], { upsert: true, conflito: 'dia' });
    return json({ ok: true });
  }
  if (rota === 'noites-lote' && request.method === 'POST') {
    const lista = (Array.isArray(b.noites) ? b.noites : []).slice(0, 400).filter((n) => DATA.test(String((n && n.dia) || '')));
    if (!lista.length) throw new Error('Nenhuma data válida.');
    await db.ins('pt_noites', lista.map((n) => ({ dia: n.dia, evento: String(n.evento || '').slice(0, 80), extra: true, ativa: true })), { upsert: true, conflito: 'dia' });
    return json({ ok: true, total: lista.length });
  }
  if (rota === 'noites/excluir' && request.method === 'POST') {
    if (!DATA.test(String(b.dia || ''))) throw new Error('Data inválida.');
    await db.del('pt_noites', { dia: 'eq.' + b.dia }); return json({ ok: true });
  }
  if (rota === 'fontes' && request.method === 'GET') {
    const cal0 = await calendarioDb(db);
    const { hoje, agora } = await noiteAtual(db);
    const escolhida = String(url.searchParams.get('noite') || '');
    let noite = DATA.test(escolhida) ? escolhida : hoje;
    if (!noite) { const u = await db.sel('pt_painel', { select: 'noite', noite: 'lte.' + agora, order: 'noite.desc', limit: 1 }); noite = (u && u[0] && u[0].noite) || agora; } // só noites até hoje: as futuras (venda antecipada) não são a noite de referência da Saúde
    const f = await db.sel('pt_fontes', { noite: 'eq.' + noite });
    const tk = await lerTokens(env, db);
    return json({
      noite, ao_vivo: !!hoje, limite_min: (() => { const c = decidirModo(agoraBR(), cal0.extras, cal0.fechadas); return c.modo === 'evento' ? 3 : 35; })(),
      exportacao: { configurada: exportarConfigurado(env), ultimo: await (async () => { try { const s = await db.sel('pt_config', { select: 'valor', chave: 'eq.exportar_status' }); return s && s[0] ? JSON.parse(s[0].valor) : null; } catch (e) { return null; } })() },
      checkin: (() => { const dd = (n) => { const x = (f || []).find((y) => y.fonte === n); return x && x.dados || {}; }; const a = dd('sympla').checkin_realizados || 0, u = dd('ugo').sympla_entradas || 0; const ux = (f || []).find((y) => y.fonte === 'ugo'); return { sympla_api: a, ugo: u, so_sympla: Math.max(0, a - u), ugo_com_erro: !!(ux && ux.erro) }; })(),
      fontes: (f || []).map((x) => ({ fonte: x.fonte, atualizado_em: x.atualizado_em, tentativa_em: x.tentativa_em, erro: x.erro })),
      token_zig: { guardado: !!tk.zig_token, atualizado_em: tk.zig_token ? tk.zig_token.atualizado_em : null, variavel_antiga: !!env.ZIG_TOKEN },
      tokens_porta: DIAS_TOKEN.map((d) => ({ dia: d, guardado: !!tk['st_token_' + d], atualizado_em: tk['st_token_' + d] ? tk['st_token_' + d].atualizado_em : null, variavel_antiga: !!env['SUPERTICKET_TOKEN_' + d] }))
    });
  }
  if (rota === 'sympla-codigos' && request.method === 'POST') { // a Annie informa "dia + código do evento na Sympla"; o app confere data e nome na Sympla, guarda e já lê a venda
    if (!env.SYMPLA_TOKEN) throw new Error('Falta o token da Sympla na Cloudflare.');
    const hoje = agoraBR().dia, saida = [];
    for (const linha of String(b.texto || '').split('\n').map((x) => x.trim()).filter(Boolean)) {
      const m = linha.match(/(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?\D+(\d{5,9})/);
      if (!m) { saida.push({ linha, erro: 'Não entendi. Escreva assim: 21/12 3615802' }); continue; }
      const mm = m[2].padStart(2, '0'), dd = m[1].padStart(2, '0');
      let ano = m[3] ? (m[3].length === 2 ? '20' + m[3] : m[3]) : hoje.slice(0, 4);
      let dia = ano + '-' + mm + '-' + dd;
      if (!m[3] && dia < hoje) dia = (Number(ano) + 1) + '-' + mm + '-' + dd;
      if (!DATA.test(dia)) { saida.push({ linha, erro: 'Data inválida.' }); continue; }
      try {
        const ev = await eventoPorId(env.SYMPLA_TOKEN, m[4]);
        if (ev.inicio.substring(0, 10) !== dia) { saida.push({ dia, id: m[4], erro: 'Esse código é de outro dia: ' + ev.inicio.substring(0, 10).split('-').reverse().join('/') + ' (' + ev.nome + ').' }); continue; }
        await db.ins('pt_config', [{ chave: 'sympla_evento_' + dia, valor: ev.id, atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' });
        let lida = 'guardado';
        try { const rr = await coletarNoite(env, db, dia, { forcar: true, fontes: ['sympla'] }); lida = rr.resultados && rr.resultados.sympla && rr.resultados.sympla.ok ? 'guardado e lido' : 'guardado; leitura com erro: ' + String((rr.resultados && rr.resultados.sympla && rr.resultados.sympla.erro) || '').slice(0, 120); } catch (e) { lida = 'guardado; leitura com erro: ' + String((e && e.message) || e).slice(0, 120); }
        saida.push({ dia, id: ev.id, nome: ev.nome, estado: lida });
      } catch (e) { saida.push({ dia, id: m[4], erro: String((e && e.message) || e).slice(0, 160) }); }
    }
    return json({ ok: true, resultado: saida });
  }
  if (rota === 'sympla-eventos' && request.method === 'GET') { // eventos da Sympla numa data + os que estão sendo somados
    const dia = String(url.searchParams.get('dia') || '');
    if (!DATA.test(dia)) throw new Error('Data inválida.');
    if (!env.SYMPLA_TOKEN) throw new Error('Falta o token da Sympla na Cloudflare.');
    return json({ dia, escolhidos: await idsGuardados(db, dia), eventos: await eventosDaData(env.SYMPLA_TOKEN, dia) });
  }
  if (rota === 'sympla-varredura' && request.method === 'POST') { // diagnóstico: todas as formas de ler a Sympla para a mesma noite (só contagens)
    const dia = String(b.dia || ''); if (!DATA.test(dia)) throw new Error('Data inválida.');
    if (!env.SYMPLA_TOKEN) throw new Error('Falta o token da Sympla na Cloudflare.');
    let ids = await idsGuardados(db, dia);
    if (!ids.length) ids = (await eventosDaData(env.SYMPLA_TOKEN, dia)).map((e) => e.id);
    if (!ids.length) throw new Error('A Sympla não tem evento nessa data.');
    return json({ dia, resultado: await varreduraSympla(env.SYMPLA_TOKEN, ids) });
  }
  if (rota === 'sympla-eventos' && request.method === 'POST') { // escolhe quais eventos somar e relê a Sympla da noite agora
    const dia = String(b.dia || '');
    if (!DATA.test(dia)) throw new Error('Data inválida.');
    if (!env.SYMPLA_TOKEN) throw new Error('Falta o token da Sympla na Cloudflare.');
    const validos = new Set((await eventosDaData(env.SYMPLA_TOKEN, dia)).map((e) => e.id)); // só aceita códigos que a Sympla realmente listou nessa data
    const ids = (Array.isArray(b.ids) ? b.ids : []).map((x) => String(x).trim()).filter((x) => validos.has(x));
    if (!ids.length) throw new Error('Escolha pelo menos um evento da lista.');
    await db.ins('pt_config', [{ chave: 'sympla_evento_' + dia, valor: ids.join(','), atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' });
    const rr = await coletarNoite(env, db, dia, { forcar: true, fontes: ['sympla', 'ugo'] });
    const f = await db.sel('pt_fontes', { select: 'dados,erro,atualizado_em', noite: 'eq.' + dia, fonte: 'eq.sympla' });
    const x = (f && f[0]) || {}, d = x.dados || {};
    if (x.erro) throw new Error('A Sympla não respondeu: ' + x.erro);
    const fu = await db.sel('pt_fontes', { select: 'dados,erro', noite: 'eq.' + dia, fonte: 'eq.ugo' });
    const du = (fu && fu[0] && fu[0].dados) || {};
    return json({ ok: true, dia, ids, ugo: { ingressos_na_api: du.ugo_ingressos_api, cruzados_com_email_sympla: du.sympla_ingressos_total, pedidos_sem_ingresso_na_ugo: du.pedidos_sem_ugo, lista: { emitidas: du.emitidas, entraram_total: du.lista_entraram, entraram_nao_cortesia: du.lista_pagantes_entraram, cortesia_validada: du.validadas, por_origem_entraram: du.origens_entradas, sympla_entradas: du.sympla_entradas }, ligacao: du.ugo_ligacao_externalid, aviso: du.aviso_ingressos_sympla || '', erro: (fu && fu[0] && fu[0].erro) || '' }, vendidos: d.quantidade_venda_sympla || 0, bilheteria_sympla: d.valor_vendas_liquido || 0,
      participantes_na_api: d.participantes_brutos || 0, pedidos_na_api: d.pedidos_na_api, pedidos_campos: d.pedidos_campos, faltantes: d.faltantes, paginacao_participantes: d.paginacao_participantes, ingressos_nos_pedidos: d.ingressos_nos_pedidos, status_nao_aprovados: d.status_nao_aprovados || {}, nao_aprovados: d.pedidos_nao_aprovados || 0, cortesias: d.cortesias || 0, valor_origem: d.valor_origem, aviso: d.aviso || '' });
  }
  if (rota === 'conferencia' && request.method === 'GET') { // últimas noites de evento e o que já foi conferido (zig, sympla, bar)
    const hoje = agoraBR().dia, cal = await calendarioDb(db);
    const noites = [];
    for (const d of noitesAnteriores(hoje, cal, 14)) {
      let corr = null;
      try { const c = await db.sel('pt_config', { select: 'valor', chave: 'eq.correcao_bilheteria_' + d }); if (c && c[0] && c[0].valor !== '' && isFinite(Number(c[0].valor))) corr = Number(c[0].valor); } catch (e) { /* sem correção */ }
      noites.push({ dia: d, conferido: await lerConferido(db, d), correcao_bilheteria: corr });
    }
    return json({ noites });
  }
  if (rota === 'correcao-bilheteria' && request.method === 'POST') { // corrige a bilheteria total da noite (estorno); valor vazio remove a correção
    const dia = String(b.dia || ''); if (!DATA.test(dia)) throw new Error('Data inválida.');
    const bruto = String(b.valor == null ? '' : b.valor).trim();
    let valor = '';
    if (bruto !== '') {
      const n = Number(bruto.replace(/\./g, '').replace(',', '.'));
      if (!isFinite(n) || n < 0 || n > 5000000) throw new Error('Valor inválido. Use só números, por exemplo 53980.');
      valor = String(n);
    }
    await db.ins('pt_config', [{ chave: 'correcao_bilheteria_' + dia, valor, atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' });
    const existe = await db.sel('pt_painel', { select: 'noite', noite: 'eq.' + dia });
    let painel = null;
    if (existe && existe[0]) painel = await consolidarNoite(db, dia);
    return json({ ok: true, dia, valor: valor === '' ? null : Number(valor), bilheteria_total: painel ? painel.bilheteria_total : null });
  }
  if (rota === 'conferencia' && request.method === 'POST') {
    const dia = String(b.dia || ''); if (!DATA.test(dia)) throw new Error('Data inválida.');
    const v = { zig: !!b.zig, sympla: !!b.sympla, bar: !!b.bar };
    await db.ins('pt_config', [{ chave: 'conferido_' + dia, valor: JSON.stringify(v), atualizado_em: new Date().toISOString() }], { upsert: true, conflito: 'chave' });
    return json({ ok: true, dia, conferido: v });
  }
  if (rota === 'meu-ip' && request.method === 'POST') { // mostra o IP que o painel usa AGORA para sair (varia: é da Cloudflare) e o que a UGO responde sem a chave
    const r = {};
    try {
      const t = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace')).text();
      for (const l of t.split('\n')) { const i = l.indexOf('='); if (i > 0) { const k = l.slice(0, i); if (k === 'ip' || k === 'colo' || k === 'loc') r[k] = l.slice(i + 1).trim(); } }
    } catch (e) { r.erro_ip = String((e && e.message) || e).slice(0, 120); }
    try {
      const u = await fetch('https://partner.ugopass.com.br/', { method: 'GET', headers: { 'User-Agent': 'BosqueBar-Dashboard/1.0' } });
      r.ugo_status_sem_chave = u.status;
      r.ugo_tipo = (u.headers.get('content-type') || '').slice(0, 60);
      r.ugo_servidor = (u.headers.get('server') || '').slice(0, 40);
    } catch (e) { r.erro_ugo = String((e && e.message) || e).slice(0, 120); }
    r.hora = new Date().toISOString();
    return json(r);
  }
  // Preenche só o bônus de bebida das noites já gravadas (dezembro em diante). Não muda nenhum outro número do bar, nem em noite conferida.
  if (rota === 'bonus-bar-pendentes' && request.method === 'GET') {
    const ate = somarDias(agoraBR().dia, -1);
    const linhas = (await db.sel('pt_painel', { select: 'noite,dados', noite: 'gte.2026-12-01', order: 'noite.asc', limit: 100 })) || [];
    return json({ noites: linhas.filter((l) => l.noite <= ate && l.dados && (l.dados.faturamento_bar_recebido || 0) > 0 && (l.dados.bonus_bar === null || l.dados.bonus_bar === undefined)).map((l) => l.noite) });
  }
  if (rota === 'bonus-bar-completar' && request.method === 'POST') {
    const dia = String((b && b.dia) || '');
    if (!DATA.test(dia) || dia > somarDias(agoraBR().dia, -1)) return json({ erro: 'Escolha uma noite que já terminou.' }, 400);
    const r = await coletarZigBar(await envComTokens(env, db), dia);
    if (r.semVendas) return json({ ok: true, dia, resultado: 'a Zig não trouxe vendas dessa noite' });
    const bonus = Number(r.bonus_bar) || 0;
    const f = await db.sel('pt_fontes', { noite: 'eq.' + dia, fonte: 'eq.zig_bar' });
    if (f && f[0]) await db.ins('pt_fontes', [{ noite: dia, fonte: 'zig_bar', dados: Object.assign({}, f[0].dados || {}, { bonus_bar: bonus }), erro: f[0].erro || '', tentativa_em: f[0].tentativa_em, atualizado_em: f[0].atualizado_em }], { upsert: true, conflito: 'noite,fonte' });
    const pn = await db.sel('pt_painel', { select: 'noite,dados,atualizado_em', noite: 'eq.' + dia });
    if (pn && pn[0]) await db.ins('pt_painel', [{ noite: dia, dados: Object.assign({}, pn[0].dados || {}, { bonus_bar: bonus }), atualizado_em: pn[0].atualizado_em }], { upsert: true, conflito: 'noite' });
    const guardado = pn && pn[0] && pn[0].dados ? Number(pn[0].dados.faturamento_bar_recebido) || 0 : null;
    return json({ ok: true, dia, bonus, recebido_zig_agora: r.total_recebimentos_bar, recebido_guardado: guardado });
  }
  if (rota === 'ler-futuras' && request.method === 'POST') { // "Ler eventos futuros agora": roda a leitura das noites distantes e mostra o resultado (ou o erro) de cada uma
    const r = await rodarFuturas(env, db);
    const resumo = {};
    for (const d of (r.dias || [])) { const x = (r.resultados || {})[d] || {}; resumo[d] = x.erro ? 'erro: ' + String(x.erro).slice(0, 140) : (x.sympla && x.sympla.erro ? 'erro: ' + String(x.sympla.erro).slice(0, 140) : 'lida'); }
    return json({ ok: true, pulou: r.pulou || null, noites: resumo });
  }
  if (rota === 'reler-fontes' && request.method === 'POST') { // "Ler as fontes agora": relê a noite exibida (todas as fontes) e as duas noites anteriores (bar e porta), respeitando "conferido"
    const cal = await calendarioDb(db);
    const { hoje, agora } = await noiteAtual(db);
    const escolhida = DATA.test(String((b && b.noite) || '')) ? b.noite : null; // noite escolhida na Saúde: relê todas as fontes dela (se não estiver conferida)
    const alvo = escolhida || hoje || agora;
    const dias = escolhida ? [alvo] : [alvo].concat(noitesAnteriores(agoraBR().dia, cal, 2).filter((d) => d !== alvo));
    const resumo = {};
    for (const d of dias) {
      const conf = await lerConferido(db, d);
      const todas = d === alvo ? ['sympla', 'zig_ingressos', 'zig_bar', 'ugo'] : ['zig_ingressos', 'zig_bar'];
      const fontes = todas.filter((f) => !(f === 'sympla' && conf.sympla) && !(f === 'zig_ingressos' && conf.zig) && !(f === 'zig_bar' && conf.bar));
      if (!fontes.length) { resumo[d] = 'conferida: não relida'; continue; }
      try { await coletarNoite(env, db, d, { forcar: true, fontes }); resumo[d] = 'lida'; } catch (e) { resumo[d] = String((e && e.message) || e).slice(0, 120); }
    }
    return json({ ok: true, noites: resumo });
  }
  if (rota === 'exportar' && request.method === 'POST') { // "Enviar agora para a planilha": usa o que já está guardado, sem reler as fontes
    const hoje = agoraBR().dia, cal = await calendarioDb(db);
    const dias = Array.isArray(b.dias) && b.dias.length ? b.dias.filter((d) => DATA.test(String(d))).slice(0, 10) : noitesParaRefazer(hoje, cal, agoraBR().min, false);
    if (!dias.length) return json({ dias, resultado: { ok: true, gravadas: [], aviso: 'Segunda depois das 10h: a semana anterior está conferida e não é mais enviada.' } });
    const r = await enviarParaPlanilha(env, db, dias);
    return json({ dias, resultado: r });
  }
  if (rota === 'tokens-porta' && request.method === 'POST') {
    const dia = String(b.dia || '').toUpperCase();
    if (!DIAS_TOKEN.includes(dia)) throw new Error('Dia inválido.');
    const t = String(b.token || '').trim().replace(/^Bearer\s+/i, '');
    if (t.length < 20 || /\s/.test(t)) throw new Error('Esse texto não parece um token. Cole o token inteiro, sem espaços.');
    await guardarTokenIngresso(env, db, dia, t);
    return json({ ok: true });
  }
  if (rota === 'zig-token' && request.method === 'POST') {
    const t = String(b.token || '').trim().replace(/^Bearer\s+/i, '');
    if (t.length < 20 || /\s/.test(t)) throw new Error('Esse texto não parece um token da Zig. Cole o token inteiro, sem espaços.');
    await guardarTokenZig(env, db, t);
    return json({ ok: true });
  }
  return json({ erro: 'Rota desconhecida.' }, 404);
}

// ---------- roteador /api/* ----------
export async function api(request, url, env, db) {
  const rota = url.pathname;
  try {
    // 1) criar / recuperar o acesso da administradora (só com a chave de emergência)
    if (rota === '/api/admin/iniciar' && request.method === 'POST') {
      if (!chaveTeste(url, env)) return json({ erro: 'Acesso negado.' }, 403);
      const b = await corpo(request);
      const pin = String(b.pin || '');
      if (!pinValido(pin)) return json({ erro: 'Escolha um PIN com 6 números.' }, 400);
      const chave = novaChaveLink();
      const dados = { chave_hash: await hashLink(chave), pin_hash: await hashPin(pin), erros_pin: 0, bloqueado_ate: null, ativo: true };
      const ex = await db.sel('pt_pessoas', { modelo: 'eq.admin', order: 'id.asc', limit: 1 });
      let idAdm;
      if (ex && ex[0]) { await db.upd('pt_pessoas', { id: 'eq.' + ex[0].id }, dados); idAdm = ex[0].id; }
      else { const n = await db.ins('pt_pessoas', [Object.assign({ nome: String(b.nome || 'Annie').trim().slice(0, 80) || 'Annie', modelo: 'admin', dias: [0, 1, 2, 3, 4, 5, 6], perm_contagem: true, perm_bilheteria: true, perm_bar: true }, dados)], { retorna: true }); idAdm = n[0].id; }
      await guardarLink(env, db, idAdm, chave);
      return json({ link: url.origin + '/a/' + chave });
    }
    if (rota === '/api/entrar' && request.method === 'POST') return await entrar(request, env, db);
    if (rota === '/api/sair') return json({ ok: true }, 200, { 'Set-Cookie': cookieSair() });

    const legado = false; // o link de teste da Fase 3 foi desligado na virada
    const p = legado ? null : await pessoaDaSessao(request, env, db);
    if (!legado && !p) return json({ erro: 'Sessão expirada. Abra de novo o link que você recebeu e digite o PIN.', sem_sessao: true }, 401);

    if (!legado && p._prov && rota !== '/api/eu' && rota !== '/api/trocar-pin') return json({ erro: 'Escolha o seu PIN novo para continuar.', trocar_pin: true }, 403);
    if (rota === '/api/trocar-pin' && request.method === 'POST') { if (legado) return json({ erro: 'Não disponível.' }, 400); return await trocarPin(request, env, db, p); }
    if (rota === '/api/eu') return json({ link_confere: (!legado && url.searchParams.get('k')) ? (await hashLink(url.searchParams.get('k'))) === p.chave_hash : null, trocar_pin: legado ? false : !!p._prov, nome: legado ? 'Teste' : p.nome, admin: legado ? false : ehAdmin(p), perm: legado ? { contagem: true, bilheteria: true, bar: true } : permissoes(p) });
    if (rota === '/api/painel') return await painelDaPessoa(request, url, env, db, p, legado);
    if (rota === '/api/noites') return await noitesDaPessoa(db, p, legado);
    if (rota === '/api/eventos-futuros') return await eventosFuturos(env, db, p, legado);
    if (rota.startsWith('/api/admin/')) {
      if (legado || !ehAdmin(p)) return json({ erro: 'Somente o administrador.' }, 403);
      return await admin(request, url, env, db, p);
    }
    return json({ erro: 'Rota desconhecida.' }, 404);
  } catch (e) {
    return json({ erro: String((e && e.message) || e) }, 400);
  }
}
