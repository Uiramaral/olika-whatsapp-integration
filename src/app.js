// Filtra o despejo de chaves da libsignal antes de qualquer require do Baileys.
require('./utils/log_filter')();
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const NodeCache = require('node-cache');
const authCache = new NodeCache({ stdTTL: 300 }); // Cache de 5 minutos
const { startSock, sendMessage, isConnected, forceLogout, getCurrentPhone, softRestart, getDiagnostics, shutdownSocket, resetarSessaoInvalida } = require('./services/socket');
const logger = require('./config/logger');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Railway usa porta 8080 por padrão - usar ?? em vez de || para não tratar 0 como falsy
const PORT = process.env.PORT ?? 8080;
const API_TOKEN = process.env.API_SECRET;
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN || API_TOKEN; // Fallback para API_SECRET se WEBHOOK_TOKEN não estiver definido

// ✅ NOVO: Variáveis de ambiente para multi-instância
const CLIENT_ID = process.env.CLIENT_ID;
// Fonte única do token Gateway -> Laravel. Deve ser IGUAL ao `chave_api` da instância
// no banco do Laravel (é o que o painel usa). API_SECRET é o valor confirmado.
// `process.env.API_TOKEN` fica por último para não sobrescrever o valor correto.
const API_TOKEN_NODE = process.env.WH_API_TOKEN || process.env.API_SECRET || process.env.API_TOKEN;
if (!process.env.WH_API_TOKEN) {
    logger.warn('⚠️ WH_API_TOKEN não definido; usando API_SECRET (chave_api). Recomendado definir WH_API_TOKEN = API_SECRET e remover o API_TOKEN divergente.');
}
const LARAVEL_API_URL = process.env.LARAVEL_API_URL || process.env.WEBHOOK_URL?.replace('/api/whatsapp/webhook', '') || 'https://devpedido.menuolika.com.br';

// ✅ NOVO: Cliente global
global.client = null;

// Variáveis globais (já inicializadas no socket.js, mas garantindo aqui também)
global.currentQR = null;
global.currentQRTimestamp = null;
global.currentPairingCode = null;
global.currentWhatsAppPhone = null;
global.isConnecting = false; // Flag para evitar múltiplas conexões simultâneas

/**
 * ✅ NOVO: Carrega informações do cliente do Laravel
 * Modo resiliente: não bloqueia inicialização se falhar
 */
async function carregarCliente() {
    if (!CLIENT_ID || !API_TOKEN_NODE || !LARAVEL_API_URL) {
        logger.warn('⚠️ Variáveis CLIENT_ID, API_TOKEN ou LARAVEL_API_URL não configuradas');
        logger.info('📡 Sistema iniciará em modo STANDBY. Configure via /api/whatsapp/connect quando necessário.');
        return null;
    }

    try {
        const response = await axios.get(
            `${LARAVEL_API_URL}/api/client/${CLIENT_ID}`,
            {
                headers: {
                    'X-API-Token': API_TOKEN_NODE,
                    'Content-Type': 'application/json'
                },
                timeout: 5000
            }
        );

        global.client = response.data;
        
        if (global.client && global.client.name) {
            logger.info(`✅ Cliente carregado: ${global.client.name} (Plano: ${global.client.plan || 'N/A'})`);
        } else {
            logger.warn('⚠️ Resposta do servidor não contém dados válidos do cliente');
        }

        return global.client;
    } catch (error) {
        // Log detalhado do erro, mas não bloqueia
        if (error.response) {
            logger.error(`❌ Erro ao carregar cliente: HTTP ${error.response.status} - ${error.response.statusText}`);
            logger.error(`📋 URL: ${LARAVEL_API_URL}/api/client/${CLIENT_ID}`);
            if (error.response.status === 500) {
                logger.warn('⚠️ Servidor Laravel retornou erro 500. Sistema iniciará em modo STANDBY.');
            }
        } else if (error.request) {
            logger.error(`❌ Erro de conexão ao carregar cliente: ${error.message}`);
            logger.warn('⚠️ Não foi possível conectar ao Laravel. Sistema iniciará em modo STANDBY.');
        } else {
            logger.error(`❌ Erro ao carregar cliente: ${error.message}`);
        }
        
        // Retorna null em vez de lançar erro, permitindo que o sistema continue
        return null;
    }
}

/**
 * ✅ NOVO: Verifica se deve carregar módulos de IA
 */
function deveCarregarIA() {
    return Boolean(global.client && (global.client.has_ia === true || global.client.plan === 'ia'));
}

