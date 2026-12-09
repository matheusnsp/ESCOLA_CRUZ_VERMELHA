// Aviso "Doação solidária obrigatória" no site (2026-12-09; lib/aviso-doacao.js): antes de pagar, em cada curso
// presencial. Brief: .superpowers/sdd/aviso-doacao/brief.md. Regras da lib, telas (estático), e-mail e, com Postgres
// LOCAL, a página do curso e o passo do contrato pelas rotas reais.
require('dotenv').config();
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const ejs = require('ejs');
const aviso = require('../src/lib/aviso-doacao');

const ler = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const modelo = { avisoSite: 'Traga *sabão*.' };

// ---------------------------------------------------------------- lib
test('textoParaCurso: padrão, próprio, nenhum, só online', () => {
  assert.equal(aviso.textoParaCurso({ id: 'c' }, modelo), 'Traga *sabão*.');
  assert.equal(aviso.textoParaCurso({ id: 'c', avisoDoacao: 'padrao' }, modelo), 'Traga *sabão*.');
  assert.equal(aviso.textoParaCurso({ id: 'c', avisoDoacao: 'proprio', avisoDoacaoTexto: ' Traga *1 kg*. ' }, modelo), 'Traga *1 kg*.');
  assert.equal(aviso.textoParaCurso({ id: 'c', avisoDoacao: 'proprio', avisoDoacaoTexto: '' }, modelo), 'Traga *sabão*.', 'próprio sem texto cai no padrão');
  assert.equal(aviso.textoParaCurso({ id: 'c', avisoDoacao: 'nenhum' }, modelo), null);
  assert.equal(aviso.textoParaCurso({ id: 'c', online: { somenteOnline: true } }, modelo), null, 'curso só online nunca mostra');
  assert.equal(aviso.textoParaCurso({ id: 'c', online: { preco: 10 } }, modelo), 'Traga *sabão*.', 'presencial com versão online mostra');
  assert.equal(aviso.textoParaCurso({ id: 'c' }, { avisoSite: '  ' }), aviso.TEXTO_PADRAO, 'modelo vazio = texto original');
  assert.equal(aviso.textoParaCurso(null, modelo), null);
});

test('html: escapa e converte *x* em <strong>', () => {
  assert.equal(aviso.html('a *b* <x> "q"\nc'), 'a <strong>b</strong> &lt;x&gt; &quot;q&quot;<br>c');
  assert.equal(aviso.html(null), '');
  assert.match(aviso.html(aviso.TEXTO_PADRAO), /<strong>sabão em pó ou líquido, ou 1 pacote de doces e um brinquedo<\/strong>/);
});

