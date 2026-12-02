// Financeiro por período (02/12/2026): lib/financeiro-periodo.js, a seção "Recebidos por período" e a tabela
// mês a mês do GET /financeiro, e a exportação do período. Postgres LOCAL para a parte com banco.
// O ponto central: o período "este mês" tem que bater com os cartões "Recebido por conta" do Financeiro.
require('dotenv').config();
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const cpf = require('./helpers/cpf');

const P = require('../src/lib/financeiro-periodo');
const ler = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');

// ---------------------------------------------------------------- datas e períodos (sem banco)

test('periodos: atalhos no dia de Brasília (este mês, mês passado, 30 dias, 12 meses)', () => {
  const p = P.periodos('2026-12-02');
  assert.deepEqual(p.esteMes, { de: '2026-12-01', ate: '2026-12-02' });
  assert.deepEqual(p.mesPassado, { de: '2026-11-01', ate: '2026-11-30' });
  assert.deepEqual(p.ultimos30, { de: '2026-11-03', ate: '2026-12-02' });
  assert.deepEqual(p.ultimos12Meses, { de: '2026-01-01', ate: '2026-12-02' });
  // virada de ano e fevereiro bissexto
  assert.deepEqual(P.periodos('2027-01-15').mesPassado, { de: '2026-12-01', ate: '2026-12-31' });
  assert.deepEqual(P.periodos('2028-03-01').mesPassado, { de: '2028-02-01', ate: '2028-02-29' });
  assert.equal(P.rotuloMes('2026-11'), 'nov/2026');
  assert.equal(P.somarMeses('2026-01', -11), '2025-02');
});

test('intervalo: inválido ou vazio = mês atual; ate < de troca; limites 00:00 e 23:59:59.999 de Brasília', () => {
  const vazio = P.intervalo({}, '2026-12-02');
  assert.deepEqual([vazio.de, vazio.ate, vazio.padrao], ['2026-12-01', '2026-12-02', true]);
  for (const ruim of [{ de: 'ontem', ate: '2026-11-10' }, { de: '2026-02-30', ate: '2026-11-10' }, { de: '2026-10-10' }, { de: ['2026-10-10'], ate: '2026-11-10' }, { de: '2026-10-10', ate: '2026-11-10T00:00' }]) {
    assert.equal(P.intervalo(ruim, '2026-12-02').padrao, true, JSON.stringify(ruim));
  }
  const troca = P.intervalo({ de: '2026-11-10', ate: '2026-10-10' });
  assert.deepEqual([troca.de, troca.ate, troca.padrao], ['2026-10-10', '2026-11-10', false]);
  assert.equal(troca.inicio.toISOString(), '2026-10-10T03:00:00.000Z');
  assert.equal(troca.fim.toISOString(), '2026-11-11T02:59:59.999Z');
});

test('agruparMeses: uma linha por mês, do mais antigo ao mais novo, variação % e mês em andamento', () => {
  const em = (s) => new Date(`${s}T12:00:00-03:00`);
  const linhas = P.agruparMeses({
    recebimentos: [
      { em: em('2026-10-05'), tipo: 'taxa', valor: 100 }, { em: em('2026-10-20'), tipo: 'curso', valor: 900 },
      { em: em('2026-11-03'), tipo: 'tudo', valor: 1000 }, { em: em('2026-11-10'), tipo: 'rapida', valor: 70 }, { em: em('2026-11-12'), tipo: 'lote', valor: 50 },
      { em: new Date('2026-12-01T01:00:00Z'), tipo: 'taxa', valor: 10 }, // 22h de 30/11 em Brasília: é novembro
      { em: em('2025-12-31'), tipo: 'taxa', valor: 999 }, // fora dos 12 meses
    ],
    estornos: [{ em: em('2026-11-25'), valor: 120 }],
    meses: 12, ymFim: '2026-12', hoje: '2026-12-02',
  });
  assert.equal(linhas.length, 12);
  assert.equal(linhas[0].mes, '2026-01');
  assert.equal(linhas[0].variacao, null);
  assert.equal(linhas[11].mes, '2026-12');
  assert.equal(linhas[11].emAndamento, true);
  assert.equal(linhas.filter((l) => l.emAndamento).length, 1);
  const out = linhas.find((l) => l.mes === '2026-10');
  assert.deepEqual([out.rotulo, out.taxa, out.curso, out.outros, out.total, out.qtd], ['out/2026', 100, 900, 0, 1000, 2]);
  const nov = linhas.find((l) => l.mes === '2026-11');
  assert.deepEqual([nov.taxa, nov.curso, nov.outros, nov.estornos, nov.total, nov.liquido, nov.qtd], [10, 1000, 120, 120, 1130, 1010, 4]);
  assert.equal(nov.variacao, 13); // 1130 contra 1000
  assert.equal(linhas[11].variacao, -100);
  assert.equal(linhas.find((l) => l.mes === '2026-09').variacao, null); // anterior em zero: sem variação
  assert.equal(P.mediaMensal(linhas).total, Math.round((2130 / 12) * 100) / 100);
});

