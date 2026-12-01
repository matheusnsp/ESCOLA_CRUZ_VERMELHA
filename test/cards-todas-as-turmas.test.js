// Site (2026-12-01): os cards da home e de /cursos mostram até 3 turmas abertas, cada uma com o seu
// "Inscrever-se"; acima de 3, "+N na página do curso". Os helpers da turma moraram em lib/vitrine.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const vitrine = require('../src/lib/vitrine');

const V = (p) => path.join(__dirname, '..', 'src', 'views', p);
const turma = (id, dia, horario = '09:00 – 17:00') => ({ id, inicioPrevisto: new Date(`2027-01-${dia}T12:00:00-03:00`), aulas: [{ data: new Date(`2027-01-${dia}T00:00:00.000Z`), horario }] });
const curso = (turmas, total) => ({ id: 'c1', nome: 'Curso Teste', descricao: 'Desc', cargaHoraria: 8, precoAvista: 150, categoria: 'saude', turmas, _count: { turmas: total == null ? turmas.length : total } });
const locais = { vitrine, taxaExibicao: () => 99, cfgMap: {}, urlCurso: vitrine.urlCurso, cupomSite: null, cupons: new Map() };
const home = (c) => ejs.renderFile(V('partials/v-card.ejs'), { ...locais, curso: c, largura: 6 });
const cat = (c) => ejs.renderFile(V('partials/v-card-cat.ejs'), { ...locais, curso: c });

test('helpers da turma vivem em lib/vitrine.js e a página do curso usa os da lib', () => {
  assert.equal(vitrine.tituloTurma(turma('t', '15')), 'Sexta-feira · 1 encontro');
  assert.equal(vitrine.dataDoCard(turma('t', '15')).dia, '15');
  assert.equal(vitrine.inicioDaContagem(turma('t', '15')), '2027-01-15T12:00:00.000Z');
  assert.equal(vitrine.MAX_TURMAS_CARD, 3);
  const src = fs.readFileSync(V('curso-detalhe.ejs'), 'utf8');
  assert.doesNotMatch(src, /function tituloTurma|function dataDoCard|function nomeDia/);
  assert.match(src, /vitrine\.tituloTurma\(/);
});

test('card da home: 2 turmas, cada uma com o seu Inscrever-se, sem o chip "Início"', async () => {
  const html = await home(curso([turma('t1', '02'), turma('t2', '08')]));
  assert.match(html, /2 turmas abertas · escolha a sua/);
  assert.match(html, /href="\/inscrever\/t1"/);
  assert.match(html, /href="\/inscrever\/t2"/);
  assert.equal((html.match(/class="v-turma-mini"/g) || []).length, 2);
  assert.doesNotMatch(html, /<span>Início /);
  assert.doesNotMatch(html, /v-turmas-mais/);
});

test('card da home: 5 turmas abertas → 3 no card e "+2 turmas na página do curso"', async () => {
  const html = await home(curso([turma('t1', '02'), turma('t2', '08'), turma('t3', '15'), turma('t4', '22'), turma('t5', '29')]));
  assert.match(html, /5 turmas abertas/);
  assert.equal((html.match(/class="v-turma-mini"/g) || []).length, 3);
  assert.match(html, /\+2 turmas na página do curso/);
  assert.match(html, /href="[^"]*#turmas"/);
});

test('card da home: uma turma → "Turma aberta"; nenhuma → "Turmas em breve", sem bloco', async () => {
  const uma = await home(curso([turma('t1', '02')]));
  assert.match(uma, /Turma aberta</);
  assert.match(uma, /Sábado · 1 encontro/); // 02/01/2027 é sábado
  const nenhuma = await home(curso([]));
  assert.match(nenhuma, /Turmas em breve/);
  assert.doesNotMatch(nenhuma, /v-turmas-mini/);
});

test('card de /cursos: o mesmo bloco no lugar de "Próxima turma"; horário só quando é igual em todas as aulas', async () => {
  const html = await cat(curso([turma('t1', '02', '09–18h'), turma('t2', '08')]));
  assert.doesNotMatch(html, /Próxima turma:/);
  assert.match(html, /2 turmas abertas/);
  assert.match(html, /09–18h · Centro do Rio/);
  const varia = await cat(curso([{ ...turma('t3', '09'), aulas: [{ data: new Date('2027-01-09T00:00:00.000Z'), horario: '09:00 – 17:00' }, { data: new Date('2027-01-16T00:00:00.000Z'), horario: '13:00 – 17:00' }] }]));
  assert.match(varia, /Sábados · 2 encontros/);
  assert.match(varia, /<span>Centro do Rio<\/span>/);
});

test('rota: home e /cursos carregam as turmas com as aulas e a contagem de abertas', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'cursos.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function carregarVitrine'), src.indexOf('async function carregarCatalogo'));
  assert.match(fn, /take: 6,/);
  assert.match(fn, /aulas: \{ orderBy: \{ data: 'asc' \}, select: \{ data: true, horario: true \} \}/);
  assert.match(fn, /_count: \{ select: \{ turmas: \{ where: turmasAbertas\(\) \} \} \}/);
  assert.doesNotMatch(fn, /take: agenda \? 6 : 1/);
});