// Middleware de Segurança para endpoints protegidos (Validação no banco via Laravel)
const requireAuth = async (req, res, next) => {
    // Aceita token de múltiplas fontes para compatibilidade (inclui 'apikey' para Evolution API)
    const token = req.headers['x-api-token'] || req.headers['x-webhook-token'] || req.headers['x-olika-token'] || req.headers['apikey'];
    
    if (!token) {
        logger.warn('Tentativa de acesso negado. Token não fornecido.');
        return res.status(403).json({ error: 'Acesso negado: Token ausente' });
    }

    // 1. Verifica se o token já está no cache (validado recentemente)
    if (authCache.get(token)) {
        return next();
    }

    // 2. Valida o token consultando o backend Laravel
    try {
        const response = await axios.get(`${LARAVEL_API_URL}/api/whatsapp/settings`, {
            headers: {
                'X-API-Token': token,
                'Accept': 'application/json'
            },
            timeout: 5000
        });

        if (response.status === 200) {
            // Token válido! Salva no cache por 5 minutos para otimizar próximas requisições
            authCache.set(token, true);
            return next();
        }
    } catch (error) {
        // Ignora erro 403, pois significa apenas que o token é inválido no banco
        if (error.response && error.response.status !== 403) {
            logger.error(`❌ Erro ao validar token com o Laravel: HTTP ${error.response.status}`);
        } else if (!error.response) {
            logger.error(`❌ Erro de conexão ao validar token com o Laravel: ${error.message}`);
        }
    }

    logger.warn(`Tentativa de acesso negado. Token inválido (não bate com o banco): ${token.substring(0, 10)}...`);
    res.status(403).json({ error: 'Acesso negado: Token inválido' });
};

// Endpoint de health check (público) - SEMPRE responde, mesmo se Baileys não estiver pronto
app.get('/', (req, res) => {
    try {
        res.json({
            status: 'running',
            connected: isConnected(),
            uptime: Math.floor(process.uptime()),
            timestamp: new Date().toISOString(),
            port: PORT
        });
    } catch (error) {
        // Fallback caso algo dê errado
        res.status(200).json({
            status: 'running',
            connected: false,
            error: 'Erro ao verificar status',
            timestamp: new Date().toISOString()
        });
    }
});

// Endpoint para obter QR Code atual (protegido por autenticação)
// Endpoint removido - não vamos mais usar QR Code, apenas código de pareamento via status

// --- Rota de Status (GET /status) ---
// Permite que o Dashboard (Laravel) leia o status
app.get('/api/whatsapp/status', requireAuth, (req, res) => {
    res.json({
        connected: isConnected(), // Mantido para compatibilidade com Laravel
        isConnected: isConnected(), // Novo padrão
        isConnecting: global.isConnecting || false, // 🆕 Flag de conexão em andamento
        isSoftRestarting: getDiagnostics().isSoftRestarting,
        pendingAcks: getDiagnostics().pendingAcks,
        pairingCode: global.currentPairingCode || null, 
        currentPhone: getCurrentPhone() || null, 
        message: isConnected() 
            ? 'Conectado e Operacional' 
            : (global.isConnecting 
                ? 'Conectando...' 
                : (global.currentPairingCode 
                    ? 'Aguardando Pareamento' 
                    : 'Em Standby (Offline)'))
    });
});

