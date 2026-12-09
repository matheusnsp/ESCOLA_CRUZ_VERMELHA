// Envio de e-mail. Em producao usa o Resend; em desenvolvimento (sem
// RESEND_API_KEY configurada) apenas imprime o link no console, para voce
// conseguir testar sem precisar de dominio verificado.

const TEM_RESEND = !!process.env.RESEND_API_KEY;

let resend = null;
if (TEM_RESEND) {
  const { Resend } = require('resend');
  resend = new Resend(process.env.RESEND_API_KEY);
}

const REMETENTE = process.env.EMAIL_REMETENTE || 'Cruz Vermelha <no-reply@cruzvermelha-rj.org.br>';

// ─────────────────────────────────────────────────────────────────────────
// Cabeçalho visual de todos os e-mails.
//
// Numa constante só porque o HTML estava repetido em oito funções — trocar
// a logo exigia caçar cada uma.
//
// A imagem precisa estar numa URL PÚBLICA: cliente de e-mail não carrega
// arquivo local nem anexo embutido de forma confiável. Ela mora no próprio
// site (src/public/img/), servida pelo express.static — versionada junto do
// código, sem depender de outro serviço.
//
// PNG, não WebP: Outlook desktop e alguns webmails não renderizam WebP, e o
// aluno veria um quadrado vazio.
//
// O `alt` não é enfeite. Vários clientes bloqueiam imagem por padrão (o
// Outlook pede permissão), então o texto alternativo é o que essas pessoas
// vão ler no lugar da logo — por isso ele diz o nome por extenso.
// ─────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────
// Cabeçalho de todos os e-mails.
//
// Só texto, sem imagem — de propósito. Logo em e-mail depende de o cliente
// carregar recurso externo, e vários bloqueiam por padrão (o Outlook pede
// permissão). Com texto, o nome da instituição aparece sempre, para todo
// mundo, sem depender de nada.
//
// Numa constante só porque o HTML se repetia em oito funções — mudar o
// cabeçalho exigia caçar cada uma.
// ─────────────────────────────────────────────────────────────────────────
const CABECALHO = `
      <div style="margin-bottom:22px;">
        <div style="font-family:Inter,Arial,sans-serif;font-size:19px;font-weight:800;color:#cc0000;line-height:1.2;">
          Cruz Vermelha Brasileira
        </div>
        <div style="font-family:Inter,Arial,sans-serif;font-size:13px;font-weight:600;color:#718096;line-height:1.4;margin-top:2px;">
          Escola de Educação e Saúde &middot; Rio de Janeiro
        </div>
      </div>`;

// ─────────────────────────────────────────────────────────────────────────
// 💡 NOVO — Espelho no terminal.
//
// Antes, o link/código só aparecia no console quando o Resend NÃO estava
// configurado. Com a chave configurada em desenvolvimento, você mandava o
// e-mail e ficava no escuro: pra testar um link de lembrete era preciso
// abrir a caixa de entrada.
//
// Agora todo envio é espelhado no terminal, ANTES da tentativa de entrega —
// assim o dado aparece mesmo se o Resend recusar depois.
//
// ⚠️ SEGURANÇA: link de redefinição de senha e de desbloqueio são
// credenciais. Impressos em produção, ficariam gravados no log do Render, ao
// alcance de qualquer pessoa com acesso ao painel. Por isso o espelho
// completo só sai fora de produção — ou quando você liga EMAIL_DEBUG=1 de
// propósito, ciente disso. Em produção sem a flag, fica só uma linha dizendo
// o que foi enviado e pra quem, sem o conteúdo sensível.
//
// ─────────────────────────────────────────────────────────────────────────
const EMAIL_DEBUG = process.env.EMAIL_DEBUG === '1'
  || process.env.NODE_ENV !== 'production';

function espelharNoTerminal(email, subject, descricaoDev, link) {
  if (!EMAIL_DEBUG) {
    // Produção sem flag: rastro mínimo, sem credencial.
    console.log(`[EMAIL] "${subject}" -> ${email}`);
    return;
  }

  const barra = '-'.repeat(64);
  console.log(`\n+${barra}`);
  console.log(`| [EMAIL] ${descricaoDev}`);
  console.log(`| Para:    ${email}`);
  console.log(`| Assunto: ${subject}`);
  console.log(`| Entrega: ${resend ? 'via Resend' : 'DESLIGADA (sem RESEND_API_KEY)'}`);
  if (link) {
    console.log(`|${barra}`);
    console.log(`| ${link}`);
  }
  console.log(`+${barra}\n`);
}

