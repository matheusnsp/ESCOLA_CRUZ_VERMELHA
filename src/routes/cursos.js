const express = require('express');
const prisma = require('../db');
const { requireLogin } = require('../middleware/auth');
const { inscricaoSchema, pagamentoTaxaSchema, pagamentoCursoSchema } = require('../lib/validation');
const {
  calcularValores,
  formatBRL,
  lerConfigMatricula,
  totalExibicao,
  taxaExibicao,
} = require('../lib/matricula');
const { criarTransacao, obterOpcaoParcelamento } = require('../lib/unicopag');
const { iniciarCobrancaAVista, urlRetorno, cobrancaCartaoOnline, opcoesParcelasOnline, destinoAposPagamento } = require('../lib/cobranca-avista');
const { lerOrigem } = require('../lib/origem-da-visita');
const { anexarOnline } = require('../lib/ead-publicacao');
const cursoSoOnline = require('../lib/ead-curso-online');
const escolaDigital = require('../lib/escola-digital');
const cacheRapido = require('../lib/cache-rapido');
const avisoDoacao = require('../lib/aviso-doacao'); // aviso "Doação solidária obrigatória" (2026-12-09)
const extras = require('../lib/extras');
const vitrine = require('../lib/vitrine');
const { icsDaTurma } = require('../lib/agenda');
const pesquisa = require('../lib/pesquisa');
const comprovanteSaude = require('../lib/comprovante-saude');
const sharp = require('sharp');
const rateLimit = require('express-rate-limit');
const { podeCobrar, criarCobrancaTravada, aguardarPagamento, MSG_LIMITE } = require('../lib/cobranca-guarda');

const router = express.Router();

// ─────────────────────────────────────────────────────────────────────────
// 💡 NOVO — Fecha automaticamente turmas cuja data de início já passou,
// marcando-as como CONFIRMADA. As rotas de listagem/inscrição abaixo só
// aceitam status 'ABERTA', então isso já barra novas inscrições sozinho,
// sem precisar de intervenção manual da secretaria. Pra reabrir turma de um
// curso que já passou da data, é preciso criar uma turma nova.
//
// Roda de forma "preguiçosa" (lazy): a cada request às rotas públicas,
// verifica e atualiza o que estiver vencido antes de consultar as listagens.
// Não precisa de cron/scheduler — funciona porque o site é acessado
// regularmente; a primeira visita depois que a data vira já corrige o status.
// ─────────────────────────────────────────────────────────────────────────
const { atualizarStatusTurmas, inicioDoDiaSeguinteBrasilia } = require('../lib/concluir-turmas');

// 2026-11-13: Aberta → Confirmada à 00:00 (Brasília) do dia de início, e Confirmada → Concluída no dia seguinte à
// última aula (lib/concluir-turmas.js). Também roda de hora em hora (server.js) e ao abrir Turmas no painel.
async function fecharTurmasVencidas() {
  await atualizarStatusTurmas(); // já trata os próprios erros
}

// Antes rodava (e esperava) a cada request, inclusive em /sobre: um UPDATE no banco antes de
// qualquer página pública. Agora:
//   - em GET roda no fundo, no máximo uma vez por minuto, sem segurar a página. As listagens
//     filtram também pela data (turmasAbertas()), então uma turma que já começou não aparece
//     mesmo no minuto antes do fechamento;
//   - em POST (inscrição, pagamento) continua rodando e esperando, sempre, como antes.
const INTERVALO_FECHAR_MS = 60 * 1000;
let ultimoFechamento = 0;
router.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    await fecharTurmasVencidas();
    ultimoFechamento = Date.now();
  } else if (Date.now() - ultimoFechamento > INTERVALO_FECHAR_MS) {
    ultimoFechamento = Date.now();
    fecharTurmasVencidas(); // sem await: já trata o próprio erro
  }
  next();
});

// Turmas que aparecem como abertas no site: status ABERTA e o dia de início ainda não chegou (Brasília):
// à 00:00 do dia de início a turma some do site, no mesmo momento em que vira Confirmada.
function turmasAbertas() {
  return { status: 'ABERTA', inicioPrevisto: { gte: inicioDoDiaSeguinteBrasilia() } };
}

// 💡 NOVO — Uma matrícula "fantasma" é aquela criada no banco (necessária pro
// Pagamento da taxa se vincular, no caso Parcelado/Presencial) mas onde a
// pessoa nunca chegou a pagar nada: statusPagamento ainda no estado inicial
// PENDENTE E taxaConfirmada false. Ela fica escondida em "Minha conta" (ver
// conta.js). Sem tratamento especial, o findUnique de "já inscrito" abaixo
// ainda a encontraria e bloquearia a pessoa com um erro genérico mandando
// "ver em Minha conta" — onde não tem nada pra ver.
//
// IMPORTANTE: isso vale pros TRÊS planos (A_VISTA, PARCELADO, PRESENCIAL) —
// no A_VISTA a matrícula também nasce PENDENTE+taxaConfirmada:false até o
// webhook confirmar a transação única (curso+taxa juntos). Por isso a
// correção não pode ser um redirect fixo pra /pagar-taxa (essa rota só
// aceita PARCELADO/PRESENCIAL — um A_VISTA cairia num 404 "Inscrição não
// encontrada"). A solução geral: em vez de bloquear OU redirecionar, deixamos
// a pessoa refazer o fluxo normalmente do zero, e a criação da matrícula
// REAPROVEITA (update) o registro fantasma existente em vez de tentar criar
// um novo (o que violaria a constraint única alunoId+turmaId).
function ehMatriculaFantasma(m) {
  return !!m && m.statusPagamento === 'PENDENTE' && m.taxaConfirmada === false;
}

// Cria a matrícula normalmente — OU, se já existir uma matrícula fantasma
// dessa aluna nessa turma, atualiza (reaproveita) o registro existente em vez
// de inserir um novo. Isso evita erro de constraint única e preserva
// qualquer Pagamento (ex.: taxa PIX já gerado antes) que já esteja vinculado
// ao id dessa matrícula.
async function criarOuRetomarMatricula(alunoId, turmaId, dados) {
  const existente = await prisma.matricula.findUnique({
    where: { alunoId_turmaId: { alunoId, turmaId } },
  });
  if (existente && ehMatriculaFantasma(existente)) {
    return prisma.matricula.update({ where: { id: existente.id }, data: dados });
  }
  return prisma.matricula.create({ data: { alunoId, turmaId, ...dados } });
}

// ── Cupom na inscrição do presencial (2026-11-09; spec 2026-11-09-cupom-presencial.md) ──────────────────
// O código vem do link/formulário da tela (?cupom=), do envio (body.cupom) ou da sessão (chegou pelo link e fez
// login). Devolve { cupom (o registro, ou null), codigo, erro, pediu }. Só o válido fica na sessão.
const cupons = require('../lib/ead-cupom');
const { limiteCupom, registrarFalhaCupom, MSG_TENTATIVAS } = require('../lib/limite-cupom');
async function cupomDaInscricao(req, curso, { doEnvio = false } = {}) {
  const daSessao = req.session && req.session.cupomPresencial && req.session.cupomPresencial.curso === curso.id ? req.session.cupomPresencial.codigo : '';
  const pediu = doEnvio ? req.body.cupom !== undefined : req.query.cupom !== undefined;
  let codigo = pediu ? cupons.normalizarCodigo(doEnvio ? req.body.cupom : req.query.cupom) : (doEnvio ? '' : daSessao);
  if (req.session && pediu && !doEnvio) {
    req.session.cupomPresencial = undefined;
    // Cupom do site (2026-11-17): "tirar" (?cupom= vazio) fica tirado; digitar outro código desfaz.
    const tirados = { ...(req.session.cupomTirado || {}) };
    if (codigo) delete tirados[curso.id]; else tirados[curso.id] = true;
    req.session.cupomTirado = tirados;
  }
  // Sem código e sem ter tirado: o cupom do site entra sozinho (se esgotou ou venceu no meio, só não entra).
  if (!codigo && !pediu && !doEnvio && !(req.session && req.session.cupomTirado && req.session.cupomTirado[curso.id])) {
    const doSite = await require('../lib/cupom-site').cupomDoSiteDoCurso(curso).catch(() => null);
    if (doSite) {
      const v = await cupons.validarCupom(doSite.codigo, curso, { presencial: true, preco: Number(curso.precoAvista), alunoId: req.session && req.session.usuarioId });
      if (!v.erro) return { cupom: v.cupom, codigo: v.cupom.codigo, erro: null, pediu: false, automatico: true };
    }
  }
  if (!codigo) return { cupom: null, codigo: '', erro: null, pediu };
  if (req.cupomBloqueado) return { cupom: null, codigo, erro: MSG_TENTATIVAS, pediu };
  const v = await cupons.validarCupom(codigo, curso, { presencial: true, preco: Number(curso.precoAvista), alunoId: req.session && req.session.usuarioId });
  if (v.erro) { if (pediu) registrarFalhaCupom(req); return { cupom: null, codigo, erro: v.erro, pediu }; }
  if (req.session) req.session.cupomPresencial = { curso: curso.id, codigo: v.cupom.codigo };
  return { cupom: v.cupom, codigo: v.cupom.codigo, erro: null, pediu };
}

// Grava (ou tira) o cupom da matrícula: preço do curso no plano, desconto e preço final.
async function gravarCupomInscricao(matriculaId, cupom, valores) {
  if (!cupom) return prisma.cupomMatriculaEad.deleteMany({ where: { matriculaId } });
  const precoFinal = Number(valores.valorCurso); const desconto = Number(valores.desconto);
  const taxaFinal = valores.taxaDoCupom === null || valores.taxaDoCupom === undefined ? null : Number(valores.valorTaxaMatricula); // 2026-11-17
  const dados = { cupomId: cupom.id, precoCheio: Math.round((precoFinal + desconto) * 100) / 100, desconto, precoFinal, taxaFinal };
  return prisma.cupomMatriculaEad.upsert({ where: { matriculaId }, update: dados, create: { matriculaId, ...dados } });
}

// Total zero (curso de graça pelo cupom e sem taxa): confirma sem cobrança, como o cupom de 100% do online.
async function confirmarSemCobranca(matricula, cupom) {
  const agora = new Date();
  const quem = `cupom:${cupom.codigo}`;
  await prisma.matricula.update({ where: { id: matricula.id }, data: { statusPagamento: 'PAGO', taxaConfirmada: true, taxaConfirmadaEm: agora, taxaConfirmadaPor: quem, confirmadaEm: agora, confirmadaPor: quem } });
  await prisma.pagamento.updateMany({ where: { matriculaId: matricula.id, status: 'PENDENTE' }, data: { status: 'CANCELADO' } });
  await cupons.auditar(matricula.alunoId, 'CUPOM_PRESENCIAL_LIBEROU', cupom.id, { matriculaId: matricula.id });
  await require('../lib/status-pagamento').avisarMatriculaConfirmada(matricula.id);
}

// Cursos inativos ficam visíveis e matriculáveis apenas para o papel DEV.
// Serve para testar um curso "em construção" sem publicá-lo pros alunos.
function filtroVisibilidadeCurso(usuario) {
  if (usuario?.papel === 'DEV') return {};
  return { ativo: true };
}