// Função para buscar número do WhatsApp do banco de dados
// IMPORTANTE: Prioriza sempre o banco de dados sobre variáveis de ambiente
async function getWhatsAppPhone({ allowFallback = true } = {}) {
    const laravelApiUrl = process.env.LARAVEL_API_URL || 'https://devpedido.menuolika.com.br';
    const laravelApiKey = API_TOKEN_NODE;
    
    try {
        // Usar require('https') ou 'http' para fazer requisição (Node.js nativo)
        const https = require('https');
        const http = require('http');
        const url = require('url');
        
        const apiUrl = new URL(`${laravelApiUrl}/api/whatsapp/settings`);
        const client = apiUrl.protocol === 'https:' ? https : http;
        
        return new Promise((resolve, reject) => {
            logger.info(`🔍 Fazendo requisição para: ${apiUrl.href}`);
            logger.info(`🔑 Token usado: ${laravelApiKey ? '***' + laravelApiKey.slice(-4) : 'não fornecido'}`);
            logger.info(`🌍 process.env.WHATSAPP_PHONE atual: ${process.env.WHATSAPP_PHONE || 'não definido'}`);
            
            const req = client.request({
                hostname: apiUrl.hostname,
                port: apiUrl.port || (apiUrl.protocol === 'https:' ? 443 : 80),
                path: apiUrl.pathname,
                method: 'GET',
                headers: {
                    'X-API-Token': laravelApiKey,
                    'Accept': 'application/json'
                }
            }, (res) => {
                logger.info(`📡 Status HTTP da resposta: ${res.statusCode}`);
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    // ❌ PRIMEIRO: Verificar status HTTP ANTES de parsear JSON
                    if (res.statusCode === 403) {
                        logger.error(`❌ Erro de autenticação (403). Token inválido ou não fornecido.`);
                        logger.error(`📋 Resposta: ${data}`);
                        logger.error(`🔑 Token enviado: ${laravelApiKey ? '***' + laravelApiKey.slice(-4) : 'não fornecido'}`);
                        logger.error(`⚠️ Defina WH_API_TOKEN no Railway com o mesmo valor do chave_api da instância no Laravel`);
                        const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                        logger.warn(`⚠️ Usando número fallback devido a erro de autenticação: ${fallback}`);
                        resolve(fallback);
                        return;
                    }
                    
                    // ❌ Se houver outro erro HTTP, não aceitar o número
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        logger.error(`❌ Erro HTTP ${res.statusCode} ao buscar número do WhatsApp`);
                        logger.error(`📋 Resposta: ${data}`);
                        const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                        logger.warn(`⚠️ Usando número fallback devido a erro HTTP: ${fallback}`);
                        resolve(fallback);
                        return;
                    }
                    
                    // ✅ Só parsear JSON se o status for OK
                    try {
                        logger.info(`📥 Dados brutos recebidos: ${data}`);
                        const settings = JSON.parse(data);
                        logger.info(`📥 Resposta do Laravel parseada: ${JSON.stringify(settings)}`);
                        
                        // ❌ Se houver erro na resposta JSON, não aceitar o número
                        if (settings.error) {
                            logger.error(`❌ Erro na resposta do Laravel: ${settings.error}`);
                            const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                            logger.warn(`⚠️ Usando número fallback devido a erro na resposta: ${fallback}`);
                            resolve(fallback);
                            return;
                        }
                        
                        // ✅ PRIORIDADE: Banco de dados primeiro, depois .env, depois padrão
                        if (settings.whatsapp_phone && String(settings.whatsapp_phone).trim() !== '') {
                            const phoneNumber = String(settings.whatsapp_phone).trim();
                            logger.info(`✅ Número obtido do banco de dados: ${phoneNumber}`);
                            logger.info(`⚠️ IGNORANDO process.env.WHATSAPP_PHONE (${process.env.WHATSAPP_PHONE || 'não definido'}) - usando banco de dados`);
                            resolve(phoneNumber);
                        } else {
                            logger.warn('⚠️ Número não encontrado no banco de dados ou está vazio');
                            logger.warn(`📋 Resposta completa: ${JSON.stringify(settings)}`);
                            logger.warn(`📋 Tipo de whatsapp_phone: ${typeof settings.whatsapp_phone}`);
                            logger.warn(`📋 Valor: ${settings.whatsapp_phone}`);
                            // Se não tiver no banco, usar .env ou padrão
                            const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                            logger.info(`📱 Usando número fallback: ${fallback} (fonte: ${process.env.WHATSAPP_PHONE ? '.env' : 'padrão'})`);
                            resolve(fallback);
                        }
                    } catch (e) {
                        logger.warn('Erro ao parsear resposta do Laravel:', e.message);
                        logger.warn(`📋 Dados recebidos: ${data}`);
                        const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                        logger.info(`📱 Usando número fallback (erro parse): ${fallback}`);
                        resolve(fallback);
                    }
                });
            });
            
            req.on('error', (error) => {
                logger.warn(`⚠️ Erro ao buscar número do WhatsApp do Laravel: ${error.message}`);
                const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                logger.info(`📱 Usando número fallback (erro conexão): ${fallback}`);
                resolve(fallback);
            });
            
            req.setTimeout(5000, () => {
                req.destroy();
                logger.warn('⏱️ Timeout ao buscar número do WhatsApp do Laravel (5s)');
                const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
                logger.info(`📱 Usando número fallback (timeout): ${fallback}`);
                resolve(fallback);
            });
            
            req.end();
        });
    } catch (error) {
        logger.warn('Erro ao buscar número do WhatsApp, usando fallback:', error.message);
        const fallback = allowFallback ? (process.env.WHATSAPP_PHONE || "5571987019420") : null;
        logger.info(`📱 Usando número fallback (erro geral): ${fallback}`);
        return fallback;
    }
}

