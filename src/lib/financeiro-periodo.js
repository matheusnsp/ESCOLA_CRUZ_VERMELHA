// lib/financeiro-periodo.js
//
// Financeiro por período (02/12/2026, pedido da secretaria): "quanto entrou de 10/10 a 10/11?" e a comparação
// mês a mês, para a escola fazer o balanço entre meses e prever a queda das férias. Sem tabela nem coluna
// nova: lê as MESMAS fontes dos cartões "Recebido por conta" do Financeiro (routes/admin.js, GET /financeiro)
// e aplica as mesmas regras, para o período "este mês" bater com os cartões do topo:
//   - matrículas com dinheiro (taxa confirmada ou curso PAGO/PARCELADO), divididas em partes por conta
//     (lib/financeiro-contas.js partesComData: taxa na data da taxa; curso ou tudo na data da confirmação);
//   - matrícula rápida sem vínculo com a escola (lib/matricula-rapida.js resumoPainel → recentes), conta
//     "segunda" (se o site da instituição não responder, segue sem elas e avisa: avisoRapida);
//   - lotes de escolas do curso online (lib/ead-lote.js somasDosLotes → linhas 'lote'), conta "manual",
//     na data do recebimento.
// Estornos: as matrículas ESTORNADO (pelo atualizadoEm e pelo valorCurso, como a lista de Estornos do
// Financeiro) mais os "estornos extras" de quem comprou de novo (lib/financeiro-estornos.js), para o total
// do período fechar com o cartão "Estornado".
// Datas: dia de Brasília, `de` às 00:00 e `ate` às 23:59:59.999, com o fuso fixo -03:00 que o painel usa.

const ExcelJS = require('exceljs');
const prisma = require('../db');
const financeiroContas = require('./financeiro-contas');
const matriculaRapida = require('./matricula-rapida');
const { somasDosLotes } = require('./ead-lote');
const { estornosExtras } = require('./financeiro-estornos');

const FUSO = '-03:00';
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const CONTAS = ['principal', 'segunda', 'manual'];
// Como cada recebimento aparece na tela e na planilha.
const ROTULO_TIPO = { taxa: 'Taxa de inscrição', curso: 'Matrícula (curso)', tudo: 'Matrícula + inscrição', rapida: 'Matrícula rápida', lote: 'Lote de escola' };

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// ---------- datas (dia de Brasília como 'AAAA-MM-DD') ----------

const hojeStr = (agora = new Date()) => agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const diaStr = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const mesStr = (d) => diaStr(d).slice(0, 7);
const inicioDoDia = (s) => new Date(`${s}T00:00:00${FUSO}`);
const fimDoDia = (s) => new Date(`${s}T23:59:59.999${FUSO}`);

