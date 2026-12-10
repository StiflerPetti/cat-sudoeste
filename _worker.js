// CAT-Sudoeste — API (Cloudflare Pages Functions + D1)
// Todas as permissões são verificadas AQUI, no servidor. A interface apenas esconde botões.

const RANK = { V: 1, M: 2, MP: 3 };
const ROLE_NAMES = { V: 'Voluntário', M: 'Master', MP: 'Master Principal' };
const SESSION_HOURS = 12;
const PBKDF2_ITER = 100000; // máximo aceito pelo Cloudflare Workers
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const COOKIE = 'cat_session';

// ---------------------------------------------------------------------------
// Esquema do banco (criado automaticamente na configuração inicial)
// ---------------------------------------------------------------------------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('V','M','MP')),
    is_principal INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    pass_hash TEXT NOT NULL,
    pass_salt TEXT NOT NULL,
    pass_iter INTEGER NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 1,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_by INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS one_principal ON users(is_principal) WHERE is_principal = 1`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    operating_role TEXT NOT NULL CHECK (operating_role IN ('V','M','MP')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS turmas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','encerrada')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_by INTEGER REFERENCES users(id)
  )`,
  `CREATE TABLE IF NOT EXISTS etapas (
    id INTEGER PRIMARY KEY,
    codigo TEXT NOT NULL UNIQUE,
    nome TEXT NOT NULL,
    ordem INTEGER NOT NULL
  )`,
  `INSERT OR IGNORE INTO etapas (id, codigo, nome, ordem) VALUES
    (1, 'ficha', 'Ficha', 1),
    (2, 'documentos', 'Apresentar documentos', 2),
    (3, 'pagamento', 'Pagamento', 3),
    (4, 'foto', 'Foto de cadastro', 4)`,
  `CREATE TABLE IF NOT EXISTS alunos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    turma_id INTEGER NOT NULL REFERENCES turmas(id),
    nome_completo TEXT NOT NULL,
    telefone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    observacoes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_by INTEGER REFERENCES users(id),
    updated_at TEXT,
    updated_by INTEGER REFERENCES users(id),
    deleted_at TEXT,
    deleted_by INTEGER REFERENCES users(id),
    delete_reason TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS alunos_turma ON alunos(turma_id, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS aluno_etapas (
    aluno_id INTEGER NOT NULL REFERENCES alunos(id),
    etapa_id INTEGER NOT NULL REFERENCES etapas(id),
    status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','concluida')),
    observacao TEXT NOT NULL DEFAULT '',
    updated_at TEXT,
    updated_by INTEGER REFERENCES users(id),
    PRIMARY KEY (aluno_id, etapa_id)
  )`,
  `CREATE TABLE IF NOT EXISTS user_etapas (
    user_id INTEGER NOT NULL REFERENCES users(id),
    etapa_id INTEGER NOT NULL REFERENCES etapas(id),
    PRIMARY KEY (user_id, etapa_id)
  )`,
  `CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    user_id INTEGER,
    user_name TEXT,
    real_role TEXT,
    operating_role TEXT,
    action TEXT NOT NULL,
    entity TEXT,
    entity_id INTEGER,
    details TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS audit_ts ON audit(id DESC)`,
  // Proteções no próprio banco (valem mesmo se alguém mexer direto no D1)
  `CREATE TRIGGER IF NOT EXISTS principal_no_delete BEFORE DELETE ON users
    WHEN OLD.is_principal = 1
    BEGIN SELECT RAISE(ABORT, 'O Master Principal não pode ser excluído.'); END`,
  `CREATE TRIGGER IF NOT EXISTS principal_no_demote BEFORE UPDATE ON users
    WHEN OLD.is_principal = 1 AND (NEW.role <> 'MP' OR NEW.active <> 1 OR NEW.is_principal <> 1)
    BEGIN SELECT RAISE(ABORT, 'O Master Principal não pode ser rebaixado nem desativado.'); END`,
  `CREATE TRIGGER IF NOT EXISTS alunos_no_hard_delete BEFORE DELETE ON alunos
    BEGIN SELECT RAISE(ABORT, 'Alunos não são apagados; use a exclusão com histórico.'); END`,
  `CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
    BEGIN SELECT RAISE(ABORT, 'O registro de atividades não pode ser alterado.'); END`,
  `CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
    BEGIN SELECT RAISE(ABORT, 'O registro de atividades não pode ser apagado.'); END`,
];

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/.{2}/g).map((h) => parseInt(h, 16)));

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return toHex(a);
}