// Campos do aluno necessários pro checkout (endereço + documento), reutilizados
// em várias rotas abaixo — evita repetir o mesmo select em cada uma.
const SELECT_ALUNO_CHECKOUT = {
  nome: true, email: true, tipoDocumento: true, cpfCnpj: true, celular: true,
  cep: true, logradouro: true, numero: true, complemento: true, bairro: true,
  cidade: true, uf: true,
};

// ─────────────────────────────────────────────────────────────────────────
// 💡 NOVO (v3) — CARTÃO SAIU DO FORMULÁRIO DE INSCRIÇÃO
//
// Antes, o crédito era cobrado dentro dos próprios POSTs de inscrição: os
// campos do cartão vinham no mesmo body do plano/forma. Agora o crédito segue
// o mesmo desenho do PIX — o POST só decide o plano, cria/retoma a matrícula e
// manda o aluno para /inscricao/retorno, que exibe a tela dedicada do cartão
// (view inscrever-retorno.ejs) com timer e trilha de etapas.
//
// A cobrança de fato acontece em POST /inscricao/cartao/:matriculaId, que
// responde JSON. Todo o cálculo de valor continua aqui no servidor — o front
// só manda os dados do cartão.
//
// A querystring `t` é a referência da transação: é o que faz o cronômetro da
// tela zerar quando uma transação nova começa e continuar de onde parou num
// simples reload. Não precisa de campo no Prisma.
// ─────────────────────────────────────────────────────────────────────────
// urlRetorno mora em lib/cobranca-avista.js (a compra do curso online também usa).

// Proteção contra rajadas de cobrança (lib/cobranca-guarda.js): além do limite por matrícula,
// no máximo 10 pedidos de cobrança por IP a cada 15 min nas quatro rotas que criam Pagamento.
// Acima disso, a mesma mensagem do limite por matrícula, com 429: na página de erro para os
// formulários e no JSON de sempre ({ ok, mensagem }) para o cartão, que é chamado por fetch.
const cobrancaLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: MSG_LIMITE,
  handler: (req, res, next, options) => {
    console.warn(`[COBRANÇA] Limite por IP atingido (${req.ip}) em ${req.originalUrl}.`);
    if (req.path.startsWith('/inscricao/cartao/'))
      return res.status(options.statusCode).json({ ok: false, mensagem: options.message });
    return res.status(options.statusCode).render('erro', { mensagem: options.message });
  },
});

// PIX que não foi criado porque outro pedido da mesma matrícula está no meio (duplo clique,
// rajada) ou porque a matrícula estourou o limite. No primeiro caso espera o QR do outro pedido e
// leva à mesma tela; se o outro falhou, mostra o mesmo erro que ele mostraria.
async function responderPixNaoCriado(res, criado, { urlPix, reRenderErro, msgFalha }) {
  if (criado.motivo === 'limite') return reRenderErro(criado.msg, 429);
  if (!criado.pagamento) return reRenderErro(msgFalha);
  const atual = await aguardarPagamento(criado.pagamento.id);
  if (atual && atual.status === 'PENDENTE') return res.redirect(urlPix);
  return reRenderErro(msgFalha);
}

// ─────────────────────────────────────────────────────────────────────────
// Monta o objeto parceladoComJuros PARA A ETAPA 1 (tela de escolha de plano).
// Regra de negócio: o juro do parcelamento incide SÓ sobre o curso; a taxa de
// inscrição é à vista, sem juros, e entra no total por fora.
//   total exibido = (curso COM juros) + (taxa SEM juros)
// Antes, isto consultava o parcelamento sobre parcelado.total (curso + taxa),
// o que fazia o juro cair também sobre a taxa (ex.: R$20 → R$20,74 em vez de
// R$20,37). Mesma lógica já usada na etapa 3 (/pagar-curso), que parcela só o
// valorCurso — aqui só somamos a taxa por fora pra compor o total geral.
// ─────────────────────────────────────────────────────────────────────────
async function montarParceladoComJuros(parcelado, numParcelas) {
  const amountCentavos = Math.round(parseFloat(parcelado.valorCurso) * 100);
  const taxa = Number(parcelado.valorTaxaMatricula);
  const opcao = await obterOpcaoParcelamento(amountCentavos, numParcelas);
  if (!opcao) return null;
  const cursoComJuros = opcao.total_amount / 100;
  return {
    numParcelas,                                  // nº de parcelas do curso
    valorParcela: opcao.installment_amount / 100, // parcela do curso (com juros)
    cursoComJuros,                                // subtotal do curso já com juros
    taxa,                                         // taxa de inscrição (à vista, sem juros)
    total: cursoComJuros + taxa,                  // curso c/ juros + taxa à vista
    taxaJuros: opcao.installment_rate,
  };
}

// Catálogo público: guardado por 60 s (lib/cache-rapido.js) para quem não é DEV. Qualquer ação
// da secretaria no painel limpa o cache, então curso e turma novos aparecem na hora.
function catalogo(res, chave, carregar) {
  if (res.locals.usuario?.papel === 'DEV') return carregar(); // DEV vê cursos inativos: sem cache
  return cacheRapido.doCatalogo(chave, carregar);
}

// Cursos do catálogo público com as turmas abertas e a categoria (extras), já na ordem da vitrine:
// turma aberta mais próxima primeiro. Home e /cursos (2026-12-01): todas as turmas abertas de cada curso,
// cada uma com as aulas (data e horário) para o card dizer o dia da semana e os encontros.
async function carregarVitrine(filtro, { agenda = false } = {}) {
  const cursos = await prisma.curso.findMany({
    where: filtro,
    orderBy: { nome: 'asc' },
    include: {
      turmas: {
        where: turmasAbertas(),
        orderBy: { inicioPrevisto: 'asc' },
        include: { aulas: { orderBy: { data: 'asc' }, select: { data: true, horario: true } } },
      },
    },
  });
  void agenda; // a agenda de /cursos usa as mesmas turmas
  await extras.anexar('curso', cursos);
  // Escola Digital (2026-11): o catálogo e a home são só presencial (sem o selo "100% online"); os cursos
  // online ficam na /escola-digital. O curso só online nunca entra como presencial (nem para o DEV).
  return vitrine.ordenar(await cursoSoOnline.semSoOnline(cursos));
}

// Catálogo /cursos: só o presencial (Escola Digital, 2026-11: os cursos online ficam na /escola-digital).
async function carregarCatalogo(filtro) {
  return carregarVitrine(filtro, { agenda: true });
}

// Faixa do cupom no site (2026-11-17): se a consulta falhar, a página abre sem a faixa.
const cupomSite = require('../lib/cupom-site');
async function cupomSiteSeguro(cursos, cfgMap) {
  try { return await cupomSite.cuponsDoSite(cursos, cfgMap); } catch (e) { console.error('[CUPOM SITE]', e.message); return new Map(); }
}

// A home mostra só alguns cursos em destaque; a lista completa fica em /cursos.
const HOME_MAX_CURSOS = 4;

router.get('/', async (req, res) => {
  const filtro = filtroVisibilidadeCurso(res.locals.usuario);
  const [todos, cfgMap] = await Promise.all([
    catalogo(res, 'home', () => carregarVitrine(filtro)),
    lerConfigMatricula(),
  ]);
  const cursos = todos.slice(0, HOME_MAX_CURSOS);
  const depoimentos = await pesquisa.depoimentosDoSite(); // vazio enquanto a secretaria não ligar a seção
  const cupomSite = await cupomSiteSeguro(cursos, cfgMap); // fora do cache: o "restam" muda (2026-11-17)
  res.render('home', {
    depoimentos, cupomSite,
    cursos, totalCursos: todos.length, cfgMap, formatBRL, totalExibicao, taxaExibicao, vitrine,
    destaque: cursos.find((c) => c.turmas && c.turmas.length) || null,
  });
});

// A página "Sobre" foi retirada: quem tiver o link antigo vai para a parte "A Escola" da home.
router.get('/sobre', (req, res) => res.redirect(302, '/#escola'));
// Não existe página própria de dúvidas (dava erro 500): as perguntas frequentes ficam na home.
router.get('/duvidas', (req, res) => res.redirect(302, '/#duvidas'));

// Escola Digital CVB-RJ (2026-11): a aba dos cursos online. Desligada no painel, não existe (404).
router.get('/escola-digital', (req, res, next) => (async () => {
  if (!(await escolaDigital.estaLigada())) return next();
  const lista = await catalogo(res, 'escola-digital', () => escolaDigital.cursosDaEscolaDigital());
  // Vitrine (2026-11-09): o que depende de quem vê ("Continue", "Você já tem") fica fora do cache.
  const usuario = req.session && req.session.usuarioId ? { id: req.session.usuarioId, papel: req.session.papel } : null;
  const v = await require('../lib/escola-digital-vitrine').montarVitrine(lista, usuario);
  const ebooks = await require('../lib/ebook').daVitrine(); // e-books (2026-11-09): fileira própria, sem cache
  const webinarios = await require('../lib/webinario').daVitrine(new Date(), usuario && usuario.papel === 'ALUNO' ? usuario.id : null); // 2026-11-13
  res.render('escola-digital', { ...v, ebooks, webinarios, vitrine });
})().catch(next));