// anexos (opcional): [{ filename, content }] — ex.: o .ics do webinário.
async function enviar(email, subject, html, descricaoDev, link, anexos) {
  // Conta excluída e anonimizada (lib/excluir-conta.js): endereço .invalid, nunca entrega.
  if (/@excluida\.invalid$/i.test(String(email || ''))) return;
  // Espelha SEMPRE, e antes de tentar entregar: se o Resend recusar, o dado
  // já está no terminal.
  espelharNoTerminal(email, subject, descricaoDev, link);

  if (!resend) {
    return;
  }
  // O SDK do Resend NAO lanca excecao em erro de API: ele retorna { data, error }.
  // Precisamos checar o `error` explicitamente.
  let resposta;
  try {
    resposta = await resend.emails.send({ from: REMETENTE, to: email, subject, html, ...(anexos && anexos.length ? { attachments: anexos } : {}) });
  } catch (e) {
    console.error(`[EMAIL] Erro de rede ao enviar para ${email}:`, e.message);
    return;
  }
  if (resposta && resposta.error) {
    console.error(`[EMAIL] Resend recusou o envio para ${email}: ${resposta.error.message || JSON.stringify(resposta.error)}`);
    console.error('[EMAIL] Causa provavel: o remetente "onboarding@resend.dev" so entrega para o e-mail dono da conta Resend.');
    console.error('[EMAIL] Para enviar a QUALQUER destinatario (alunos), verifique um dominio no Resend e use um remetente desse dominio em EMAIL_REMETENTE.');
    return;
  }
  console.log(`[EMAIL] Entregue ao Resend: "${subject}" -> ${email}`);
  return resposta && resposta.data;
}

function moldura(titulo, nome, texto, botaoLabel, link, rodape) {
  return `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">${titulo}</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>${texto}</p>
      <a href="${link}" style="display:inline-block;margin:24px 0;background:#cc0000;color:#fff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:700;">
        ${botaoLabel}
      </a>
      <p style="color:#718096;font-size:13px;">${rodape}</p>
    </div>
  `;
}

async function enviarEmailResetSenha(email, nome, link) {
  const html = moldura(
    'Redefinição de senha',
    nome,
    'Recebemos uma solicitação para redefinir sua senha. Clique no botão abaixo:',
    'Redefinir minha senha',
    link,
    'O link expira em 1 hora. Se você não solicitou, ignore este e-mail.'
  );
  await enviar(email, 'Redefinição de senha — Escola de Capacitação', html, 'Link de redefinição de senha', link);
}

/**
 * Boas-vindas + confirmação de e-mail, num envio só.
 *
 * Antes eram duas ideias e um e-mail seco de "clique aqui". Como a pessoa
 * acabou de criar conta, este é o primeiro contato da escola com ela — vale
 * dizer o que dá pra fazer no site e, principalmente, avisar da senha
 * provisória (os 4 últimos dígitos do documento), que é o ponto onde mais
 * gente trava depois.
 *
 * A confirmação continua sendo o objetivo do botão: sem ela não há garantia
 * de que o endereço é real, e é por ele que vão o comprovante de matrícula
 * e os lembretes de pagamento.
 */
async function enviarEmailConfirmacao(email, nome, link) {
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Bem-vindo à Escola de Educação e Saúde</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>Sua conta foi criada. A partir de agora você pode se inscrever nos
      nossos cursos, acompanhar seus pagamentos e ver suas inscrições pelo site.</p>

      <p style="margin-top:22px;">Confirme seu e-mail para garantirmos que os
      avisos de matrícula cheguem até você:</p>

      <a href="${link}" style="display:inline-block;margin:18px 0 24px;background:#cc0000;color:#fff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:700;">
        Confirmar meu e-mail
      </a>

      <div style="background:#f5f6f9;border:1px solid #e7ebf2;border-radius:10px;padding:16px 18px;margin:4px 0 20px;">
        <strong style="display:block;margin-bottom:6px;">Sua senha provisória</strong>
        <span style="color:#4a5568;font-size:14px;">
          São os <strong>4 últimos dígitos</strong> do documento que você usou
          no cadastro. Entre com ela e troque por uma senha sua em
          "Minha conta &rsaquo; Segurança".
        </span>
      </div>

      <p style="color:#718096;font-size:13px;">
        O link de confirmação expira em 24 horas. Se não foi você quem criou
        esta conta, ignore este e-mail.
      </p>
    </div>`;
  await enviar(email, 'Bem-vindo — confirme seu e-mail | Escola CVB-RJ', html, 'Boas-vindas + confirmação de e-mail', link);
}


async function enviarAlertaLoginSecretaria(email, nome, quando, ip) {
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Novo acesso ao painel da secretaria</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>Registramos um login no painel da secretaria:</p>
      <p style="background:#f5f6f9;border:1px solid #e7ebf2;border-radius:10px;padding:14px 16px;">
        <strong>Quando:</strong> ${quando}<br>
        <strong>Origem (IP):</strong> ${ip || 'desconhecido'}
      </p>
      <p style="color:#718096;font-size:13px;">Se foi você, pode ignorar este aviso. Se não reconhece este acesso, troque sua senha imediatamente.</p>
    </div>`;
  await enviar(email, 'Alerta de acesso — Secretaria CVB-RJ', html, `Alerta de login da secretaria (${quando}, IP ${ip || '?'})`, null);
}

async function enviarLinkDesbloqueio(email, nome, link) {
  const html = moldura(
    'Desbloqueio de acesso à secretaria',
    nome,
    'A conta da secretaria foi bloqueada por segurança após várias tentativas de login. Se foi você, clique no botão abaixo para liberar o acesso:',
    'Liberar meu acesso',
    link,
    'O link expira em 1 hora e só pode ser usado uma vez. Se NÃO foi você, ignore este e-mail e troque a senha por precaução.'
  );
  await enviar(email, 'Desbloqueio de acesso — Secretaria CVB-RJ', html, 'Link de desbloqueio da secretaria', link);
}