test('o modelo das boas-vindas tem o aviso (chave aviso_doacao_site) e /modelos salva o campo', () => {
  const bv = require('../src/lib/boas-vindas');
  assert.equal(bv.PADROES.avisoSite, aviso.TEXTO_PADRAO);
  assert.match(ler('src/lib/boas-vindas.js'), /avisoSite: 'aviso_doacao_site'/);
  assert.match(ler('src/routes/admin.js'), /salvarModelo\(\{[^}]*avisoSite: req\.body\.avisoSite/);
  assert.match(ler('src/views/admin/modelos.ejs'), /<textarea name="avisoSite"[^>]*><%= modelo\.avisoSite %><\/textarea>/);
});

// ---------------------------------------------------------------- telas (estático)
test('seção Inscrição e publicação: select do aviso e textarea do texto próprio; nada de script novo', async () => {
  const v = ler('src/views/admin/_curso-secao-publicacao.ejs');
  assert.match(v, /<select name="avisoDoacao">[\s\S]*value="padrao"[\s\S]*value="proprio"[\s\S]*value="nenhum"/);
  assert.match(v, /<textarea name="avisoDoacaoTexto"/);
  assert.doesNotMatch(v, /<script/);
  assert.match(ler('src/public/admin.css'), /select\[name="avisoDoacao"\] option\[value="proprio"\]:checked/);
  const html = await ejs.renderFile(path.join(__dirname, '..', 'src/views/admin/_curso-secao-publicacao.ejs'), { c: { avisoDoacao: 'proprio', avisoDoacaoTexto: 'Meu *texto*' } });
  assert.match(html, /value="proprio" selected/);
  assert.match(html, /<textarea name="avisoDoacaoTexto"[^>]*>Meu \*texto\*<\/textarea>/);
});

test('inscrição: caixa .chk-doacao antes do aceite, checkbox e campo oculto nos 4 formulários; sem bloco <script> novo', () => {
  const v = ler('src/views/inscrever.ejs');
  assert.ok(v.indexOf('class="chk-doacao') < v.indexOf('class="chk-aceite'));
  assert.match(v, /id="cienteDoacao"/);
  assert.equal((v.match(/<input type="hidden" name="cienteDoacao"/g) || []).length, 4, 'um campo oculto em cada formulário que cria a matrícula');
  assert.equal((v.match(/<script>/g) || []).length, 2, 'os dois blocos inline que a tela já tinha (contrato e taxa)');
  assert.match(v, /chkDoacao/);
});

test('página do curso: caixa .v-doacao abaixo de "Escolha sua turma" e linha .v-invest-doacao acima de "Dúvidas?"', () => {
  const v = ler('src/views/curso-detalhe.ejs');
  const h2 = v.indexOf("'Escolha sua turma'");
  const caixa = v.indexOf('class="v-doacao"');
  assert.ok(h2 > 0 && caixa > h2 && caixa < v.indexOf('class="v-vazio v-vazio-esq"'));
  assert.ok(v.indexOf('class="v-invest-doacao"') < v.indexOf('class="v-invest-whats"'));
  assert.match(ler('src/public/vitrine.css'), /\.v-doacao \{[^}]*border: 2px solid var\(--v-red\)/);
});

test('Minha conta: linha .ct-doacao no card presencial; ficha do aluno mostra "Ciente da doação"', () => {
  const v = ler('src/views/minha-conta.ejs');
  assert.ok(v.indexOf('class="ct-doacao"') > v.indexOf('class="ct-pills"'));
  assert.match(v, /Doação solidária obrigatória na entrada:/);
  assert.match(ler('src/routes/painel.js'), /avisosDeDoacao\(matriculas\)/);
  assert.match(ler('src/views/admin/aluno-matriculas.ejs'), /Ciente da doação em <%= new Date\(m\.cienteDoacaoEm\)/);
  assert.match(ler('src/routes/admin.js'), /await extras\.anexar\('matricula', matriculas\);/);
  assert.match(ler('src/lib/status-pagamento.js'), /avisoDoacao: await require\('\.\/aviso-doacao'\)\.textoDoCurso\(m\.turma\.curso\)/);
});

// ---------------------------------------------------------------- e-mail (só o HTML; nada é enviado)
test('e-mail de matrícula confirmada: parágrafo em destaque só quando o curso mostra o aviso', () => {
  const { htmlMatriculaConfirmada } = require('../src/lib/email');
  const base = { curso: 'Socorrista', inicioTurma: '01/03/2027', aulas: [], plano: 'A_VISTA', link: 'http://x/minha-conta' };
  const com = htmlMatriculaConfirmada('Ana', { ...base, avisoDoacao: 'Traga *sabão* <b>' });
  assert.match(com, /Doação solidária obrigatória/);
  assert.match(com, /background:#fff4f4;border:2px solid #cc0000/);
  assert.match(com, /Traga <strong>sabão<\/strong> &lt;b&gt;/);
  assert.ok(com.indexOf('Doação solidária obrigatória') < com.indexOf('Ver minha matrícula'));
  const sem = htmlMatriculaConfirmada('Ana', base);
  assert.doesNotMatch(sem, /Doação solidária obrigatória/);
  assert.match(sem, /Ver minha matrícula/);
});

// ---------------------------------------------------------------- rotas reais (Postgres LOCAL)
const temBanco = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '');
const cpf = () => { const d = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10)); for (const n of [9, 10]) { const s = d.reduce((a, x, i) => a + x * (n + 1 - i), 0); d.push((s * 10) % 11 % 10); } return d.join(''); };

