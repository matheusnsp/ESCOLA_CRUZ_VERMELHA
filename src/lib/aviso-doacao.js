// lib/aviso-doacao.js
//
// Aviso "Doação solidária obrigatória" no site (2026-12-09). A secretaria pediu: o aluno chegava à aula sem saber
// que a doação é obrigatória, porque ela só aparecia na mensagem de boas-vindas (depois de pagar). Agora o aviso
// sai antes de pagar, em cada curso presencial, e fica registrado que a pessoa foi avisada:
//   1. página do curso (caixa acima das turmas e linha no card de valores);
//   2. inscrição, passo do contrato (caixa com checkbox obrigatório; o POST grava cienteDoacaoEm na matrícula);
//   3. e-mail "Matrícula confirmada";
//   4. Minha conta, no card da inscrição presencial.
//
// Nada aqui usa coluna nova: o texto padrão fica em Configuracao ('aviso_doacao_site', editado em /modelos junto
// com as boas-vindas: lib/boas-vindas.js lerModelo().avisoSite) e a escolha por curso nos extras do curso
// (lib/extras.js: avisoDoacao = 'padrao' | 'proprio' | 'nenhum', avisoDoacaoTexto quando próprio).
// Marcação no estilo WhatsApp, como os textos de boas-vindas: *negrito*.

const extras = require('./extras');

const TEXTO_PADRAO = 'Para entrar na aula é obrigatório trazer uma doação solidária: *sabão em pó ou líquido, ou 1 pacote de doces e um brinquedo*. A doação é entregue na recepção antes de entrar e vai para cestas básicas de famílias em situação de vulnerabilidade.';

const OPCOES = ['padrao', 'proprio', 'nenhum'];

// Texto do aviso para um curso (string) ou null quando o curso não mostra. curso precisa vir com os extras
// anexados (extras.anexar('curso', …)); modelo é o de boas-vindas (lerModelo()), que traz avisoSite.
function textoParaCurso(curso, modelo) {
  if (!curso) return null;
  if (curso.online && curso.online.somenteOnline) return null; // curso só online: não há aula presencial
  const escolha = OPCOES.includes(curso.avisoDoacao) ? curso.avisoDoacao : 'padrao';
  if (escolha === 'nenhum') return null;
  const proprio = String(curso.avisoDoacaoTexto || '').trim();
  if (escolha === 'proprio' && proprio) return proprio;
  const padrao = String((modelo && modelo.avisoSite) || '').trim();
  return padrao || TEXTO_PADRAO;
}

const escapar = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// HTML seguro do aviso (sem <p>, para entrar dentro da caixa de cada tela): escapa tudo, *x* vira <strong>,
// quebra de linha vira <br>. Mesma regra de textoParaHtml das boas-vindas.
function html(texto) {
  if (!texto) return '';
  return escapar(String(texto).trim()).replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
}

// Anexa os extras dos cursos e devolve { cursoId: texto|null } de todos de uma vez (Minha conta lista várias
// inscrições). O modelo é lido aqui para o chamador não precisar conhecer as boas-vindas.
async function textosDosCursos(cursos) {
  const lista = (cursos || []).filter(Boolean);
  if (!lista.length) return {};
  await extras.anexar('curso', lista);
  const modelo = await require('./boas-vindas').lerModelo();
  return Object.fromEntries(lista.map((c) => [c.id, textoParaCurso(c, modelo)]));
}

async function textoDoCurso(curso) {
  if (!curso) return null;
  return (await textosDosCursos([curso]))[curso.id] || null;
}

// Registro na matrícula de que a pessoa marcou "estou ciente" na inscrição (a secretaria prova que avisou).
async function registrarCiente(matriculaId) {
  await extras.salvarExtra('matricula', matriculaId, { cienteDoacaoEm: new Date().toISOString() });
}

module.exports = { TEXTO_PADRAO, OPCOES, textoParaCurso, html, textosDosCursos, textoDoCurso, registrarCiente };