// ═════════════════════════════════════════════════════════════════════════
// LEMBRETES DE PAGAMENTO PENDENTE
//
// Contexto: no plano PARCELADO a taxa de inscrição e o curso são duas
// cobranças separadas. Muita gente pagava a taxa e fechava a aba, ficando
// com a matrícula PENDENTE — dinheiro já entrou, vaga reservada, matrícula
// não efetivada. Estes dois e-mails puxam essa pessoa de volta.
//
// Os dois dizem, com todas as letras, que a taxa JÁ FOI PAGA. É a dúvida
// número um de quem abandonou o fluxo ("será que perdi o que paguei?") e é
// o que faz a pessoa clicar.
//
// Quem dispara: src/lib/lembretes.js (job automático e botão da secretaria).
// ═════════════════════════════════════════════════════════════════════════

// Caixa com o resumo do valor, compartilhada pelos dois e-mails.
function blocoValor({ numParcelas, valorParcela, total, taxaPaga }) {
  const linhaParcelas = numParcelas > 1
    ? `<strong style="font-size:20px;color:#0b0c0e;">${numParcelas}× de ${valorParcela}</strong><br>
       <span style="color:#718096;font-size:13px;">no cartão de crédito — total ${total}</span>`
    : `<strong style="font-size:20px;color:#0b0c0e;">${total}</strong><br>
       <span style="color:#718096;font-size:13px;">no cartão de crédito</span>`;

  return `
    <div style="background:#f5f6f9;border:1px solid #e7ebf2;border-radius:10px;padding:16px 18px;margin:20px 0;">
      ${linhaParcelas}
      ${taxaPaga ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid #e7ebf2;color:#0d7a58;font-size:13px;">
        ✓ Taxa de inscrição de ${taxaPaga} já paga — não entra nesta cobrança.
      </div>` : ''}
    </div>`;
}

// Aviso fixo dos lembretes de "falta pagar a matrícula": a secretaria não libera a entrada de quem só
// pagou a taxa, e a pessoa precisa saber disso ANTES de sair de casa.
const AVISO_ENTRADA = `
      <div style="background:#fff5f5;border:1px solid #f5c2c7;border-left:4px solid #cc0000;border-radius:8px;padding:14px 16px;margin:18px 0;color:#742a2a;font-size:14px;line-height:1.5;">
        <strong>Importante:</strong> a taxa de inscrição reserva a sua vaga, mas <strong>só pode assistir às aulas
        quem está com a matrícula paga</strong>. Sem o pagamento da matrícula confirmado, a entrada não é liberada na
        Cruz Vermelha — por favor, não compareça antes de concluir o pagamento.
      </div>`;

const botaoPagar = (link, rotulo) => `
      <a href="${link}" style="display:inline-block;margin:8px 0 24px;background:#cc0000;color:#fff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:700;">
        ${rotulo}
      </a>`;

/**
 * Lembrete 1 — 1 h depois de a taxa ser confirmada, com a matrícula ainda sem pagar.
 */
async function enviarLembretePagamentoPendente(email, nome, dados) {
  const { curso, inicioTurma, link } = dados;
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Sua matrícula ainda não está paga</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>Recebemos a sua taxa de inscrição em <strong>${curso}</strong> (turma com início em
      <strong>${inicioTurma}</strong>). Para garantir sua participação, falta <strong>pagar a matrícula</strong>.</p>
      ${blocoValor(dados)}
      ${botaoPagar(link, 'Pagar a matrícula agora')}
      ${AVISO_ENTRADA}
      <p style="color:#718096;font-size:13px;">
        Você também encontra o pagamento em "Minha conta" → "Minhas inscrições". Dúvidas, fale com a secretaria.
      </p>
    </div>`;
  await enviar(email, `Falta pagar a matrícula: sua matrícula em ${curso} ainda está pendente`, html, `Lembrete de pagamento pendente (${curso})`, link);
}

/**
 * Lembrete 2 — a turma começa em até 3 dias e a matrícula continua sem pagar.
 */
async function enviarLembretePrazoCurso(email, nome, dados) {
  const { curso, inicioTurma, link } = dados;
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Faltam poucos dias: pague a matrícula para poder assistir às aulas</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>A turma de <strong>${curso}</strong> começa em <strong>${inicioTurma}</strong> e o pagamento da
      matrícula ainda não foi feito. Sem ele, você não pode assistir às aulas.</p>
      ${blocoValor(dados)}
      ${botaoPagar(link, 'Pagar minha matrícula')}
      ${AVISO_ENTRADA}
      <p style="color:#718096;font-size:13px;">
        Se não puder mais participar desta turma, fale com a secretaria para tratarmos da sua taxa de inscrição.
      </p>
    </div>`;
  await enviar(email, `${curso} começa em ${inicioTurma}: falta pagar a matrícula`, html, `Lembrete de prazo (${curso})`, link);
}

/**
 * Lembrete 3 — véspera do início da turma, ainda pendente. Último aviso.
 */
async function enviarLembreteVespera(email, nome, dados) {
  const { curso, inicioTurma, link } = dados;
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Seu curso começa amanhã e a matrícula não foi paga</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>O curso <strong>${curso}</strong> começa em <strong>${inicioTurma}</strong> e a sua matrícula
      <strong>ainda não está paga</strong>: falta o pagamento.</p>
      ${blocoValor(dados)}
      ${botaoPagar(link, 'Pagar a matrícula agora')}
      ${AVISO_ENTRADA}
      <p style="color:#718096;font-size:13px;">
        Se não puder mais participar desta turma, fale com a secretaria para tratarmos da sua taxa de inscrição.
      </p>
    </div>`;
  await enviar(email, `Seu curso começa amanhã: pague a matrícula para poder entrar na aula`, html, `Lembrete de véspera (${curso})`, link);
}