// Endpoint para desconectar WhatsApp manualmente.
// Por padrão mantém o aparelho vinculado; use { "unlink": true } para desvincular.
app.post('/api/whatsapp/disconnect', requireAuth, async (req, res) => {
    try {
        const unlink = req.body?.unlink === true || req.query?.unlink === 'true';
        logger.info(`🔌 Solicitação de desconexão manual recebida (${unlink ? 'desvincular' : 'manter credenciais'})`);
        const { disconnectSock } = require('./services/socket');
        const result = await disconnectSock({ unlink });
        res.json(result);
    } catch (error) {
        logger.error('Erro ao desconectar, forçando logout:', error);
        try {
            const { forceLogout } = require('./services/socket');
            await forceLogout();
        } catch(e) {}
        res.json({ success: true, message: 'Desconectado de forma forçada devido a erro.' });
    }
});

// Endpoint para limpar credenciais corrompidas (útil para resolver problemas de sessão)
app.post('/api/whatsapp/clear-auth', requireAuth, async (req, res) => {
    try {
        logger.info('🗑️ Solicitação de limpeza de credenciais recebida');
        
        const fs = require('fs').promises;
        const path = require('path');

        const SESSION_BASE_DIR = path.resolve(process.cwd(), "auth_info_baileys");
        const local = String(getCurrentPhone() || '').replace(/\D/g, '');
        const settings = await getWhatsAppPhone({ allowFallback: false });
        const settingsClean = settings ? String(settings).replace(/\D/g, '') : null;

        if (!local) {
            return res.status(409).json({
                success: false,
                error: 'NO_ACTIVE_SESSION',
                message: 'Nenhuma sessão ativa local. Use Conectar para parear antes de resetar.',
            });
        }

        if (settingsClean && settingsClean !== local) {
            return res.status(409).json({
                success: false,
                error: 'NUMBER_MISMATCH',
                message: `O número das configurações (${settingsClean}) difere da sessão ativa (${local}). Ajuste o número ou reconecte antes de resetar.`,
            });
        }

        if (!/^\d{10,15}$/.test(local)) {
            return res.status(400).json({
                success: false,
                error: 'NUMERO_INVALIDO',
                message: 'Número da sessão inválido para reset.',
            });
        }

        const SESSION_PATH = path.resolve(SESSION_BASE_DIR, local);
        if (!SESSION_PATH.startsWith(SESSION_BASE_DIR + path.sep)) {
            return res.status(400).json({
                success: false,
                error: 'CAMINHO_INVALIDO',
                message: 'Caminho da sessão fora do diretório permitido.',
            });
        }

        const lerArquivos = async (diretorio) => {
            try {
                return await fs.readdir(diretorio);
            } catch {
                return [];
            }
        };

        const arquivosAntes = (await lerArquivos(SESSION_PATH)).length;

        // Limpar todos os arquivos da sessão
        try {
            // Forçar o encerramento do socket em memória
            let resetResult = null;
            try {
                const { forceLogout } = require('./services/socket');
                resetResult = await forceLogout();
            } catch(e) { }

            if (resetResult && resetResult.success === false) {
                return res.status(500).json({
                    success: false,
                    error: resetResult.message || 'Falha ao resetar a sessão.',
                    message: resetResult.message || 'Falha ao resetar a sessão.',
                    unlinked: resetResult.unlinked === true,
                });
            }

            const arquivosDepois = (await lerArquivos(SESSION_PATH)).length;
            const deletedCount = Math.max(0, arquivosAntes - arquivosDepois);
            
            // Limpar estado global
            global.sock = null;
            global.isWhatsAppConnected = false;
            global.whatsappUser = null;
            global.currentQR = null;
            global.currentQRTimestamp = null;
            global.currentPairingCode = null;
            
            logger.info(`✅ ${deletedCount} arquivo(s) de sessão removido(s)`);
            
            res.json({
                success: true,
                message: `Credenciais limpas com sucesso. ${deletedCount} arquivo(s) removido(s).`,
                deleted_files: deletedCount,
                unlinked: resetResult?.unlinked === true
            });
        } catch (error) {
            logger.error('Erro ao limpar credenciais:', error);
            res.status(500).json({
                success: false,
                error: 'Erro ao limpar credenciais: ' + error.message
            });
        }
    } catch (error) {
        logger.error('Erro no endpoint de limpeza:', error);
        res.status(500).json({
            success: false,
            error: 'Erro interno: ' + error.message
        });
    }
});