async function sha256(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function pbkdf2(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations },
    key,
    256
  );
  return toHex(bits);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password) {
  const salt = randomHex(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITER);
  return { hash, salt, iter: PBKDF2_ITER };
}

function str(v, { min = 0, max = 500, field = 'campo' } = {}) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min) throw new HttpError(400, `${field}: mínimo de ${min} caracteres.`);
  if (s.length > max) throw new HttpError(400, `${field}: máximo de ${max} caracteres.`);
  return s;
}

function intId(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Identificador inválido.');
  return n;
}

function validPassword(p) {
  if (typeof p !== 'string' || p.length < 10) throw new HttpError(400, 'A senha precisa ter pelo menos 10 caracteres.');
  if (p.length > 200) throw new HttpError(400, 'Senha longa demais.');
  return p;
}

function validUsername(u) {
  const s = typeof u === 'string' ? u.trim().toLowerCase() : '';
  if (!/^[a-z0-9._-]{3,32}$/.test(s))
    throw new HttpError(400, 'Usuário: 3 a 32 caracteres, apenas letras minúsculas, números, ponto, hífen ou sublinhado.');
  return s;
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function sessionCookie(token, maxAge) {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 20000) throw new HttpError(413, 'Requisição grande demais.');
  if (!text) return {};
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : {};
  } catch {
    throw new HttpError(400, 'JSON inválido.');
  }
}

async function audit(env, actor, action, entity, entityId, details) {
  await env.DB.prepare(
    `INSERT INTO audit (user_id, user_name, real_role, operating_role, action, entity, entity_id, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      actor ? actor.id : null,
      actor ? actor.name : null,
      actor ? actor.role : null,
      actor ? actor.perfil : null,
      action,
      entity || null,
      entityId ?? null,
      details ? JSON.stringify(details) : null
    )
    .run();
}

function minRole(a, b) {
  return RANK[a] <= RANK[b] ? a : b;
}

// ---------------------------------------------------------------------------
// Sessão
// ---------------------------------------------------------------------------
async function loadSession(request, env) {
  const token = getCookie(request, COOKIE);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.operating_role, u.id, u.username, u.name, u.role, u.is_principal, u.must_change_password
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > datetime('now') AND u.active = 1`
  )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  return {
    tokenHash,
    id: row.id,
    username: row.username,
    name: row.name,
    role: row.role, // perfil real
    // perfil efetivo: nunca acima do perfil real atual (se o perfil real for rebaixado, vale na hora)
    perfil: minRole(row.operating_role, row.role),
    isPrincipal: row.is_principal === 1,
    mustChange: row.must_change_password === 1,
  };
}

function need(actor, role) {
  if (!actor) throw new HttpError(401, 'Faça login.');
  if (RANK[actor.perfil] < RANK[role])
    throw new HttpError(403, `Ação permitida apenas para ${ROLE_NAMES[role]} ou superior (você está operando como ${ROLE_NAMES[actor.perfil]}).`);
}

async function userEtapas(env, userId) {
  const { results } = await env.DB.prepare('SELECT etapa_id FROM user_etapas WHERE user_id = ? ORDER BY etapa_id')
    .bind(userId)
    .all();
  return results.map((r) => r.etapa_id);
}

async function needsSetup(env) {
  const t = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='users'`).first();
  if (!t) return true;
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  return c.n === 0;
}

async function createSession(env, user) {
  const token = randomHex(32);
  const tokenHash = await sha256(token);
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, operating_role, expires_at)
     VALUES (?, ?, ?, datetime('now', '+${SESSION_HOURS} hours'))`
  )
    .bind(tokenHash, user.id, user.role)
    .run();
  return token;
}

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------
const routes = [];
const route = (method, pattern, opts, handler) => {
  const keys = [];
  const re = new RegExp(
    '^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$'
  );
  routes.push({ method, re, keys, handler, ...opts });
};

// --- públicas --------------------------------------------------------------
route('GET', '/status', { public: true }, async ({ env }) => {
  return json({ needsSetup: await needsSetup(env) });
});