/**
 * Lembrete 3 — inscrição iniciada e abandonada ANTES de qualquer pagamento.
 *
 * Diferente dos dois acima: aqui nada foi pago, então o tom não é "sua vaga
 * está guardada" (não está) e sim "sua vaga ainda não está garantida". Nunca
 * afirme que a taxa foi paga neste caso — seria mentira e geraria conflito
 * na secretaria depois.
 */
async function enviarLembreteInscricaoIncompleta(email, nome, dados) {
  const { curso, inicioTurma, link, valorTaxa } = dados;
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Sua inscrição ficou pela metade</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>Você começou a inscrição no curso <strong>${curso}</strong>, mas o
      pagamento não foi concluído — então sua vaga ainda não está garantida.</p>
      <p style="color:#4a5568;">A turma começa em <strong>${inicioTurma}</strong>.</p>
      ${valorTaxa ? `<div style="background:#f5f6f9;border:1px solid #e7ebf2;border-radius:10px;padding:16px 18px;margin:20px 0;">
        <span style="color:#718096;font-size:13px;">Taxa de inscrição</span><br>
        <strong style="font-size:20px;color:#0b0c0e;">${valorTaxa}</strong>
      </div>` : ''}
      <a href="${link}" style="display:inline-block;margin:8px 0 24px;background:#cc0000;color:#fff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:700;">
        Retomar minha inscrição
      </a>
      <p style="color:#718096;font-size:13px;">
        Se você não tem mais interesse, pode ignorar este e-mail.
        Qualquer dúvida, fale com a secretaria.
      </p>
    </div>`;
  await enviar(
    email,
    `Sua inscrição em ${curso} não foi concluída`,
    html,
    `Lembrete de inscrição incompleta (${curso})`,
    link
  );
}

// ═════════════════════════════════════════════════════════════════════════
// MATRÍCULA CONFIRMADA
//
// Disparado pelo webhook quando o pagamento do CURSO é confirmado — o
// momento em que a matrícula de fato existe. Antes disto o aluno pagava e
// não recebia nada: só via a tela mudar, sem nenhum comprovante no e-mail.
//
// Além de confirmar, o e-mail resolve as três perguntas que a secretaria
// mais ouve depois: quando começa, onde é, e o que levar.
// ═════════════════════════════════════════════════════════════════════════

// Endereço da escola. Não existe no banco, então mora aqui. Se um dia mudar
// (ou houver turma em outro local), dá pra sobrescrever por ESCOLA_ENDERECO
// no .env sem mexer no código.
const ESCOLA_ENDERECO = process.env.ESCOLA_ENDERECO
  || 'Praça Cruz Vermelha, 10 — Centro, Rio de Janeiro/RJ';

// O que levar no primeiro dia. Ajuste conforme a orientação da escola.
const ESCOLA_LEVAR = process.env.ESCOLA_LEVAR
  || 'Documento oficial com foto';

/**
 * @param {object} dados
 *   curso        nome do curso
 *   inicioTurma  data de início, já formatada (dd/mm/aaaa)
 *   aulas        [{ data: 'dd/mm/aaaa', horario: '09:00 - 17:00' }] — opcional
 *   valorPago    string formatada — opcional
 *   plano        'A_VISTA' | 'PARCELADO' | 'PRESENCIAL'
 *   parcelas     nº de parcelas, quando parcelado — opcional
 *   alimento     true se a turma pede o 1kg de alimento
 *   link         URL de "Minhas inscrições"
 *   agenda       URL do .ics com as aulas ("Adicionar à agenda") — opcional
 *   avisoDoacao  texto do aviso "Doação solidária obrigatória" do curso (*negrito* do WhatsApp) — opcional
 */
// O HTML fica numa função à parte para o teste conferir o aviso da doação sem mandar e-mail (2026-12-09).
function htmlMatriculaConfirmada(nome, dados) {
  const { curso, inicioTurma, aulas, valorPago, plano, parcelas, alimento, link, agenda, avisoDoacao } = dados;

  // Cronograma completo quando a turma tem as aulas cadastradas; senão, só
  // a data de início. Vale a pena listar: evita o aluno aparecer no dia
  // errado, que é um problema caro pra secretaria resolver.
  const blocoAulas = (aulas && aulas.length)
    ? `<table style="width:100%;border-collapse:collapse;margin:6px 0 0;">
         ${aulas.map((a) => `
           <tr>
             <td style="padding:4px 0;color:#4a5568;font-size:14px;">${a.data}</td>
             <td style="padding:4px 0;color:#4a5568;font-size:14px;text-align:right;">${a.horario || ''}</td>
           </tr>`).join('')}
       </table>`
    : `<span style="color:#4a5568;font-size:14px;">Início em <strong>${inicioTurma}</strong></span>`;

  const linhaPagamento = plano === 'PARCELADO' && parcelas > 1
    ? `Pago em ${parcelas}× no cartão de crédito${valorPago ? ' — total ' + valorPago : ''}.`
    : `Pagamento confirmado${valorPago ? ' — ' + valorPago : ''}.`;

  // Doação solidária obrigatória (2026-12-09; lib/aviso-doacao.js): em destaque, só quando o curso mostra o aviso.
  const blocoDoacao = avisoDoacao
    ? `<div style="background:#fff4f4;border:2px solid #cc0000;border-radius:10px;padding:16px 18px;margin:20px 0;">
        <strong style="display:block;margin-bottom:6px;color:#9c0f1d;text-transform:uppercase;letter-spacing:.08em;font-size:13px;">Doação solidária obrigatória</strong>
        <p style="margin:0;color:#2b2b2b;font-size:14px;line-height:1.55;">${require('./aviso-doacao').html(avisoDoacao)}</p>
      </div>`
    : '';

  return `
    <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;">
      ${CABECALHO}
      <h3 style="margin-bottom:16px;">Matrícula confirmada</h3>
      <p>Olá, <strong>${nome}</strong>!</p>
      <p>Sua matrícula em <strong>${curso}</strong> está confirmada.
      ${linhaPagamento}</p>

      <div style="background:#eefaf5;border:1px solid #cfe9de;border-radius:10px;padding:16px 18px;margin:20px 0;">
        <strong style="display:block;margin-bottom:8px;color:#0a5c43;">Quando</strong>
        ${blocoAulas}
        ${agenda ? `<a href="${agenda}" style="display:inline-block;margin-top:12px;color:#0a5c43;font-size:14px;font-weight:700;">Adicionar as aulas à agenda do celular</a>` : ''}
      </div>

      <div style="background:#f5f6f9;border:1px solid #e7ebf2;border-radius:10px;padding:16px 18px;margin:20px 0;">
        <strong style="display:block;margin-bottom:6px;">Onde</strong>
        <span style="color:#4a5568;font-size:14px;">${ESCOLA_ENDERECO}</span>

        <div style="margin-top:14px;padding-top:14px;border-top:1px solid #e7ebf2;">
          <strong style="display:block;margin-bottom:6px;">O que levar</strong>
          <span style="color:#4a5568;font-size:14px;">
            ${ESCOLA_LEVAR}${alimento ? '<br>1 kg de alimento não perecível, entregue na secretaria' : ''}
          </span>
        </div>
      </div>
      ${blocoDoacao}
      <a href="${link}" style="display:inline-block;margin:4px 0 24px;background:#cc0000;color:#fff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:700;">
        Ver minha matrícula
      </a>

      <p style="color:#718096;font-size:13px;">
        Guarde este e-mail. Qualquer dúvida sobre datas, local ou material,
        fale com a secretaria.
      </p>
    </div>`;
}

async function enviarEmailMatriculaConfirmada(email, nome, dados) {
  const { curso, link } = dados;
  const html = htmlMatriculaConfirmada(nome, dados);

  await enviar(
    email,
    `Matrícula confirmada — ${curso}`,
    html,
    `Matrícula confirmada (${curso})`,
    link
  );
}

// Boas-vindas da turma (texto montado em lib/boas-vindas.js; *negrito* do WhatsApp vira <strong>).
async function enviarBoasVindasTurma(email, nome, { assunto, texto }) {
  const { textoParaHtml } = require('./boas-vindas');
  const base = process.env.APP_URL || 'https://escola-cruz-vermelha.onrender.com';
  const link = `${base}/minha-conta`;
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;line-height:1.55;color:#1a202c;">
      ${CABECALHO}
      <p>Olá, <strong>${String(nome).replace(/[<>&"]/g, '')}</strong>!</p>
      ${textoParaHtml(texto, 'margin:0 0 14px;')}
      <a href="${link}" style="display:inline-block;margin:10px 0 24px;background:#cc0000;color:#fff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:700;">
        Ver na minha conta
      </a>
    </div>`;
  await enviar(email, assunto, html, `Boas-vindas da turma (${assunto})`, link);
}

