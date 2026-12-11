'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { criarGerenciadorAckStatus, registrarAckStatus } = require('../src/services/ack-status');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const status = (id, from = 'status@broadcast', type = 'media') => ({
  tag: 'status',
  attrs: { id, from, type },
});

async function main() {
  let agora = 1000;

  // 1. Status recebido: ACK uma vez, com o nó real (tag/attrs), sem conteúdo.
  const calls = [];
  const g = criarGerenciadorAckStatus({
    sendAck: (node) => { calls.push(node); return Promise.resolve(); },
    ttlMs: 1000,
    ackTtlMs: 2000,
    agora: () => agora,
    maxRetries: 2,
  });
  assert.equal(g.registrarStatus(status('S1')), 'sent');
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tag, 'status');
  assert.equal(calls[0].attrs.id, 'S1');
  assert.equal(calls[0].attrs.from, 'status@broadcast');
  assert.equal(calls[0].content, undefined);
  assert.equal(g.foiEnviado('S1'), true);
  assert.equal(g.temNode('S1'), true);
  assert.equal(g.snapshot().status_sent, 1);

  // 2. Duplicata da mesma stanza: não reenvia.
  assert.equal(g.registrarStatus(status('S1')), 'duplicate');
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(g.snapshot().status_duplicado, 1);

  // 3. Sem from: não monta ACK.
  assert.equal(g.registrarStatus({ tag: 'status', attrs: { id: 'S2', type: 'text' } }), 'sem-from');
  await flush();
  assert.equal(calls.length, 1);

  // 4. Falha no envio + retry com o nó real.
  let falhar = true;
  const calls2 = [];
  const g2 = criarGerenciadorAckStatus({
    sendAck: (node) => {
      calls2.push(node);
      return falhar ? Promise.reject(new Error('falha')) : Promise.resolve();
    },
    agora: () => agora,
    maxRetries: 2,
  });
  assert.equal(g2.registrarStatus(status('S3')), 'sent');
  await flush();
  assert.equal(calls2.length, 1);
  assert.equal(g2.foiEnviado('S3'), false);
  assert.equal(g2.snapshot().status_failed, 1);
  falhar = false;
  assert.equal(g2.retry('S3'), 'sent');
  await flush();
  assert.equal(calls2.length, 2);
  assert.equal(g2.foiEnviado('S3'), true);
  assert.equal(g2.snapshot().status_sent, 1);

  // 5. Limite de reenvio em cobrança.
  const calls3 = [];
  const g3 = criarGerenciadorAckStatus({
    sendAck: (node) => { calls3.push(node); return Promise.resolve(); },
    agora: () => agora,
    maxRetries: 2,
  });
  g3.registrarStatus(status('S4'));
  await flush();
  assert.equal(g3.retry('S4'), 'sent');
  await flush();
  assert.equal(g3.retry('S4'), 'sent');
  await flush();
  assert.equal(g3.retry('S4'), 'limit');
  await flush();
  assert.equal(calls3.length, 3);
  assert.equal(g3.snapshot().status_limit, 1);

  // 6. Concorrência: dois eventos antes do ACK concluir → um envio.
  let resolver;
  const pendente = new Promise((resolve) => { resolver = resolve; });
  const calls4 = [];
  const g4 = criarGerenciadorAckStatus({
    sendAck: (node) => { calls4.push(node); return pendente; },
    agora: () => agora,
  });
  g4.registrarStatus(status('S5'));
  g4.registrarStatus(status('S5'));
  await flush();
  assert.equal(calls4.length, 1);
  resolver();
  await flush();
  assert.equal(g4.foiEnviado('S5'), true);

  // 7. Camada do listener: ws.emit('CB:status') chama o ACK; CB:message não.
  const ws = new EventEmitter();
  const callsWs = [];
  const gWs = criarGerenciadorAckStatus({
    sendAck: (node) => { callsWs.push(node); return Promise.resolve(); },
    agora: () => agora,
  });
  assert.equal(registrarAckStatus(ws, gWs), gWs);
  ws.emit('CB:status', status('W1'));
  await flush();
  assert.equal(callsWs.length, 1);
  ws.emit('CB:message', { attrs: { id: 'M1', from: '5511' } });
  await flush();
  assert.equal(callsWs.length, 1);

  // 8. TTL/prune: cache expira; ack expira; nenhum ACK na expiração.
  agora = 2500;
  g.prune();
  assert.equal(g.temNode('S1'), false);
  assert.equal(g.foiEnviado('S1'), true);
  agora = 3500;
  g.prune();
  assert.equal(g.foiEnviado('S1'), false);
  assert.equal(calls.length, 1);

  console.log('✅ [test:ack-status] status, dedupe, retry, limite, listener e TTL: OK');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