route('POST', '/setup', { public: true }, async ({ env, body }) => {
  if (!(await needsSetup(env))) throw new HttpError(403, 'O sistema já foi configurado.');
  const username = validUsername(body.usuario);
  const name = str(body.nome, { min: 3, max: 100, field: 'Nome' });
  const password = validPassword(body.senha);
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  const ph = await hashPassword(password);
  const user = await env.DB.prepare(
    `INSERT INTO users (username, name, role, is_principal, pass_hash, pass_salt, pass_iter, must_change_password)
     VALUES (?, ?, 'MP', 1, ?, ?, ?, 0) RETURNING id`
  )
    .bind(username, name, ph.hash, ph.salt, ph.iter)
    .first();
  await audit(env, { id: user.id, name, role: 'MP', perfil: 'MP' }, 'sistema_configurado', 'usuario', user.id, { usuario: username });
  return json({ ok: true });
});

const DUMMY_SALT = '00112233445566778899aabbccddeeff';

route('POST', '/login', { public: true }, async ({ env, body }) => {
  if (await needsSetup(env)) throw new HttpError(409, 'Sistema ainda não configurado.');
  const username = typeof body.usuario === 'string' ? body.usuario.trim().toLowerCase() : '';
  const password = typeof body.senha === 'string' ? body.senha : '';
  const generic = new HttpError(401, 'Usuário ou senha incorretos.');

  const u = await env.DB.prepare(
    `SELECT id, username, name, role, active, pass_hash, pass_salt, pass_iter, failed_attempts,
            CASE WHEN locked_until IS NOT NULL AND locked_until > datetime('now') THEN 1 ELSE 0 END AS locked
       FROM users WHERE username = ?`
  )
    .bind(username)
    .first();

  if (!u) {
    await pbkdf2(password || 'x', DUMMY_SALT, PBKDF2_ITER); // tempo de resposta uniforme
    throw generic;
  }
  if (u.locked) throw new HttpError(429, `Muitas tentativas. Tente de novo em até ${LOCK_MINUTES} minutos.`);

  const hash = await pbkdf2(password, u.pass_salt, u.pass_iter);
  if (!safeEqual(hash, u.pass_hash)) {
    const fails = u.failed_attempts + 1;
    if (fails >= MAX_FAILS) {
      await env.DB.prepare(
        `UPDATE users SET failed_attempts = 0, locked_until = datetime('now', '+${LOCK_MINUTES} minutes') WHERE id = ?`
      )
        .bind(u.id)
        .run();
      await audit(env, null, 'login_bloqueado', 'usuario', u.id, { usuario: u.username });
    } else {
      await env.DB.prepare('UPDATE users SET failed_attempts = ? WHERE id = ?').bind(fails, u.id).run();
    }
    throw generic;
  }
  if (u.active !== 1) throw new HttpError(403, 'Seu acesso está desativado. Fale com a coordenação.');

  await env.DB.batch([
    env.DB.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').bind(u.id),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`),
  ]);
  const token = await createSession(env, u);
  await audit(env, { id: u.id, name: u.name, role: u.role, perfil: u.role }, 'login', 'usuario', u.id, null);
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token, SESSION_HOURS * 3600) });
});

route('POST', '/logout', { public: true }, async ({ env, actor }) => {
  if (actor) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(actor.tokenHash).run();
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
});

// --- conta própria (liberadas mesmo com troca de senha pendente) ------------
route('GET', '/me', { allowMustChange: true }, async ({ env, actor }) => {
  return json({
    id: actor.id,
    usuario: actor.username,
    nome: actor.name,
    perfilReal: actor.role,
    perfil: actor.perfil,
    principal: actor.isPrincipal,
    trocarSenha: actor.mustChange,
    etapas: await userEtapas(env, actor.id),
  });
});