// Contas a pagar (lib/contas.js): aviso para quem aprova, paga ou lançou. Só o resumo (quantos,
// quanto, quem enviou); os detalhes ficam no sistema, atrás do login.
async function enviarAvisoContas(email, nome, { assunto, texto, link, botao }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  await enviar(email, assunto, moldura(limpo(assunto), limpo(nome), limpo(texto), botao || 'Abrir no sistema', link, 'Aviso automático da secretaria da escola.'), `Contas a pagar (${assunto})`, link);
}

// Pesquisa de satisfação (lib/pesquisa.js): sai sozinha logo depois da última aula da turma.
async function enviarPesquisaSatisfacao(email, nome, { curso, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Como foi o seu curso?',
    limpo(nome),
    `Obrigado por fazer <strong>${limpo(curso)}</strong> na Escola de Educação e Saúde da Cruz Vermelha. `
      + 'Conta pra gente como foi: é uma pergunta só, com espaço para um comentário, e leva menos de 1 minuto. '
      + 'A sua opinião ajuda a melhorar as próximas turmas.',
    'Responder a pesquisa',
    link,
    'Se preferir, é só ignorar este e-mail.'
  );
  await enviar(email, `Como foi o curso ${limpo(curso)}?`, html, `Pesquisa de satisfação (${curso})`, link);
}