describe('aviso da doação pelas rotas', { skip: temBanco ? false : 'sem DATABASE_URL local' }, () => {
  const prisma = require('../src/db');
  const extras = require('../src/lib/extras');
  const vitrine = require('../src/lib/vitrine');
  const cache = require('../src/lib/cache-rapido');
  const s = String(Date.now()).slice(-7);
  let server; let site; let curso; let turma; let aluno; let avisoAntes;
  const cursos = [];

  const novoCurso = async (nome, ex) => {
    const c = await prisma.curso.create({ data: { nome: `${nome} ${s}`, cargaHoraria: 8, precoAvista: 500, precoCheio: 600, parcelas: 6, valorParcela: 100, taxaMatricula: 50, ativo: true } });
    if (ex) await extras.salvarExtra('curso', c.id, ex);
    cursos.push(c);
    return c;
  };
  const pagina = async (c) => { cache.limparTudo(); return (await fetch(site + vitrine.urlCurso(c))).text(); };

  before(async () => {
    avisoAntes = await prisma.configuracao.findUnique({ where: { chave: 'aviso_doacao_site' } });
    await prisma.configuracao.deleteMany({ where: { chave: 'aviso_doacao_site' } }); // texto padrão durante o teste
    curso = await novoCurso('Socorrista doação');
    turma = await prisma.turma.create({ data: { cursoId: curso.id, inicioPrevisto: new Date('2099-03-01T12:00:00Z'), vagas: 50, status: 'ABERTA' } });
    aluno = await prisma.usuario.create({ data: { nome: 'Aluno Doação Teste', email: `aluno-doacao-${s}@teste.local`, papel: 'ALUNO', cpfCnpj: cpf(), tipoDocumento: 'CPF', cep: '20000000', logradouro: 'Rua', numero: '1', bairro: 'Centro', cidade: 'Rio', uf: 'RJ', celular: '21987654321' } });
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'src', 'views'));
    app.locals.asset = require('../src/lib/assets').asset;
    app.locals.urlCurso = vitrine.urlCurso;
    app.locals.requisitoCurso = vitrine.requisitoCurso;
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'teste', resave: false, saveUninitialized: true }));
    app.use((req, res, next) => { const u = req.get('x-teste-usuario'); if (u) { req.session.usuarioId = u; req.session.papel = 'ALUNO'; } Object.assign(res.locals, { csrfToken: 'x', isAdmin: false, urlSite: 'https://escola.exemplo' }); next(); });
    app.use(require('../src/routes/cursos'));
    app.use((r, res) => res.status(404).send('404'));
    await new Promise((r) => { server = app.listen(0, r); });
    site = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server.close();
    await prisma.matricula.deleteMany({ where: { alunoId: aluno.id } });
    await prisma.configuracao.deleteMany({ where: { chave: { startsWith: 'extra:matricula:' }, valor: { contains: 'cienteDoacaoEm' } } });
    await prisma.turma.deleteMany({ where: { cursoId: { in: cursos.map((c) => c.id) } } });
    await prisma.configuracao.deleteMany({ where: { chave: { in: cursos.map((c) => `extra:curso:${c.id}`) } } });
    await prisma.curso.deleteMany({ where: { id: { in: cursos.map((c) => c.id) } } });
    await prisma.usuario.delete({ where: { id: aluno.id } });
    if (avisoAntes) await prisma.configuracao.create({ data: { chave: 'aviso_doacao_site', valor: avisoAntes.valor } });
    cache.limparTudo();
    await prisma.$disconnect();
  });

  test('página do curso: texto padrão na caixa e no card; "não mostrar" tira tudo; texto próprio sai no lugar', async () => {
    const html = await pagina(curso);
    assert.match(html, /class="v-doacao"[\s\S]*?<b>Doação solidária obrigatória<\/b>[\s\S]*?<strong>sabão em pó ou líquido, ou 1 pacote de doces e um brinquedo<\/strong>/);
    assert.match(html, /class="v-invest-doacao"[^>]*>[\s\S]*?\+ doação solidária obrigatória na entrada/);
    assert.ok(html.indexOf('class="v-doacao"') < html.indexOf('class="v-turma"'), 'a caixa vem antes dos cards de turma');

    const nenhum = await novoCurso('Sem aviso', { avisoDoacao: 'nenhum' });
    const h2 = await pagina(nenhum);
    assert.doesNotMatch(h2, /v-doacao|v-invest-doacao|doação solidária/i);

    const proprio = await novoCurso('Aviso próprio', { avisoDoacao: 'proprio', avisoDoacaoTexto: 'Traga *1 kg de alimento* na recepção.' });
    const h3 = await pagina(proprio);
    assert.match(h3, /class="v-doacao"[\s\S]*?Traga <strong>1 kg de alimento<\/strong> na recepção\./);
    assert.doesNotMatch(h3, /sabão em pó/);
  });

  test('/modelos: o texto salvo em aviso_doacao_site passa a valer na página; vazio volta ao padrão', async () => {
    const bv = require('../src/lib/boas-vindas');
    await bv.salvarModelo({ avisoSite: 'Aviso *novo* da escola.' });
    assert.equal((await prisma.configuracao.findUnique({ where: { chave: 'aviso_doacao_site' } })).valor, 'Aviso *novo* da escola.');
    assert.match(await pagina(curso), /Aviso <strong>novo<\/strong> da escola\./);
    await bv.salvarModelo({ avisoSite: '' });
    assert.equal(await prisma.configuracao.findUnique({ where: { chave: 'aviso_doacao_site' } }), null, 'vazio apaga a chave');
    assert.equal((await bv.lerModelo()).avisoSite, aviso.TEXTO_PADRAO);
    assert.match(await pagina(curso), /sabão em pó ou líquido/);
  });

  const post = (corpo) => fetch(`${site}/inscrever/${turma.id}`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ _csrf: 'x', ...corpo }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-teste-usuario': aluno.id },
  });

  test('inscrição: o passo do contrato mostra a caixa; o POST sem cienteDoacao volta com erro; com, grava cienteDoacaoEm', async () => {
    const r = await fetch(`${site}/inscrever/${turma.id}`, { headers: { 'x-teste-usuario': aluno.id } });
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /class="chk-doacao[^"]*"[\s\S]*?<strong>sabão em pó ou líquido, ou 1 pacote de doces e um brinquedo<\/strong>[\s\S]*?id="cienteDoacao"(?! checked)/);
    assert.match(html, /Estou ciente de que a doação solidária é obrigatória para entrar na aula\./);
    assert.ok(html.indexOf('class="chk-doacao') < html.indexOf('id="aceiteContrato"'));
    // Sem token da Únicopag o parcelado não é oferecido (só o à vista); o que importa é um campo oculto por formulário.
    const forms = (html.match(/<form method="POST" action="\/inscrever\/[^"/]+" novalidate/g) || []).length;
    assert.ok(forms >= 1);
    assert.equal((html.match(/<input type="hidden" name="cienteDoacao" value=""/g) || []).length, forms, 'um campo oculto (vazio até marcar) por formulário');

    const sem = await post({ plano: 'PARCELADO' });
    assert.equal(sem.status, 400);
    const hs = await sem.text();
    assert.match(hs, /Marque que está ciente da doação solidária\./);
    assert.match(hs, /id="cienteDoacao" checked/, 'volta no passo do pagamento com o checkbox marcado, como o do contrato');
    assert.equal(await prisma.matricula.count({ where: { alunoId: aluno.id } }), 0, 'nada foi gravado');

    const antes = Date.now();
    const com = await post({ plano: 'PARCELADO', cienteDoacao: '1' });
    assert.equal(com.status, 302);
    assert.match(com.headers.get('location'), /\/pagar-taxa$/);
    const m = await prisma.matricula.findFirst({ where: { alunoId: aluno.id, turmaId: turma.id } });
    assert.ok(m);
    const ex = await extras.lerExtra('matricula', m.id);
    assert.ok(ex.cienteDoacaoEm && new Date(ex.cienteDoacaoEm).getTime() >= antes - 1000, 'cienteDoacaoEm gravado');
  });

  test('curso marcado "não mostrar": o POST não exige cienteDoacao e nada é gravado na matrícula', async () => {
    const nenhum = await novoCurso('Sem aviso inscrição', { avisoDoacao: 'nenhum' });
    const t2 = await prisma.turma.create({ data: { cursoId: nenhum.id, inicioPrevisto: new Date('2099-04-01T12:00:00Z'), vagas: 50, status: 'ABERTA' } });
    const html = await (await fetch(`${site}/inscrever/${t2.id}`, { headers: { 'x-teste-usuario': aluno.id } })).text();
    assert.doesNotMatch(html, /chk-doacao|<input type="hidden" name="cienteDoacao"/);
    const r = await fetch(`${site}/inscrever/${t2.id}`, {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ _csrf: 'x', plano: 'PARCELADO' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-teste-usuario': aluno.id },
    });
    assert.equal(r.status, 302);
    const m = await prisma.matricula.findFirst({ where: { alunoId: aluno.id, turmaId: t2.id } });
    assert.deepEqual(await extras.lerExtra('matricula', m.id), {});
  });
});