route('POST', '/me/senha', { allowMustChange: true }, async ({ env, actor, body }) => {
  const u = await env.DB.prepare('SELECT pass_hash, pass_salt, pass_iter FROM users WHERE id = ?').bind(actor.id).first();
  const atual = typeof body.atual === 'string' ? body.atual : '';
  if (!safeEqual(await pbkdf2(atual, u.pass_salt, u.pass_iter), u.pass_hash))
    throw new HttpError(400, 'A senha atual está incorreta.');
  const nova = validPassword(body.nova);
  if (nova === atual) throw new HttpError(400, 'A nova senha precisa ser diferente da atual.');
  const ph = await hashPassword(nova);
  await env.DB.batch([
    env.DB.prepare(
      'UPDATE users SET pass_hash = ?, pass_salt = ?, pass_iter = ?, must_change_password = 0 WHERE id = ?'
    ).bind(ph.hash, ph.salt, ph.iter, actor.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').bind(actor.id, actor.tokenHash),
  ]);
  await audit(env, actor, 'senha_alterada', 'usuario', actor.id, null);
  return json({ ok: true });
});

route('POST', '/me/perfil', {}, async ({ env, actor, body }) => {
  const perfil = body.perfil;
  if (!RANK[perfil]) throw new HttpError(400, 'Perfil inválido.');
  if (RANK[perfil] > RANK[actor.role])
    throw new HttpError(403, 'Você só pode operar com o seu perfil ou com um perfil inferior.');
  if (perfil === actor.perfil) return json({ ok: true, perfil });
  await env.DB.prepare('UPDATE sessions SET operating_role = ? WHERE token_hash = ?').bind(perfil, actor.tokenHash).run();
  await audit(env, { ...actor, perfil }, 'troca_perfil', 'usuario', actor.id, { de: actor.perfil, para: perfil });
  return json({ ok: true, perfil });
});

// --- dados gerais ----------------------------------------------------------
route('GET', '/etapas', {}, async ({ env }) => {
  const { results } = await env.DB.prepare('SELECT id, codigo, nome, ordem FROM etapas ORDER BY ordem').all();
  return json({ etapas: results });
});

route('GET', '/turmas', {}, async ({ env }) => {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.nome, t.status, t.created_at,
            (SELECT COUNT(*) FROM alunos a WHERE a.turma_id = t.id AND a.deleted_at IS NULL) AS alunos
       FROM turmas t ORDER BY t.status = 'encerrada', t.id DESC`
  ).all();
  return json({ turmas: results });
});

route('POST', '/turmas', { role: 'MP' }, async ({ env, actor, body }) => {
  const nome = str(body.nome, { min: 2, max: 100, field: 'Nome da turma' });
  const t = await env.DB.prepare('INSERT INTO turmas (nome, created_by) VALUES (?, ?) RETURNING id').bind(nome, actor.id).first();
  await audit(env, actor, 'turma_criada', 'turma', t.id, { nome });
  return json({ ok: true, id: t.id });
});

route('POST', '/turmas/:id/status', { role: 'MP' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const status = body.status;
  if (!['aberta', 'encerrada'].includes(status)) throw new HttpError(400, 'Status inválido.');
  const r = await env.DB.prepare('UPDATE turmas SET status = ? WHERE id = ?').bind(status, id).run();
  if (!r.meta.changes) throw new HttpError(404, 'Turma não encontrada.');
  await audit(env, actor, status === 'encerrada' ? 'turma_encerrada' : 'turma_reaberta', 'turma', id, null);
  return json({ ok: true });
});

// --- alunos ----------------------------------------------------------------
async function getTurmaAberta(env, turmaId) {
  const t = await env.DB.prepare('SELECT id, status FROM turmas WHERE id = ?').bind(turmaId).first();
  if (!t) throw new HttpError(404, 'Turma não encontrada.');
  if (t.status !== 'aberta') throw new HttpError(409, 'Esta turma está encerrada.');
  return t;
}

async function getAlunoAtivo(env, id) {
  const a = await env.DB.prepare('SELECT * FROM alunos WHERE id = ?').bind(id).first();
  if (!a) throw new HttpError(404, 'Aluno não encontrado.');
  if (a.deleted_at) throw new HttpError(409, 'Este aluno foi excluído.');
  return a;
}

route('GET', '/alunos', {}, async ({ env, url }) => {
  const turmaId = intId(url.searchParams.get('turma'));
  const { results: alunos } = await env.DB.prepare(
    `SELECT a.id, a.nome_completo, a.telefone, a.email, a.observacoes, a.created_at, a.updated_at,
            uc.name AS criado_por, uu.name AS atualizado_por
       FROM alunos a
       LEFT JOIN users uc ON uc.id = a.created_by
       LEFT JOIN users uu ON uu.id = a.updated_by
      WHERE a.turma_id = ? AND a.deleted_at IS NULL
      ORDER BY a.nome_completo COLLATE NOCASE`
  )
    .bind(turmaId)
    .all();
  const { results: etapas } = await env.DB.prepare(
    `SELECT ae.aluno_id, ae.etapa_id, ae.status, ae.observacao, ae.updated_at, u.name AS por
       FROM aluno_etapas ae
       JOIN alunos a ON a.id = ae.aluno_id
       LEFT JOIN users u ON u.id = ae.updated_by
      WHERE a.turma_id = ? AND a.deleted_at IS NULL`
  )
    .bind(turmaId)
    .all();
  const map = new Map(alunos.map((a) => [a.id, { ...a, etapas: {} }]));
  for (const e of etapas) {
    const a = map.get(e.aluno_id);
    if (a) a.etapas[e.etapa_id] = { status: e.status, observacao: e.observacao, updated_at: e.updated_at, por: e.por };
  }
  return json({ alunos: [...map.values()] });
});

route('POST', '/alunos', {}, async ({ env, actor, body }) => {
  const turmaId = intId(body.turma);
  await getTurmaAberta(env, turmaId);
  const nome = str(body.nome_completo, { min: 3, max: 200, field: 'Nome completo' }).replace(/\s+/g, ' ');
  if (!body.forcar) {
    const dup = await env.DB.prepare(
      `SELECT id FROM alunos WHERE turma_id = ? AND deleted_at IS NULL AND nome_completo = ? COLLATE NOCASE`
    )
      .bind(turmaId, nome)
      .first();
    if (dup) throw new HttpError(409, 'Já existe um aluno com este nome nesta turma.', { duplicado: true });
  }
  const a = await env.DB.prepare(
    'INSERT INTO alunos (turma_id, nome_completo, created_by) VALUES (?, ?, ?) RETURNING id'
  )
    .bind(turmaId, nome, actor.id)
    .first();
  await env.DB.prepare(
    `INSERT INTO aluno_etapas (aluno_id, etapa_id, status) SELECT ?, id, 'pendente' FROM etapas`
  )
    .bind(a.id)
    .run();
  await audit(env, actor, 'aluno_cadastrado', 'aluno', a.id, { nome, turma: turmaId });
  return json({ ok: true, id: a.id });
});

route('PUT', '/alunos/:id', { role: 'M' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const a = await getAlunoAtivo(env, id);
  const novo = {
    nome_completo: str(body.nome_completo, { min: 3, max: 200, field: 'Nome completo' }).replace(/\s+/g, ' '),
    telefone: str(body.telefone ?? '', { max: 40, field: 'Telefone' }),
    email: str(body.email ?? '', { max: 120, field: 'E-mail' }),
    observacoes: str(body.observacoes ?? '', { max: 2000, field: 'Observações' }),
  };
  const mudancas = {};
  for (const k of Object.keys(novo)) if (novo[k] !== a[k]) mudancas[k] = { de: a[k], para: novo[k] };
  if (!Object.keys(mudancas).length) return json({ ok: true });
  await env.DB.prepare(
    `UPDATE alunos SET nome_completo = ?, telefone = ?, email = ?, observacoes = ?,
            updated_at = datetime('now'), updated_by = ? WHERE id = ?`
  )
    .bind(novo.nome_completo, novo.telefone, novo.email, novo.observacoes, actor.id, id)
    .run();
  await audit(env, actor, 'aluno_editado', 'aluno', id, mudancas);
  return json({ ok: true });
});

route('POST', '/alunos/:id/etapas/:etapa', {}, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const etapaId = intId(p.etapa);
  const aluno = await getAlunoAtivo(env, id);
  await getTurmaAberta(env, aluno.turma_id);
  const etapa = await env.DB.prepare('SELECT id, nome FROM etapas WHERE id = ?').bind(etapaId).first();
  if (!etapa) throw new HttpError(404, 'Etapa não encontrada.');
  if (RANK[actor.perfil] < RANK.M) {
    const resp = await env.DB.prepare('SELECT 1 FROM user_etapas WHERE user_id = ? AND etapa_id = ?')
      .bind(actor.id, etapaId)
      .first();
    if (!resp) throw new HttpError(403, `Você não é responsável pela etapa "${etapa.nome}".`);
  }
  const status = body.status;
  if (!['pendente', 'concluida'].includes(status)) throw new HttpError(400, 'Status inválido.');
  const observacao = str(body.observacao ?? '', { max: 1000, field: 'Observação' });
  const antes = await env.DB.prepare('SELECT status, observacao FROM aluno_etapas WHERE aluno_id = ? AND etapa_id = ?')
    .bind(id, etapaId)
    .first();
  await env.DB.prepare(
    `INSERT INTO aluno_etapas (aluno_id, etapa_id, status, observacao, updated_at, updated_by)
     VALUES (?, ?, ?, ?, datetime('now'), ?)
     ON CONFLICT (aluno_id, etapa_id) DO UPDATE SET
       status = excluded.status, observacao = excluded.observacao,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  )
    .bind(id, etapaId, status, observacao, actor.id)
    .run();
  await audit(env, actor, 'etapa_atualizada', 'aluno', id, {
    aluno: aluno.nome_completo,
    etapa: etapa.nome,
    de: antes ? antes.status : null,
    para: status,
    observacao: observacao || undefined,
  });
  return json({ ok: true });
});