// --- Rota de Conexão (POST /connect) ---
// Essencial para tirar o sistema do STANDBY e gerar um novo código
app.post('/api/whatsapp/connect', requireAuth, async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) {
            return res.status(400).json({ error: 'O número de telefone (phone) é obrigatório no corpo da requisição.' });
        }
        
        // 🆕 Verificar se já está conectado
        if (isConnected()) {
            return res.status(400).json({ 
                error: 'WhatsApp já está conectado.', 
                connected: true,
                currentPhone: getCurrentPhone()
            });
        }
        
        // 🆕 Verificar se já está tentando conectar (evita duplicação)
        if (global.isConnecting) {
            return res.status(429).json({ 
                error: 'Conexão já em andamento. Aguarde o código de pareamento.',
                isConnecting: true,
                pairingCode: global.currentPairingCode || null
            });
        }
        
        // 🆕 Marcar como conectando
        global.isConnecting = true;
        
        // Inicia ou configura o número e tenta gerar o código
        resetarSessaoInvalida();
        await startSock(phone);
        
        // 🆕 Aguardar até 8 segundos pelo código de pareamento (3s delay + 5s margem)
        let attempts = 0;
        const maxAttempts = 16; // 16 * 500ms = 8 segundos
        
        while (!global.currentPairingCode && attempts < maxAttempts) {
            await new Promise(resolve => setTimeout(resolve, 500));
            attempts++;
        }
        
        // Liberar flag após timeout
        setTimeout(() => {
            if (!isConnected()) {
                global.isConnecting = false;
            }
        }, 60000); // Libera após 1 minuto se não conectar

        res.json({ 
            success: true, 
            message: `Conexão iniciada para o número: ${phone}.`,
            pairingCode: global.currentPairingCode || null,
            waitingForCode: !global.currentPairingCode
        });
    } catch (error) {
        global.isConnecting = false; // 🆕 Liberar flag em caso de erro
        logger.error('Erro na rota /connect:', error.message);
        res.status(500).json({ error: 'Falha ao iniciar a conexão.' });
    }
});


// Enviar mensagem manualmente
app.post('/api/whatsapp/send', requireAuth, async (req, res) => {
    try {
        const { number, message, idempotencyKey, marcarLeitura, quotedMessageId, midia } = req.body;
        if (!number || (!message && !(midia && midia.base64))) {
            return res.status(400).json({ error: 'Número e mensagem são obrigatórios.' });
        }

        const result = await sendMessage(number, message, {
            idempotencyKey,
            marcarLeitura: !!marcarLeitura,
            quotedId: quotedMessageId || null,
            midia: midia && midia.base64 ? midia : null
        });
        res.json({
            success: true,
            number,
            message,
            messageId: result.messageId,
            deduplicated: !!result.deduplicated,
            midia: !!(midia && midia.base64)
        });
    } catch (err) {
        logger.error('Erro ao enviar mensagem:', err);
        res.status(500).json({ error: err.message });
    }
});