// ---------------------------------------------------------------- tela e rota (texto)

test('GET /financeiro passa as MESMAS fontes dos cartões (matrícula rápida e lotes) para a lib', () => {
  const a = ler('routes/admin.js');
  const rota = a.slice(a.indexOf("router.get('/financeiro'"), a.indexOf("router.get('/financeiro/recebidos.xlsx'"));
  assert.match(rota, /mrFin = await matriculaRapida\.resumoPainel\(/);
  assert.match(rota, /const fontesPeriodo = \{ rapida: mrFin, lotes: lotesFin \};/);
  assert.match(rota, /financeiroPeriodo\.resumoPeriodo\(\{ \.\.\.periodo, \.\.\.fontesPeriodo \}\)/);
  assert.match(rota, /financeiroPeriodo\.mesAMes\(fontesPeriodo\)/);
  // exportação: permissão dos relatórios e auditoria com o período
  assert.match(a, /router\.get\('\/financeiro\/recebidos\.xlsx', requirePermissao\('relatorio:baixar'\)/);
  assert.match(a, /router\.get\('\/financeiro\/recebidos\.csv', requirePermissao\('relatorio:baixar'\)/);
  assert.equal((a.match(/'BAIXOU_RELATORIO', 'Relatorio', null, \{ formato: '(xlsx|csv)', de: dados\.periodo\.de, ate: dados\.periodo\.ate \}/g) || []).length, 2);
});

test('view: a seção vem antes de "Recebido por conta", sem script novo, e a exportação só com relatorio:baixar', () => {
  const v = ler('views/admin/financeiro.ejs');
  const secao = v.indexOf('id="periodo"');
  const meses = v.indexOf('id="mes-a-mes"');
  const contas = v.indexOf('Recebido por conta</h2>');
  assert.ok(secao > 0 && meses > secao && contas > meses, 'ordem: período, mês a mês, recebido por conta');
  assert.match(v, /<form method="GET" action="\/financeiro" class="fin-periodo-form"/);
  assert.match(v, /<input type="date" name="de"/);
  assert.match(v, /<input type="date" name="ate"/);
  assert.match(v, /pode\('relatorio:baixar'\)[\s\S]{0,200}urlExportar\('xlsx'\)/);
  assert.match(v, /urlExportar\('csv'\)/);
  assert.match(v, /function urlExportar\(formato\) \{ return '\/financeiro\/recebidos\.' \+ formato \+ '\?de=' \+ _de \+ '&ate=' \+ _ate; \}/);
  // Só o script do filtro da tabela de pagamentos, que já existia; a seção nova não traz JS (CSP).
  assert.equal((v.match(/<script>/g) || []).length, 1);
  assert.ok(v.indexOf('<script>') > contas);
});

// ---------------------------------------------------------------- com banco

const temBanco = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '');
describe('recebidos por período no banco', { skip: temBanco ? false : 'sem DATABASE_URL local' }, () => {
  const prisma = require('../src/db');
  const L = require('../src/lib/ead-lote');
  const matriculaRapida = require('../src/lib/matricula-rapida');
  const financeiroContas = require('../src/lib/financeiro-contas');
  require('../src/lib/email').enviarGestorEscola = async () => {};
  const resumoPainelOriginal = matriculaRapida.resumoPainel;
  const s = String(Date.now()).slice(-7);
  const hoje = P.hojeStr();
  const inicioMes = new Date(`${hoje.slice(0, 8)}01T00:00:00-03:00`);
  // "Agora" dentro do mês atual (no dia 1º às 00:30 de Brasília, "uma hora atrás" ainda era o mês passado).
  const desteMes = new Date(Math.max(inicioMes.getTime() + 3600e3, Date.now() - 3600e3));
  const brt = (x) => new Date(`${x}-03:00`);
  let curso; let turma; let cursoOn; let co; let aluno; const ms = {}; let lote; let server; let site; const usuarios = {};
  const ids = () => Object.values(ms).map((m) => m.id);
  const nossos = (lista) => lista.filter((r) => (r.matriculaId && ids().includes(r.matriculaId)) || String(r.aluno).endsWith(s) || String(r.email).includes(`-per-${s}@`));

  // Matrícula rápida simulada: uma às 23:50 de 10/11 (entra na janela), uma neste mês, uma sem valor.
  const rapidaFalsa = {
    ok: true, pagamentosOk: true, hoje: 0, semana: 0, aguardando: 0, recebidoMes: 0, mesCount: 0, matriculaIds: [], matriculaIdsEncaixe: [],
    recentes: [
      { nome: `Rápida Dentro ${s}`, email: `rapida1-per-${s}@teste.local`, curso: 'Socorrista', quando: brt('2026-11-10T23:50:00'), valor: 120, metodo: 'PIX' },
      { nome: `Rápida Mês ${s}`, email: `rapida2-per-${s}@teste.local`, curso: 'Socorrista', quando: desteMes, valor: 80, metodo: 'CREDITO' },
      { nome: `Rápida Sem Valor ${s}`, email: `rapida3-per-${s}@teste.local`, curso: 'Socorrista', quando: desteMes, valor: null, metodo: null },
    ],
  };

  before(async () => {
    matriculaRapida.resumoPainel = async () => rapidaFalsa;
    curso = await prisma.curso.create({ data: { nome: `Curso Período ${s}`, cargaHoraria: 8, precoAvista: 300, precoCheio: 350, valorParcela: 100, taxaMatricula: 50 } });
    turma = await prisma.turma.create({ data: { cursoId: curso.id, inicioPrevisto: new Date('2099-03-01T12:00:00Z'), vagas: 50, status: 'ABERTA' } });
    cursoOn = await prisma.curso.create({ data: { nome: `Curso Período On ${s}`, cargaHoraria: 2, precoAvista: 0, precoCheio: 0, valorParcela: 0, ativo: false } });
    co = await prisma.cursoOnline.create({ data: { cursoId: cursoOn.id, precoOnline: 49.9 } });
    aluno = await prisma.usuario.create({ data: { nome: `Aluno Período ${s}`, email: `aluno-per-${s}@teste.local`, papel: 'ALUNO', cpfCnpj: cpf() } });
    const outro = async (n) => prisma.usuario.create({ data: { nome: `Aluno Período ${n} ${s}`, email: `aluno${n}-per-${s}@teste.local`, papel: 'ALUNO', cpfCnpj: cpf() } });
    const turmaDe = async () => prisma.turma.create({ data: { cursoId: curso.id, inicioPrevisto: new Date('2099-03-01T12:00:00Z'), vagas: 50, status: 'ABERTA' } });
    const pag = (matriculaId, tipo, gateway, valor, status = 'PAGO') => prisma.pagamento.create({ data: { matriculaId, tipo, gateway, gatewayStatus: gateway === 'manual' ? 'manual:pago' : 'paid', metodo: 'PIX', valor, status } });

    // A: taxa na instituição (segunda) em 05/10, curso na escola (principal) em 20/10 → 50 + 250.
    ms.a = await prisma.matricula.create({ data: { alunoId: aluno.id, turmaId: turma.id, plano: 'PARCELADO', forma: 'PIX', valorCurso: 300, valorTaxaMatricula: 50, taxaConfirmada: true, taxaConfirmadaEm: brt('2026-10-05T15:00:00'), statusPagamento: 'PAGO', confirmadaEm: brt('2026-10-20T10:00:00') } });
    await pag(ms.a.id, 'TAXA', 'unicopag-2', 50);
    await pag(ms.a.id, 'CURSO', 'unicopag', 250);
    // B: só a inscrição, na secretaria, às 23:50 de 10/11 (último instante da janela: entra).
    ms.b = await prisma.matricula.create({ data: { alunoId: (await outro('B')).id, turmaId: turma.id, plano: 'PARCELADO', forma: 'DINHEIRO', valorCurso: 300, valorTaxaMatricula: 100, taxaConfirmada: true, taxaConfirmadaEm: brt('2026-11-10T23:50:00'), statusPagamento: 'PENDENTE' } });
    await pag(ms.b.id, 'TAXA', 'manual', 100);
    // C: matrícula paga de uma vez (tudo), sem Pagamento → secretaria, às 00:10 de 11/11 (fora da janela).
    ms.c = await prisma.matricula.create({ data: { alunoId: (await outro('C')).id, turmaId: turma.id, plano: 'A_VISTA', forma: 'PIX', valorCurso: 200, valorTaxaMatricula: 0, taxaConfirmada: true, taxaConfirmadaEm: brt('2026-11-11T00:10:00'), statusPagamento: 'PAGO', confirmadaEm: brt('2026-11-11T00:10:00') } });
    // D: neste mês, à vista no site da escola (principal) → tudo 400.
    ms.d = await prisma.matricula.create({ data: { alunoId: (await outro('D')).id, turmaId: turma.id, plano: 'A_VISTA', forma: 'CREDITO', valorCurso: 400, valorTaxaMatricula: 0, taxaConfirmada: true, taxaConfirmadaEm: desteMes, statusPagamento: 'PAGO', confirmadaEm: desteMes } });
    await pag(ms.d.id, 'CURSO', 'unicopag', 400);
    // E: estornada em 15/10 (valorCurso 150, como a lista de Estornos).
    ms.e = await prisma.matricula.create({ data: { alunoId: (await outro('E')).id, turmaId: await turmaDe().then((t) => t.id), plano: 'A_VISTA', forma: 'CREDITO', valorCurso: 150, valorTaxaMatricula: 0, taxaConfirmada: true, statusPagamento: 'ESTORNADO', atualizadoEm: brt('2026-10-15T09:00:00') } });
    await pag(ms.e.id, 'CURSO', 'unicopag', 150, 'ESTORNADO');
    // Lote de escola recebido em 05/11 (conta manual).
    const g = { nome: 'Gestor Período', email: `gestor-per-${s}@teste.local`, celular: '', cpf: cpf() };
    lote = (await L.criarLote({ escola: { nome: `Escola Período ${s}` }, cursoOnlineId: co.id, vagas: 5, validoAte: new Date(Date.now() + 864e5), valor: 750, forma: 'EMPENHO', recebidoEm: brt('2026-11-05T11:00:00'), gestor: g, atorId: 'dev' })).lote;

    // Usuários do painel para as rotas: FINANCEIRO (baixa relatório) e COORDENADOR (só vê).
    usuarios.fin = await prisma.usuario.create({ data: { nome: `Fin ${s}`, email: `fin-per-${s}@teste.local`, papel: 'FINANCEIRO' } });
    usuarios.coord = await prisma.usuario.create({ data: { nome: `Coord ${s}`, email: `coord-per-${s}@teste.local`, papel: 'COORDENADOR' } });
    const express = require('express');
    const session = require('express-session');
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'src', 'views'));
    app.locals.montarMenu = require('../src/lib/menu-painel').montarMenu;
    app.locals.asset = require('../src/lib/assets').asset;
    app.locals.statusBadge = () => '';
    app.locals.statusMatricula = () => '';
    app.locals.rotuloTurma = (x) => x;
    app.locals.documentoAluno = () => null;
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'teste', resave: false, saveUninitialized: true }));
    app.use((req, res, next) => { const u = req.get('x-teste-usuario'); if (u) { req.session.usuarioId = u; req.session.papel = req.get('x-teste-papel'); res.locals.usuario = { id: u, nome: 'Teste', papel: req.session.papel }; } res.locals.csrfToken = 'x'; next(); });
    app.use(require('../src/routes/admin'));
    await new Promise((r) => { server = app.listen(0, r); });
    site = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    matriculaRapida.resumoPainel = resumoPainelOriginal;
    if (server) server.close();
    await prisma.pagamento.deleteMany({ where: { matriculaId: { in: ids() } } });
    await prisma.matricula.deleteMany({ where: { id: { in: ids() } } });
    await prisma.logAuditoria.deleteMany({ where: { OR: [{ alvoId: lote.id }, { atorId: { in: [usuarios.fin.id, usuarios.coord.id] } }] } });
    await prisma.loteEad.deleteMany({ where: { cursoOnlineId: co.id } });
    await prisma.escolaEad.deleteMany({ where: { nome: { endsWith: ` ${s}` } } });
    await prisma.turma.deleteMany({ where: { cursoId: curso.id } });
    await prisma.usuario.deleteMany({ where: { email: { contains: `-per-${s}@` } } });
    await prisma.cursoOnline.delete({ where: { id: co.id } });
    await prisma.curso.deleteMany({ where: { id: { in: [curso.id, cursoOn.id] } } });
    await prisma.$disconnect();
  });

  const pegar = (u, papel = 'FINANCEIRO') => fetch(site + u, { redirect: 'manual', headers: { 'x-teste-usuario': usuarios[papel === 'FINANCEIRO' ? 'fin' : 'coord'].id, 'x-teste-papel': papel } });

  test('recebimentos de 10/10 a 10/11: limites inclusivos, por tipo e por conta', async () => {
    const lista = nossos(await P.recebimentos({ de: '2026-10-10', ate: '2026-11-10' }));
    const chave = (r) => `${r.tipo}:${r.conta}:${r.valor}`;
    assert.deepEqual(lista.map(chave).sort(), ['curso:principal:250', 'lote:manual:750', 'rapida:segunda:120', 'taxa:manual:100'].sort());
    // ordenada da mais nova para a mais antiga; a taxa de 23:50 de 10/11 vem primeiro
    assert.equal(lista[0].matriculaId, ms.b.id);
    assert.equal(lista[0].em.toISOString(), '2026-11-11T02:50:00.000Z');
    const curso250 = lista.find((r) => r.tipo === 'curso');
    assert.deepEqual([curso250.aluno, curso250.curso, curso250.matriculaId, curso250.metodo], [`Aluno Período ${s}`, `Curso Período ${s}`, ms.a.id, 'PIX']);
    const loteL = lista.find((r) => r.tipo === 'lote');
    assert.deepEqual([loteL.aluno, loteL.curso, loteL.matriculaId, loteL.loteId], [`Escola Período ${s}`, `Curso Período On ${s}`, null, lote.id]);
    // um dia depois, C (00:10 de 11/11) entra, e a taxa de A (05/10) continua fora
    const maisUm = nossos(await P.recebimentos({ de: '2026-10-10', ate: '2026-11-11' }));
    assert.deepEqual(maisUm.map(chave).sort(), ['curso:principal:250', 'lote:manual:750', 'rapida:segunda:120', 'taxa:manual:100', 'tudo:manual:200'].sort());
    assert.ok(!(await P.recebimentos({ de: '2026-10-06', ate: '2026-11-10' })).some((r) => r.matriculaId === ms.a.id && r.tipo === 'taxa'));
    assert.ok(nossos(await P.recebimentos({ de: '2026-10-05', ate: '2026-10-05' })).some((r) => r.matriculaId === ms.a.id && r.tipo === 'taxa' && r.conta === 'segunda' && r.valor === 50));
  });

  test('estornos e resumo do período', async () => {
    const es = (await P.estornos({ de: '2026-10-01', ate: '2026-10-31' })).filter((e) => e.matriculaId === ms.e.id);
    assert.equal(es.length, 1);
    assert.equal(es[0].valor, 150);
    const base = await P.resumoPeriodo({ de: '2000-01-01', ate: '2000-01-02' }); // sem nada: a forma do objeto
    assert.deepEqual(Object.keys(base.porTipo), ['taxa', 'curso', 'rapida', 'lote']);
    assert.deepEqual(base.porConta, { principal: 0, segunda: 0, manual: 0 });
    const r = await P.resumoPeriodo({ de: '2026-10-10', ate: '2026-11-10' });
    const lista = await P.recebimentos({ de: '2026-10-10', ate: '2026-11-10' });
    const soma = (f) => Math.round(lista.filter(f).reduce((t, x) => t + x.valor, 0) * 100) / 100;
    assert.equal(r.total, soma(() => true));
    assert.equal(r.qtd, lista.length);
    assert.equal(r.porTipo.curso.valor, soma((x) => x.tipo === 'curso' || x.tipo === 'tudo'));
    assert.equal(r.porTipo.taxa.valor, soma((x) => x.tipo === 'taxa'));
    assert.equal(r.porTipo.lote.valor, soma((x) => x.tipo === 'lote'));
    assert.equal(r.porTipo.rapida.valor, soma((x) => x.tipo === 'rapida'));
    assert.equal(r.porConta.principal + r.porConta.segunda + r.porConta.manual, r.total);
    assert.equal(r.liquido, Math.round((r.total - r.estornos.valor) * 100) / 100);
    assert.equal(r.avisoRapida, false);
    const out = await P.resumoPeriodo({ de: '2026-10-01', ate: '2026-10-31' });
    assert.ok(out.estornos.valor >= 150 && out.estornos.qtd >= 1);
    // matrícula rápida fora do ar: segue sem ela e avisa
    const semRapida = await P.resumoPeriodo({ de: '2026-10-10', ate: '2026-11-10', rapida: { ok: false } });
    assert.equal(semRapida.avisoRapida, true);
    assert.equal(semRapida.porTipo.rapida.valor, 0);
    assert.equal(semRapida.total, Math.round((r.total - r.porTipo.rapida.valor) * 100) / 100);
  });

  test('[o ponto central] "este mês" bate com os cartões "Recebido por conta" do Financeiro', async () => {
    // O cálculo do GET /financeiro, copiado (partesComData + matrícula rápida + lotes do mês).
    const [taxaPaga, geradas] = await Promise.all([
      prisma.matricula.findMany({ where: { taxaConfirmada: true } }),
      prisma.matricula.findMany({ where: { statusPagamento: { in: ['PAGO', 'PARCELADO'] } } }),
    ]);
    const idsFin = [...new Set([...taxaPaga, ...geradas].map((m) => m.id))];
    const pags = await prisma.pagamento.findMany({ where: { matriculaId: { in: idsFin } }, select: { matriculaId: true, tipo: true, gateway: true, gatewayStatus: true, status: true, criadoEm: true }, orderBy: { criadoEm: 'desc' } });
    const pagsPorMat = new Map();
    for (const pg of pags) { if (!pagsPorMat.has(pg.matriculaId)) pagsPorMat.set(pg.matriculaId, []); pagsPorMat.get(pg.matriculaId).push(pg); }
    const mesPorConta = { principal: 0, segunda: 0, manual: 0 };
    const comDinheiro = new Map();
    [...taxaPaga, ...geradas].forEach((m) => comDinheiro.set(m.id, m));
    for (const m of comDinheiro.values()) {
      for (const p of financeiroContas.partesComData(m, pagsPorMat.get(m.id))) if (p.em && new Date(p.em) >= inicioMes) mesPorConta[p.conta] += p.valor;
    }
    for (const r of rapidaFalsa.recentes.filter((x) => x.valor > 0)) if (r.quando && new Date(r.quando) >= inicioMes) mesPorConta.segunda += r.valor;
    const lotes = await L.somasDosLotes({ inicioMes });
    mesPorConta.manual += lotes.recebidoMes;
    for (const k of Object.keys(mesPorConta)) mesPorConta[k] = Math.round(mesPorConta[k] * 100) / 100;

    const r = await P.resumoPeriodo(P.periodos().esteMes);
    assert.deepEqual(r.porConta, mesPorConta);
    assert.ok(r.porConta.principal >= 400 && r.porConta.segunda >= 80, 'os dados deste mês entraram');
    assert.equal(r.padrao, false);
    assert.deepEqual(await P.resumoPeriodo({}).then((x) => [x.de, x.ate, x.porConta]), [r.de, r.ate, mesPorConta]);
  });

  test('mesAMes: 12 linhas, outubro e novembro com os valores criados, mês atual em andamento', async () => {
    const linhas = await P.mesAMes();
    assert.equal(linhas.length, 12);
    assert.equal(linhas[11].mes, hoje.slice(0, 7));
    assert.equal(linhas[11].emAndamento, true);
    assert.equal(linhas[0].mes, P.somarMeses(hoje.slice(0, 7), -11));
    const out = linhas.find((l) => l.mes === '2026-10');
    const nov = linhas.find((l) => l.mes === '2026-11');
    assert.ok(out && nov, 'outubro e novembro de 2026 estão nos últimos 12 meses');
    assert.ok(out.taxa >= 50 && out.curso >= 250 && out.estornos >= 150 && out.qtd >= 2);
    assert.ok(nov.taxa >= 100 && nov.curso >= 200 && nov.outros >= 870);
    assert.equal(nov.liquido, Math.round((nov.total - nov.estornos) * 100) / 100);
    assert.equal(nov.variacao, Math.round(((nov.total - out.total) / out.total) * 1000) / 10);
    // média do rodapé
    assert.equal(P.mediaMensal(linhas).total, Math.round((linhas.reduce((t, l) => t + l.total, 0) / 12) * 100) / 100);
  });

  test('Excel e CSV do período com os mesmos totais da tela', async () => {
    const dados = await P.dadosExportacao({ de: '2026-10-10', ate: '2026-11-10' });
    assert.equal(dados.recebimentos.length, dados.resumo.qtd);
    const buffer = await P.gerarExcel(dados);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Recebidos', 'Mês a mês']);
    const ws = wb.getWorksheet('Recebidos');
    assert.deepEqual(ws.getRow(1).values.slice(1), ['Data', 'Aluno', 'E-mail', 'Curso', 'Tipo', 'Conta', 'Forma', 'Valor (R$)']);
    assert.equal(ws.rowCount, dados.recebimentos.length + 2);
    const total = ws.getRow(ws.rowCount).values;
    assert.equal(total[1], 'Total do período');
    assert.equal(total[2], '10/10/2026 a 10/11/2026');
    assert.equal(total[8], dados.resumo.total);
    const linhaB = [];
    ws.eachRow((row) => { if (row.getCell(2).value === `Aluno Período B ${s}`) linhaB.push(row.values.slice(1)); });
    assert.equal(linhaB.length, 1);
    assert.deepEqual(linhaB[0].slice(4), ['Taxa de inscrição', 'Na secretaria', 'Dinheiro', 100]);
    assert.match(String(linhaB[0][0]), /^10\/11\/2026,? 23:50$/);
    assert.equal(linhaB[0][1], `Aluno Período B ${s}`);
    // nada de CPF/RG/endereço
    assert.doesNotMatch(JSON.stringify(ws.getRow(1).values), /CPF|RG|Endereço/);
    const wsM = wb.getWorksheet('Mês a mês');
    assert.equal(wsM.rowCount, 14); // cabeçalho + 12 meses + média
    assert.equal(wsM.getRow(14).getCell(1).value, 'Média mensal');
    assert.equal(wsM.getRow(13).getCell(6).value, dados.meses[11].total);
    assert.match(String(wsM.getRow(13).getCell(1).value), /em andamento/);

    const csv = P.gerarCsv(dados);
    const linhas = csv.split('\r\n');
    assert.equal(linhas[0], '\uFEFF"Data","Aluno","E-mail","Curso","Tipo","Conta","Forma","Valor"');
    assert.equal(linhas.length, dados.recebimentos.length + 1);
    assert.ok(linhas.some((l) => l.includes(`"Aluno Período B ${s}"`) && l.endsWith('"Taxa de inscrição","Na secretaria","Dinheiro","100.00"')));
  });

  test('rota: GET /financeiro mostra o período (mês atual sem query), aceita ?de=&ate= e ignora datas inválidas', async () => {
    const r = await pegar('/financeiro');
    assert.equal(r.status, 200);
    const html = await r.text();
    const p = P.periodos();
    assert.match(html, new RegExp(`<input type="date" name="de" value="${p.esteMes.de}"`));
    assert.match(html, new RegExp(`<input type="date" name="ate" value="${p.esteMes.ate}"`));
    assert.match(html, /\(o mês atual\)/);
    assert.match(html, /id="mes-a-mes"/);
    assert.equal((html.match(/data-mes="/g) || []).length, 12);
    assert.match(html, /em andamento/);
    assert.match(html, /Média mensal/);
    assert.match(html, /data-atalho="esteMes" class="on"|class="on" data-atalho="esteMes"/);
    // os atalhos levam ao período certo
    for (const [k, v] of Object.entries(p)) assert.match(html, new RegExp(`href="/financeiro\\?de=${v.de}&amp;ate=${v.ate}#periodo"[^>]*data-atalho="${k}"`), k);
    // os cartões do período (mês atual) batem com os cartões "Recebido por conta"
    const resumo = await P.resumoPeriodo(p.esteMes);
    const { formatBRL } = require('../src/lib/matricula');
    const rx = (v) => formatBRL(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s/g, '\\s');
    for (const c of ['principal', 'segunda', 'manual']) {
      assert.match(html, new RegExp(`data-conta="${c}">[\\s\\S]{0,200}?<b>${rx(resumo.porConta[c])}</b>`), c);
      assert.match(html, new RegExp(`href="/financeiro\\?conta=${c}"[\\s\\S]{0,400}?<b>${rx(resumo.porConta[c])}</b>`), `cartão ${c}`);
    }
    assert.match(html, /Exportar período \(Excel\)/);

    const r2 = await pegar('/financeiro?de=2026-10-10&ate=2026-11-10&conta=manual');
    assert.equal(r2.status, 200);
    const h2 = await r2.text();
    assert.match(h2, /De <b>10\/10\/2026<\/b> a <b>10\/11\/2026<\/b>/);
    assert.match(h2, /<input type="hidden" name="conta" value="manual">/);
    assert.match(h2, /href="\/financeiro\?de=[^"]+&amp;conta=manual#periodo"/);
    assert.match(h2, /recebidos\.xlsx\?de=2026-10-10&amp;ate=2026-11-10/);
    const ruim = await pegar('/financeiro?de=ontem&ate=2026-13-45');
    assert.equal(ruim.status, 200);
    assert.match(await ruim.text(), /\(o mês atual\)/);
  });

  test('rota: COORDENADOR (só leitura) vê a seção sem exportar; a exportação dá 403 para ele e grava auditoria para o Financeiro', async () => {
    const r = await pegar('/financeiro?de=2026-10-10&ate=2026-11-10', 'COORDENADOR');
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /Recebidos por período/);
    assert.doesNotMatch(html, /recebidos\.xlsx/);
    assert.equal((await pegar('/financeiro/recebidos.csv?de=2026-10-10&ate=2026-11-10', 'COORDENADOR')).status, 403);
    assert.equal((await pegar('/financeiro/recebidos.xlsx?de=2026-10-10&ate=2026-11-10', 'COORDENADOR')).status, 403);

    const csv = await pegar('/financeiro/recebidos.csv?de=2026-11-10&ate=2026-10-10');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /recebidos-2026-10-10_a_2026-11-10\.csv/);
    const texto = await csv.text();
    assert.equal(texto.split('\r\n').length - 1, (await P.recebimentos({ de: '2026-10-10', ate: '2026-11-10' })).length);
    const xlsx = await pegar('/financeiro/recebidos.xlsx?de=2026-10-10&ate=2026-11-10');
    assert.equal(xlsx.status, 200);
    assert.match(xlsx.headers.get('content-type'), /spreadsheetml/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await xlsx.arrayBuffer()));
    assert.equal(wb.getWorksheet('Recebidos').getRow(wb.getWorksheet('Recebidos').rowCount).getCell(8).value, (await P.resumoPeriodo({ de: '2026-10-10', ate: '2026-11-10' })).total);
    const logs = await prisma.logAuditoria.findMany({ where: { atorId: usuarios.fin.id, acao: 'BAIXOU_RELATORIO' }, orderBy: { criadoEm: 'asc' } });
    assert.deepEqual(logs.map((l) => JSON.parse(l.detalhe)), [{ formato: 'csv', de: '2026-10-10', ate: '2026-11-10' }, { formato: 'xlsx', de: '2026-10-10', ate: '2026-11-10' }]);
    const semPermissao = await prisma.logAuditoria.count({ where: { atorId: usuarios.coord.id, acao: 'BAIXOU_RELATORIO' } });
    assert.equal(semPermissao, 0);
  });
});