// 'AAAA-MM-DD' de verdade (30/02 não passa).
function diaValido(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function somarDias(s, n) {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// 'AAAA-MM' mais n meses (n pode ser negativo).
function somarMeses(ym, n) {
  const [a, m] = ym.split('-').map(Number);
  const t = a * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}
function ultimoDia(ym) {
  const [a, m] = ym.split('-').map(Number);
  return `${ym}-${String(new Date(Date.UTC(a, m, 0)).getUTCDate()).padStart(2, '0')}`;
}
// 'nov/2026'
const rotuloMes = (ym) => `${MESES_CURTOS[Number(ym.slice(5, 7)) - 1]}/${ym.slice(0, 4)}`;

// Períodos prontos (atalhos da tela), no dia de Brasília.
function periodos(hoje = hojeStr()) {
  const ym = hoje.slice(0, 7);
  const anterior = somarMeses(ym, -1);
  return {
    esteMes: { de: `${ym}-01`, ate: hoje },
    mesPassado: { de: `${anterior}-01`, ate: ultimoDia(anterior) },
    ultimos30: { de: somarDias(hoje, -29), ate: hoje },
    ultimos12Meses: { de: `${somarMeses(ym, -11)}-01`, ate: hoje },
  };
}

// `de`/`ate` como vêm da query. Inválido ou vazio = o mês atual; `ate` antes de `de` = troca.
function intervalo({ de, ate } = {}, hoje = hojeStr()) {
  const valido = diaValido(de) && diaValido(ate);
  let [d, a] = valido ? [de, ate] : [periodos(hoje).esteMes.de, periodos(hoje).esteMes.ate];
  if (a < d) [d, a] = [a, d];
  return { de: d, ate: a, inicio: inicioDoDia(d), fim: fimDoDia(a), padrao: !valido };
}

// ---------- fontes ----------

// As fontes que não são consulta por período: a matrícula rápida (site da instituição) e os lotes.
// O GET /financeiro já as lê para os cartões e passa as mesmas aqui (fontes iguais = números iguais).
async function fontes() {
  const agora = new Date();
  let rapida = null;
  try {
    rapida = await matriculaRapida.resumoPainel({ inicioHoje: agora, inicioSemana: agora, inicioMes: agora });
  } catch (e) { rapida = null; }
  const lotes = await somasDosLotes({});
  return { rapida, lotes };
}

const entre = (d, inicio, fim) => { const t = new Date(d).getTime(); return !Number.isNaN(t) && t >= inicio.getTime() && t <= fim.getTime(); };

// Tudo o que entrou (e o que foi estornado) entre `inicio` e `fim`. `rapida`/`lotes` já lidos por quem chama
// (undefined = lê aqui). Devolve { recebimentos, estornos, avisoRapida }.
async function coletar({ inicio, fim }, { rapida, lotes } = {}) {
  if (rapida === undefined || lotes === undefined) {
    const f = await fontes();
    if (rapida === undefined) rapida = f.rapida;
    if (lotes === undefined) lotes = f.lotes;
  }
  const janela = { gte: inicio, lte: fim };
  // A data de cada parte é taxaConfirmadaEm, confirmadaEm ou criadoEm (partesComData): basta uma delas cair na
  // janela para a matrícula interessar; a filtragem exata é feita parte a parte, abaixo.
  const [matriculas, estornadas, extras] = await Promise.all([
    prisma.matricula.findMany({
      where: {
        AND: [
          { OR: [{ taxaConfirmada: true }, { statusPagamento: { in: ['PAGO', 'PARCELADO'] } }] },
          { OR: [{ taxaConfirmadaEm: janela }, { confirmadaEm: janela }, { criadoEm: janela }] },
        ],
      },
      select: {
        id: true, plano: true, forma: true, valorCurso: true, valorTaxaMatricula: true, taxaConfirmada: true,
        statusPagamento: true, taxaConfirmadaEm: true, confirmadaEm: true, criadoEm: true,
        aluno: { select: { nome: true, email: true } }, turma: { select: { curso: { select: { nome: true } } } },
      },
    }),
    prisma.matricula.findMany({
      where: { statusPagamento: 'ESTORNADO', atualizadoEm: janela },
      select: { id: true, valorCurso: true, atualizadoEm: true, aluno: { select: { nome: true, email: true } }, turma: { select: { curso: { select: { nome: true } } } } },
    }),
    estornosExtras(prisma),
  ]);
  const ids = matriculas.map((m) => m.id);
  const pags = ids.length ? await prisma.pagamento.findMany({
    where: { matriculaId: { in: ids } },
    select: { matriculaId: true, tipo: true, gateway: true, gatewayStatus: true, status: true, criadoEm: true },
    orderBy: { criadoEm: 'desc' },
  }) : [];
  const pagsPorMat = new Map();
  for (const pg of pags) { if (!pagsPorMat.has(pg.matriculaId)) pagsPorMat.set(pg.matriculaId, []); pagsPorMat.get(pg.matriculaId).push(pg); }

  const recebimentos = [];
  for (const m of matriculas) {
    for (const p of financeiroContas.partesComData(m, pagsPorMat.get(m.id))) {
      if (!p.em || !entre(p.em, inicio, fim)) continue;
      recebimentos.push({
        em: new Date(p.em), tipo: p.parte, conta: p.conta, valor: round2(p.valor),
        aluno: m.aluno.nome, email: m.aluno.email || '', curso: m.turma.curso.nome, matriculaId: m.id, metodo: m.forma || null,
      });
    }
  }
  const avisoRapida = !(rapida && rapida.ok);
  if (!avisoRapida) {
    for (const r of rapida.recentes.filter((x) => x.valor > 0)) {
      if (!r.quando || !entre(r.quando, inicio, fim)) continue;
      recebimentos.push({ em: new Date(r.quando), tipo: 'rapida', conta: 'segunda', valor: round2(r.valor), aluno: r.nome, email: r.email || '', curso: r.curso || '', matriculaId: null, metodo: r.metodo || null });
    }
  }
  for (const x of (lotes && lotes.linhas) || []) {
    if (x.tipo !== 'lote' || !x.data || !entre(x.data, inicio, fim)) continue;
    recebimentos.push({ em: new Date(x.data), tipo: 'lote', conta: 'manual', valor: round2(x.valor), aluno: x.escola, email: '', curso: x.curso, matriculaId: null, metodo: null, loteId: x.loteId });
  }
  recebimentos.sort((a, b) => b.em - a.em);

  const estornos = [
    ...estornadas.map((m) => ({ em: new Date(m.atualizadoEm), valor: round2(m.valorCurso), aluno: m.aluno.nome, email: m.aluno.email || '', curso: m.turma.curso.nome, matriculaId: m.id, extra: false })),
    ...extras.filter((x) => x.data && entre(x.data, inicio, fim))
      .map((x) => ({ em: new Date(x.data), valor: round2(x.valor), aluno: x.m.aluno.nome, email: x.m.aluno.email || '', curso: x.m.turma.curso.nome, matriculaId: x.m.id, extra: true })),
  ].sort((a, b) => b.em - a.em);

  return { recebimentos, estornos, avisoRapida };
}

// Lista de recebimentos do período (datas 'AAAA-MM-DD').
async function recebimentos({ de, ate, rapida, lotes } = {}) {
  return (await coletar(intervalo({ de, ate }), { rapida, lotes })).recebimentos;
}

// Estornos do período.
async function estornos({ de, ate } = {}) {
  return (await coletar(intervalo({ de, ate }), { rapida: null, lotes: { linhas: [] } })).estornos;
}

// 'tudo' (matrícula paga de uma vez, com a inscrição dentro) conta como matrícula; rápida e lote são "outros".
const grupoDoTipo = (tipo) => (tipo === 'tudo' ? 'curso' : tipo);

// Os cartões do período.
async function resumoPeriodo({ de, ate, rapida, lotes } = {}) {
  const p = intervalo({ de, ate });
  const d = await coletar(p, { rapida, lotes });
  const porTipo = { taxa: { valor: 0, qtd: 0 }, curso: { valor: 0, qtd: 0 }, rapida: { valor: 0, qtd: 0 }, lote: { valor: 0, qtd: 0 } };
  const porConta = { principal: 0, segunda: 0, manual: 0 };
  let total = 0;
  for (const r of d.recebimentos) {
    const g = porTipo[grupoDoTipo(r.tipo)];
    g.valor += r.valor; g.qtd += 1;
    porConta[r.conta] += r.valor;
    total += r.valor;
  }
  for (const k of Object.keys(porTipo)) porTipo[k].valor = round2(porTipo[k].valor);
  for (const k of CONTAS) porConta[k] = round2(porConta[k]);
  const valorEstornado = round2(d.estornos.reduce((s, e) => s + e.valor, 0));
  return {
    de: p.de, ate: p.ate, padrao: p.padrao, total: round2(total), qtd: d.recebimentos.length, porTipo, porConta,
    estornos: { valor: valorEstornado, qtd: d.estornos.length }, liquido: round2(total - valorEstornado), avisoRapida: d.avisoRapida,
  };
}

// Agrupa em memória: uma linha por mês de Brasília, do mais antigo ao mais novo. `ymFim` = o último mês
// ('AAAA-MM'); `hoje` marca o mês em andamento. Separado de mesAMes para o teste conferir a variação com datas fixas.
function agruparMeses({ recebimentos: recs, estornos: ests, meses = 12, ymFim, hoje = hojeStr() }) {
  const linhas = [];
  const porMes = new Map();
  for (let i = meses - 1; i >= 0; i--) {
    const mes = somarMeses(ymFim, -i);
    const linha = { mes, rotulo: rotuloMes(mes), total: 0, taxa: 0, curso: 0, outros: 0, estornos: 0, liquido: 0, qtd: 0, variacao: null, emAndamento: mes === hoje.slice(0, 7) };
    linhas.push(linha); porMes.set(mes, linha);
  }
  for (const r of recs) {
    const l = porMes.get(mesStr(r.em));
    if (!l) continue;
    const g = grupoDoTipo(r.tipo);
    l[g === 'taxa' || g === 'curso' ? g : 'outros'] += r.valor;
    l.total += r.valor; l.qtd += 1;
  }
  for (const e of ests) { const l = porMes.get(mesStr(e.em)); if (l) l.estornos += e.valor; }
  linhas.forEach((l, i) => {
    for (const k of ['total', 'taxa', 'curso', 'outros', 'estornos']) l[k] = round2(l[k]);
    l.liquido = round2(l.total - l.estornos);
    const ant = i > 0 ? linhas[i - 1] : null;
    // Variação em % sobre o mês anterior: null no primeiro e quando o anterior ficou em zero (não dá para dividir).
    l.variacao = ant && ant.total > 0 ? Math.round(((l.total - ant.total) / ant.total) * 1000) / 10 : null;
  });
  return linhas;
}

// Uma consulta para o intervalo inteiro (do 1º dia do mês mais antigo ao fim do mês de `ate`), depois agrupa.
async function mesAMes({ meses = 12, ate = hojeStr(), rapida, lotes } = {}) {
  const ymFim = ate.slice(0, 7);
  const p = intervalo({ de: `${somarMeses(ymFim, -(meses - 1))}-01`, ate: ultimoDia(ymFim) });
  const d = await coletar(p, { rapida, lotes });
  return agruparMeses({ recebimentos: d.recebimentos, estornos: d.estornos, meses, ymFim });
}

// Média mensal das linhas do mês a mês (rodapé da tabela).
function mediaMensal(linhas) {
  const n = linhas.length || 1;
  const media = (k) => round2(linhas.reduce((s, l) => s + l[k], 0) / n);
  return { total: media('total'), taxa: media('taxa'), curso: media('curso'), outros: media('outros'), estornos: media('estornos'), liquido: media('liquido') };
}

// ---------- exportação do período ----------

const dataHoraBR = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const rotuloMetodo = (m) => ({ PIX: 'PIX', CREDITO: 'Cartão de crédito', DEBITO: 'Cartão de débito', DINHEIRO: 'Dinheiro' }[m] || m || '');

// Tudo o que a planilha do período leva, com as fontes lidas uma vez só.
async function dadosExportacao({ de, ate } = {}) {
  const p = intervalo({ de, ate });
  const f = await fontes();
  const [resumo, lista, meses] = await Promise.all([resumoPeriodo({ ...p, ...f }), recebimentos({ ...p, ...f }), mesAMes(f)]);
  return { periodo: p, resumo, recebimentos: lista, meses, nomesContas: financeiroContas.nomesDasContas() };
}

// Linha de cada recebimento (planilha e CSV): Data · Aluno · E-mail · Curso · Tipo · Conta · Forma · Valor. Sem documento nem endereço.
function linhaRecebimento(r, nomesContas) {
  return [dataHoraBR(r.em), r.aluno, r.email, r.curso, ROTULO_TIPO[r.tipo] || r.tipo, nomesContas[r.conta] || r.conta, rotuloMetodo(r.metodo), round2(r.valor)];
}

// Excel (exceljs, como lib/relatorio.js): aba "Recebidos" com o total no fim e aba "Mês a mês".
async function gerarExcel({ periodo, recebimentos: lista, meses, nomesContas }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Escola CVB-RJ';
  wb.created = new Date();
  const CABECALHO_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCC0000' } };
  const CABECALHO_FONT = { bold: true, color: { argb: 'FFFFFFFF' } };
  const FMT_BRL = 'R$ #,##0.00';
  const estilizarCabecalho = (ws) => {
    ws.getRow(1).eachCell((c) => { c.fill = CABECALHO_FILL; c.font = CABECALHO_FONT; });
    ws.getRow(1).height = 20;
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  };

  const ws = wb.addWorksheet('Recebidos');
  ws.columns = [
    { header: 'Data', key: 'data', width: 17 }, { header: 'Aluno', key: 'aluno', width: 30 }, { header: 'E-mail', key: 'email', width: 30 },
    { header: 'Curso', key: 'curso', width: 30 }, { header: 'Tipo', key: 'tipo', width: 22 }, { header: 'Conta', key: 'conta', width: 26 },
    { header: 'Forma', key: 'forma', width: 16 }, { header: 'Valor (R$)', key: 'valor', width: 14 },
  ];
  for (const r of lista) ws.addRow(linhaRecebimento(r, nomesContas));
  const totalRow = ws.addRow(['Total do período', `${dataBR(periodo.de)} a ${dataBR(periodo.ate)}`, '', '', '', '', `${lista.length} recebimento${lista.length === 1 ? '' : 's'}`, round2(lista.reduce((s, r) => s + r.valor, 0))]);
  totalRow.font = { bold: true };
  ws.getColumn('valor').numFmt = FMT_BRL;
  estilizarCabecalho(ws);

  const wsM = wb.addWorksheet('Mês a mês');
  wsM.columns = [
    { header: 'Mês', key: 'mes', width: 12 }, { header: 'Taxas (R$)', key: 'taxa', width: 14 }, { header: 'Matrículas (R$)', key: 'curso', width: 16 },
    { header: 'Outros (R$)', key: 'outros', width: 14 }, { header: 'Estornos (R$)', key: 'estornos', width: 14 }, { header: 'Total (R$)', key: 'total', width: 14 },
    { header: 'Líquido (R$)', key: 'liquido', width: 14 }, { header: 'Variação (%)', key: 'variacao', width: 13 }, { header: 'Recebimentos', key: 'qtd', width: 13 },
  ];
  for (const l of meses) wsM.addRow({ mes: l.rotulo + (l.emAndamento ? ' (em andamento)' : ''), taxa: l.taxa, curso: l.curso, outros: l.outros, estornos: l.estornos, total: l.total, liquido: l.liquido, variacao: l.variacao == null ? '' : l.variacao, qtd: l.qtd });
  const md = mediaMensal(meses);
  const mediaRow = wsM.addRow({ mes: 'Média mensal', taxa: md.taxa, curso: md.curso, outros: md.outros, estornos: md.estornos, total: md.total, liquido: md.liquido, variacao: '', qtd: '' });
  mediaRow.font = { bold: true };
  for (const k of ['taxa', 'curso', 'outros', 'estornos', 'total', 'liquido']) wsM.getColumn(k).numFmt = FMT_BRL;
  estilizarCabecalho(wsM);

  return wb.xlsx.writeBuffer();
}

// 'AAAA-MM-DD' → 'DD/MM/AAAA'
const dataBR = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;

// CSV só com a lista (BOM + CRLF, como o relatório completo), valor com ponto decimal.
function gerarCsv({ recebimentos: lista, nomesContas }) {
  const linhas = [
    ['Data', 'Aluno', 'E-mail', 'Curso', 'Tipo', 'Conta', 'Forma', 'Valor'],
    ...lista.map((r) => { const l = linhaRecebimento(r, nomesContas); l[7] = l[7].toFixed(2); return l; }),
  ];
  return '﻿' + linhas.map((row) => row.map((cel) => `"${String(cel ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
}

module.exports = {
  ROTULO_TIPO, hojeStr, diaValido, somarMeses, ultimoDia, rotuloMes, dataBR, periodos, intervalo,
  fontes, coletar, recebimentos, estornos, resumoPeriodo, agruparMeses, mesAMes, mediaMensal,
  dadosExportacao, gerarExcel, gerarCsv,
};
