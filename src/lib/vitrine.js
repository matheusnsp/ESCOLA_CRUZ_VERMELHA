// lib/vitrine.js
//
// Regras de exibição do catálogo no site do aluno (home e /cursos), usadas pelas views.
//
// Categoria do curso: escolhida pela secretaria no formulário do curso e guardada nos extras
// (lib/extras.js, chave "categoria"), sem coluna nova no banco. Os botões de filtro só aparecem
// quando há cursos em pelo menos duas categorias.

const { formatBRL } = require('./matricula');

const CATEGORIAS = [
  'Emergência e primeiros socorros',
  'Formação profissional',
  'Saúde',
  'Estética',
];

// Ícone de cada área (Font Awesome 6), nos filtros e nos cards do catálogo.
const ICONES = {
  'Emergência e primeiros socorros': 'fa-heart-pulse',
  'Formação profissional': 'fa-briefcase',
  'Saúde': 'fa-stethoscope',
  'Estética': 'fa-spa',
};

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

// "R$ 180" em vez de "R$ 180,00" quando não há centavos (o card fica mais limpo).
function reais(valor) {
  return formatBRL(valor).replace(/,00$/, '');
}

function icone(categoria) {
  return ICONES[categoria] || 'fa-kit-medical';
}

// Dia, mês e ano da data no fuso de Brasília.
function partes(d) {
  return Object.fromEntries(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(new Date(d)).map((x) => [x.type, x.value]));
}

// Data da turma no fuso de Brasília: { dia: '21', mes: 'outubro', curta: '21/10' }.
function dataTurma(d) {
  const p = partes(d);
  return { dia: p.day, mes: MESES[Number(p.month) - 1], curta: `${p.day}/${p.month}` };
}

// Quanto falta para a turma começar, em dias de calendário de Brasília (a data já aparece no quadrinho ao lado):
// { rotulo: 'Previsto em', valor: '6 dias' }, 'Previsto para amanhã' ou 'Previsto para hoje' (2026-11-09).
function quando(d) {
  const dia = (x) => { const p = partes(x); return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)); };
  const n = Math.round((dia(d) - dia(new Date())) / 86400000);
  if (n <= 0) return { rotulo: 'Previsto para', valor: 'hoje' };
  if (n === 1) return { rotulo: 'Previsto para', valor: 'amanhã' };
  return { rotulo: 'Previsto em', valor: `${n} dias` };
}

// Turmas abertas de todos os cursos, da mais próxima para a mais distante: [{ curso, turma }].
function agenda(cursos, max = 8) {
  const r = [];
  for (const c of cursos) for (const t of c.turmas || []) r.push({ curso: c, turma: t });
  r.sort((a, b) => new Date(a.turma.inicioPrevisto) - new Date(b.turma.inicioPrevisto));
  return r.slice(0, max);
}

// Cursos com turma aberta primeiro (a mais próxima antes), depois os outros por nome.
function ordenar(cursos) {
  const prox = (c) => (c.turmas && c.turmas[0] ? new Date(c.turmas[0].inicioPrevisto).getTime() : Infinity);
  return [...cursos].sort((a, b) => prox(a) - prox(b) || a.nome.localeCompare(b.nome, 'pt-BR'));
}

// Largura de cada card na grade de 12 colunas. Com destaque, o primeiro card é largo (8) ao
// lado de um normal (4); depois linhas de 3. Linha final com 2 cards → 6 + 6; com 1 → 12.
function larguras(n, destaque) {
  const r = [];
  let i = 0;
  if (destaque && n >= 2) { r.push(8, 4); i = 2; } else if (destaque && n === 1) { r.push(12); i = 1; }
  while (i < n) {
    const resta = n - i;
    if (resta >= 3 || resta === 0) { r.push(4, 4, 4); i += 3; } else if (resta === 2) { r.push(6, 6); i += 2; } else { r.push(12); i += 1; }
  }
  return r.slice(0, n);
}

// Categorias em uso, na ordem da lista acima (as desconhecidas vão no fim), com a contagem.
function categoriasEmUso(cursos) {
  const conta = new Map();
  for (const c of cursos) if (c.categoria) conta.set(c.categoria, (conta.get(c.categoria) || 0) + 1);
  const ordem = [...CATEGORIAS, ...[...conta.keys()].filter((k) => !CATEGORIAS.includes(k)).sort()];
  return ordem.filter((k) => conta.has(k)).map((k) => ({ nome: k, n: conta.get(k) }));
}

