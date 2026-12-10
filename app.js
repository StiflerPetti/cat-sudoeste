'use strict';
// CAT-Sudoeste — interface. As permissões reais são verificadas no servidor;
// aqui apenas escondemos o que o perfil em operação não pode usar.

const RANK = { V: 1, M: 2, MP: 3 };
const ROLE_NAMES = { V: 'Voluntário', M: 'Master', MP: 'Master Principal' };

const state = {
  me: null,
  etapas: [],
  turmas: [],
  turmaId: null,
  view: 'alunos',
  alunos: [],
  filtroEtapa: '',
  busca: '',
};

// ---------------------------------------------------------------- utilidades
const $ = (sel, root = document) => root.querySelector(sel);
const app = () => $('#app');

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtData(s) {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T') + 'Z');
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function store(key, val) {
  try {
    if (val === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, val);
  } catch { return null; }
}

let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 3200);
}

async function api(method, path, body) {
  const r = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cat' },
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data.erro || 'Erro inesperado.');
    e.status = r.status;
    e.data = data;
    if (r.status === 401 && path !== '/login') { state.me = null; renderLogin('Sua sessão expirou. Entre novamente.'); }
    throw e;
  }
  return data;
}

const can = (role) => state.me && RANK[state.me.perfil] >= RANK[role];

// ---------------------------------------------------------------- modal
const modal = () => $('#modal');
function openModal(html, onSubmit) {
  const body = $('#modal-body');
  body.innerHTML = html;
  body.onsubmit = async (ev) => {
    const submitter = ev.submitter;
    if (!submitter || submitter.value === 'cancel') return; // fecha normalmente
    ev.preventDefault();
    const err = $('.modal-error', body);
    if (err) err.classList.add('hidden');
    submitter.disabled = true;
    try {
      const keep = await onSubmit(submitter.value, body);
      if (keep !== true) modal().close();
    } catch (e) {
      if (err) { err.textContent = e.message; err.classList.remove('hidden'); } else toast(e.message, true);
    } finally {
      submitter.disabled = false;
    }
  };
  modal().showModal();
  const first = $('input, textarea, select', body);
  if (first && first.type !== 'checkbox') first.focus();
}

// ---------------------------------------------------------------- inicialização
async function boot() {
  try {
    const st = await api('GET', '/status');
    if (st.needsSetup) return renderSetup();
  } catch (e) {
    app().innerHTML = `<div class="auth"><div class="error">${esc(e.message)}</div></div>`;
    return;
  }
  try {
    state.me = await api('GET', '/me');
  } catch {
    return renderLogin();
  }
  afterLogin();
}

async function afterLogin() {
  if (state.me.trocarSenha) return renderTrocarSenha(true);
  const [et, tu] = await Promise.all([api('GET', '/etapas'), api('GET', '/turmas')]);
  state.etapas = et.etapas;
  state.turmas = tu.turmas;
  const saved = Number(store('cat_turma'));
  const pick = state.turmas.find((t) => t.id === saved) || state.turmas.find((t) => t.status === 'aberta') || state.turmas[0];
  state.turmaId = pick ? pick.id : null;
  renderShell();
}

// ---------------------------------------------------------------- telas de acesso
function renderSetup() {
  app().innerHTML = `
  <div class="auth">
    <div class="logo"><h1>CAT-Sudoeste</h1><p class="muted">Configuração inicial</p></div>
    <form class="card" id="f">
      <p class="muted">Crie o <strong>Master Principal</strong>. Esta conta terá acesso integral e não poderá ser excluída.</p>
      <div class="error hidden" id="err"></div>
      <label class="field"><span>Seu nome</span><input type="text" name="nome" required autocomplete="name"></label>
      <label class="field"><span>Usuário (login)</span><input type="text" name="usuario" required autocapitalize="none" autocomplete="username" placeholder="ex.: rafaella"></label>
      <label class="field"><span>Senha (mín. 10 caracteres)</span><input type="password" name="senha" required minlength="10" autocomplete="new-password"></label>
      <label class="field"><span>Repita a senha</span><input type="password" name="senha2" required autocomplete="new-password"></label>
      <button class="btn">Criar e entrar</button>
    </form>
  </div>`;
  $('#f').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const err = $('#err');
    if (f.get('senha') !== f.get('senha2')) { err.textContent = 'As senhas não conferem.'; err.classList.remove('hidden'); return; }
    try {
      await api('POST', '/setup', { nome: f.get('nome'), usuario: f.get('usuario'), senha: f.get('senha') });
      await api('POST', '/login', { usuario: f.get('usuario'), senha: f.get('senha') });
      boot();
    } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
  };
}