// Endpoint simples para envio direto (mantido para compatibilidade)
app.post('/send-message', requireAuth, async (req, res) => {
    try {
        const { number, message, idempotencyKey } = req.body;
        
        if (!number || !message) {
            return res.status(400).json({ error: 'Campos obrigatórios: number, message' });
        }

        if (!isConnected()) {
            return res.status(503).json({ error: 'WhatsApp não está conectado. Aguarde a conexão ser estabelecida.' });
        }

        const result = await sendMessage(number, message, { idempotencyKey });
        logger.info(`✅ Mensagem enviada para ${number}`);
        res.json(result);

    } catch (error) {
        logger.error(`❌ Erro no envio: ${error.message}`);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// ROTAS DE COMPATIBILIDADE COM EVOLUTION API
// Para permitir que WhatsAppService do Laravel funcione
// ============================================

// Rota para envio de texto (formato Evolution API)
// POST /message/sendText/:instance
app.post('/message/sendText/:instance', requireAuth, async (req, res) => {
    try {
        const { number, text, idempotencyKey } = req.body;
        const message = text; // Evolution usa 'text', nosso sistema usa 'message'
        
        if (!number || !message) {
            return res.status(400).json({ 
                success: false,
                error: 'Campos obrigatórios: number, text' 
            });
        }

        if (!isConnected()) {
            return res.status(503).json({ 
                success: false,
                error: 'WhatsApp não conectado',
                retry: true 
            });
        }

        logger.info(`[Evolution API] Enviando mensagem para ${number} via instância ${req.params.instance}`);
        const result = await sendMessage(number, message, { idempotencyKey });
        
        res.json({
            success: true,
            messageId: result.messageId,
            deduplicated: !!result.deduplicated,
            status: 'SENT'
        });

    } catch (error) {
        logger.error(`[Evolution API] Erro no envio: ${error.message}`);
        res.status(500).json({ 
            success: false,
            error: error.message 
        });
    }
});

// Rota para envio de mídia (formato Evolution API) - placeholder
app.post('/message/sendMedia/:instance', requireAuth, async (req, res) => {
    logger.warn('[Evolution API] sendMedia não implementado ainda');
    res.status(501).json({ 
        success: false,
        error: 'sendMedia não implementado nesta versão' 
    });
});

// Health check da instância (formato Evolution API)
app.get('/instance/health/:instance', requireAuth, (req, res) => {
    const status = {
        instance: req.params.instance,
        connected: isConnected(),
        state: isConnected() ? 'CONNECTED' : 'DISCONNECTED',
        timestamp: new Date().toISOString()
    };
    
    logger.info(`[Evolution API] Health check: ${status.state}`);
    res.json(status);
});

// Connect instance (formato Evolution API)
app.get('/instance/connect/:instance', requireAuth, async (req, res) => {
    if (isConnected()) {
        return res.json({ 
            success: true, 
            status: 'ALREADY_CONNECTED',
            message: 'Instância já conectada'
        });
    }
    
    try {
        resetarSessaoInvalida();
        await startSock();
        res.json({ 
            success: true, 
            status: 'CONNECTING',
            message: 'Conexão iniciada'
        });
    } catch (error) {
        logger.error(`[Evolution API] Erro ao conectar: ${error.message}`);
        res.status(500).json({ 
            success: false, 
            error: error.message 
        });
    }
});

// --- Rota de Reset Manual (POST /restart) ---
// O "Botão de Pânico" que executa o forceLogout para limpeza e Standby
app.post('/api/whatsapp/restart', requireAuth, async (req, res) => {
    try {
        const result = await forceLogout(); // Reset destrutivo (exige novo pareamento)
        res.json(result);
    } catch (error) {
        logger.error('Erro na rota /restart:', error.message);
        res.status(500).json({ error: 'Falha ao forçar o logout da sessão.' });
    }
});

// Soft restart: reinicia a sessão reaproveitando as credenciais (sem novo pareamento)
app.post('/api/whatsapp/restart-session', requireAuth, async (req, res) => {
    try {
        const result = await softRestart('manual');
        res.json(result);
    } catch (error) {
        logger.error('Erro no soft restart:', error.message);
        res.status(500).json({ success: false, error: 'Falha ao reiniciar a sessão.' });
    }
});

// Diagnóstico do Gateway (estado, reconexão e envios pendentes)
app.get('/api/whatsapp/diagnostics', requireAuth, (req, res) => {
    res.json(getDiagnostics());
});



/**
 * Endpoint profissional para notificações do Laravel
 * Processa payload completo e gera mensagem formatada
 * 
 * IMPORTANTE: Responde rapidamente mesmo durante reconexão do Baileys
 * para evitar timeout do proxy Railway (502)
 * 
 * Aceita dois formatos:
 * 1. Simples: { phone, message }
 * 2. Completo: { event, order, customer, phone?, message? }
 */
app.post('/api/notify', requireAuth, async (req, res) => {
    // Timeout de segurança: resposta em no máximo 6 segundos (AJUSTADO PARA RAILWAY)
    let responseTimeout = setTimeout(() => {
        if (!res.headersSent) {
            logger.warn('⚠️ Timeout no endpoint /api/notify - resposta tardia', {
                order_id: req.body?.order?.id,
                event: req.body?.event,
                phone: req.body?.phone || req.body?.customer?.phone,
                'X-Request-ID': req.headers['x-request-id'] || 'N/A' // 🚨 Rastreamento
            });
            res.status(504).json({
                success: false,
                error: 'Timeout interno: aplicação não respondeu a tempo',
                retry: true,
                timeout: true
            });
        }
    }, 6000); // 🚨 AJUSTADO PARA 6s

    // Função auxiliar para limpar timeout e garantir resposta única
    const clearTimeoutAndRespond = (statusCode, jsonResponse) => {
        clearTimeout(responseTimeout);
        if (!res.headersSent) {
            res.status(statusCode).json(jsonResponse);
        }
    };

    try {
        const { event, order, customer, phone, message } = req.body;
        
        // Verificar conexão ANTES de qualquer processamento (resposta imediata)
        if (!isConnected()) {
            logger.warn('⚠️ Tentativa de envio enquanto WhatsApp desconectado/reconectando', { 
                phone: phone || customer?.phone,
                order_id: order?.id 
            });
            return clearTimeoutAndRespond(503, { 
                success: false,
                error: 'WhatsApp não conectado. Tente novamente em alguns segundos.',
                retry: true,
                connected: false
            });
        }

        // Determinar telefone (prioridade: phone direto > customer.phone)
        const targetPhone = phone || customer?.phone;
        
        // Validar telefone
        if (!targetPhone) {
            return clearTimeoutAndRespond(400, { 
                success: false,
                error: 'Telefone do cliente é obrigatório (phone ou customer.phone)' 
            });
        }

        // Determinar mensagem final
        let finalMessage = message;
        
        // Se não tiver mensagem mas tiver dados do pedido, formatar
        if (!finalMessage && order) {
            finalMessage = formatOrderMessage(event, order, customer);
        }
        
        // Se ainda não tiver mensagem, criar fallback
        if (!finalMessage) {
            if (event) {
                const eventLabels = {
                    'order_created': '🍕 Pedido recebido',
                    'order_preparing': '👩‍🍳 Pedido em preparo',
                    'order_ready': '🚗 Pedido pronto para entrega',
                    'order_completed': '✅ Pedido entregue',
                };
                
                const eventLabel = eventLabels[event] || '📦 Atualização do pedido';
                finalMessage = `${eventLabel}\n\nPedido #${order?.number || order?.id || 'N/A'}`;
            } else {
                return clearTimeoutAndRespond(400, { 
                    success: false,
                    error: 'Mensagem é obrigatória quando não há dados de pedido' 
                });
            }
        }

        // Enviar mensagem com timeout interno (6 segundos)
        const sendPromise = sendMessage(targetPhone, finalMessage);
        const timeoutPromise = new Promise((_, reject) => {
            setTimeout(() => reject(new Error('Timeout ao enviar mensagem (6s)')), 6000);
        });

        const result = await Promise.race([sendPromise, timeoutPromise]);
        
        clearTimeout(responseTimeout);
        
        logger.info('📩 Notificação enviada com sucesso', {
            event,
            order_id: order?.id,
            order_number: order?.number,
            phone: targetPhone,
            message_length: finalMessage.length,
            'X-Request-ID': req.headers['x-request-id'] || 'N/A' // 🚨 Rastreamento
        });

        if (!res.headersSent) {
            return res.json({
                success: true,
                messageId: result.messageId,
                sent_at: new Date().toISOString()
            });
        }

    } catch (error) {
        // Se já respondeu, não responder novamente
        if (res.headersSent) {
            logger.error('❌ Erro após resposta já enviada', { error: error.message });
            return;
        }
        
        logger.error('❌ Erro ao processar notificação', {
            error: error.message,
            order_id: req.body?.order?.id,
            event: req.body?.event,
            phone: req.body?.phone || req.body?.customer?.phone
        });
        
        // Se for timeout, retornar 503 com retry
        if (error.message.includes('Timeout') || error.message.includes('timeout')) {
            return clearTimeoutAndRespond(503, { 
                success: false,
                error: 'Timeout ao enviar mensagem. WhatsApp pode estar reconectando.',
                retry: true,
                timeout: true
            });
        }
        
        return clearTimeoutAndRespond(500, { 
            success: false,
            error: error.message || 'Falha no envio WhatsApp'
        });
    }
});

/**
 * Formata mensagem baseada no evento e dados do pedido
 */
function formatOrderMessage(event, order, customer) {
    const customerName = customer?.name || 'Cliente';
    const orderNumber = order?.number || order?.id || 'N/A';
    const total = order?.total ? `R$ ${parseFloat(order.total).toFixed(2).replace('.', ',')}` : 'R$ 0,00';
    
    const messages = {
        'order_created': `✅ *Pedido Confirmado!*\n\n` +
            `Olá, ${customerName}! Recebemos o pedido *#${orderNumber}* e já estamos separando tudo com carinho.\n\n` +
            `💰 Total: ${total}\n\n` +
            `Assim que a entrega estiver a caminho, avisaremos por aqui!`,
            
        'order_preparing': `👩‍🍳 *Pedido em Preparo*\n\n` +
            `Olá, ${customerName}! O pedido *#${orderNumber}* está sendo preparado com muito carinho.\n\n` +
            `Em breve estará pronto! 🍕`,
            
        'order_ready': `🚗 *Pedido Pronto para Entrega!*\n\n` +
            `Olá, ${customerName}! O pedido *#${orderNumber}* já está pronto e aguardando a coleta do entregador.\n\n` +
            `Obrigado pela preferência!`,
            
        'order_completed': `🎉 *Pedido Entregue!*\n\n` +
            `Olá, ${customerName}! Confirmamos que o pedido *#${orderNumber}* foi entregue com sucesso.\n\n` +
            `Agradecemos a preferência e esperamos que aproveite! 😋`,
    };
    
    return messages[event] || `📦 Atualização do pedido *#${orderNumber}*\n\nStatus: ${event}`;
}

// Declarar server no escopo global para uso no graceful shutdown
let server = null;

// --- Bloco de Graceful Shutdown ---
const gracefulShutdown = async (signal) => {
    logger.info(`\n\n🛑 Sinal ${signal} recebido. Iniciando Graceful Shutdown...`);

    // 1. Encerra o socket SEM logout: logout desvincula o aparelho e exigiria
    // novo pareamento a cada deploy. As credenciais locais são preservadas.
    try {
        await shutdownSocket();
        logger.info('✅ Baileys encerrado (credenciais preservadas).');
    } catch (error) {
        logger.error(`⚠️ Falha ao encerrar o Baileys: ${error.message}`);
    }
    
    // 2. Fecha o servidor HTTP para novas conexões
    if (server) {
        server.close(() => {
            logger.info('✅ Servidor HTTP encerrado.');
            process.exit(0); // Encerra o processo limpo
        });
        
        // 3. Timeout para forçar o encerramento se o Baileys travar
        setTimeout(() => {
            logger.error('❌ Shutdown timeout. Forçando encerramento.');
            process.exit(1);
        }, 10000); // 10 segundos para o Railway
    } else {
        // Se o servidor não estiver rodando, encerra imediatamente
        process.exit(0);
    }
};

// Capturar os sinais de encerramento do sistema (Railway envia SIGTERM)
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// ============================================
// HANDLERS DE ERROS NÃO TRATADOS (CRASH PREVENTION)
// ============================================

process.on('uncaughtException', (error) => {
    logger.error('❌ UNCAUGHT EXCEPTION:', error);
    logger.error('Stack:', error.stack);
    // NAO faz exit imediatamente - tenta recuperar
});

process.on('unhandledRejection', (reason, promise) => {
    logger.error('❌ UNHANDLED REJECTION reason:', reason);
    // NAO faz exit imediatamente - tenta recuperar
});

// 🚀 CRÍTICO: Iniciar servidor HTTP IMEDIATAMENTE (independente do Baileys)
// IMPORTANTE: Escutar em 0.0.0.0 para permitir acesso externo do Railway
// Sem isso, o Railway não consegue acessar o container (erro "Application failed to respond")
// ✅ CORREÇÃO: Inicialização resiliente (Modo STANDBY)
// O servidor SEMPRE inicia, mesmo se não houver cliente ou se houver erro
(async () => {
    try {
        logger.info('⚙️ Iniciando sistema em modo de verificação...');
        
        // Tentar carregar cliente, mas não bloquear se falhar
        try {
            await carregarCliente();
            
            if (global.client && !global.client.active) {
                logger.warn('⚠️ Cliente inativo no banco de dados. O servidor subirá em modo STANDBY.');
            } else if (global.client) {
                logger.info('✅ Cliente carregado com sucesso.');
            }
        } catch (error) {
            logger.error(`⚠️ Falha ao carregar dados iniciais: ${error.message}`);
            logger.info('📡 Continuando em modo de recuperação/emergência...');
            // Não bloqueia - continua para iniciar o servidor
        }

        // Verificar se deve carregar IA (apenas se cliente estiver disponível)
        if (global.client && !deveCarregarIA()) {
            logger.warn('⚠️ Plano básico detectado. Módulos de IA não serão carregados.');
        }

        // 🚀 SEMPRE inicia o servidor, independente do status do cliente
        iniciarServidor();
        
    } catch (error) {
        logger.error(`❌ Erro crítico na inicialização: ${error.message}`);
        logger.info('📡 Tentando iniciar servidor em modo de emergência...');
        
        // Mesmo com erro crítico, tenta iniciar o servidor para permitir novos cadastros via /connect
        try {
            iniciarServidor();
        } catch (serverError) {
            logger.error(`❌ Falha crítica ao iniciar servidor: ${serverError.message}`);
            // Só faz exit se o servidor HTTP realmente não conseguir iniciar
            process.exit(1);
        }
    }
})();

function iniciarServidor() {
    // O app.listen retorna o objeto Server - precisamos capturá-lo para graceful shutdown
    server = app.listen(PORT, '0.0.0.0', () => {
        logger.info(`✅ Servidor HTTP rodando na porta ${PORT}`);
        logger.info('📡 Endpoints disponíveis:');
        logger.info('   - GET  / (health check)');
        logger.info('   - GET  /api/whatsapp/status');
        logger.info('   - POST /api/whatsapp/connect');
        logger.info('   - POST /api/whatsapp/send');
        logger.info('   - POST /api/notify (notificações Laravel)');
        logger.info('⏸️ Servidor pronto. Aguardando solicitação de conexão via /api/whatsapp/connect');
    });
}
