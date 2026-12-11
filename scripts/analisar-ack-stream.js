'use strict';

// Analisa um log JSON do gateway (Railway) e classifica as cobranças de ACK
// por id: H-C (stanza sob tag != message), H-B (message recebida e não
// processada), H-A (message processada e ainda cobrada) ou inconclusivo.
// Uso: node scripts/analisar-ack-stream.js <log.json> [--laravel <ids.json>] [--out <saida.md>]

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const logPath = args.find((a) => !a.startsWith('--'));
const opcao = (nome) => {
  const i = args.indexOf(`--${nome}`);
  return i >= 0 ? args[i + 1] : null;
};
const laravelPath = opcao('laravel');
const outPath = opcao('out');

if (!logPath || !fs.existsSync(logPath)) {
  console.error('Uso: node scripts/analisar-ack-stream.js <log.json> [--laravel <ids.json>] [--out <saida.md>]');
  process.exit(1);
}

const entries = JSON.parse(fs.readFileSync(logPath, 'utf8'));
const processados = new Set();
if (laravelPath && fs.existsSync(laravelPath)) {
  const bruto = JSON.parse(fs.readFileSync(laravelPath, 'utf8'));
  const lista = Array.isArray(bruto) ? bruto : (bruto.processados || []);
  for (const item of lista) processados.add(typeof item === 'string' ? item : item.id);
}

const cobrancas = new Map();
const tagsPorId = new Map();
const rawIds = new Set();
const debugIds = new Set();
const webhookOk = new Set();
let ultimoDebugId = null;

const addTag = (id, tag) => {
  if (!id || !tag) return;
  if (!tagsPorId.has(id)) tagsPorId.set(id, new Set());
  tagsPorId.get(id).add(tag);
};

for (const e of entries) {
  const m = String(e.message || '');
  const ts = e.timestamp || null;

  const ack = m.match(/\[ACK\] Servidor cobrando ACK da mensagem id=([A-F0-9]+)(?: type=([a-z]+))?/);
  if (ack) {
    const id = ack[1];
    if (!cobrancas.has(id)) {
      cobrancas.set(id, { id, charges: 0, firstAt: ts, lastAt: ts, tipos: new Set(), classes: new Set() });
    }
    const item = cobrancas.get(id);
    item.charges += 1;
    item.lastAt = ts;
    if (ack[2]) item.tipos.add(ack[2]);
    const classe = m.match(/"class":"([^"]+)"/);
    if (classe) item.classes.add(classe[1]);
    continue;
  }

  const diag = m.match(/\[DIAG\] tag=([a-z:]+) id=([A-F0-9]+)/);
  if (diag) {
    addTag(diag[2], diag[1]);
    continue;
  }

  const raw = m.match(/\[RAW\](?: tag=([a-z:]+))? id=([A-F0-9]+)/);
  if (raw) {
    addTag(raw[2], raw[1] || 'message');
    rawIds.add(raw[2]);
    continue;
  }

  const debug = m.match(/\[DEBUG INICIAL\] id=([A-F0-9]+)/);
  if (debug) {
    debugIds.add(debug[1]);
    ultimoDebugId = debug[1];
    continue;
  }

  if (/\[WEBHOOK\] Enviado com sucesso/.test(m) && ultimoDebugId) {
    webhookOk.add(ultimoDebugId);
  }
}

const classificar = (id) => {
  const tags = new Set(tagsPorId.get(id) || []);
  if (rawIds.has(id) || debugIds.has(id)) tags.add('message');
  const naoMessage = [...tags].find((t) => t !== 'message');
  if (naoMessage) return { hipotese: 'H-C', tag: naoMessage, decisao: 'Abrir change novo de correção (rota/tag).' };
  if (tags.has('message')) {
    if (processados.has(id) || webhookOk.has(id)) {
      return { hipotese: 'H-A', tag: 'message', decisao: 'Parar sem correção: o ACK do nó real já é o formato atual.' };
    }
    return { hipotese: 'H-B', tag: 'message', decisao: 'Abrir change novo de correção (durabilidade).' };
  }
  return { hipotese: 'inconclusivo', tag: null, decisao: 'Parar sem ACK / decisão humana (H-D possível).' };
};

const linhas = [...cobrancas.values()].sort((a, b) => b.charges - a.charges || String(a.id).localeCompare(String(b.id)));
const resultados = linhas.map((x) => ({ ...x, ...classificar(x.id) }));
const resumo = resultados.reduce((acc, r) => {
  acc[r.hipotese] = (acc[r.hipotese] || 0) + 1;
  return acc;
}, {});

const md = [];
md.push('# Classificação do ciclo de ACK por `id`');
md.push('');
md.push(`Fonte: \`${path.basename(logPath)}\`.`);
md.push(`Processados (Laravel): ${processados.size}.`);
md.push('');
md.push('## Resumo');
md.push('');
for (const [h, n] of Object.entries(resumo).sort()) md.push(`- **${h}:** ${n} ID(s)`);
md.push('');
md.push('## Por ID');
md.push('');
md.push('| # | ID | Cobranças | Tipo(s) | Tag(s) | H | Decisão |');
md.push('|---|---|---:|---|---|---|---|');
resultados.forEach((r, i) => {
  md.push(`| ${i + 1} | ${r.id} | ${r.charges} | ${[...r.tipos].join('/') || 'n/d'} | ${[...(tagsPorId.get(r.id) || [])].join('/') || 'n/d'} | ${r.hipotese} | ${r.decisao} |`);
});
md.push('');
md.push('> Sem `[DIAG] tag=...` para o `id`, a linha fica inconclusiva (H-D possível). A captura em dev com a flag de diagnóstico preenche o tag real.');

const destino = outPath || path.join(process.cwd(), 'classificacao-ack-stream.md');
fs.writeFileSync(destino, md.join('\n'), 'utf8');
console.log(JSON.stringify({ ids: resultados.length, cobrancas: resultados.reduce((s, r) => s + r.charges, 0), resumo, destino }, null, 2));
