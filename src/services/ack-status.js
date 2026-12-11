'use strict';

// ACK de stanzas de status recebidas sob o tag `status` (change
// corrigir-ack-status-rota-gateway). O ACK deriva do nó real; nunca inventa from.
// Sem conteúdo/mídia: o cache guarda apenas tag/attrs.

const TTL_CACHE_PADRAO_MS = 12 * 60 * 60 * 1000;
const TTL_ACK_PADRAO_MS = 24 * 60 * 60 * 1000;
const MAX_PADRAO = 5000;
const MAX_RETRIES_PADRAO = 2;

function criarGerenciadorAckStatus({
  sendAck,
  ativo = true,
  ttlMs = TTL_CACHE_PADRAO_MS,
  ackTtlMs = TTL_ACK_PADRAO_MS,
  max = MAX_PADRAO,
  maxRetries = MAX_RETRIES_PADRAO,
  agora = () => Date.now(),
  onSent = () => {},
  onFailed = () => {},
} = {}) {
  const cache = new Map(); // id -> { tag, attrs, at }
  const enviados = new Map(); // id -> { at, tentativas, sucesso }
  const emVoo = new Set();
  const contadores = {
    status_sent: 0,
    status_failed: 0,
    status_duplicado: 0,
    status_limit: 0,
  };

  const podar = () => {
    const t = agora();
    for (const [id, item] of cache) {
      if (t - item.at > ttlMs) cache.delete(id);
    }
    for (const [id, item] of enviados) {
      if (t - item.at > ackTtlMs) enviados.delete(id);
    }
  };

  const enviar = (id, node, retry = false) => {
    if (!ativo || !id || !node?.attrs?.from || typeof sendAck !== 'function') return 'skip';
    if (emVoo.has(id)) return 'skip';

    const estado = enviados.get(id);
    if (estado?.sucesso && !retry) {
      contadores.status_duplicado += 1;
      return 'duplicate';
    }

    if (estado) {
      if (estado.tentativas >= maxRetries) {
        contadores.status_limit += 1;
        onFailed(id, node, new Error(`limite de reenvio (${maxRetries})`));
        return 'limit';
      }
      estado.tentativas += 1;
    }

    emVoo.add(id);
    const tentativas = estado ? estado.tentativas : 0;

    Promise.resolve()
      .then(() => sendAck(node))
      .then(() => {
        enviados.set(id, { at: agora(), tentativas, sucesso: true });
        contadores.status_sent += 1;
        onSent(id, node);
      })
      .catch((e) => {
        enviados.set(id, { at: agora(), tentativas, sucesso: false });
        contadores.status_failed += 1;
        onFailed(id, node, e);
      })
      .finally(() => emVoo.delete(id));

    return 'sent';
  };

  const registrarStatus = (node) => {
    if (!ativo) return 'skip';
    podar();
    const id = node?.attrs?.id;
    if (!id) return 'skip';
    if (!node?.attrs?.from) return 'sem-from';

    cache.set(id, {
      tag: node.tag || 'status',
      attrs: { ...(node.attrs || {}) },
      at: agora(),
    });
    if (cache.size > max) {
      const maisAntigo = cache.keys().next().value;
      if (maisAntigo) cache.delete(maisAntigo);
    }

    return enviar(id, cache.get(id), false);
  };

  const retry = (id) => {
    if (!ativo) return 'skip';
    podar();
    const item = cache.get(id);
    if (!item) return 'skip';
    return enviar(id, item, true);
  };

  const foiEnviado = (id) => enviados.get(id)?.sucesso === true;
  const temNode = (id) => cache.has(id);
  const prune = () => podar();
  const snapshot = () => ({
    ...contadores,
    pendentes: cache.size,
    enviados: enviados.size,
  });

  return { registrarStatus, retry, foiEnviado, temNode, prune, snapshot, contadores };
}

function registrarAckStatus(ws, opcoesOuGerenciador = {}) {
  if (!ws || typeof ws.on !== 'function') return null;
  const gerenciador = typeof opcoesOuGerenciador.registrarStatus === 'function'
    ? opcoesOuGerenciador
    : criarGerenciadorAckStatus(opcoesOuGerenciador);

  ws.on('CB:status', (node) => gerenciador.registrarStatus(node));
  return gerenciador;
}

module.exports = {
  criarGerenciadorAckStatus,
  registrarAckStatus,
  MAX_RETRIES_PADRAO,
};