// --- exclusões (área específica, Master ou superior) -----------------------
route('POST', '/alunos/:id/excluir', { role: 'M' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  if (body.confirmacao !== 'EXCLUIR') throw new HttpError(400, 'Confirmação ausente. Digite EXCLUIR para confirmar.');
  const motivo = str(body.motivo, { min: 3, max: 500, field: 'Motivo' });
  const a = await getAlunoAtivo(env, id);
  await env.DB.prepare(
    `UPDATE alunos SET deleted_at = datetime('now'), deleted_by = ?, delete_reason = ? WHERE id = ?`
  )
    .bind(actor.id, motivo, id)
    .run();
  await audit(env, actor, 'aluno_excluido', 'aluno', id, { nome: a.nome_completo, motivo });
  return json({ ok: true });
});

route('POST', '/alunos/:id/restaurar', { role: 'M' }, async ({ env, actor, p }) => {
  const id = intId(p.id);
  const a = await env.DB.prepare('SELECT * FROM alunos WHERE id = ?').bind(id).first();
  if (!a || !a.deleted_at) throw new HttpError(404, 'Exclusão não encontrada.');
  await env.DB.prepare(
    `UPDATE alunos SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL,
            updated_at = datetime('now'), updated_by = ? WHERE id = ?`
  )
    .bind(actor.id, id)
    .run();
  await audit(env, actor, 'aluno_restaurado', 'aluno', id, {
    nome: a.nome_completo,
    excluido_em: a.deleted_at,
    motivo_original: a.delete_reason,
  });
  return json({ ok: true });
});