router.get('/cursos', async (req, res) => {
  const filtro = filtroVisibilidadeCurso(res.locals.usuario);
  const [cursos, cfgMap] = await Promise.all([
    catalogo(res, 'cursos', () => carregarCatalogo(filtro)),
    lerConfigMatricula(),
  ]);
  const cupomSite = await cupomSiteSeguro(cursos, cfgMap); // fora do cache: o "restam" muda (2026-11-17)
  res.render('cursos', { cursos, cfgMap, formatBRL, totalExibicao, taxaExibicao, vitrine, cupomSite });
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pesquisa de satisfação (lib/pesquisa.js): link do e-mail, sem login (token = HMAC da matrícula).
async function matriculaDaPesquisa(req) {
  const id = String(req.params.matriculaId || '');
  if (!/^[\w-]{1,64}$/.test(id) || !pesquisa.tokenValido(id, req.params.token)) return null;
  return prisma.matricula.findUnique({
    where: { id },
    include: { aluno: { select: { nome: true } }, turma: { include: { curso: { select: { nome: true } } } } },
  });
}
function telaPesquisa(res, m, extra) {
  res.set('X-Robots-Tag', 'noindex');
  return res.render('pesquisa', {
    nome: String(m.aluno.nome).split(' ')[0], nomePublico: pesquisa.nomePublico(m.aluno.nome), curso: m.turma.curso.nome,
    max: pesquisa.MAX_COMENTARIO, rotulos: pesquisa.ROTULOS, respondida: false, erro: null, valores: {}, ...extra,
  });
}
router.get('/pesquisa/:matriculaId/:token', (req, res, next) => (async () => {
  const m = await matriculaDaPesquisa(req);
  if (!m) return res.status(404).render('erro', { mensagem: 'Link da pesquisa inválido. Confira se copiou o endereço inteiro do e-mail.' });
  return telaPesquisa(res, m, { respondida: !!(await pesquisa.lerResposta(m.id)) });
})().catch(next));
router.post('/pesquisa/:matriculaId/:token', (req, res, next) => (async () => {
  const m = await matriculaDaPesquisa(req);
  if (!m) return res.status(404).render('erro', { mensagem: 'Link da pesquisa inválido. Confira se copiou o endereço inteiro do e-mail.' });
  const valores = { nota: req.body.nota, comentario: req.body.comentario, autoriza: req.body.autoriza === '1' };
  const nota = Number(valores.nota);
  if (valores.nota === undefined || valores.nota === '' || !(nota >= 0 && nota <= pesquisa.NOTA_MAX)) {
    return telaPesquisa(res.status(400), m, { erro: 'Escolha uma nota de 0 a 5.', valores });
  }
  await pesquisa.responder(m, valores); // segunda resposta para a mesma matrícula é ignorada
  return res.redirect(303, req.originalUrl);
})().catch(next));

// QR da pesquisa na sala (lib/pesquisa.js): o mesmo link para a turma toda; o aluno informa o CPF
// e vai para a pesquisa dele. Até 15 tentativas por IP a cada 10 min (não dá para varrer CPFs).
const tentativasAvaliar = new Map();

// Turma CONGELADA (pausada pela secretaria): os alunos continuam inscritos, mas nada de pagamento,
// agenda ou pesquisa até ela ser retomada (volta para ABERTA ou CONFIRMADA no painel).
const MSG_TURMA_CONGELADA = 'Esta turma está pausada pela escola. Sua inscrição continua garantida; quando a turma for retomada, as novas datas e o pagamento voltam a aparecer em "Minha conta".';
const turmaCongelada = (turma) => !!turma && turma.status === 'CONGELADA';

// Turma EM_ESPERA (lista de espera do curso, sem data): a matrícula está paga e garantida, mas não há
// o que pagar nem agenda até a secretaria encaixar o aluno numa turma real.
const MSG_TURMA_EM_ESPERA = 'Sua matrícula está na lista de espera: o pagamento volta a ficar disponível quando a turma for definida.';
const turmaEmEspera = (turma) => !!turma && turma.status === 'EM_ESPERA';

// Turma ONLINE (curso online, EAD): a cobrança é única e acontece pela página do curso online; as
// telas de taxa/curso do presencial não servem para ela. O retorno do pagamento e o cartão (POST)
// continuam abertos, porque a compra online passa por eles.
const { ehOnline } = require('../lib/turma-online');
const MSG_TURMA_ONLINE = 'Esta é uma matrícula de curso online: o pagamento e o acesso ficam na página do curso, em "Minha conta".';

async function turmaDoQr(req) {
  const id = String(req.params.turmaId || '');
  if (!/^[\w-]{1,64}$/.test(id) || !pesquisa.tokenTurmaValido(id, req.params.token)) return null;
  const t = await prisma.turma.findUnique({ where: { id }, include: { curso: { select: { nome: true } } } });
  return t && !['CANCELADA', 'CONGELADA'].includes(t.status) ? t : null;
}
function telaAvaliar(res, turma, extra) {
  res.set('X-Robots-Tag', 'noindex');
  return res.render('avaliar', { curso: turma.curso.nome, erro: null, documento: '', ...extra });
}
router.get('/avaliar/:turmaId/:token', (req, res, next) => (async () => {
  const turma = await turmaDoQr(req);
  if (!turma) return res.status(404).render('erro', { mensagem: 'Este QR de avaliação não é válido. Peça ao professor para mostrar de novo.' });
  return telaAvaliar(res, turma);
})().catch(next));
router.post('/avaliar/:turmaId/:token', (req, res, next) => (async () => {
  const turma = await turmaDoQr(req);
  if (!turma) return res.status(404).render('erro', { mensagem: 'Este QR de avaliação não é válido. Peça ao professor para mostrar de novo.' });
  const documento = String(req.body.documento || '').slice(0, 30);
  const ip = req.ip || 'ip';
  const agora = Date.now();
  const t = tentativasAvaliar.get(ip);
  const conta = t && agora - t.desde < 10 * 60000 ? t : { n: 0, desde: agora };
  if (conta.n >= 15) return telaAvaliar(res.status(429), turma, { documento, erro: 'Muitas tentativas. Espere alguns minutos e tente de novo.' });
  const m = await pesquisa.matriculaPorDocumento(turma.id, documento);
  if (!m) {
    conta.n++; tentativasAvaliar.set(ip, conta);
    if (tentativasAvaliar.size > 5000) tentativasAvaliar.clear();
    return telaAvaliar(res.status(400), turma, { documento, erro: 'Não encontramos esse CPF entre os alunos desta turma. Confira os números ou fale com o professor.' });
  }
  return res.redirect(303, `/pesquisa/${m.id}/${pesquisa.token(m.id)}`);
})().catch(next));

// "Adicionar à agenda": .ics com as aulas da turma (lib/agenda.js). Público como as datas da
// página do curso; link em "Minhas inscrições" e no e-mail de matrícula confirmada.
router.get('/turmas/:turmaId/agenda.ics', (req, res, next) => (async () => {
  if (!/^[\w-]{1,64}$/.test(req.params.turmaId)) return res.status(404).render('erro', { mensagem: 'Turma não encontrada.' });
  const turma = await prisma.turma.findUnique({
    where: { id: req.params.turmaId },
    include: { curso: { select: { nome: true, ativo: true } }, aulas: { orderBy: { data: 'asc' } } },
  });
  if (!turma || turma.status === 'CANCELADA') return res.status(404).render('erro', { mensagem: 'Turma não encontrada.' });
  if (turmaCongelada(turma)) return res.status(409).render('erro', { mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(turma)) return res.status(409).render('erro', { mensagem: MSG_TURMA_EM_ESPERA });
  if (ehOnline(turma)) return res.status(404).render('erro', { mensagem: 'Turma não encontrada.' }); // curso online não tem agenda
  const nome = vitrine.slugCurso(turma.curso.nome);
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="aulas-${nome}.ics"`);
  res.set('Cache-Control', 'private, max-age=300');
  return res.send(icsDaTurma(turma, res.locals.urlSite + vitrine.urlCurso(turma.curso)));
})().catch(next));

// Lista de páginas públicas para o Google (o robots.txt, em server.js, aponta para cá).
router.get('/sitemap.xml', (req, res, next) => (async () => {
  const ligada = await escolaDigital.estaLigada();
  const { cursos, online } = await catalogo(res, 'sitemap', async () => ({
    cursos: await prisma.curso.findMany({ where: { ativo: true }, select: { nome: true }, orderBy: { nome: 'asc' } }),
    online: await escolaDigital.cursosDaEscolaDigital(), // Escola Digital: /escola-digital/<curso>, só ligada
  }));
  const base = res.locals.urlSite;
  const urls = ['/', '/cursos', '/privacidade'].concat(cursos.map(vitrine.urlCurso),
    ligada ? [vitrine.URL_ESCOLA_DIGITAL].concat(online.map((c) => vitrine.urlOnline(c))) : []);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + [...new Set(urls)].map((u) => `  <url><loc>${esc(base + u)}</loc></url>`).join('\n') + '\n</urlset>\n');
})().catch(next));

// Imagem da prévia do link (WhatsApp, Facebook): a foto do curso em 1200x630 e JPEG — a foto
// guardada é WebP, que nem todo app mostra. Feita uma vez e guardada na memória; sem foto ou
// com falha, vai a imagem padrão do site.
const imagensPrevia = new Map();
router.get('/compartilhar/curso/:id.jpg', (req, res, next) => (async () => {
  const padrao = () => res.redirect(302, '/img/compartilhar.jpg');
  if (!/^[\w-]{1,64}$/.test(req.params.id)) return padrao();
  const curso = await prisma.curso.findUnique({ where: { id: req.params.id }, select: { imagemUrl: true, ativo: true } });
  if (!curso || !curso.ativo || !/^https:\/\//i.test(curso.imagemUrl || '')) return padrao();
  const chave = req.params.id + '|' + curso.imagemUrl;
  let jpg = imagensPrevia.get(chave);
  if (!jpg) {
    try {
      const r = await fetch(curso.imagemUrl, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return padrao();
      const original = Buffer.from(await r.arrayBuffer());
      if (original.length > 10 * 1024 * 1024) return padrao();
      jpg = await sharp(original).rotate().resize(1200, 630, { fit: 'cover', position: 'attention' }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
      if (imagensPrevia.size >= 60) imagensPrevia.delete(imagensPrevia.keys().next().value);
      imagensPrevia.set(chave, jpg);
    } catch (e) {
      console.error('[Prévia] imagem do curso', req.params.id, e.message);
      return padrao();
    }
  }
  res.set('Content-Type', 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=86400');
  return res.send(jpg);
})().catch(next));

// Endereço do curso: /cursos/<nome-do-curso> (vitrine.urlCurso). O formato antigo, com o id
// (/cursos/<uuid>, ainda em links compartilhados), redireciona para o novo. 301 com validade de
// 1 dia: se o curso mudar de nome, o navegador não fica preso no endereço velho.
async function idPeloEndereco(res, endereco) {
  const mapa = await catalogo(res, 'enderecos-cursos', async () => {
    const lista = await prisma.curso.findMany({ where: { ebook: null, webinario: null }, select: { id: true, nome: true, ativo: true }, orderBy: { criadoEm: 'asc' } });
    const m = {};
    // dois cursos com o mesmo nome: fica o ativo (e, entre iguais, o mais antigo)
    for (const c of lista) { const k = vitrine.slugCurso(c.nome); if (!m[k] || (!m[k].ativo && c.ativo)) m[k] = c; }
    return m;
  });
  return mapa[endereco] ? mapa[endereco].id : null;
}

router.get('/cursos/:cursoId', (req, res, next) => resolverEndereco(req, res, next).catch(next));
async function resolverEndereco(req, res, next) {
  if (UUID.test(req.params.cursoId)) {
    const c = await prisma.curso.findUnique({ where: { id: req.params.cursoId }, select: { nome: true } });
    if (!c) return res.status(404).render('erro', { mensagem: 'Curso não encontrado.' });
    const q = req.originalUrl.indexOf('?');
    res.set('Cache-Control', 'public, max-age=86400');
    return res.redirect(301, vitrine.urlCurso(c) + (q >= 0 ? req.originalUrl.slice(q) : ''));
  }
  const cursoId = await idPeloEndereco(res, String(req.params.cursoId).toLowerCase());
  if (!cursoId) return res.status(404).render('erro', { mensagem: 'Curso não encontrado.' });
  res.locals.cursoId = cursoId; // o Express refaz req.params a cada rota: o id segue por aqui
  return next();
}

router.get('/cursos/:cursoId', async (req, res, next) => {
  const cursoId = res.locals.cursoId;
  // Curso só online: a página dele é a do curso online (publicado); sem publicar, não existe no site.
  const idsSoOnline = new Set(await catalogo(res, 'so-online', async () => [...await cursoSoOnline.idsSoOnline()]));
  if (idsSoOnline.has(cursoId)) {
    const publicado = (await cursoSoOnline.cursosSoOnlinePublicados()).find((c) => c.id === cursoId);
    return publicado ? res.redirect(302, vitrine.urlOnline(publicado)) : next();
  }
  const filtro = filtroVisibilidadeCurso(res.locals.usuario);
  // As três consultas saem juntas: "outros cursos" não depende do curso carregado.
  const [curso, cfgMap, outros] = await Promise.all([
    catalogo(res, `curso:${cursoId}`, async () => {
      const c = await prisma.curso.findUnique({
        where: { id: cursoId },
        include: {
          turmas: {
            where: turmasAbertas(),
            orderBy: { inicioPrevisto: 'asc' },
            // Todas as aulas (só data e horário): o card conta os encontros e os dias da semana.
            // Antes vinha só a primeira, e a turma de 13 aulas aparecia como "1 encontro".
            include: { aulas: { orderBy: { data: 'asc' }, select: { data: true, horario: true } } },
          },
          faqs: { orderBy: [{ ordem: 'asc' }, { criadoEm: 'asc' }] },
        },
      });
      if (c) await extras.anexar('curso', [c]);
      if (c) await anexarOnline([c]);
      return c;
    }),
    lerConfigMatricula(),
    catalogo(res, `outros:${cursoId}`, async () => {
      // Outros cursos: os de turma aberta primeiro, como na vitrine.
      const lista = await prisma.curso.findMany({
        where: { ...filtro, id: { not: cursoId } },
        orderBy: { nome: 'asc' },
        include: {
          turmas: { where: turmasAbertas(), orderBy: { inicioPrevisto: 'asc' }, take: 1 },
        },
      });
      await extras.anexar('curso', lista);
      return vitrine.ordenar(await cursoSoOnline.semSoOnline(lista)).slice(0, 3);
    }),
  ]);

  // Curso inativo só é visível para o papel DEV (permite testar antes de publicar).
  const podeVer = curso && (curso.ativo || res.locals.usuario?.papel === 'DEV');
  if (!podeVer)
    return res.status(404).render('erro', { mensagem: 'Curso não encontrado.' });

  // Escola Digital desligada: nenhum link para o online na página do presencial (cópia: o objeto vem do cache).
  const cursoPagina = curso.online && !(await escolaDigital.estaLigada()) ? { ...curso, online: null } : curso;
  const cupomSite = await cupomSiteSeguro([curso, ...outros], cfgMap); // 2026-11-17 (também nos "outros cursos")
  // Aviso da doação solidária (2026-12-09): o texto padrão de /modelos fica no mesmo cache curto do catálogo.
  const modeloAviso = await catalogo(res, 'aviso-doacao', () => require('../lib/boas-vindas').lerModelo());
  res.render('curso-detalhe', {
    cupomSite,
    avisoDoacao: avisoDoacao.html(avisoDoacao.textoParaCurso(cursoPagina, modeloAviso)) || null,
    curso: cursoPagina,
    outros,
    formatBRL,
    total: totalExibicao(curso, cfgMap),
    totalExibicao,
    taxaExibicao,
    vitrine,
    cfgMap,
  });
});

// ========================================================================
// INSCRIÇÃO — Etapa 1: escolher plano/forma e criar a Matrícula
// ========================================================================
//
// Passaporte (sem CPF/CNPJ) → fluxo 100% presencial, sem gateway, como já
// combinado. Únicopag só aceita document (CPF/CNPJ) no customer.
//
// CPF/CNPJ + A_VISTA     → uma única transação (taxa + curso somados).
//   • PIX     → transação criada aqui mesmo, redireciona pro QR Code.
//   • CRÉDITO → só cria a matrícula e manda pra tela do cartão.
// CPF/CNPJ + PARCELADO   → matrícula criada sem Pagamento ainda; o aluno paga
//   a taxa em /pagar-taxa e, só depois de confirmada, o curso parcelado
//   (cartão) em /pagar-curso.
// CPF/CNPJ + PRESENCIAL  → matrícula criada sem Pagamento ainda; o aluno paga
//   a taxa em /pagar-taxa (PIX ou Cartão) e o curso é pago depois
//   presencialmente na secretaria (sem gateway) em /pagar-curso.

// Comprovante da área da saúde (lib/comprovante-saude.js): o que a tela de inscrição mostra.
const ERROS_COMPROVANTE = {
  vazio: 'Escolha o arquivo do comprovante antes de enviar.',
  falha: 'Não foi possível guardar o comprovante agora. Tente de novo.',
};
async function situacaoSaude(curso, alunoId, query = {}) {
  if (!(await comprovanteSaude.exige(curso))) return { exige: false };
  const comprovante = await comprovanteSaude.daPessoa(alunoId);
  return {
    exige: true,
    comprovante,
    liberado: comprovanteSaude.liberado(comprovante),
    acabouDeEnviar: query.comprovante === 'enviado',
    erro: ERROS_COMPROVANTE[query.erroComprovante] || (query.erroComprovante ? String(query.erroComprovante).slice(0, 120) : null),
  };
}

router.get('/inscrever/:turmaId', requireLogin, limiteCupom, async (req, res) => {
  // Turma, matrícula existente e documento do aluno não dependem um do outro: uma ida só ao banco
  // (eram três em sequência; cada ida ao Supabase custa caro a partir do Render).
  const [turma, jaInscrito, aluno] = await Promise.all([
    prisma.turma.findUnique({
      where: { id: req.params.turmaId },
      include: { curso: true, aulas: { orderBy: { data: 'asc' }, take: 1 } },
    }),
    prisma.matricula.findUnique({
      where: { alunoId_turmaId: { alunoId: req.session.usuarioId, turmaId: req.params.turmaId } },
    }),
    prisma.usuario.findUnique({
      where: { id: req.session.usuarioId },
      select: { tipoDocumento: true },
    }),
  ]);

  if (turmaCongelada(turma))
    return res.status(409).render('erro', { mensagem: 'Esta turma está pausada pela escola e não recebe inscrições agora. Veja as outras turmas do curso ou fale com a secretaria. Quem já está inscrito continua com a vaga garantida.' });
  const podeInscrever = turma && turma.status === 'ABERTA'
    && (turma.curso.ativo || res.locals.usuario?.papel === 'DEV');
  if (!podeInscrever)
    return res.status(404).render('erro', { mensagem: 'Turma não encontrada ou não está aberta.' });

  // 💡 matrícula fantasma (nunca pagou nada): não bloqueia. A pessoa vê a tela
  // normal de novo (contrato + escolha de plano) e, ao reenviar o formulário,
  // criarOuRetomarMatricula reaproveita este mesmo registro.
  //
  // 💡 NOVO — Matrícula NÃO-fantasma mas com pagamento ainda pendente: em vez
  // de barrar com "você já está inscrito", manda o aluno pro ponto exato onde
  // ele parou. Isso cobre quem abandonou o fluxo e voltou pela navegação
  // normal (página do curso → inscrever-se), não só por "Minha conta" — e de
  // quebra tira o beco sem saída da seta de voltar das etapas 2 e 3.
  //
  // A_VISTA fica de fora: lá taxa e curso são uma transação só, então não há
  // "meio do caminho" — nesse plano a matrícula pendente é sempre fantasma e
  // a pessoa refaz o fluxo daqui mesmo. (As rotas /pagar-taxa e /pagar-curso
  // só aceitam PARCELADO/PRESENCIAL; um A_VISTA cairia num 404.)
  if (jaInscrito && !ehMatriculaFantasma(jaInscrito)) {
    if (jaInscrito.statusPagamento === 'PENDENTE' && jaInscrito.plano !== 'A_VISTA') {
      return res.redirect(jaInscrito.taxaConfirmada
        ? `/inscrever/${turma.id}/pagar-curso`
        : `/inscrever/${turma.id}/pagar-taxa`);
    }
    return res.render('erro', { mensagem: 'Você já está inscrito nesta turma. Veja em "Minha conta".' });
  }

  const ehPassaporte = aluno?.tipoDocumento === 'PASSAPORTE';

  const cupomInfo = await cupomDaInscricao(req, turma.curso);

  // Parcelamento só é oferecido a quem tem CPF/CNPJ (gateway) e quando o
  // curso de fato tem mais de 1 parcela configurada. Curso de graça pelo cupom: só à vista (a taxa).
  // À vista, parcelado e situação de saúde calculados juntos (eram até 4 idas ao banco em sequência);
  // o parcelado só é mostrado se o curso não saiu de graça pelo cupom.
  const numParcelas = Number(turma.curso.parcelas) || 1;
  const ofereceParcelado = !ehPassaporte && numParcelas > 1;
  const [aVista, parceladoCalc, saude, textoDoacao] = await Promise.all([
    calcularValores(turma.curso, 'A_VISTA', req.session.usuarioId, { cupom: cupomInfo.cupom }),
    ofereceParcelado ? calcularValores(turma.curso, 'PARCELADO', req.session.usuarioId, { cupom: cupomInfo.cupom }) : null,
    situacaoSaude(turma.curso, req.session.usuarioId, req.query),
    avisoDoacao.textoDoCurso(turma.curso), // aviso da doação solidária no passo do contrato (2026-12-09)
  ]);
  let parcelado = null;
  let parceladoComJuros = null;
  if (ofereceParcelado && Number(aVista.valorCurso) > 0) {
    parcelado = parceladoCalc;
    parceladoComJuros = await montarParceladoComJuros(parcelado, numParcelas);
  }

  res.render('inscrever', {
    turma, curso: turma.curso, formatBRL,
    aVista, parcelado, parceladoComJuros, cupomInfo,
    ehPassaporte,
    saude,
    avisoDoacao: avisoDoacao.html(textoDoacao) || null,
    etapaAtual: 'escolha',
    erro: req.query.erro === 'expirado'
      ? 'O tempo para concluir o pagamento acabou. A cobrança foi cancelada — você pode começar de novo.'
      : null,
  });
});

// Envio do comprovante da área da saúde na tela de inscrição. É multipart: o token CSRF vem na
// query (middleware/csrf.js). Volta para a mesma tela, no bloco do comprovante.
router.post('/inscrever/:turmaId/comprovante', requireLogin, comprovanteSaude.receber('comprovante'), async (req, res) => {
  const turma = await prisma.turma.findUnique({ where: { id: req.params.turmaId }, include: { curso: true } });
  if (!turma) return res.status(404).render('erro', { mensagem: 'Turma não encontrada.' });
  const volta = (q) => res.redirect(`/inscrever/${turma.id}?${q}#comprovante`);
  if (req.uploadErro) return volta('erroComprovante=' + encodeURIComponent(req.uploadErro));
  if (!req.arquivos || !req.arquivos.length) return volta('erroComprovante=vazio');
  try {
    await comprovanteSaude.enviar(req.session.usuarioId, req.arquivos[0]);
  } catch (e) {
    console.error('[COMPROVANTE] envio na inscrição:', e.message);
    return volta('erroComprovante=falha');
  }
  return volta('comprovante=enviado');
});

router.post('/inscrever/:turmaId', requireLogin, limiteCupom, cobrancaLimiter, async (req, res) => {
  const turma = await prisma.turma.findUnique({
    where: { id: req.params.turmaId },
    include: { curso: true, aulas: { orderBy: { data: 'asc' }, take: 1 } },
  });

  const podeInscrever = turma && turma.status === 'ABERTA'
    && (turma.curso.ativo || res.locals.usuario?.papel === 'DEV');
  if (!podeInscrever)
    return res.status(404).render('erro', { mensagem: 'Turma não encontrada ou não está aberta.' });

  const jaInscrito = await prisma.matricula.findUnique({
    where: { alunoId_turmaId: { alunoId: req.session.usuarioId, turmaId: turma.id } },
  });
  // Mesma lógica de retomada do GET acima: pendente segue pro ponto onde
  // parou; só o resto (pago, cancelado, estornado) cai no aviso genérico.
  if (jaInscrito && !ehMatriculaFantasma(jaInscrito)) {
    if (jaInscrito.statusPagamento === 'PENDENTE' && jaInscrito.plano !== 'A_VISTA') {
      return res.redirect(jaInscrito.taxaConfirmada
        ? `/inscrever/${turma.id}/pagar-curso`
        : `/inscrever/${turma.id}/pagar-taxa`);
    }
    return res.redirect('/minha-conta?jaInscrito=1');
  }

  const aluno = await prisma.usuario.findUnique({
    where: { id: req.session.usuarioId },
    select: SELECT_ALUNO_CHECKOUT,
  });
  const ehPassaporte = aluno?.tipoDocumento === 'PASSAPORTE';

  // Cupom do envio: conferido de novo aqui. Inválido ⇒ volta com a mensagem, nada é gravado.
  const cupomInfo = await cupomDaInscricao(req, turma.curso, { doEnvio: true });
  const cupom = cupomInfo.cupom;
  const valoresDe = (plano) => calcularValores(turma.curso, plano, req.session.usuarioId, { cupom });

  // Aviso da doação solidária (2026-12-09): quando o curso mostra, o aluno precisa ter marcado "estou ciente" no
  // passo do contrato; a data fica na matrícula (extra cienteDoacaoEm) para a secretaria provar que avisou.
  const textoDoacao = await avisoDoacao.textoDoCurso(turma.curso);
  const registrarCiente = async (m) => {
    if (!textoDoacao || !m) return;
    try { await avisoDoacao.registrarCiente(m.id); } catch (e) { console.error('[Inscrição] ciente da doação:', e.message); }
  };

  const reRenderErro = async (msg, etapaAtual = 'escolha', status = 400) => {
    const aVista = await valoresDe('A_VISTA');
    let parcelado = null, parceladoComJuros = null;
    const numParcelas = Number(turma.curso.parcelas) || 1;
    if (!ehPassaporte && numParcelas > 1 && Number(aVista.valorCurso) > 0) {
      parcelado = await valoresDe('PARCELADO');
      parceladoComJuros = await montarParceladoComJuros(parcelado, numParcelas);
    }
    return res.status(status).render('inscrever', {
      turma, curso: turma.curso, formatBRL,
      aVista, parcelado, parceladoComJuros, cupomInfo: cupomInfo.erro ? cupomInfo : { ...cupomInfo, pediu: false },
      ehPassaporte, etapaAtual, erro: msg,
      saude: await situacaoSaude(turma.curso, req.session.usuarioId),
      avisoDoacao: avisoDoacao.html(textoDoacao) || null,
    });
  };

  if (cupomInfo.erro) return reRenderErro(cupomInfo.erro);

  // Curso da área da saúde: sem comprovante enviado (ou aprovado), não segue para o pagamento.
  const saude = await situacaoSaude(turma.curso, req.session.usuarioId);
  if (saude.exige && !saude.liberado) {
    return res.redirect(`/inscrever/${turma.id}?erroComprovante=${encodeURIComponent('Envie o comprovante de que você é da área da saúde para continuar.')}#comprovante`);
  }

  if (textoDoacao && String(req.body.cienteDoacao || '') !== '1') return reRenderErro('Marque que está ciente da doação solidária.');

  // ---------------- Passaporte: mantém o fluxo presencial já existente ----------------
  if (ehPassaporte) {
    const resultado = inscricaoSchema.safeParse(req.body);
    if (!resultado.success)
      return reRenderErro(resultado.error.issues.map((i) => i.message)[0]);

    const { forma } = resultado.data;
    const formasValidas = ['PIX', 'CREDITO', 'DEBITO', 'DINHEIRO'];
    if (!formasValidas.includes(forma))
      return reRenderErro('Forma de pagamento inválida.');

    const valoresCalculados = await valoresDe('A_VISTA');
    const total = Number(valoresCalculados.total); // já inclui taxa de matrícula

    try {
      const matricula = await criarOuRetomarMatricula(req.session.usuarioId, turma.id, {
        plano: 'A_VISTA',
        forma,
        valorCurso: total,
        valorTaxaMatricula: valoresCalculados.valorTaxaMatricula,
        statusPagamento: 'PENDENTE',
      });
      await gravarCupomInscricao(matricula.id, cupom, valoresCalculados);
      await registrarCiente(matricula);
      if (cupom && total <= 0) { await confirmarSemCobranca(matricula, cupom); return res.redirect('/minha-conta?inscrito=1'); }

      // Sem gateway aqui, mas o limite de tentativas e a trava contra pedido duplicado valem.
      const guarda = await podeCobrar({
        matriculaId: matricula.id, tipo: 'CURSO', metodo: forma,
        ip: req.ip, alunoId: req.session.usuarioId, gateway: false,
      });
      if (!guarda.ok) return reRenderErro(guarda.msg, 'escolha', 429);
      const criado = await criarCobrancaTravada({
        matriculaId: matricula.id, tipo: 'CURSO', metodo: forma, valor: total,
        ip: req.ip, alunoId: req.session.usuarioId,
      });
      // 'andamento' = outro pedido simultâneo já registrou: segue igual.
      if (!criado.ok && criado.motivo === 'limite') return reRenderErro(criado.msg, 'escolha', 429);
    } catch (err) {
      console.error('[Inscrição] Erro ao criar matrícula:', err.message);
      return reRenderErro('Não foi possível concluir a inscrição.');
    }

    return res.redirect('/minha-conta?inscrito=1');
  }

  // ---------------- CPF/CNPJ: passa pelo gateway Únicopag ----------------
  if (!aluno.cpfCnpj)
    return reRenderErro('CPF/CNPJ obrigatório para continuar. Complete seu cadastro em "Minha conta".');

  const plano = String(req.body.plano || '');
  if (!['A_VISTA', 'PARCELADO', 'PRESENCIAL'].includes(plano))
    return reRenderErro('Selecione o plano de pagamento.');

  // ----- A_VISTA: uma única transação (taxa + curso somados) -----
  if (plano === 'A_VISTA') {
    // 💡 v3 — o body não traz mais dados de cartão, então validamos só a forma.
    const forma = String(req.body.forma || '');
    if (!['PIX', 'CREDITO'].includes(forma))
      return reRenderErro('Selecione a forma de pagamento.');

    const valoresCalculados = await valoresDe('A_VISTA');
    const total = Number(valoresCalculados.total); // curso + taxa

    let matricula;
    try {
      matricula = await criarOuRetomarMatricula(req.session.usuarioId, turma.id, {
        plano: 'A_VISTA',
        forma,
        valorCurso: total,
        valorTaxaMatricula: valoresCalculados.valorTaxaMatricula,
        statusPagamento: 'PENDENTE',
      });
    } catch (err) {
      console.error('[Inscrição] Erro ao criar matrícula:', err.message);
      return reRenderErro('Não foi possível concluir a inscrição.');
    }
    await gravarCupomInscricao(matricula.id, cupom, valoresCalculados);
    await registrarCiente(matricula);
    if (cupom && total <= 0) {
      await confirmarSemCobranca(matricula, cupom);
      return res.redirect('/minha-conta?inscrito=1');
    }

    // Cobrança à vista (crédito: cartão na tela de retorno; PIX: QR reaproveitado ou criado agora).
    // O limite de tentativas, o disjuntor do gateway e a trava por matrícula ficam lá dentro
    // (lib/cobranca-guarda.js); recusa vem com status 429.
    const cobranca = await iniciarCobrancaAVista({
      matricula, nomeCurso: turma.curso.nome, total, forma, aluno, origem: lerOrigem(req), criarTransacao,
      ip: req.ip, alunoId: req.session.usuarioId,
    });
    if (cobranca.erro) return reRenderErro(cobranca.erro, 'escolha', cobranca.status || 400);
    return res.redirect(cobranca.redirect);
  }

  // ----- PRESENCIAL: só cria a Matrícula agora. A taxa é paga em
  // /pagar-taxa (PIX ou Cartão, via gateway); o curso em si é pago
  // presencialmente na secretaria, sem gateway, em /pagar-curso. -----
  if (plano === 'PRESENCIAL') {
    const valoresCalculados = await valoresDe('A_VISTA');
    const total = Number(valoresCalculados.total);

    if (cupom && Number(valoresCalculados.valorCurso) <= 0) return reRenderErro('Com este cupom o curso sai de graça: escolha o pagamento à vista.');
    try {
      const mp = await criarOuRetomarMatricula(req.session.usuarioId, turma.id, {
        plano: 'PRESENCIAL',
        forma: 'DINHEIRO', // forma real do curso é escolhida na secretaria; aqui é só placeholder
        valorCurso: total,
        valorTaxaMatricula: valoresCalculados.valorTaxaMatricula,
        statusPagamento: 'PENDENTE',
      });
      await gravarCupomInscricao(mp.id, cupom, valoresCalculados);
      await registrarCiente(mp);
    } catch (err) {
      console.error('[Inscrição] Erro ao criar matrícula (presencial):', err.message);
      return reRenderErro('Não foi possível concluir a inscrição.');
    }

    return res.redirect(`/inscrever/${turma.id}/pagar-taxa`);
  }

  // ----- PARCELADO: só cria a Matrícula agora. A taxa e o curso são pagos
  // em rotas separadas logo abaixo (/pagar-taxa e /pagar-curso). -----
  //
  // Matricula.forma exige um valor único mesmo havendo duas formas de
  // pagamento possíveis (taxa pode ser PIX ou Cartão; curso é sempre Cartão
  // parcelado) — fixamos 'CREDITO' aqui por ser o método que sempre paga o
  // curso (a parte principal do valor). A forma real de cada Pagamento fica
  // registrada individualmente em Pagamento.metodo.
  const valoresCalculados = await valoresDe('PARCELADO');
  const total = Number(valoresCalculados.total);

  if (cupom && Number(valoresCalculados.valorCurso) <= 0) return reRenderErro('Com este cupom o curso sai de graça: escolha o pagamento à vista.');
  try {
    const mp = await criarOuRetomarMatricula(req.session.usuarioId, turma.id, {
      plano: 'PARCELADO',
      forma: 'CREDITO',
      valorCurso: total,
      valorTaxaMatricula: valoresCalculados.valorTaxaMatricula,
      statusPagamento: 'PENDENTE',
    });
    await gravarCupomInscricao(mp.id, cupom, valoresCalculados);
    await registrarCiente(mp);
  } catch (err) {
    console.error('[Inscrição] Erro ao criar matrícula (parcelado):', err.message);
    return reRenderErro('Não foi possível concluir a inscrição.');
  }

  return res.redirect(`/inscrever/${turma.id}/pagar-taxa`);
});

// ========================================================================
// PARCELADO / PRESENCIAL — Etapa 2: pagar a taxa de inscrição (PIX ou Cartão)
// ========================================================================

router.get('/inscrever/:turmaId/pagar-taxa', requireLogin, async (req, res) => {
  const matricula = await prisma.matricula.findUnique({
    where: { alunoId_turmaId: { alunoId: req.session.usuarioId, turmaId: req.params.turmaId } },
    include: { turma: { include: { curso: true, aulas: { orderBy: { data: 'asc' }, take: 1 } } } },
  });
  if (!matricula || !['PARCELADO', 'PRESENCIAL'].includes(matricula.plano))
    return res.status(404).render('erro', { mensagem: 'Inscrição não encontrada.' });
  if (turmaCongelada(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_EM_ESPERA });
  if (ehOnline(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_ONLINE });

  if (matricula.taxaConfirmada)
    return res.redirect(`/inscrever/${req.params.turmaId}/pagar-curso`);

  const valores = await calcularValores(
    matricula.turma.curso,
    matricula.plano === 'PRESENCIAL' ? 'A_VISTA' : 'PARCELADO',
    req.session.usuarioId, { matriculaId: matricula.id }
  );
  const valorTaxa = Number(valores.valorTaxaMatricula);

  // Taxa isenta (ex.: modo POR_ALUNO e o aluno já pagou antes) — pula direto pro curso.
  if (valorTaxa <= 0) {
    await prisma.matricula.update({
      where: { id: matricula.id },
      data: { taxaConfirmada: true, taxaConfirmadaPor: 'sistema (isento)', taxaConfirmadaEm: new Date() },
    });
    return res.redirect(`/inscrever/${req.params.turmaId}/pagar-curso`);
  }

  res.render('inscrever', {
    turma: matricula.turma, curso: matricula.turma.curso, formatBRL,
    valorTaxa, etapaAtual: 'pagar-taxa',
    erro: req.query.erro === 'expirado'
      ? 'O tempo para concluir o pagamento acabou. A cobrança foi cancelada — escolha a forma de novo.'
      : null,
  });
});

router.post('/inscrever/:turmaId/pagar-taxa', requireLogin, cobrancaLimiter, async (req, res) => {
  const matricula = await prisma.matricula.findUnique({
    where: { alunoId_turmaId: { alunoId: req.session.usuarioId, turmaId: req.params.turmaId } },
    include: { turma: { include: { curso: true, aulas: { orderBy: { data: 'asc' }, take: 1 } } } },
  });
  if (!matricula || !['PARCELADO', 'PRESENCIAL'].includes(matricula.plano))
    return res.status(404).render('erro', { mensagem: 'Inscrição não encontrada.' });
  if (turmaCongelada(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_EM_ESPERA });
  if (ehOnline(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_ONLINE });
  if (matricula.taxaConfirmada)
    return res.redirect(`/inscrever/${req.params.turmaId}/pagar-curso`);

  const aluno = await prisma.usuario.findUnique({
    where: { id: req.session.usuarioId },
    select: SELECT_ALUNO_CHECKOUT,
  });

  const valores = await calcularValores(
    matricula.turma.curso,
    matricula.plano === 'PRESENCIAL' ? 'A_VISTA' : 'PARCELADO',
    req.session.usuarioId, { matriculaId: matricula.id }
  );
  const valorTaxa = Number(valores.valorTaxaMatricula);

  const reRenderErro = (msg, status = 400) => res.status(status).render('inscrever', {
    turma: matricula.turma, curso: matricula.turma.curso, formatBRL,
    valorTaxa, etapaAtual: 'pagar-taxa', erro: msg,
  });

  const forma = String(req.body.forma || '');
  if (!['PIX', 'CREDITO'].includes(forma))
    return reRenderErro('Selecione a forma de pagamento.');

  // 💡 v3 — CRÉDITO: cartão é preenchido na tela de retorno.
  if (forma === 'CREDITO') {
    return res.redirect(urlRetorno(matricula.id, { pix: false, etapa: 'taxa' }));
  }

  // ----- PIX -----
  //
  // 💡 NOVO — Reaproveita o QR recente em vez de gerar outro.
  //
  // Antes, cada clique em "Gerar QR Code" criava uma cobrança nova. Em
  // produção isso rendeu uma matrícula com 17 PIX abertos, e várias com 2 a
  // 6 — gente clicando de novo por achar que não funcionou. Cada QR é uma
  // cobrança válida: se a pessoa abrir dois no banco, paga duas vezes.
  //
  // Se existe um QR gerado há menos de 30 minutos, devolvemos ELE. A pessoa
  // vê o mesmo código, e não há uma segunda cobrança pra pagar por engano.
  //
  // Por que 30 minutos e não "qualquer QR pendente": cobrança PIX expira do
  // lado da Woovi. Reaproveitar um QR de ontem mostraria um código vencido,
  // que é pior do que gerar outro — a pessoa tentaria pagar e falharia sem
  // entender.
  //
  // A busca do QR recente agora mora em lib/cobranca-guarda.js (podeCobrar), junto com o limite
  // de tentativas e o disjuntor do gateway; a criação passa pela trava por matrícula.
  const guarda = await podeCobrar({
    matriculaId: matricula.id, tipo: 'TAXA', metodo: 'PIX', ip: req.ip, alunoId: req.session.usuarioId,
  });
  if (guarda.reaproveitar) {
    console.log(`[PIX] Reaproveitando QR existente (${guarda.reaproveitar.id}) da matrícula ${matricula.id}.`);
    return res.redirect(urlRetorno(matricula.id, { pix: true, etapa: 'taxa' }));
  }
  if (!guarda.ok) return reRenderErro(guarda.msg, 429);

  const criado = await criarCobrancaTravada({
    matriculaId: matricula.id, tipo: 'TAXA', metodo: 'PIX', gateway: 'unicopag', valor: valorTaxa,
    ip: req.ip, alunoId: req.session.usuarioId,
  });
  if (!criado.ok) {
    return responderPixNaoCriado(res, criado, {
      urlPix: urlRetorno(matricula.id, { pix: true, etapa: 'taxa' }),
      reRenderErro,
      msgFalha: 'Houve um problema ao processar o pagamento da taxa. Tente novamente.',
    });
  }
  const pagamentoPendente = criado.pagamento;

  try {
    const resultadoGateway = await criarTransacao({
      matriculaId: matricula.id,
      nomeCurso: `Taxa de inscrição — ${matricula.turma.curso.nome}`,
      valorTotal: valorTaxa,
      forma: 'PIX',
      aluno: { ...aluno, cidade: aluno.cidade || 'Rio de Janeiro' },
      dadosCartao: null,
      tipoPagamento: 'TAXA',
      origem: lerOrigem(req),
    });

    const gatewayRef = String(resultadoGateway.gatewayRef || resultadoGateway.id || resultadoGateway.hash || matricula.id);

    await prisma.pagamento.update({
      where: { id: pagamentoPendente.id },
      data: {
        gatewayRef,
        gatewayHash: resultadoGateway.hash || null,
        gatewayStatus: resultadoGateway.paymentStatus || null,
        gatewayResponse: resultadoGateway,
        pixQrCode: resultadoGateway.pixQrCode || null,
        pixUrl: resultadoGateway.pixUrl || null,
        pixBase64: resultadoGateway.pixBase64 || null,
      },
    });

    return res.redirect(urlRetorno(matricula.id, { pix: true, etapa: 'taxa' }));
  } catch (err) {
    console.error('[UnicopAg] Erro no Gateway (taxa):', err.message);

    let pagamentoAtual = null;
    for (let tentativa = 0; tentativa < 15; tentativa++) {
      pagamentoAtual = await prisma.pagamento.findUnique({ where: { id: pagamentoPendente.id } });
      if (pagamentoAtual?.gatewayRef) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (pagamentoAtual?.gatewayRef) {
      return res.redirect(urlRetorno(matricula.id, { pix: true, etapa: 'taxa' }));
    }

    await prisma.pagamento.updateMany({
      where: { id: pagamentoPendente.id, status: 'PENDENTE' },
      data: { status: 'CANCELADO' },
    });
    return reRenderErro('Houve um problema ao processar o pagamento da taxa. Tente novamente.');
  }
});

// ========================================================================
// PARCELADO — Etapa 3: pagar o curso (sempre Cartão de crédito, com juros)
// PRESENCIAL — Etapa 3: apenas confirma a inscrição; o curso é pago na
//   secretaria depois, sem gateway.
// ========================================================================
// Só é acessível depois que a taxa foi confirmada pelo webhook.

router.get('/inscrever/:turmaId/pagar-curso', requireLogin, async (req, res) => {
  const matricula = await prisma.matricula.findUnique({
    where: { alunoId_turmaId: { alunoId: req.session.usuarioId, turmaId: req.params.turmaId } },
    include: { turma: { include: { curso: true, aulas: { orderBy: { data: 'asc' }, take: 1 } } } },
  });
  if (!matricula || !['PARCELADO', 'PRESENCIAL'].includes(matricula.plano))
    return res.status(404).render('erro', { mensagem: 'Inscrição não encontrada.' });
  if (turmaCongelada(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_EM_ESPERA });
  if (ehOnline(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_ONLINE });
  if (!matricula.taxaConfirmada)
    return res.redirect(`/inscrever/${req.params.turmaId}/pagar-taxa`);
  if (['PAGO', 'PARCELADO', 'CANCELADO', 'ESTORNADO'].includes(matricula.statusPagamento))
    return res.render('erro', { mensagem: 'O pagamento desta matrícula já foi processado. Veja em "Minha conta".' });

  const erroQuery = req.query.erro === 'expirado'
    ? 'O tempo para concluir o pagamento acabou. A cobrança foi cancelada — você pode tentar de novo.'
    : null;

  // ---------------- PRESENCIAL: só mostra a tela de confirmação ----------------
  if (matricula.plano === 'PRESENCIAL') {
    const valores = await calcularValores(matricula.turma.curso, 'A_VISTA', req.session.usuarioId, { matriculaId: matricula.id });
    return res.render('inscrever', {
      turma: matricula.turma, curso: matricula.turma.curso, formatBRL,
      valorCurso: Number(valores.valorCurso), numParcelas: 1, parceladoComJuros: null,
      plano: matricula.plano,
      etapaAtual: 'pagar-curso', erro: erroQuery,
    });
  }

  // ---------------- PARCELADO: resumo + botão que leva à tela do cartão ------
  // Aqui o parcelamento incide só sobre o curso (a taxa já foi paga na etapa 2),
  // então parceladoComJuros.total é só o curso COM juros — sem taxa por fora.
  const valores = await calcularValores(matricula.turma.curso, 'PARCELADO', req.session.usuarioId, { matriculaId: matricula.id });
  const numParcelas = Number(matricula.turma.curso.parcelas) || 1;
  const amountCentavos = Math.round(parseFloat(valores.valorCurso) * 100);
  const opcao = await obterOpcaoParcelamento(amountCentavos, numParcelas);
  const parceladoComJuros = opcao ? {
    valorParcela: opcao.installment_amount / 100,
    total: opcao.total_amount / 100,
    taxaJuros: opcao.installment_rate,
  } : null;

  res.render('inscrever', {
    turma: matricula.turma, curso: matricula.turma.curso, formatBRL,
    valorCurso: Number(valores.valorCurso), numParcelas, parceladoComJuros,
    plano: matricula.plano,
    // 💡 NOVO — a taxa já foi paga na etapa 2 e NÃO entra nesta cobrança.
    // A view usa isso só pra deixar explícito na tela, evitando que o aluno
    // ache que o total exibido aqui é tudo o que ele desembolsou.
    // O que a pessoa pagou de fato (a matrícula guarda; quem veio da matrícula rápida pode ter
    // pago no cartão com a taxa de processamento). Sem valor guardado, o do curso.
    valorTaxaPaga: (await require('../lib/matricula-rapida').taxaPaga(matricula)) || Number(valores.valorTaxaMatricula),
    etapaAtual: 'pagar-curso', erro: erroQuery,
  });
});

router.post('/inscrever/:turmaId/pagar-curso', requireLogin, cobrancaLimiter, async (req, res) => {
  const matricula = await prisma.matricula.findUnique({
    where: { alunoId_turmaId: { alunoId: req.session.usuarioId, turmaId: req.params.turmaId } },
    include: { turma: { include: { curso: true, aulas: { orderBy: { data: 'asc' }, take: 1 } } } },
  });
  if (!matricula || !['PARCELADO', 'PRESENCIAL'].includes(matricula.plano))
    return res.status(404).render('erro', { mensagem: 'Inscrição não encontrada.' });
  if (turmaCongelada(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_EM_ESPERA });
  if (ehOnline(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_ONLINE });
  if (!matricula.taxaConfirmada)
    return res.redirect(`/inscrever/${req.params.turmaId}/pagar-taxa`);
  if (['PAGO', 'PARCELADO', 'CANCELADO', 'ESTORNADO'].includes(matricula.statusPagamento))
    return res.render('erro', { mensagem: 'O pagamento desta matrícula já foi processado. Veja em "Minha conta".' });

  // ---------------- PRESENCIAL: sem gateway — só registra o Pagamento pendente
  // e confirma a inscrição. O valor será cobrado na secretaria. ----------------
  if (matricula.plano === 'PRESENCIAL') {
    const valores = await calcularValores(matricula.turma.curso, 'A_VISTA', req.session.usuarioId, { matriculaId: matricula.id });
    const renderErro = (msg, status = 400) => res.status(status).render('inscrever', {
      turma: matricula.turma, curso: matricula.turma.curso, formatBRL,
      valorCurso: Number(valores.valorCurso), numParcelas: 1, parceladoComJuros: null,
      plano: matricula.plano, etapaAtual: 'pagar-curso',
      erro: msg,
    });
    try {
      // Sem gateway, mas com limite de tentativas e trava contra pedido duplicado (um clique
      // repetido dentro de 2 min cai no registro que já existe e segue igual).
      const guarda = await podeCobrar({
        matriculaId: matricula.id, tipo: 'CURSO', metodo: 'DINHEIRO',
        ip: req.ip, alunoId: req.session.usuarioId, gateway: false,
      });
      if (!guarda.ok) return renderErro(guarda.msg, 429);
      const criado = await criarCobrancaTravada({
        matriculaId: matricula.id,
        tipo: 'CURSO',
        metodo: 'DINHEIRO', // forma real é escolhida na secretaria
        valor: Number(valores.valorCurso),
        ip: req.ip, alunoId: req.session.usuarioId,
      });
      if (!criado.ok && criado.motivo === 'limite') return renderErro(criado.msg, 429);
    } catch (err) {
      console.error('[Inscrição] Erro ao registrar pagamento presencial:', err.message);
      return renderErro('Não foi possível confirmar a inscrição. Tente novamente.');
    }
    return res.redirect('/minha-conta?inscrito=1');
  }

  // ---------------- PARCELADO: cartão preenchido na tela de retorno ----------
  // 💡 v3 — este POST não fala mais com o gateway. Ele só encaminha para a
  // tela do cartão, que chama POST /inscricao/cartao/:matriculaId.
  return res.redirect(urlRetorno(matricula.id, { pix: false, etapa: 'curso' }));
});

// ========================================================================
// Tela de retorno — QR Code (PIX) ou formulário de cartão
// ========================================================================

router.get('/inscricao/retorno', requireLogin, async (req, res) => {
  const { matriculaId, pix, etapa, t } = req.query;

  // findFirst com alunoId: o aluno só enxerga o retorno (e o QR Code) da
  // própria matrícula, mesmo que outro ID seja chutado na query string.
  const matricula = matriculaId
    ? await prisma.matricula.findFirst({
        where: { id: matriculaId, alunoId: req.session.usuarioId },
        include: {
          turma: { include: { curso: { include: { ebook: { select: { id: true } }, webinario: { select: { id: true } } } } } },
          pagamentos: { orderBy: { criadoEm: 'desc' }, take: 1 },
        },
      })
    : null;

  const isPix = pix === '1';
  const etapaAtual = etapa === 'taxa' ? 'taxa' : 'curso';

  // ---------------- PIX: view de sempre ----------------
  if (isPix || !matricula) {
    let pagamento = matricula?.pagamentos?.[0] || null;
    // Curso online (etapa 7): com cupom aplicado e tirado, a matrícula pode ter QRs de valores diferentes. Mostra o
    // PIX do valor atual da matrícula, não o mais recente.
    if (matricula && ehOnline(matricula.turma)) {
      pagamento = await prisma.pagamento.findFirst({
        where: { matriculaId: matricula.id, tipo: 'CURSO', metodo: 'PIX', valor: matricula.valorCurso },
        orderBy: { criadoEm: 'desc' },
      }) || pagamento;
    }
    return res.render('inscricao-retorno', {
      matricula,
      formatBRL,
      isPix,
      etapa: etapaAtual,
      transacaoRef: String(t || matricula?.id || ''),
      destinoFinal: destinoAposPagamento(matricula),
      eventosMedicao: await eventosInicioCompra(matricula),
      jsonSeguro: require('../lib/ead-medicao').jsonSeguro,
      pixQrCode: pagamento?.pixQrCode || null,
      pixUrl: pagamento?.pixUrl || null,
      pixBase64: pagamento?.pixBase64 || null,
    });
  }

  // ---------------- CARTÃO: tela dedicada ----------------
  // Turma pausada: não abre cobrança nova (o PIX já emitido, acima, segue valendo).
  if (turmaCongelada(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(matricula.turma))
    return res.status(409).render('erro', { mensagem: MSG_TURMA_EM_ESPERA });
  // Se já está tudo pago, não faz sentido reabrir a cobrança.
  if (etapaAtual === 'taxa' && matricula.taxaConfirmada)
    return res.redirect(`/inscrever/${matricula.turmaId}/pagar-curso`);
  if (etapaAtual === 'curso' && ['PAGO', 'PARCELADO'].includes(matricula.statusPagamento))
    return res.redirect(destinoAposPagamento(matricula));

  const { valorCobranca, numParcelas, valorParcela } =
    await calcularCobrancaCartao(matricula, etapaAtual, req.session.usuarioId);
  // Curso online (etapa 7): o aluno escolhe de 1x até o máximo do curso, com os juros do Únicopag.
  const opcoesParcelas = ehOnline(matricula.turma)
    ? await opcoesParcelasOnline(Number(matricula.valorCurso), await maxParcelasOnline(matricula.turma))
    : null;

    res.render('inscricao-retorno', {
      matricula,
      turma: matricula.turma,
      curso: matricula.turma.curso,
      formatBRL,
      isPix: false,
      etapa: etapaAtual,
      valorCobranca,
      numParcelas,
      valorParcela,
      opcoesParcelas,
      transacaoRef: String(t || matricula.id),
      destinoFinal: destinoAposPagamento(matricula),
      eventosMedicao: await eventosInicioCompra(matricula),
      jsonSeguro: require('../lib/ead-medicao').jsonSeguro,
    });
});

// Etapa 8: "início da compra" do curso online na tela de retorno (Analytics/Pixel; o rastreamento vem do site-head).
async function eventosInicioCompra(matricula) {
  if (!matricula || !ehOnline(matricula.turma)) return [];
  const medicao = require('../lib/ead-medicao');
  const cm = await prisma.cupomMatriculaEad.findUnique({ where: { matriculaId: matricula.id }, include: { cupom: { select: { codigo: true } } } }).catch(() => null);
  return [medicao.eventoInicioCompra(matricula, matricula.turma.curso.nome, cm ? cm.cupom.codigo : null)];
}

// Máximo de parcelas do curso online desta turma (1 a 12; sem cadastro, 1).
async function maxParcelasOnline(turma) {
  // E-book (2026-11-09, revisão I2): o curso escondido do e-book tem as parcelas no Ebook.
  const ebook = await prisma.ebook.findUnique({ where: { cursoId: turma.cursoId }, select: { maxParcelas: true } });
  if (ebook) return Math.min(Math.max(Number(ebook.maxParcelas) || 1, 1), 12);
  const webinario = await prisma.webinario.findUnique({ where: { cursoId: turma.cursoId }, select: { maxParcelas: true } }); // 2026-11-13
  if (webinario) return Math.min(Math.max(Number(webinario.maxParcelas) || 1, 1), 12);
  const co = await prisma.cursoOnline.findUnique({ where: { cursoId: turma.cursoId }, select: { maxParcelas: true } });
  return Math.min(Math.max(Number(co && co.maxParcelas) || 1, 1), 12);
}

// ─────────────────────────────────────────────────────────────────────────
// Quanto cobrar no cartão, por etapa. É a fonte da verdade — o front nunca
// manda valor, só os dados do cartão.
//   taxa                    → taxa de inscrição, 1x
//   curso + plano PARCELADO → curso em N parcelas (juros do gateway)
//   curso + plano A_VISTA   → curso + taxa, 1x
// ─────────────────────────────────────────────────────────────────────────
async function calcularCobrancaCartao(matricula, etapa, alunoId, parcelasOnline = 1) {
  const curso = matricula.turma.curso;
  // Curso online: o valor é o da matrícula (preço do online, com o cupom, sem taxa), não o do presencial.
  if (ehOnline(matricula.turma)) return cobrancaCartaoOnline(matricula, parcelasOnline);

  if (etapa === 'taxa') {
    const valores = await calcularValores(
      curso, matricula.plano === 'PRESENCIAL' ? 'A_VISTA' : 'PARCELADO', alunoId, { matriculaId: matricula.id }
    );
    const taxa = Number(valores.valorTaxaMatricula);
    return { valorCobranca: taxa, valorBase: taxa, numParcelas: 1, valorParcela: null, tipo: 'TAXA' };
  }

  if (matricula.plano === 'PARCELADO') {
    const valores = await calcularValores(curso, 'PARCELADO', alunoId, { matriculaId: matricula.id });
    const numParcelas = Number(curso.parcelas) || 1;
    const amountCentavos = Math.round(parseFloat(valores.valorCurso) * 100);
    const opcao = await obterOpcaoParcelamento(amountCentavos, numParcelas);
    // valorBase = SEM juros. Vai pro gateway (que aplica o juro a partir de
    // amount + installments) e é o que gravamos em Pagamento.valor, porque o
    // postback ecoa o amount BASE — o matching do webhook casa por esse valor.
    const valorBase = Number(valores.valorCurso);
    return {
      valorCobranca: opcao ? opcao.total_amount / 100 : valorBase, // com juros, só pra exibir
      valorBase,
      numParcelas,
      valorParcela: opcao ? opcao.installment_amount / 100 : valorBase,
      taxa: Number(valores.valorTaxaMatricula),
      tipo: 'CURSO',
    };
  }

  // A_VISTA no cartão: curso + taxa numa cobrança só.
  const valores = await calcularValores(curso, 'A_VISTA', alunoId, { matriculaId: matricula.id });
  const total = Number(valores.total);
  return { valorCobranca: total, valorBase: total, numParcelas: 1, valorParcela: null, tipo: 'CURSO' };
}

// ========================================================================
// 💡 NOVO (v3) — Cobrança no cartão. Chamada por fetch pela tela de retorno.
// Responde JSON: { ok, status, mensagem }
//   status: 'PROCESSANDO' (webhook confirma) | ausente em caso de erro
// ========================================================================

router.post('/inscricao/cartao/:matriculaId', requireLogin, cobrancaLimiter, async (req, res) => {
  const matricula = await prisma.matricula.findFirst({
    where: { id: req.params.matriculaId, alunoId: req.session.usuarioId },
    include: { turma: { include: { curso: true } } },
  });
  if (!matricula)
    return res.status(404).json({ ok: false, mensagem: 'Inscrição não encontrada.' });
  if (turmaCongelada(matricula.turma))
    return res.status(409).json({ ok: false, mensagem: MSG_TURMA_CONGELADA });
  if (turmaEmEspera(matricula.turma))
    return res.status(409).json({ ok: false, mensagem: MSG_TURMA_EM_ESPERA });

  const etapa = req.body.etapa === 'taxa' ? 'taxa' : 'curso';

  // Já confirmado no meio do caminho (webhook rápido, duplo clique): não cobra de novo.
  if (etapa === 'taxa' && matricula.taxaConfirmada)
    return res.json({ ok: true, status: 'PAGO' });
  if (etapa === 'curso' && ['PAGO', 'PARCELADO'].includes(matricula.statusPagamento))
    return res.json({ ok: true, status: 'PAGO' });
  // Presencial parcelado: a taxa vem antes, em outra cobrança. O curso online não tem taxa (etapa 7).
  if (etapa === 'curso' && !matricula.taxaConfirmada && matricula.plano === 'PARCELADO' && !ehOnline(matricula.turma))
    return res.status(400).json({ ok: false, mensagem: 'A taxa de inscrição ainda não foi confirmada.' });

  // Curso online: o número de parcelas vem do formulário, de 1 até o máximo do curso.
  let parcelasOnline = 1;
  if (ehOnline(matricula.turma)) {
    const max = await maxParcelasOnline(matricula.turma);
    parcelasOnline = Number(req.body.parcelas || 1);
    if (!Number.isInteger(parcelasOnline) || parcelasOnline < 1 || parcelasOnline > max)
      return res.status(400).json({ ok: false, mensagem: `Escolha de 1 a ${max} parcelas.` });
  }

  // ── 💡 NOVO — Trava contra cobrança duplicada ──────────────────────────
  //
  // Caso real, visto em produção: um aluno preencheu o cartão, a tela ficou
  // "processando" (o polling esperando o webhook), ele achou que não tinha
  // dado certo e enviou de novo. As duas cobranças passaram — pagou a taxa
  // de inscrição DUAS vezes, R$ 200 em vez de R$ 100.
  //
  // A janela do problema são os segundos entre ENVIAR o cartão e o webhook
  // CONFIRMAR. Naquele caso foram 42 segundos: a segunda tentativa entrou 4
  // segundos ANTES de a primeira ser confirmada — então os guards de
  // taxaConfirmada/statusPagamento logo acima não tinham como pegar, porque
  // a matrícula ainda não tinha mudado de estado.
  //
  // Aqui olhamos o Pagamento, não a Matrícula: se já existe uma cobrança do
  // mesmo tipo em andamento (PENDENTE, já enviada ao gateway) criada há
  // pouco, esta segunda é recusada.
  //
  // Por que 3 minutos: é folga suficiente pro webhook chegar, e curto o
  // bastante pra não travar quem teve o cartão recusado e quer tentar outro.
  // Cobrança recusada vira CANCELADO (ver o catch mais abaixo), então nem
  // entra nesta contagem.
  const JANELA_DUPLICIDADE_MS = 3 * 60 * 1000;
  const emAndamento = await prisma.pagamento.findFirst({
    where: {
      matriculaId: matricula.id,
      tipo: etapa === 'taxa' ? 'TAXA' : 'CURSO',
      status: 'PENDENTE',
      gatewayRef: { not: null },  // já foi ao gateway; rascunho local não conta
      criadoEm: { gt: new Date(Date.now() - JANELA_DUPLICIDADE_MS) },
    },
    orderBy: { criadoEm: 'desc' },
  });

  if (emAndamento) {
    console.warn(`[CARTÃO] Cobrança duplicada barrada. Matrícula ${matricula.id}, etapa ${etapa}, pagamento em andamento ${emAndamento.id}.`);
    return res.status(409).json({
      ok: false,
      mensagem: 'Já existe uma cobrança em andamento para esta etapa. Aguarde alguns instantes — se o banco aprovar, a página avança sozinha.',
    });
  }

  // Curso online: o plano acompanha a escolha (2x ou mais ⇒ PARCELADO; a confirmação lê o plano).
  if (ehOnline(matricula.turma)) {
    const plano = parcelasOnline > 1 ? 'PARCELADO' : 'A_VISTA';
    if (matricula.plano !== plano) {
      await prisma.matricula.update({ where: { id: matricula.id }, data: { plano } });
      matricula.plano = plano;
    }
  }

  const cobranca = await calcularCobrancaCartao(matricula, etapa, req.session.usuarioId, parcelasOnline);

  // Validação dos dados do cartão — mesmos schemas de sempre, só que agora o
  // plano/forma/parcelas vêm do servidor, não do body.
  const schema = etapa === 'taxa' ? pagamentoTaxaSchema : pagamentoCursoSchema;
  const resultado = schema.safeParse({
    ...req.body,
    forma: 'CREDITO',
    plano: matricula.plano,
    parcelas: cobranca.numParcelas,
  });
  if (!resultado.success)
    return res.status(400).json({ ok: false, mensagem: resultado.error.issues.map((i) => i.message)[0] });

  const { numero, titular, validade, cvv } = resultado.data;
  const [mes, anoCurto] = String(validade).split('/');
  const mesExpiracao = mes;
  const anoExpiracao = '20' + anoCurto;

  const aluno = await prisma.usuario.findUnique({
    where: { id: req.session.usuarioId },
    select: SELECT_ALUNO_CHECKOUT,
  });

  // Limite de tentativas e disjuntor do gateway (lib/cobranca-guarda.js); cartão não se
  // reaproveita (a resposta é imediata). A criação passa pela trava por matrícula: um envio
  // simultâneo cai no mesmo 409 de "cobrança em andamento" lá de cima.
  const guarda = await podeCobrar({
    matriculaId: matricula.id, tipo: cobranca.tipo, metodo: 'CREDITO', ip: req.ip, alunoId: req.session.usuarioId,
  });
  if (!guarda.ok) return res.status(429).json({ ok: false, mensagem: guarda.msg });

  const criado = await criarCobrancaTravada({
    matriculaId: matricula.id,
    tipo: cobranca.tipo,
    gateway: 'unicopag',
    metodo: 'CREDITO',
    valor: cobranca.valorBase, // valor BASE — casa com o amount do postback
    ip: req.ip, alunoId: req.session.usuarioId,
  });
  if (!criado.ok && criado.motivo === 'limite')
    return res.status(429).json({ ok: false, mensagem: criado.msg });
  if (!criado.ok) {
    console.warn(`[CARTÃO] Envio simultâneo barrado. Matrícula ${matricula.id}, etapa ${etapa}, pagamento em andamento ${criado.pagamento?.id}.`);
    return res.status(409).json({
      ok: false,
      mensagem: 'Já existe uma cobrança em andamento para esta etapa. Aguarde alguns instantes — se o banco aprovar, a página avança sozinha.',
    });
  }
  const pagamentoPendente = criado.pagamento;

  // 💡 CORRIGIDO — aqui havia um update gravando valorCurso com o total COM
  // JUROS, ANTES de saber se a cobrança seria aprovada. Consequência real,
  // vista em produção: um aluno teve três tentativas recusadas pelo emissor
  // do cartão e ficou com R$ 255,52 gravado quando devia R$ 250 — juros de
  // um parcelamento que nunca aconteceu. Pior: se ele fosse pagar em
  // dinheiro, a secretaria cobraria o valor inflado da tela.
  //
  // O campo alimenta a tela de matrículas, o total do financeiro e o
  // relatório do contador, então o erro não ficava só na visão do aluno.
  //
  // Agora o valorCurso só é atualizado quando o pagamento é CONFIRMADO —
  // no webhook, junto com a virada de status. Ver routes/webhook.js.

  try {
    const resultadoGateway = await criarTransacao({
      matriculaId: matricula.id,
      nomeCurso: etapa === 'taxa'
        ? `Taxa de inscrição — ${matricula.turma.curso.nome}`
        : matricula.turma.curso.nome,
      valorTotal: cobranca.valorBase, // o gateway aplica o juro do parcelamento
      forma: 'CREDITO',
      aluno: { ...aluno, cidade: aluno.cidade || 'Rio de Janeiro' },
      dadosCartao: { numero, titular, mesExpiracao, anoExpiracao, cvv, parcelas: cobranca.numParcelas },
      tipoPagamento: cobranca.tipo,
      origem: lerOrigem(req),
    });

    const gatewayRef = String(resultadoGateway.gatewayRef || resultadoGateway.id || resultadoGateway.hash || matricula.id);

    await prisma.pagamento.update({
      where: { id: pagamentoPendente.id },
      data: {
        gatewayRef,
        gatewayHash: resultadoGateway.hash || null,
        gatewayStatus: resultadoGateway.paymentStatus || null,
        gatewayResponse: resultadoGateway,
      },
    });

    // Quem confirma de verdade é o webhook. A tela fica em polling no
    // /inscricao/status até virar PAGO.
    return res.json({ ok: true, status: 'PROCESSANDO' });
  } catch (err) {
    // Nunca logar req.body aqui — tem número de cartão dentro.
    console.error(`[UnicopAg] Erro no Gateway (cartão ${etapa}):`, err.message);
    await prisma.pagamento.updateMany({
      where: { id: pagamentoPendente.id, status: 'PENDENTE' },
      data: { status: 'CANCELADO' },
    });
    return res.status(502).json({
      ok: false,
      mensagem: 'Não conseguimos processar essa cobrança. Confira os dados ou tente outro cartão.',
    });
  }
});

// ========================================================================
// 💡 NOVO (v3) — Cancelar a transação em aberto (tempo esgotado na tela)
// ========================================================================
// Cancela só os Pagamentos PENDENTES. A Matrícula continua PENDENTE de
// propósito: assim ela segue sendo "fantasma" e a pessoa pode refazer o fluxo
// do zero. Marcar a matrícula como CANCELADA a tiraria dessa condição e
// travaria novas inscrições nessa turma para sempre.
router.post('/inscricao/cancelar-transacao/:matriculaId', requireLogin, async (req, res) => {
  const matricula = await prisma.matricula.findFirst({
    where: { id: req.params.matriculaId, alunoId: req.session.usuarioId },
    select: { id: true, statusPagamento: true, taxaConfirmada: true },
  });
  if (!matricula) return res.status(404).json({ ok: false });

  // Confirmou no último segundo? Não cancela nada.
  if (['PAGO', 'PARCELADO'].includes(matricula.statusPagamento))
    return res.json({ ok: true, jaPago: true });

  try {
    await prisma.pagamento.updateMany({
      where: { matriculaId: matricula.id, status: 'PENDENTE' },
      data: { status: 'CANCELADO' },
    });
  } catch (err) {
    console.error('[Inscrição] Erro ao cancelar transação:', err.message);
  }

  res.json({ ok: true });
});

// Status da matrícula — consultado via polling pelas telas de retorno.
// Quando o webhook confirma a TAXA, o front redireciona o aluno pra etapa 3
// sozinho; quando confirma o CURSO (ou, no caso PRESENCIAL, quando o aluno
// finaliza a etapa 3 direto), manda pra "Minha conta".
router.get('/inscricao/status/:matriculaId', requireLogin, async (req, res) => {
  const m = await prisma.matricula.findFirst({
    where: { id: req.params.matriculaId, alunoId: req.session.usuarioId },
    select: { taxaConfirmada: true, statusPagamento: true, turmaId: true, plano: true },
  });
  if (!m) return res.status(404).json({ ok: false });
  res.json({ ok: true, ...m });
});

module.exports = router;
module.exports.carregarVitrine = carregarVitrine;module.exports.maxParcelasOnline = maxParcelasOnline;