// Matrícula rápida (site da instituição): a secretaria encaixou a pessoa numa turma. A inscrição já
// está paga; falta criar a senha (conta nova) e pagar o valor do curso pela escola.
async function enviarEncaixeMatriculaRapida(email, nome, { curso, inicio, link, criarSenha }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Sua turma está confirmada',
    limpo(nome),
    `A sua inscrição em <strong>${limpo(curso)}</strong> já está paga, e você foi colocado na turma que começa em <strong>${limpo(inicio)}</strong>. `
      + (criarSenha
        ? 'Para acompanhar a matrícula e pagar o valor do curso, crie a sua senha no site da escola pelo botão abaixo.'
        : 'Para acompanhar a matrícula e pagar o valor do curso, entre no site da escola pelo botão abaixo.'),
    criarSenha ? 'Criar minha senha' : 'Ver minha matrícula',
    link,
    (criarSenha ? 'O link vale por 1 hora. Se passar disso, use "Esqueci minha senha" no site da escola com este e-mail. ' : '')
      + 'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Turma confirmada — ${limpo(curso)}`, html, `Matrícula rápida encaixada (${curso})`, link);
}

// A secretaria moveu o encaixe da matrícula rápida para outra turma do mesmo curso
// (lib/matricula-rapida.js, moverEncaixe). Quem recebe já tem conta e já pagou a inscrição.
async function enviarMudancaTurmaMatriculaRapida(email, nome, { curso, inicioAntigo, inicioNovo, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Sua turma mudou de data',
    limpo(nome),
    `A secretaria mudou a sua turma de <strong>${limpo(curso)}</strong>: ela começava em <strong>${limpo(inicioAntigo)}</strong> e agora começa em <strong>${limpo(inicioNovo)}</strong>. `
      + 'A sua inscrição continua paga e o valor do curso não muda. Veja a matrícula no site da escola pelo botão abaixo.',
    'Ver minha matrícula',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Sua turma mudou de data — ${limpo(curso)}`, html, `Matrícula rápida movida de turma (${curso})`, link);
}

// Lista de espera (lib/matricula-rapida.js, voltarParaEspera): a secretaria tirou a pessoa da turma e
// a pôs na espera do curso. A matrícula e o que foi pago continuam; ainda não há data.
async function enviarEntradaNaEspera(email, nome, { curso, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Você está na lista de espera',
    limpo(nome),
    `A secretaria colocou você na lista de espera do curso <strong>${limpo(curso)}</strong>. `
      + 'A sua inscrição continua paga e garantida, e o que você já pagou continua valendo. '
      + 'Assim que a turma e a data forem definidas, a secretaria avisa você por e-mail. Veja a matrícula no site da escola pelo botão abaixo.',
    'Ver minha matrícula',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Você está na lista de espera — ${limpo(curso)}`, html, `Entrada na lista de espera (${curso})`, link);
}

// Saída da lista de espera (lib/matricula-rapida.js, Encaixar / Mover de quem estava na espera): a
// secretaria encaixou a pessoa numa turma com data.
async function enviarTurmaDefinida(email, nome, { curso, inicio, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Sua turma foi definida',
    limpo(nome),
    `A sua turma do curso <strong>${limpo(curso)}</strong> foi definida e começa em <strong>${limpo(inicio)}</strong>. `
      + 'O que você já pagou continua valendo. Veja a matrícula no site da escola pelo botão abaixo.',
    'Ver minha matrícula',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Sua turma foi definida — ${limpo(curso)}`, html, `Turma definida, saiu da lista de espera (${curso})`, link);
}

// Comprovante da área da saúde recusado pela secretaria (lib/comprovante-saude.js).
async function enviarComprovanteRecusado(email, nome, { motivo, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Precisamos de outro comprovante',
    limpo(nome),
    'A secretaria conferiu o documento que você enviou para comprovar que é da área da saúde e não conseguiu aceitá-lo'
      + (motivo ? `: <strong>${limpo(motivo)}</strong>` : '.')
      + '<br><br>Envie outro documento (carteira do conselho, diploma ou declaração de matrícula em curso da área) em Minha conta. '
      + 'Sem ele, a entrada na aula pode não ser liberada.',
    'Enviar outro comprovante',
    link,
    'Dúvidas? Fale com a secretaria pelo WhatsApp (21) 99992-2864.'
  );
  await enviar(email, 'Escola CVB-RJ: envie outro comprovante da área da saúde', html, 'Comprovante recusado', link);
}

// Curso online concluído (EAD, etapa 3): o certificado está pronto (lib/ead-certificado.js).
async function enviarCertificadoEadPronto(email, nome, { curso, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Seu certificado está pronto',
    limpo(nome),
    `Parabéns por concluir o curso online <strong>${limpo(curso)}</strong>. O seu certificado já está disponível, `
      + 'com o código de verificação da Cruz Vermelha Brasileira – RJ. No mesmo lugar você baixa o <strong>cartão de bolso</strong> '
      + 'com os passos do curso, para guardar no celular ou imprimir.'
      + '<br><br>Lembre: é uma capacitação teórica. O treinamento prático em manequim é oferecido nos cursos presenciais da Escola.',
    'Ver meu certificado',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Seu certificado está pronto: ${limpo(curso)}`, html, `Certificado do curso online pronto (${curso})`, link);
}