function renderLogin(msg) {
  app().innerHTML = `
  <div class="auth">
    <div class="logo"><h1>CAT-Sudoeste</h1><p class="muted">Controle de Abertura de Turma<br>Nova Acrópole Sudoeste</p></div>
    <form class="card" id="f">
      <div class="${msg ? 'warn' : 'hidden'}">${esc(msg)}</div>
      <div class="error hidden" id="err"></div>
      <label class="field"><span>Usuário</span><input type="text" name="usuario" required autocapitalize="none" autocomplete="username"></label>
      <label class="field"><span>Senha</span><input type="password" name="senha" required autocomplete="current-password"></label>
      <button class="btn">Entrar</button>
      <p class="muted">Esqueceu a senha? Peça ao Master Principal para redefini-la.</p>
    </form>
  </div>`;
  $('#f').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const btn = $('button', ev.target);
    btn.disabled = true;
    try {
      await api('POST', '/login', { usuario: f.get('usuario'), senha: f.get('senha') });
      state.me = await api('GET', '/me');
      afterLogin();
    } catch (e) {
      const err = $('#err'); err.textContent = e.message; err.classList.remove('hidden');
    } finally { btn.disabled = false; }
  };
}

function renderTrocarSenha(obrigatoria) {
  const html = `
    <h2>${obrigatoria ? 'Crie a sua senha' : 'Trocar senha'}</h2>
    ${obrigatoria ? '<p class="muted">Você entrou com uma senha provisória. Escolha uma senha pessoal para continuar.</p>' : ''}
    <div class="error hidden modal-error"></div>
    <label class="field"><span>Senha ${obrigatoria ? 'provisória' : 'atual'}</span><input type="password" name="atual" required autocomplete="current-password"></label>
    <label class="field"><span>Nova senha (mín. 10 caracteres)</span><input type="password" name="nova" required minlength="10" autocomplete="new-password"></label>
    <label class="field"><span>Repita a nova senha</span><input type="password" name="nova2" required autocomplete="new-password"></label>`;
  if (obrigatoria) {
    app().innerHTML = `<div class="auth"><div class="logo"><h1>CAT-Sudoeste</h1></div><form class="card" id="f">${html}
      <button class="btn">Salvar senha</button>
      <p class="muted"><a href="#" id="sair">Sair</a></p></form></div>`;
    $('#sair').onclick = (e) => { e.preventDefault(); logout(); };
    $('#f').onsubmit = async (ev) => {
      ev.preventDefault();
      const err = $('.modal-error', ev.target);
      try {
        await salvarSenha(new FormData(ev.target));
        state.me = await api('GET', '/me');
        toast('Senha definida.');
        afterLogin();
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    };
  } else {
    openModal(html + `<div class="modal-actions"><button class="btn secondary" value="cancel">Cancelar</button><button class="btn" value="ok">Salvar</button></div>`,
      async (_, body) => { await salvarSenha(new FormData(body)); toast('Senha alterada.'); });
  }
}

async function salvarSenha(f) {
  if (f.get('nova') !== f.get('nova2')) throw new Error('As novas senhas não conferem.');
  await api('POST', '/me/senha', { atual: f.get('atual'), nova: f.get('nova') });
}

async function logout() {
  try { await api('POST', '/logout'); } catch {}
  state.me = null;
  renderLogin();
}

// ---------------------------------------------------------------- estrutura principal
function tabs() {
  const t = [['alunos', 'Alunos']];
  if (can('M')) t.push(['exclusoes', 'Exclusões'], ['usuarios', 'Usuários']);
  if (can('MP')) t.push(['turmas', 'Turmas']);
  if (can('M')) t.push(['atividades', 'Atividades']);
  return t;
}

function renderShell() {
  const me = state.me;
  if (!tabs().some(([k]) => k === state.view)) state.view = 'alunos';
  const opcoesPerfil = ['MP', 'M', 'V'].filter((r) => RANK[r] <= RANK[me.perfilReal]);
  app().innerHTML = `
    <header class="top">
      <h1>CAT-Sudoeste<small>Nova Acrópole Sudoeste</small></h1>
      <div class="spacer"></div>
      <div class="who">${esc(me.nome)}<br>
        ${opcoesPerfil.length > 1
          ? `<select id="perfil" aria-label="Perfil em operação">${opcoesPerfil.map((r) => `<option value="${r}" ${r === me.perfil ? 'selected' : ''}>${ROLE_NAMES[r]}</option>`).join('')}</select>`
          : `<span class="badge">${ROLE_NAMES[me.perfil]}</span>`}
      </div>
      <button id="menu-conta" title="Conta">⋯</button>
    </header>
    ${me.perfil !== me.perfilReal ? `<div class="operando">Operando como ${ROLE_NAMES[me.perfil]}<button id="voltar">Voltar para ${ROLE_NAMES[me.perfilReal]}</button></div>` : ''}
    <nav class="tabs">${tabs().map(([k, l]) => `<button data-view="${k}" class="${k === state.view ? 'active' : ''}">${l}</button>`).join('')}</nav>
    <main id="main"></main>`;

  const sel = $('#perfil');
  if (sel) sel.onchange = () => trocarPerfil(sel.value);
  const voltar = $('#voltar');
  if (voltar) voltar.onclick = () => trocarPerfil(me.perfilReal);
  $('#menu-conta').onclick = menuConta;
  document.querySelectorAll('nav.tabs button').forEach((b) => (b.onclick = () => { state.view = b.dataset.view; renderShell(); }));
  renderView();
}

function menuConta() {
  openModal(`
    <h2>${esc(state.me.nome)}</h2>
    <p class="muted">Usuário: ${esc(state.me.usuario)} · Perfil: ${ROLE_NAMES[state.me.perfilReal]}${state.me.principal ? ' (principal)' : ''}</p>
    <div class="modal-actions">
      <button class="btn secondary" value="cancel">Fechar</button>
      <button class="btn secondary" value="senha">Trocar senha</button>
      <button class="btn danger" value="sair">Sair</button>
    </div>`, async (v) => {
    if (v === 'sair') { modal().close(); logout(); return true; }
    if (v === 'senha') { modal().close(); renderTrocarSenha(false); return true; }
  });
}

async function trocarPerfil(perfil) {
  try {
    await api('POST', '/me/perfil', { perfil });
    state.me = await api('GET', '/me');
    toast(perfil === state.me.perfilReal ? `De volta ao perfil ${ROLE_NAMES[perfil]}.` : `Operando como ${ROLE_NAMES[perfil]}.`);
    renderShell();
  } catch (e) { toast(e.message, true); renderShell(); }
}

function turmaBar(somenteAbertas = false) {
  const lista = state.turmas.filter((t) => !somenteAbertas || t.status === 'aberta' || t.id === state.turmaId);
  if (!lista.length) return '';
  return `<div class="turma-bar"><label for="turma">Turma</label>
    <select id="turma">${lista.map((t) => `<option value="${t.id}" ${t.id === state.turmaId ? 'selected' : ''}>${esc(t.nome)}${t.status === 'encerrada' ? ' (encerrada)' : ''}</option>`).join('')}</select></div>`;
}

function bindTurma() {
  const s = $('#turma');
  if (s) s.onchange = () => { state.turmaId = Number(s.value); store('cat_turma', String(state.turmaId)); renderView(); };
}

function turmaAtual() { return state.turmas.find((t) => t.id === state.turmaId); }

async function renderView() {
  const main = $('#main');
  main.innerHTML = '<p class="loading">Carregando…</p>';
  try {
    if (state.view === 'alunos') await viewAlunos(main);
    else if (state.view === 'exclusoes') await viewExclusoes(main);
    else if (state.view === 'usuarios') await viewUsuarios(main);
    else if (state.view === 'turmas') await viewTurmas(main);
    else if (state.view === 'atividades') await viewAtividades(main);
  } catch (e) {
    if (e.status !== 401) main.innerHTML = `<div class="error">${esc(e.message)}</div>`;
  }
}

function semTurma(main) {
  main.innerHTML = `<div class="card empty">Nenhuma turma criada ainda.${can('MP') ? '<br><br><button class="btn" id="ir-turmas">Criar turma</button>' : '<br>Peça ao Master Principal para criar a turma.'}</div>`;
  const b = $('#ir-turmas');
  if (b) b.onclick = () => { state.view = 'turmas'; renderShell(); };
}

// ---------------------------------------------------------------- Alunos
function podeEtapa(etapaId) {
  return can('M') || state.me.etapas.includes(etapaId);
}

async function viewAlunos(main) {
  if (!state.turmaId) return semTurma(main);
  const { alunos } = await api('GET', `/alunos?turma=${state.turmaId}`);
  state.alunos = alunos;
  const turma = turmaAtual();
  const aberta = turma && turma.status === 'aberta';
  const total = alunos.length;

  const resumo = state.etapas.map((e) => {
    const ok = alunos.filter((a) => a.etapas[e.id] && a.etapas[e.id].status === 'concluida').length;
    const pct = total ? Math.round((ok / total) * 10) * 10 : 0;
    return `<div class="item"><strong>${ok}/${total}</strong><span>${esc(e.nome)}</span><div class="bar"><i class="w${pct}"></i></div></div>`;
  }).join('');

  const minhas = state.etapas.filter((e) => podeEtapa(e.id)).map((e) => e.nome);

  main.innerHTML = `
    ${turmaBar()}
    ${!aberta ? '<div class="warn">Esta turma está encerrada: apenas consulta.</div>' : ''}
    <div class="resumo">${resumo}</div>
    ${aberta ? `
    <form class="card" id="novo">
      <h2>Cadastrar aluno</h2>
      <div class="row"><input class="grow" type="text" name="nome" placeholder="Nome completo" required minlength="3" autocomplete="off">
      <button class="btn">Cadastrar</button></div>
    </form>` : ''}
    ${!can('M') ? `<p class="muted">Etapas sob sua responsabilidade: ${minhas.length ? esc(minhas.join(', ')) : 'nenhuma ainda (peça a um Master para definir)'}.</p>` : ''}
    <div class="row">
      <input class="grow" type="search" id="busca" placeholder="Buscar aluno" value="${esc(state.busca)}">
      <select id="filtro">
        <option value="">Todos</option>
        ${state.etapas.map((e) => `<option value="${e.id}" ${String(e.id) === state.filtroEtapa ? 'selected' : ''}>Pendente: ${esc(e.nome)}</option>`).join('')}
        <option value="completos" ${state.filtroEtapa === 'completos' ? 'selected' : ''}>Todas as etapas concluídas</option>
      </select>
    </div>
    <p class="muted" id="contagem"></p>
    <div id="lista"></div>`;

  const novo = $('#novo');
  if (novo) novo.onsubmit = async (ev) => {
    ev.preventDefault();
    const input = $('input', novo);
    const nome = input.value.trim();
    try {
      await api('POST', '/alunos', { turma: state.turmaId, nome_completo: nome });
      toast('Aluno cadastrado.');
      input.value = '';
      renderView();
    } catch (e) {
      if (e.data && e.data.duplicado) {
        openModal(`<h2>Nome repetido</h2><p>Já existe <strong>${esc(nome)}</strong> nesta turma. Cadastrar mesmo assim (pessoas diferentes com o mesmo nome)?</p>
          <div class="modal-actions"><button class="btn secondary" value="cancel">Não</button><button class="btn" value="ok">Cadastrar mesmo assim</button></div>`,
          async () => { await api('POST', '/alunos', { turma: state.turmaId, nome_completo: nome, forcar: true }); toast('Aluno cadastrado.'); renderView(); });
      } else toast(e.message, true);
    }
  };
  $('#busca').oninput = (e) => { state.busca = e.target.value; desenharLista(aberta); };
  $('#filtro').onchange = (e) => { state.filtroEtapa = e.target.value; desenharLista(aberta); };
  bindTurma();
  desenharLista(aberta);
}

function normal(s) { return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }

function desenharLista(aberta) {
  const q = normal(state.busca.trim());
  const f = state.filtroEtapa;
  const lista = state.alunos.filter((a) => {
    if (q && !normal(a.nome_completo).includes(q)) return false;
    if (f === 'completos') return state.etapas.every((e) => a.etapas[e.id] && a.etapas[e.id].status === 'concluida');
    if (f) return !a.etapas[f] || a.etapas[f].status !== 'concluida';
    return true;
  });
  $('#contagem').textContent = `${lista.length} de ${state.alunos.length} aluno(s)`;
  const el = $('#lista');
  if (!lista.length) { el.innerHTML = '<div class="empty">Nenhum aluno encontrado.</div>'; return; }
  el.innerHTML = lista.map((a) => `
    <div class="aluno">
      <div class="nome"><span>${esc(a.nome_completo)}</span>
        ${can('M') && aberta ? `<button class="btn secondary small" data-editar="${a.id}">Editar</button>` : `<button class="btn secondary small" data-ver="${a.id}">Ver</button>`}
      </div>
      <div class="chips">${state.etapas.map((e) => {
        const st = (a.etapas[e.id] && a.etapas[e.id].status) || 'pendente';
        const locked = !aberta || !podeEtapa(e.id);
        return `<button class="chip ${st} ${locked ? 'locked' : ''}" data-aluno="${a.id}" data-etapa="${e.id}">${st === 'concluida' ? '✓' : '○'} ${esc(e.nome)}</button>`;
      }).join('')}</div>
    </div>`).join('');
  el.querySelectorAll('[data-etapa]').forEach((b) => (b.onclick = () => abrirEtapa(Number(b.dataset.aluno), Number(b.dataset.etapa), aberta)));
  el.querySelectorAll('[data-editar]').forEach((b) => (b.onclick = () => editarAluno(Number(b.dataset.editar))));
  el.querySelectorAll('[data-ver]').forEach((b) => (b.onclick = () => verAluno(Number(b.dataset.ver))));
}

function abrirEtapa(alunoId, etapaId, aberta) {
  const a = state.alunos.find((x) => x.id === alunoId);
  const e = state.etapas.find((x) => x.id === etapaId);
  const atual = a.etapas[etapaId] || { status: 'pendente', observacao: '' };
  const pode = aberta && podeEtapa(etapaId);
  const info = atual.updated_at ? `<p class="muted">Última atualização: ${esc(atual.por || '—')} em ${fmtData(atual.updated_at)}</p>` : '';
  openModal(`
    <h2>${esc(e.nome)}</h2>
    <p><strong>${esc(a.nome_completo)}</strong><br>Situação: <span class="chip ${atual.status} locked">${atual.status === 'concluida' ? 'Concluída' : 'Pendente'}</span></p>
    ${info}
    <div class="error hidden modal-error"></div>
    ${pode ? `<label class="field"><span>Observação (opcional)</span><textarea name="obs" maxlength="1000">${esc(atual.observacao)}</textarea></label>`
      : `${atual.observacao ? `<p>${esc(atual.observacao)}</p>` : ''}<p class="muted">${aberta ? 'Você não é responsável por esta etapa.' : 'Turma encerrada.'}</p>`}
    <div class="modal-actions">
      <button class="btn secondary" value="cancel">Fechar</button>
      ${pode ? (atual.status === 'concluida'
        ? `<button class="btn secondary" value="obs">Salvar observação</button><button class="btn danger" value="pendente">Voltar para pendente</button>`
        : `<button class="btn secondary" value="obs">Salvar observação</button><button class="btn ok" value="concluida">Marcar concluída</button>`) : ''}
    </div>`, async (v, body) => {
    const status = v === 'obs' ? atual.status : v;
    await api('POST', `/alunos/${alunoId}/etapas/${etapaId}`, { status, observacao: body.obs ? body.obs.value : '' });
    toast('Etapa atualizada.');
    renderView();
  });
}

function verAluno(id) {
  const a = state.alunos.find((x) => x.id === id);
  openModal(`<h2>${esc(a.nome_completo)}</h2>
    ${a.telefone ? `<p>Telefone: ${esc(a.telefone)}</p>` : ''}
    ${a.email ? `<p>E-mail: ${esc(a.email)}</p>` : ''}
    ${a.observacoes ? `<p>${esc(a.observacoes)}</p>` : ''}
    <p class="muted">Cadastrado por ${esc(a.criado_por || '—')} em ${fmtData(a.created_at)}${a.updated_at ? `<br>Editado por ${esc(a.atualizado_por || '—')} em ${fmtData(a.updated_at)}` : ''}</p>
    ${!can('M') ? '<p class="muted">Correções no cadastro são feitas por um Master.</p>' : ''}
    <div class="modal-actions"><button class="btn secondary" value="cancel">Fechar</button></div>`, async () => {});
}

function editarAluno(id) {
  const a = state.alunos.find((x) => x.id === id);
  openModal(`
    <h2>Editar cadastro</h2>
    <div class="error hidden modal-error"></div>
    <label class="field"><span>Nome completo</span><input type="text" name="nome_completo" value="${esc(a.nome_completo)}" required minlength="3"></label>
    <label class="field"><span>Telefone</span><input type="tel" name="telefone" value="${esc(a.telefone)}"></label>
    <label class="field"><span>E-mail</span><input type="email" name="email" value="${esc(a.email)}"></label>
    <label class="field"><span>Observações</span><textarea name="observacoes">${esc(a.observacoes)}</textarea></label>
    <p class="muted">Cadastrado por ${esc(a.criado_por || '—')} em ${fmtData(a.created_at)}${a.updated_at ? ` · Editado por ${esc(a.atualizado_por || '—')} em ${fmtData(a.updated_at)}` : ''}</p>
    <p class="muted">Para excluir, use a aba Exclusões.</p>
    <div class="modal-actions"><button class="btn secondary" value="cancel">Cancelar</button><button class="btn" value="ok">Salvar</button></div>`,
  async (_, body) => {
    const f = new FormData(body);
    await api('PUT', `/alunos/${id}`, Object.fromEntries(['nome_completo', 'telefone', 'email', 'observacoes'].map((k) => [k, f.get(k) || ''])));
    toast('Cadastro atualizado.');
    renderView();
  });
}

// ---------------------------------------------------------------- Exclusões
async function viewExclusoes(main) {
  if (!state.turmaId) return semTurma(main);
  const [{ alunos }, { exclusoes }] = await Promise.all([
    api('GET', `/alunos?turma=${state.turmaId}`),
    api('GET', `/exclusoes?turma=${state.turmaId}`),
  ]);
  main.innerHTML = `
    ${turmaBar()}
    <form class="card" id="excluir">
      <h2>Excluir aluno</h2>
      <p class="muted">O aluno sai da lista principal, mas o registro e o histórico ficam preservados e podem ser restaurados.</p>
      ${alunos.length ? `
      <label class="field"><span>Aluno</span><select name="aluno" required><option value="">Selecione…</option>
        ${alunos.map((a) => `<option value="${a.id}">${esc(a.nome_completo)}</option>`).join('')}</select></label>
      <label class="field"><span>Motivo</span><textarea name="motivo" required minlength="3" placeholder="Ex.: desistiu antes da aula inaugural; cadastro duplicado"></textarea></label>
      <button class="btn danger">Excluir…</button>` : '<p class="empty">Não há alunos ativos nesta turma.</p>'}
    </form>
    <div class="card">
      <h2>Histórico de exclusões</h2>
      ${exclusoes.length ? `<table class="list"><tbody>${exclusoes.map((x) => `
        <tr><td><strong>${esc(x.nome_completo)}</strong><br><span class="muted">${fmtData(x.deleted_at)} · por ${esc(x.excluido_por || '—')}</span><br>${esc(x.delete_reason)}</td>
        <td><button class="btn secondary small" data-restaurar="${x.id}" data-nome="${esc(x.nome_completo)}">Restaurar</button></td></tr>`).join('')}</tbody></table>`
        : '<p class="empty">Nenhuma exclusão nesta turma.</p>'}
    </div>`;
  bindTurma();
  const f = $('#excluir');
  if (alunos.length) f.onsubmit = (ev) => {
    ev.preventDefault();
    const fd = new FormData(f);
    const aluno = alunos.find((a) => a.id === Number(fd.get('aluno')));
    if (!aluno) return;
    openModal(`
      <h2>Confirmar exclusão</h2>
      <p>Excluir <strong>${esc(aluno.nome_completo)}</strong> da turma?</p>
      <p class="muted">Motivo: ${esc(fd.get('motivo'))}</p>
      <div class="error hidden modal-error"></div>
      <label class="field"><span>Digite EXCLUIR para confirmar</span><input type="text" name="conf" autocomplete="off" autocapitalize="characters"></label>
      <div class="modal-actions"><button class="btn secondary" value="cancel">Cancelar</button><button class="btn danger" value="ok">Excluir</button></div>`,
    async (_, body) => {
      const conf = body.conf.value.trim().toUpperCase();
      if (conf !== 'EXCLUIR') throw new Error('Digite EXCLUIR para confirmar.');
      await api('POST', `/alunos/${aluno.id}/excluir`, { confirmacao: conf, motivo: fd.get('motivo') });
      toast('Aluno excluído. O histórico foi preservado.');
      renderView();
    });
  };
  main.querySelectorAll('[data-restaurar]').forEach((b) => (b.onclick = () => openModal(
    `<h2>Restaurar aluno</h2><p>Devolver <strong>${esc(b.dataset.nome)}</strong> à lista principal, com as etapas como estavam?</p>
     <div class="error hidden modal-error"></div>
     <div class="modal-actions"><button class="btn secondary" value="cancel">Cancelar</button><button class="btn" value="ok">Restaurar</button></div>`,
    async () => { await api('POST', `/alunos/${b.dataset.restaurar}/restaurar`); toast('Aluno restaurado.'); renderView(); })));
}

// ---------------------------------------------------------------- Usuários
function podeGerir(u) {
  const me = state.me;
  if (u.principal || u.id === me.id) return { perfil: false, etapas: can('MP') || (u.perfil === 'V' && u.id !== me.id), acesso: false, senha: false };
  if (can('MP')) return { perfil: true, etapas: true, acesso: true, senha: true };
  return { perfil: u.perfil === 'V', etapas: u.perfil === 'V', acesso: false, senha: false };
}

async function viewUsuarios(main) {
  const { usuarios } = await api('GET', '/usuarios');
  const nomeEtapa = (id) => (state.etapas.find((e) => e.id === id) || {}).nome || id;
  main.innerHTML = `
    ${can('MP') ? `
    <form class="card" id="novo-user">
      <h2>Novo usuário</h2>
      <div class="error hidden" id="err"></div>
      <label class="field"><span>Nome</span><input type="text" name="nome" required minlength="3"></label>
      <label class="field"><span>Usuário (login)</span><input type="text" name="usuario" required autocapitalize="none" autocomplete="off" placeholder="ex.: joao.silva"></label>
      <label class="field"><span>Senha provisória (mín. 8)</span><input type="text" name="senha" required minlength="8" autocomplete="off"></label>
      <label class="field"><span>Perfil</span><select name="perfil"><option value="V">Voluntário</option><option value="M">Master</option><option value="MP">Master Principal</option></select></label>
      <div class="field"><span class="muted">Etapas sob responsabilidade</span>
        ${state.etapas.map((e) => `<label class="check"><input type="checkbox" name="etapas" value="${e.id}"> ${esc(e.nome)}</label>`).join('')}</div>
      <button class="btn">Criar usuário</button>
      <p class="muted">No primeiro acesso, a pessoa será obrigada a trocar a senha provisória.</p>
    </form>` : ''}
    <div class="card"><h2>Usuários</h2>
      <table class="list"><tbody>${usuarios.map((u) => {
        const g = podeGerir(u);
        return `<tr>
          <td><strong>${esc(u.nome)}</strong> <span class="badge ${u.perfil}">${ROLE_NAMES[u.perfil]}</span>
            ${u.principal ? '<span class="badge">principal</span>' : ''}
            ${!u.ativo ? '<span class="badge off">acesso encerrado</span>' : ''}
            ${u.bloqueado ? '<span class="badge off">bloqueado temporariamente</span>' : ''}
            ${u.trocarSenha && u.ativo ? '<span class="badge">senha provisória</span>' : ''}
            <br><span class="muted">${esc(u.usuario)} · Etapas: ${u.etapas.length ? esc(u.etapas.map(nomeEtapa).join(', ')) : 'nenhuma'}</span></td>
          <td>${g.perfil || g.etapas || g.acesso || g.senha ? `<button class="btn secondary small" data-gerir="${u.id}">Gerenciar</button>` : ''}</td>
        </tr>`;
      }).join('')}</tbody></table>
    </div>`;

  const f = $('#novo-user');
  if (f) f.onsubmit = async (ev) => {
    ev.preventDefault();
    const fd = new FormData(f);
    try {
      await api('POST', '/usuarios', {
        nome: fd.get('nome'), usuario: fd.get('usuario'), senha: fd.get('senha'), perfil: fd.get('perfil'),
        etapas: fd.getAll('etapas').map(Number),
      });
      toast(`Usuário criado. Informe à pessoa o login "${fd.get('usuario').trim().toLowerCase()}" e a senha provisória.`);
      renderView();
    } catch (e) { const err = $('#err'); err.textContent = e.message; err.classList.remove('hidden'); }
  };
  main.querySelectorAll('[data-gerir]').forEach((b) => (b.onclick = () => gerirUsuario(usuarios.find((u) => u.id === Number(b.dataset.gerir)))));
}

function gerirUsuario(u) {
  const g = podeGerir(u);
  const perfis = can('MP') ? ['V', 'M', 'MP'] : ['V', 'M'];
  openModal(`
    <h2>${esc(u.nome)}</h2>
    <p class="muted">${esc(u.usuario)}</p>
    <div class="error hidden modal-error"></div>
    ${g.perfil ? `<label class="field"><span>Perfil</span><select name="perfil">${perfis.map((r) => `<option value="${r}" ${r === u.perfil ? 'selected' : ''}>${ROLE_NAMES[r]}</option>`).join('')}</select></label>` : ''}
    ${g.etapas ? `<div class="field"><span class="muted">Etapas sob responsabilidade</span>
      ${state.etapas.map((e) => `<label class="check"><input type="checkbox" name="etapas" value="${e.id}" ${u.etapas.includes(e.id) ? 'checked' : ''}> ${esc(e.nome)}</label>`).join('')}</div>` : ''}
    ${g.senha ? `<label class="field"><span>Nova senha provisória (deixe em branco para não alterar)</span><input type="text" name="senha" minlength="8" autocomplete="off"></label>` : ''}
    <div class="modal-actions">
      <button class="btn secondary" value="cancel">Cancelar</button>
      ${g.acesso ? (u.ativo ? '<button class="btn danger" value="desativar">Encerrar acesso</button>' : '<button class="btn ok" value="ativar">Reativar acesso</button>') : ''}
      <button class="btn" value="salvar">Salvar</button>
    </div>`, async (v, body) => {
    if (v === 'desativar' || v === 'ativar') {
      await api('POST', `/usuarios/${u.id}/ativo`, { ativo: v === 'ativar' });
      toast(v === 'ativar' ? 'Acesso reativado.' : 'Acesso encerrado.');
      return renderView();
    }
    const fd = new FormData(body);
    if (g.perfil && fd.get('perfil') !== u.perfil) await api('POST', `/usuarios/${u.id}/perfil`, { perfil: fd.get('perfil') });
    if (g.etapas) {
      const novas = fd.getAll('etapas').map(Number).sort();
      if (novas.join() !== [...u.etapas].sort().join()) await api('PUT', `/usuarios/${u.id}/etapas`, { etapas: novas });
    }
    if (g.senha && fd.get('senha')) await api('POST', `/usuarios/${u.id}/senha`, { senha: fd.get('senha') });
    toast('Alterações salvas.');
    if (u.id === state.me.id) state.me = await api('GET', '/me');
    renderView();
  });
}

// ---------------------------------------------------------------- Turmas
async function viewTurmas(main) {
  const { turmas } = await api('GET', '/turmas');
  state.turmas = turmas;
  main.innerHTML = `
    <form class="card" id="nova-turma">
      <h2>Nova turma</h2>
      <div class="row"><input class="grow" type="text" name="nome" placeholder="Ex.: Turma 2027/1 — Curso de Filosofia" required minlength="2">
      <button class="btn">Criar</button></div>
    </form>
    <div class="card"><h2>Turmas</h2>
      ${turmas.length ? `<table class="list"><tbody>${turmas.map((t) => `
        <tr><td><strong>${esc(t.nome)}</strong> ${t.status === 'encerrada' ? '<span class="badge off">encerrada</span>' : '<span class="badge">aberta</span>'}
          <br><span class="muted">${t.alunos} aluno(s) · criada em ${fmtData(t.created_at)}</span></td>
          <td><button class="btn secondary small" data-turma="${t.id}" data-status="${t.status === 'aberta' ? 'encerrada' : 'aberta'}">${t.status === 'aberta' ? 'Encerrar' : 'Reabrir'}</button></td></tr>`).join('')}</tbody></table>`
        : '<p class="empty">Nenhuma turma ainda.</p>'}
    </div>`;
  $('#nova-turma').onsubmit = async (ev) => {
    ev.preventDefault();
    const nome = $('input', ev.target).value;
    try {
      const r = await api('POST', '/turmas', { nome });
      state.turmaId = r.id; store('cat_turma', String(r.id));
      toast('Turma criada.');
      renderView();
    } catch (e) { toast(e.message, true); }
  };
  main.querySelectorAll('[data-turma]').forEach((b) => (b.onclick = () => openModal(
    `<h2>${b.dataset.status === 'encerrada' ? 'Encerrar turma' : 'Reabrir turma'}</h2>
     <p>${b.dataset.status === 'encerrada' ? 'Com a turma encerrada, ninguém poderá cadastrar alunos nem atualizar etapas nela. Os dados continuam disponíveis para consulta.' : 'A turma voltará a aceitar cadastros e atualizações.'}</p>
     <div class="error hidden modal-error"></div>
     <div class="modal-actions"><button class="btn secondary" value="cancel">Cancelar</button><button class="btn" value="ok">Confirmar</button></div>`,
    async () => { await api('POST', `/turmas/${b.dataset.turma}/status`, { status: b.dataset.status }); toast('Turma atualizada.'); renderView(); })));
}

// ---------------------------------------------------------------- Atividades (auditoria)
const ACOES = {
  sistema_configurado: 'configurou o sistema',
  login: 'entrou no sistema',
  login_bloqueado: 'bloqueou um login após tentativas erradas',
  senha_alterada: 'alterou a própria senha',
  troca_perfil: 'trocou o perfil em operação',
  turma_criada: 'criou uma turma',
  turma_encerrada: 'encerrou uma turma',
  turma_reaberta: 'reabriu uma turma',
  aluno_cadastrado: 'cadastrou aluno',
  aluno_editado: 'editou cadastro de aluno',
  etapa_atualizada: 'atualizou etapa',
  aluno_excluido: 'excluiu aluno',
  aluno_restaurado: 'restaurou aluno',
  usuario_criado: 'criou usuário',
  perfil_alterado: 'alterou perfil de usuário',
  responsabilidades_alteradas: 'alterou responsabilidades de usuário',
  acesso_encerrado: 'encerrou o acesso de usuário',
  acesso_reativado: 'reativou o acesso de usuário',
  senha_redefinida: 'redefiniu senha de usuário',
};

function resumoDetalhes(r) {
  const d = r.details || {};
  const etapaNome = (id) => (state.etapas.find((e) => e.id === id) || {}).nome || id;
  switch (r.action) {
    case 'troca_perfil': return `${ROLE_NAMES[d.de]} → ${ROLE_NAMES[d.para]}`;
    case 'aluno_cadastrado': return d.nome;
    case 'aluno_excluido': return `${d.nome} — motivo: ${d.motivo}`;
    case 'aluno_restaurado': return d.nome;
    case 'etapa_atualizada': return `${d.aluno} · ${d.etapa}: ${d.de === 'concluida' ? 'concluída' : 'pendente'} → ${d.para === 'concluida' ? 'concluída' : 'pendente'}${d.observacao ? ` (“${d.observacao}”)` : ''}`;
    case 'aluno_editado': return Object.entries(d).map(([k, v]) => `${k}: “${v.de}” → “${v.para}”`).join('\n');
    case 'usuario_criado': return `${d.nome} (${d.usuario}) como ${ROLE_NAMES[d.perfil]}`;
    case 'perfil_alterado': return `${d.usuario}: ${ROLE_NAMES[d.de]} → ${ROLE_NAMES[d.para]}`;
    case 'responsabilidades_alteradas': return `${d.usuario}: ${(d.para || []).map(etapaNome).join(', ') || 'nenhuma etapa'}`;
    case 'turma_criada': return d.nome;
    default: return d.usuario || '';
  }
}

async function viewAtividades(main) {
  main.innerHTML = `<div class="card"><h2>Registro de atividades</h2>
    <p class="muted">Toda ação fica associada à identidade real de quem a executou, mesmo quando operando com perfil inferior. Este registro não pode ser alterado nem apagado.</p>
    <div id="logs"></div><button class="btn secondary hidden" id="mais">Carregar mais</button></div>`;
  let ultimo = null;
  const carregar = async () => {
    const { registros } = await api('GET', `/auditoria${ultimo ? `?antes=${ultimo}` : ''}`);
    $('#logs').insertAdjacentHTML('beforeend', registros.map((r) => `
      <div class="log"><div class="quando">${fmtData(r.ts)}</div>
        <strong>${esc(r.user_name || 'Sistema')}</strong>
        ${r.operating_role && r.real_role && r.operating_role !== r.real_role ? `<span class="como">(${ROLE_NAMES[r.real_role]} operando como ${ROLE_NAMES[r.operating_role]})</span>` : ''}
        ${esc(ACOES[r.action] || r.action)}
        ${resumoDetalhes(r) ? `<pre>${esc(resumoDetalhes(r))}</pre>` : ''}
      </div>`).join('') || (ultimo ? '' : '<p class="empty">Nada registrado ainda.</p>'));
    if (registros.length) ultimo = registros[registros.length - 1].id;
    $('#mais').classList.toggle('hidden', registros.length < 100);
  };
  $('#mais').onclick = carregar;
  await carregar();
}

boot();