// Endereço do curso pelo nome: "Cuidador de Idosos (Curso Livre)" → /cursos/cuidador-de-idosos-curso-livre.
// O link antigo com o id (/cursos/<uuid>) continua valendo: redireciona para este (routes/cursos.js).
function slugCurso(nome) {
  return String(nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'curso';
}
const urlCurso = (curso) => '/cursos/' + slugCurso(curso && curso.nome);
// Curso online: o endereço pelo nome. Escola Digital (2026-11): /escola-digital/<nome>. Os antigos /online/<nome>
// e /online/<id> continuam abrindo, com canonical para este (routes/ead-teste.js).
const URL_ESCOLA_DIGITAL = '/escola-digital';
const urlOnline = (curso) => URL_ESCOLA_DIGITAL + '/' + slugCurso(curso && curso.nome);
// E-books (2026-11-09): página do e-book; recebe o Curso escondido (ou qualquer objeto com nome).
const urlEbook = (curso) => URL_ESCOLA_DIGITAL + '/ebook/' + slugCurso(curso && curso.nome);
const urlWebinario = (curso) => URL_ESCOLA_DIGITAL + '/webinario/' + slugCurso(curso && curso.nome); // 2026-11-13

// Selo de requisito do curso no site. Curso que exige comprovante da área da saúde (extra exigeComprovanteSaude,
// lib/comprovante-saude.js) é para profissionais e estudantes da saúde, não para uma escolaridade.
const PUBLICO_SAUDE = 'Profissionais e estudantes da saúde';
const requisitoCurso = (curso) => (!curso ? null : curso.exigeComprovanteSaude ? PUBLICO_SAUDE : curso.escolaridadeMinima || null);

// ── Turma nos cards (página do curso, home e /cursos) ──────────────────────────────────────────
// A data da aula é só dia (sem hora), então o dia da semana é lido em UTC; a data prevista da turma, em Brasília.
function nomeDia(d, fuso) {
  const s = new Date(d).toLocaleDateString('pt-BR', { weekday: 'long', timeZone: fuso });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function pluralDia(d, vezes) {
  if (vezes < 2) return d;
  return d.indexOf('-feira') > 0 ? d.replace('-feira', 's-feiras') : d + 's';
}
// Horário igual em todas as aulas? Aí ele aparece uma vez; senão cada data sai com o seu.
function horarioUnico(t) {
  const aulas = t.aulas || [];
  return aulas.every((a) => a.horario === aulas[0].horario);
}
// Data do quadrado vermelho: a da primeira aula, quando a turma tem aulas (o "início previsto" pode ter
// ficado diferente dela); senão, o início previsto.
function dataDoCard(t) {
  if (t.aulas && t.aulas.length) {
    const p = new Date(t.aulas[0].data).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', timeZone: 'UTC' }).split(' de ');
    return { dia: p[0], mes: p[1] };
  }
  return dataTurma(t.inicioPrevisto);
}
// Momento da contagem regressiva: a primeira aula na hora em que começa ("09:00 – 17:00" → 09:00 de
// Brasília); sem aulas, o início previsto. Assim a contagem bate com a data do quadrado vermelho.
function inicioDaContagem(t) {
  if (t.aulas && t.aulas.length) {
    const dia = new Date(t.aulas[0].data).toISOString().slice(0, 10);
    const h = (String(t.aulas[0].horario || '').match(/(\d{1,2}):(\d{2})/) || [null, '08', '00']);
    return new Date(dia + 'T' + String(h[1]).padStart(2, '0') + ':' + h[2] + ':00-03:00').toISOString();
  }
  return new Date(t.inicioPrevisto).toISOString();
}
// Título do card: o dia da semana e quantos encontros, sem repetir a data. Com várias aulas, lista os dias
// da semana em que elas caem, no plural quando repetem: "Sábado e sextas-feiras · 13 encontros".
function tituloTurma(t) {
  const aulas = t.aulas || [];
  const n = aulas.length;
  if (n <= 1) {
    const dia = n ? nomeDia(aulas[0].data, 'UTC') : nomeDia(t.inicioPrevisto, 'America/Sao_Paulo');
    return n ? dia + ' · 1 encontro' : dia;
  }
  const ordem = []; const vezes = {};
  aulas.forEach((a) => { const d = nomeDia(a.data, 'UTC'); if (!vezes[d]) { vezes[d] = 0; ordem.push(d); } vezes[d]++; });
  let dias = ordem.map((d) => pluralDia(d, vezes[d]));
  dias = dias.map((d, i) => (i ? d.toLowerCase() : d));
  const texto = dias.length > 1 ? dias.slice(0, -1).join(', ') + ' e ' + dias[dias.length - 1] : dias[0];
  return texto + ' · ' + n + ' encontros';
}
// Cards da home e de /cursos (2026-12-01): até 3 turmas abertas por card; acima disso, "+N na página do curso".
const MAX_TURMAS_CARD = 3;

module.exports = { CATEGORIAS, icone, reais, dataTurma, quando, agenda, ordenar, larguras, categoriasEmUso, slugCurso, urlCurso, urlOnline, urlEbook, urlWebinario, requisitoCurso, URL_ESCOLA_DIGITAL, nomeDia, horarioUnico, dataDoCard, inicioDaContagem, tituloTurma, MAX_TURMAS_CARD };