// Etapa 4: compra do curso online confirmada (lib/status-pagamento.js, turma ONLINE).
async function enviarCursoOnlineLiberado(email, nome, { curso, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Seu curso online está liberado',
    limpo(nome),
    `Recebemos o seu pagamento. O curso online <strong>${limpo(curso)}</strong> já está liberado: entre com o seu login `
      + 'e estude pelo celular, no seu ritmo. Nos primeiros 7 dias os módulos abrem em sequência; depois, na ordem que você quiser. '
      + 'Ao concluir, o certificado sai na hora.'
      + '<br><br>Lembre: é uma capacitação teórica. O treinamento prático em manequim é oferecido nos cursos presenciais da Escola.',
    'Começar o curso',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Seu curso online está liberado: ${limpo(curso)}`, html, `Curso online liberado (${curso})`, link);
}

// E-books (2026-11-09): compra do e-book confirmada (lib/status-pagamento.js, turma ONLINE do curso escondido).
async function enviarEbookLiberado(email, nome, { ebook, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Seu e-book está liberado',
    limpo(nome),
    `Recebemos o seu pagamento. O e-book <strong>${limpo(ebook)}</strong> já é seu: entre com o seu login e baixe o PDF `
      + 'quando quiser, quantas vezes precisar. Ele também fica em "Minha conta", na seção E-books.',
    'Baixar e-book',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Seu e-book está liberado: ${limpo(ebook)}`, html, `E-book liberado (${ebook})`, link);
}

