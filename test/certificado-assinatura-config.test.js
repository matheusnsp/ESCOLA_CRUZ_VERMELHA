// 2026-11-12: Modelos guarda a escolha "com/sem assinatura" do certificado online e a imagem de cada pessoa. Postgres LOCAL.
require('dotenv').config();
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const temBanco = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '');
describe('ajustes do certificado: assinatura online', { skip: temBanco ? false : 'sem DATABASE_URL local' }, () => {
  const prisma = require('../src/db');
  const cert = require('../src/lib/certificado');
  let antes;
  before(async () => { antes = await prisma.configuracao.findMany({ where: { chave: { startsWith: 'cert_' } } }); });
  after(async () => {
    await prisma.configuracao.deleteMany({ where: { chave: { startsWith: 'cert_' } } });
    for (const c of antes) await prisma.configuracao.create({ data: c });
  });
  test('salva e lê o modo e as imagens; sem imagem nova, mantém a de antes; "remover" tira', async () => {
    await cert.salvarAjustes({ assinantes: [{ nome: 'A', cargo: 'C', imagemUrl: '/uploads/a.webp' }, { nome: 'B', cargo: 'P' }], livro: '1', assinaturaOnline: 'sem' });
    let a = await cert.lerAjustes();
    assert.equal(a.assinaturaOnline, 'sem');
    assert.equal(a.assinantes[0].imagemUrl, '/uploads/a.webp');
    assert.equal(a.assinantes[1].imagemUrl, null);
    await cert.salvarAjustes({ assinantes: [{ nome: 'A', cargo: 'C', imagemUrl: '/uploads/a.webp' }, { nome: 'B', cargo: 'P' }], livro: '1', assinaturaOnline: 'qualquer' });
    a = await cert.lerAjustes();
    assert.equal(a.assinaturaOnline, 'com', 'valor desconhecido volta ao padrão');
    // 2026-11-26: presencial à mão (padrão, como sempre foi) ou com a assinatura escaneada; cada sub-aba envia só a sua
    // opção, então o que vem undefined fica como está.
    assert.equal(a.assinaturaPresencial, 'mao');
    await cert.salvarAjustes({ assinantes: [{ nome: 'A', cargo: 'C' }], livro: '1', assinaturaOnline: 'sem', assinaturaPresencial: 'escaneada' });
    a = await cert.lerAjustes();
    assert.equal(a.assinaturaPresencial, 'escaneada'); assert.equal(a.assinaturaOnline, 'sem');
    await cert.salvarAjustes({ assinantes: [{ nome: 'A', cargo: 'C' }], livro: '1', assinaturaPresencial: 'mao' });
    a = await cert.lerAjustes();
    assert.equal(a.assinaturaPresencial, 'mao'); assert.equal(a.assinaturaOnline, 'sem', 'sem assinaturaOnline no objeto: mantém');
    await cert.salvarAjustes({ assinantes: [{ nome: 'A', cargo: 'C' }], livro: '1', assinaturaOnline: 'com', assinaturaPresencial: 'qualquer' });
    a = await cert.lerAjustes();
    assert.equal(a.assinaturaPresencial, 'mao', 'valor desconhecido volta ao padrão'); assert.equal(a.assinaturaOnline, 'com');
  });

  // 2026-12-03: salvar a seção Certificado de um curso (só nome, cargo e quem assina) apagava as assinaturas
  // escaneadas de todo mundo, porque gravava a lista sem imagemUrl. Agora mantém a imagem de cada posição.
  test('seção Certificado do curso mantém a assinatura escaneada de cada pessoa', async () => {
    const extras = require('../src/lib/extras');
    const cursoAssin = require('../src/lib/curso-assinaturas');
    await cert.salvarAjustes({ assinantes: [{ nome: 'A', cargo: 'C', imagemUrl: '/uploads/a.webp' }, { nome: 'B', cargo: 'P', imagemUrl: '/uploads/b.webp' }], livro: '3' });
    const cursoId = 'curso-teste-assin-' + Date.now();
    try {
      await cursoAssin.salvarAssinaturasDoCurso(cursoId, { assin: { 0: { nome: 'A', cargo: 'Coordenadora', marcado: '1' }, 1: { nome: 'B', cargo: 'P' } }, assinInstrutor: '1' }, null, null);
      const a = await cert.lerAjustes();
      assert.equal(a.assinantes[0].imagemUrl, '/uploads/a.webp');
      assert.equal(a.assinantes[0].cargo, 'Coordenadora', 'nome e cargo seguem o formulário');
      assert.equal(a.assinantes[1].imagemUrl, '/uploads/b.webp');
      assert.equal(a.livro, 3, 'o livro não muda');
      assert.deepEqual((await extras.lerExtra('curso', cursoId)).certAssinaturas, ['a0', 'instrutor']);
      // Pessoa apagada do formulário: sai da lista, com a imagem.
      await cursoAssin.salvarAssinaturasDoCurso(cursoId, { assin: { 0: { nome: 'A', cargo: 'C', marcado: '1' }, 1: { nome: '', cargo: '' } } }, null, null);
      const b = await cert.lerAjustes();
      assert.equal(b.assinantes.length, 1);
      assert.equal(b.assinantes[0].imagemUrl, '/uploads/a.webp');
    } finally {
      await prisma.configuracao.deleteMany({ where: { chave: 'extra:curso:' + cursoId } });
    }
  });
});