route('GET', '/exclusoes', { role: 'M' }, async ({ env, url }) => {
  const turmaId = intId(url.searchParams.get('turma'));
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.nome_completo, a.deleted_at, a.delete_reason, u.name AS excluido_por
       FROM alunos a LEFT JOIN users u ON u.id = a.deleted_by
      WHERE a.turma_id = ? AND a.deleted_at IS NOT NULL
      ORDER BY a.deleted_at DESC`
  )
    .bind(turmaId)
    .all();
  return json({ exclusoes: results });
});

// --- usuários --------------------------------------------------------------
route('GET', '/usuarios', { role: 'M' }, async ({ env }) => {
  const { results } = await env.DB.prepare(
    `SELECT id, username, name, role, is_principal, active, must_change_password, created_at,
            CASE WHEN locked_until IS NOT NULL AND locked_until > datetime('now') THEN 1 ELSE 0 END AS bloqueado
       FROM users ORDER BY active DESC, CASE role WHEN 'MP' THEN 0 WHEN 'M' THEN 1 ELSE 2 END, name COLLATE NOCASE`
  ).all();
  const { results: ue } = await env.DB.prepare('SELECT user_id, etapa_id FROM user_etapas').all();
  const etapasPor = {};
  for (const r of ue) (etapasPor[r.user_id] ||= []).push(r.etapa_id);
  return json({
    usuarios: results.map((u) => ({
      id: u.id,
      usuario: u.username,
      nome: u.name,
      perfil: u.role,
      principal: u.is_principal === 1,
      ativo: u.active === 1,
      trocarSenha: u.must_change_password === 1,
      bloqueado: u.bloqueado === 1,
      criado_em: u.created_at,
      etapas: etapasPor[u.id] || [],
    })),
  });
});

async function validEtapas(env, list) {
  if (!Array.isArray(list)) return [];
  const ids = [...new Set(list.map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(`SELECT id FROM etapas WHERE id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids)
    .all();
  return results.map((r) => r.id);
}

