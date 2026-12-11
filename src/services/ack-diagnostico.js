'use strict';

// Diagnóstico do ciclo de ACK/stream do gateway (change
// corrigir-durabilidade-ack-stream-whatsapp). O ledger é observacional:
// ele NÃO envia ACK. Nenhum conteúdo/mídia é registrado.

const TTL_PADRAO_MS = 24 * 60 * 60 * 1000;
const MAX_PADRAO = 5000;

function criarLedgerAck({ ttlMs = TTL_PADRAO_MS, max = MAX_PADRAO, agora = () => Date.now() } = {}) {
  const entradas = new Map();
  const contadores = {
    stream_error_ack: 0,
    ack_missing_target: 0,
    ack_id_repetido: 0,
    ack_status_sent: 0,
    ack_status_failed: 0,
  };

  const registrarCobranca = (id, { classe = null, tipo = null, motivo = 'stream:error' } = {}) => {
    if (!id) return null;
    const t = agora();
    const existente = entradas.get(id);

    if (existente && t - existente.lastAt <= ttlMs) {
      existente.lastAt = t;
      existente.charges += 1;
      existente.classe = classe || existente.classe;
      existente.tipo = tipo || existente.tipo;
      contadores.ack_id_repetido += 1;
    } else {
      entradas.set(id, {
        firstAt: t,
        lastAt: t,
        charges: 1,
        classe,
        tipo,
        motivo,
        entregue: false,
      });
      if (entradas.size > max) {
        const maisAntigo = entradas.keys().next().value;
        if (maisAntigo) entradas.delete(maisAntigo);
      }
    }

    contadores.stream_error_ack += 1;
    return entradas.get(id);
  };

  const registrarSemAlvo = () => {
    contadores.ack_missing_target += 1;
  };

  const registrarStatusEnviado = () => {
    contadores.ack_status_sent += 1;
  };

  const registrarStatusFalha = () => {
    contadores.ack_status_failed += 1;
  };

  const reconciliar = (idsEntregues = new Set(), t = agora()) => {
    for (const [id, item] of entradas) {
      if (idsEntregues.has(id)) item.entregue = true;
      if (t - item.lastAt > ttlMs) entradas.delete(id);
    }
  };

  const snapshot = () => ({
    ...contadores,
    pendentes: entradas.size,
    entregues: [...entradas.values()].filter((e) => e.entregue).length,
  });

  const listar = () => [...entradas.entries()].map(([id, item]) => ({ id, ...item }));

  return { registrarCobranca, registrarSemAlvo, registrarStatusEnviado, registrarStatusFalha, reconciliar, snapshot, listar, contadores };
}

function serializarStanzaMeta(node, binaryNodeToString) {
  try {
    if (typeof binaryNodeToString === 'function') return binaryNodeToString(node);
  } catch {
    // cai no fallback local
  }

  try {
    const filhos = Array.isArray(node?.content)
      ? node.content.map((c) => ({ tag: c?.tag || null, attrs: c?.attrs || {} }))
      : [];
    return JSON.stringify({ tag: node?.tag || null, attrs: node?.attrs || {}, filhos });
  } catch {
    return 'n/d';
  }
}

function formatarStanzaEntrada(tag, node) {
  const attrs = node?.attrs || {};
  return `📥 [DIAG] tag=${tag} id=${attrs.id || 'n/d'} from=${attrs.from || 'n/d'} class=${attrs.class || 'n/d'} type=${attrs.type || 'n/d'}`;
}

function logarStanzaEntrada(tag, node, logger) {
  try {
    if (logger && typeof logger.info === 'function') {
      logger.info(formatarStanzaEntrada(tag, node));
    }
  } catch (e) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`⚠️ [DIAG] Falha ao logar stanza ${tag}: ${e.message}`);
    }
  }
}

function registrarDiagnosticoTags(ws, { ativo = false, tags = [], logger } = {}) {
  if (!ativo || !ws || typeof ws.on !== 'function' || !Array.isArray(tags)) return;
  for (const tag of tags) {
    ws.on(`CB:${tag}`, (node) => logarStanzaEntrada(tag, node, logger));
  }
}

module.exports = {
  criarLedgerAck,
  serializarStanzaMeta,
  formatarStanzaEntrada,
  registrarDiagnosticoTags,
};
