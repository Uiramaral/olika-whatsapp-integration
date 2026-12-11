'use strict';

// Teste determinístico do diagnóstico de ACK/stream (sem Baileys).
// Cobre ledger/contadores, TTL/reconciliação e a serialização sem conteúdo.

const assert = require('node:assert');
const {
  criarLedgerAck,
  serializarStanzaMeta,
  formatarStanzaEntrada,
  registrarDiagnosticoTags,
} = require('../src/services/ack-diagnostico');

let agora = 1000;
const ledger = criarLedgerAck({ ttlMs: 1000, max: 3, agora: () => agora });

// 1. Cobrança sem stanza: ledger atualiza e não há ACK.
const e1 = ledger.registrarCobranca('A', { classe: 'status', tipo: 'media' });
assert.equal(e1.charges, 1);
assert.equal(e1.firstAt, 1000);
assert.equal(e1.lastAt, 1000);
assert.equal(e1.entregue, false);
assert.equal(ledger.snapshot().stream_error_ack, 1);
assert.equal(ledger.snapshot().ack_id_repetido, 0);
assert.equal(ledger.snapshot().pendentes, 1);
assert.equal(typeof ledger.enviarAck, 'undefined');
assert.equal(typeof ledger.sendMessageAck, 'undefined');

// 2. Sem alvo: contador próprio, sem ACK.
ledger.registrarSemAlvo();
assert.equal(ledger.snapshot().ack_missing_target, 1);

// 2b. ACK de status: contadores próprios, sem alterar os demais.
ledger.registrarStatusEnviado();
ledger.registrarStatusFalha();
assert.equal(ledger.snapshot().ack_status_sent, 1);
assert.equal(ledger.snapshot().ack_status_failed, 1);
assert.equal(ledger.snapshot().ack_missing_target, 1);

// 3. Repetição dentro do TTL: incrementa charges/repetido e preserva firstAt.
agora = 1500;
ledger.registrarCobranca('A', { classe: 'status', tipo: 'text' });
const repetido = ledger.listar().find((x) => x.id === 'A');
assert.equal(repetido.charges, 2);
assert.equal(repetido.firstAt, 1000);
assert.equal(repetido.lastAt, 1500);
assert.equal(repetido.tipo, 'text');
assert.equal(ledger.snapshot().ack_id_repetido, 1);
assert.equal(ledger.snapshot().stream_error_ack, 2);

// 4. Reconciliação marca entregue sem enviar ACK.
ledger.reconciliar(new Set(['A']), 1600);
assert.equal(ledger.listar().find((x) => x.id === 'A').entregue, true);
assert.equal(ledger.snapshot().entregues, 1);
assert.equal(ledger.snapshot().stream_error_ack, 2);

// 5. TTL remove a pendência sem ACK; nova cobrança recomeça.
agora = 3000;
ledger.reconciliar(new Set(), agora);
assert.equal(ledger.snapshot().pendentes, 0);
assert.equal(ledger.snapshot().stream_error_ack, 2);
ledger.registrarCobranca('A', {});
assert.equal(ledger.listar().find((x) => x.id === 'A').charges, 1);

// 6. Limite máximo do ledger.
for (const id of ['B', 'C', 'D', 'E']) ledger.registrarCobranca(id);
assert.ok(ledger.snapshot().pendentes <= 3);

// 7. Serialização do stream:error: metadados, sem conteúdo.
const noErro = {
  tag: 'stream:error',
  attrs: { from: 's.whatsapp.net' },
  content: [
    {
      tag: 'ack',
      attrs: { id: 'ABC123', class: 'status', type: 'media' },
      content: Buffer.from('segredo-que-nao-pode-vazar'),
    },
  ],
};
const meta = serializarStanzaMeta(noErro);
assert.ok(meta.includes('stream:error'));
assert.ok(meta.includes('ack'));
assert.ok(meta.includes('ABC123'));
assert.ok(!meta.includes('segredo-que-nao-pode-vazar'));

const metaCustom = serializarStanzaMeta(noErro, () => 'custom');
assert.equal(metaCustom, 'custom');

// 8. Formatação dos tags de entrada: só metadados.
const linha = formatarStanzaEntrada('status', {
  attrs: { id: 'ABC123', from: '5511999999999', class: 'status', type: 'media' },
  content: Buffer.from('segredo'),
});
assert.ok(linha.includes('tag=status'));
assert.ok(linha.includes('id=ABC123'));
assert.ok(linha.includes('from=5511999999999'));
assert.ok(linha.includes('type=media'));
assert.ok(!linha.includes('segredo'));

// 9. Registro dos tags de entrada: loga metadados e não loga conteúdo.
const EventEmitter = require('node:events');
const ws = new EventEmitter();
const logs = [];
registrarDiagnosticoTags(ws, {
  ativo: true,
  tags: ['status', 'presence', 'receipt'],
  logger: { info: (l) => logs.push(l), warn: () => {} },
});
ws.emit('CB:status', {
  attrs: { id: 'S1', from: '5511', class: 'status', type: 'text' },
  content: Buffer.from('segredo'),
});
ws.emit('CB:presence', { attrs: { id: 'P1', from: '5511' } });
assert.equal(logs.length, 2);
assert.ok(logs[0].includes('tag=status'));
assert.ok(logs[0].includes('id=S1'));
assert.ok(logs[1].includes('tag=presence'));
assert.ok(!logs.join(' ').includes('segredo'));

// 10. Flag desligada: nenhum listener/log.
const wsOff = new EventEmitter();
const logsOff = [];
registrarDiagnosticoTags(wsOff, {
  ativo: false,
  tags: ['status'],
  logger: { info: (l) => logsOff.push(l), warn: () => {} },
});
wsOff.emit('CB:status', { attrs: { id: 'X' } });
assert.equal(logsOff.length, 0);

console.log('✅ [test:ack] ledger, TTL, reconciliação e diagnóstico sem conteúdo: OK');