route('POST', '/usuarios', { role: 'MP' }, async ({ env, actor, body }) => {
  const username = validUsername(body.usuario);
  const name = str(body.nome, { min: 3, max: 100, field: 'Nome' });
  const role = body.perfil;
  if (!RANK[role]) throw new HttpError(400, 'Perfil inválido.');
  if (typeof body.senha !== 'string' || body.senha.length < 8)
    throw new HttpError(400, 'A senha provisória precisa ter pelo menos 8 caracteres.');
  const exists = await env.DB.prepare('SELECT 1 FROM users WHERE username = ?').bind(username).first();
  if (exists) throw new HttpError(409, 'Este nome de usuário já existe.');
  const ph = await hashPassword(body.senha);
  const u = await env.DB.prepare(
    `INSERT INTO users (username, name, role, pass_hash, pass_salt, pass_iter, must_change_password, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?) RETURNING id`
  )
    .bind(username, name, role, ph.hash, ph.salt, ph.iter, actor.id)
    .first();
  const etapas = await validEtapas(env, body.etapas);
  if (etapas.length)
    await env.DB.batch(
      etapas.map((e) => env.DB.prepare('INSERT INTO user_etapas (user_id, etapa_id) VALUES (?, ?)').bind(u.id, e))
    );
  await audit(env, actor, 'usuario_criado', 'usuario', u.id, { usuario: username, nome: name, perfil: role, etapas });
  return json({ ok: true, id: u.id });
});

async function getUser(env, id) {
  const u = await env.DB.prepare('SELECT id, username, name, role, is_principal, active FROM users WHERE id = ?')
    .bind(id)
    .first();
  if (!u) throw new HttpError(404, 'Usuário não encontrado.');
  return u;
}

route('POST', '/usuarios/:id/perfil', { role: 'M' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const novo = body.perfil;
  if (!RANK[novo]) throw new HttpError(400, 'Perfil inválido.');
  const u = await getUser(env, id);
  if (u.is_principal) throw new HttpError(403, 'O perfil do Master Principal não pode ser alterado.');
  if (u.id === actor.id) throw new HttpError(403, 'Você não pode alterar o seu próprio perfil.');
  if (actor.perfil === 'M') {
    // Master: só altera usuários Voluntários, e no máximo até Master
    if (u.role !== 'V') throw new HttpError(403, 'Como Master, você só pode alterar o perfil de Voluntários.');
    if (novo === 'MP') throw new HttpError(403, 'Como Master, você não pode conceder o perfil Master Principal.');
  }
  if (novo === u.role) return json({ ok: true });
  await env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(novo, id).run();
  await audit(env, actor, 'perfil_alterado', 'usuario', id, { usuario: u.username, de: u.role, para: novo });
  return json({ ok: true });
});

route('PUT', '/usuarios/:id/etapas', { role: 'M' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const u = await getUser(env, id);
  if (actor.perfil === 'M' && u.role !== 'V')
    throw new HttpError(403, 'Como Master, você só define responsabilidades de Voluntários.');
  const etapas = await validEtapas(env, body.etapas);
  const antes = await userEtapas(env, id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM user_etapas WHERE user_id = ?').bind(id),
    ...etapas.map((e) => env.DB.prepare('INSERT INTO user_etapas (user_id, etapa_id) VALUES (?, ?)').bind(id, e)),
  ]);
  await audit(env, actor, 'responsabilidades_alteradas', 'usuario', id, { usuario: u.username, de: antes, para: etapas });
  return json({ ok: true });
});

route('POST', '/usuarios/:id/ativo', { role: 'MP' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const ativo = body.ativo === true;
  const u = await getUser(env, id);
  if (u.is_principal) throw new HttpError(403, 'O Master Principal não pode ser desativado.');
  if (u.id === actor.id) throw new HttpError(403, 'Você não pode desativar a si mesmo.');
  const stmts = [env.DB.prepare('UPDATE users SET active = ? WHERE id = ?').bind(ativo ? 1 : 0, id)];
  if (!ativo) stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id));
  await env.DB.batch(stmts);
  await audit(env, actor, ativo ? 'acesso_reativado' : 'acesso_encerrado', 'usuario', id, { usuario: u.username });
  return json({ ok: true });
});