// Webinário (2026-11-13): presença confirmada pela palavra-código -> certificado de participação.
async function enviarCertificadoWebinarPronto(email, nome, { webinario, link }) {
  const limpo = (t) => String(t || '').replace(/[<>&"]/g, '');
  const html = moldura('Seu certificado está pronto', limpo(nome),
    `Obrigado por participar do webinário <strong>${limpo(webinario)}</strong>. O seu certificado de participação já está disponível, com o código de verificação da Cruz Vermelha Brasileira – RJ.`,
    'Ver meu certificado', link, 'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.');
  await enviar(email, `Seu certificado está pronto: ${limpo(webinario)}`, html, `Certificado webinário (${webinario})`, link);
}

// Webinários (2026-11-13; spec §5). Os e-mails levam o link da PÁGINA do webinário, nunca o da transmissão.
const RODAPE_ESCOLA = 'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.';
const limpaW = (t) => String(t || '').replace(/[<>&"]/g, '');
const anexoIcs = (ics) => (ics ? [{ filename: 'webinario.ics', content: Buffer.from(ics).toString('base64') }] : undefined);
// quando: "20/11/2026 às 19h" (ou null, só gravado)
async function enviarWebinarConfirmado(email, nome, { webinario, quando, link, ics }) {
  const texto = quando
    ? `Sua inscrição no webinário <strong>${limpaW(webinario)}</strong> está confirmada. Ele será no dia <strong>${limpaW(quando)}</strong> (horário de Brasília). No dia, entre com o seu login na página do webinário: o botão da transmissão aparece 30 minutos antes. O convite para a sua agenda vai em anexo.`
    : `Sua inscrição no webinário <strong>${limpaW(webinario)}</strong> está confirmada. A gravação já está disponível: entre com o seu login na página do webinário para assistir.`;
  const html = moldura('Inscrição confirmada', limpaW(nome), texto, 'Abrir a página do webinário', link, RODAPE_ESCOLA);
  await enviar(email, `Inscrição confirmada: ${limpaW(webinario)}`, html, `Webinário confirmado (${webinario})`, link, anexoIcs(ics));
}
async function enviarWebinarLembrete(email, nome, { webinario, quando, link, falta }) {
  const titulo = falta === '1h' ? 'O webinário começa em 1 hora' : 'O webinário é amanhã';
  const html = moldura(titulo, limpaW(nome),
    `Lembrete: o webinário <strong>${limpaW(webinario)}</strong> será ${falta === '1h' ? 'daqui a 1 hora' : 'amanhã'}, <strong>${limpaW(quando)}</strong> (horário de Brasília). Entre com o seu login na página do webinário: o botão da transmissão aparece 30 minutos antes.`,
    'Abrir a página do webinário', link, RODAPE_ESCOLA);
  await enviar(email, `${titulo}: ${limpaW(webinario)}`, html, `Lembrete webinário ${falta} (${webinario})`, link);
}
async function enviarWebinarNovoHorario(email, nome, { webinario, quando, link, ics }) {
  const html = moldura('O webinário mudou de horário', limpaW(nome),
    `O webinário <strong>${limpaW(webinario)}</strong> agora será <strong>${limpaW(quando)}</strong> (horário de Brasília). Sua inscrição continua valendo. O convite atualizado para a sua agenda vai em anexo.`,
    'Abrir a página do webinário', link, RODAPE_ESCOLA);
  await enviar(email, `Novo horário: ${limpaW(webinario)}`, html, `Webinário novo horário (${webinario})`, link, anexoIcs(ics));
}
async function enviarWebinarGravacao(email, nome, { webinario, link }) {
  const html = moldura('A gravação já está disponível', limpaW(nome),
    `A gravação do webinário <strong>${limpaW(webinario)}</strong> já está disponível. Entre com o seu login na página do webinário para assistir.`,
    'Assistir à gravação', link, RODAPE_ESCOLA);
  await enviar(email, `Gravação disponível: ${limpaW(webinario)}`, html, `Webinário gravação (${webinario})`, link);
}

// Etapa 5: a Escola respondeu a dúvida que o aluno mandou numa aula do curso online.
async function enviarDuvidaRespondida(email, nome, { curso, tela, link }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const html = moldura(
    'Sua dúvida foi respondida',
    limpo(nome),
    `A Escola respondeu a dúvida que você mandou na aula <strong>${limpo(tela)}</strong>, do curso online `
      + `<strong>${limpo(curso)}</strong>. A resposta está na própria aula, logo abaixo do conteúdo.`,
    'Ver a resposta',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Sua dúvida foi respondida: ${limpo(curso)}`, html, `Dúvida respondida (${curso})`, link);
}

// Etapa 6: a escola liberou uma vaga do curso online para a pessoa.
async function enviarVagaLiberada(email, nome, { escola, curso, link, senhaInicial }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const senha = senhaInicial
    ? `<br><br>Sua conta foi criada com o seu e-mail. A senha inicial são os <strong>4 últimos dígitos do seu CPF</strong>; troque-a no primeiro acesso.`
    : '';
  const html = moldura(
    'Sua escola liberou o curso online',
    limpo(nome),
    `A <strong>${limpo(escola)}</strong> liberou para você o curso online <strong>${limpo(curso)}</strong>, da Escola de Educação e Saúde `
      + 'da Cruz Vermelha. Estude pelo celular, no seu ritmo; ao concluir, o certificado sai na hora.' + senha
      + '<br><br>Lembre: é uma capacitação teórica. O treinamento prático em manequim é oferecido nos cursos presenciais da Escola.',
    'Começar o curso',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Sua escola liberou o curso online: ${limpo(curso)}`, html, `Vaga de lote liberada (${escola})`, link);
}

// Etapa 6: a pessoa virou gestora da escola (Minha escola: cadastra a equipe e baixa a declaração).
async function enviarGestorEscola(email, nome, { escola, link, senhaInicial }) {
  const limpo = (t) => String(t).replace(/[<>&"]/g, '');
  const senha = senhaInicial
    ? `<br><br>Sua conta foi criada com o seu e-mail. A senha inicial são os <strong>4 últimos dígitos do seu CPF</strong>; troque-a no primeiro acesso.`
    : '';
  const html = moldura(
    `Você é gestor da escola ${limpo(escola)}`,
    limpo(nome),
    `Em <strong>Minha escola</strong> você cadastra a equipe no curso online, manda o link de convite, acompanha quem concluiu `
      + 'e baixa a declaração de capacitação (Lei 13.722/2018).' + senha,
    'Abrir Minha escola',
    link,
    'Escola de Educação e Saúde da Cruz Vermelha Brasileira – RJ · Praça da Cruz Vermelha, 10 · Centro.'
  );
  await enviar(email, `Você é gestor da escola ${limpo(escola)}`, html, `Gestor de escola (${escola})`, link);
}

module.exports = {
  htmlMatriculaConfirmada,
  enviarCertificadoWebinarPronto, enviarWebinarConfirmado, enviarWebinarLembrete, enviarWebinarNovoHorario, enviarWebinarGravacao,
  enviarVagaLiberada,
  enviarGestorEscola,
  enviarDuvidaRespondida,
  enviarCursoOnlineLiberado,
  enviarEbookLiberado,
  enviarCertificadoEadPronto,
  enviarComprovanteRecusado,
  enviarEncaixeMatriculaRapida,
  enviarMudancaTurmaMatriculaRapida,
  enviarEntradaNaEspera,
  enviarTurmaDefinida,
  enviarPesquisaSatisfacao,
  enviarAvisoContas,
  enviarBoasVindasTurma,
  enviarEmailResetSenha,
  enviarEmailConfirmacao,
  enviarAlertaLoginSecretaria,
  enviarLinkDesbloqueio,
  enviarLembretePagamentoPendente,
  enviarLembreteVespera,
  enviarLembretePrazoCurso,
  enviarLembreteInscricaoIncompleta,
  enviarEmailMatriculaConfirmada,
};