route('POST', '/usuarios/:id/senha', { role: 'MP' }, async ({ env, actor, body, p }) => {
  const id = intId(p.id);
  const u = await getUser(env, id);
  if (u.is_principal) throw new HttpError(403, 'A senha do Master Principal só é trocada por ele mesmo.');
  if (typeof body.senha !== 'string' || body.senha.length < 8)
    throw new HttpError(400, 'A senha provisória precisa ter pelo menos 8 caracteres.');
  const ph = await hashPassword(body.senha);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET pass_hash = ?, pass_salt = ?, pass_iter = ?, must_change_password = 1,
              failed_attempts = 0, locked_until = NULL WHERE id = ?`
    ).bind(ph.hash, ph.salt, ph.iter, id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
  ]);
  await audit(env, actor, 'senha_redefinida', 'usuario', id, { usuario: u.username });
  return json({ ok: true });
});

// --- auditoria -------------------------------------------------------------
route('GET', '/auditoria', { role: 'M' }, async ({ env, url }) => {
  const antes = Number(url.searchParams.get('antes')) || 2 ** 53 - 1;
  const { results } = await env.DB.prepare(
    `SELECT id, ts, user_id, user_name, real_role, operating_role, action, entity, entity_id, details
       FROM audit WHERE id < ? ORDER BY id DESC LIMIT 100`
  )
    .bind(antes)
    .all();
  return json({
    registros: results.map((r) => ({ ...r, details: r.details ? JSON.parse(r.details) : null })),
  });
});

// ---------------------------------------------------------------------------
// Despacho
// ---------------------------------------------------------------------------
async function handle({ request, env, params }) {
  if (!env.DB) throw new HttpError(500, 'Banco de dados não configurado: crie o vínculo D1 com o nome DB.');
  const url = new URL(request.url);
  const path = '/' + [].concat(params.path || []).join('/');
  const method = request.method;

  // Proteção contra requisições forjadas de outros sites
  if (method !== 'GET' && request.headers.get('X-Requested-With') !== 'cat')
    throw new HttpError(403, 'Requisição recusada.');

  let match = null;
  let methodMismatch = false;
  for (const r of routes) {
    const m = path.match(r.re);
    if (!m) continue;
    if (r.method !== method) {
      methodMismatch = true;
      continue;
    }
    match = { r, p: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    break;
  }
  if (!match) throw new HttpError(methodMismatch ? 405 : 404, 'Rota não encontrada.');

  const body = method === 'GET' ? {} : await readJson(request);
  const setup = match.r.public && (path === '/status' || path === '/setup');
  const actor = setup ? null : (await needsSetup(env)) ? null : await loadSession(request, env);

  if (!match.r.public) {
    if (!actor) throw new HttpError(401, 'Sessão expirada. Faça login novamente.');
    if (actor.mustChange && !match.r.allowMustChange)
      throw new HttpError(403, 'Troque a sua senha provisória antes de continuar.', { trocarSenha: true });
    if (match.r.role) need(actor, match.r.role);
  }

  return match.r.handler({ request, env, url, body, actor, p: match.p });
}

async function onRequest(context) {
  try {
    return await handle(context);
  } catch (e) {
    if (e instanceof HttpError) return json({ erro: e.message, ...(e.extra || {}) }, e.status);
    console.error(e);
    return json({ erro: 'Erro interno. Tente novamente.' }, 500);
  }
}

// ---------------------------------------------------------------------------
// Ponto de entrada único (modo _worker.js do Cloudflare Pages)
// ---------------------------------------------------------------------------
const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
const BLOQUEADOS = ['/_worker.js', '/README.md', '/readme.md'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let res;
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const path = url.pathname.slice(4).split('/').filter(Boolean);
      res = await onRequest({ request, env, params: { path } });
    } else if (BLOQUEADOS.includes(url.pathname)) {
      res = new Response('Não encontrado', { status: 404 });
    } else {
      res = await env.ASSETS.fetch(request);
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
    return out;
  },
};
