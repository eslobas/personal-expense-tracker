const express = require('express');
const path = require('path');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3002;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ========== VALIDAÇÃO ==========
const isDate = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !isNaN(d) && d.toISOString().startsWith(v); // rejeita 2026-02-31
};
const isAmount = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
const isId = (v) => /^\d+$/.test(v);
const text = (v, max = 255) => (v === undefined || v === null || v === '') ? null : String(v).trim().slice(0, max);

// Lê mes/ano da query; null se faltarem ou forem inválidos
function parseMonth({ mes, ano }) {
    const m = Number(mes);
    const a = Number(ano);
    return Number.isInteger(m) && m >= 1 && m <= 12 && Number.isInteger(a) && a > 0 ? { mes: m, ano: a } : null;
}

const FREQUENCIAS = ['mensal', 'anual', 'semanal', 'outro'];

// Devolvem os campos prontos a gravar (opcionais em falta = null), ou null se inválidos
function parseSubscription(body) {
    const { nome, valor, frequencia, dia_pagamento, data_proximo_pagamento, categoria } = body;
    if (!text(nome) || !isAmount(valor) || !FREQUENCIAS.includes(frequencia) || !isDate(data_proximo_pagamento)) return null;
    // Sem dia explícito usa-se o da primeira data: senão 31 jan → 28 fev ficava preso ao dia 28
    const dia = Number(dia_pagamento) || Number(data_proximo_pagamento.slice(8));
    if (!Number.isInteger(dia) || dia < 1 || dia > 31) return null;
    return {
        nome: text(nome),
        valor: Number(valor),
        frequencia,
        dia_pagamento: ['mensal', 'anual'].includes(frequencia) ? dia : null,
        data_proximo_pagamento,
        categoria: text(categoria, 100)
    };
}

const SUB_ERROR = 'Campos obrigatórios: nome, valor > 0, frequencia, data_proximo_pagamento; dia_pagamento entre 1 e 31';
const INV_ERROR = 'Campos obrigatórios: nome, tipo, valor > 0, data';

function parseInvestment(body) {
    const { nome, tipo, valor, data, frequencia, categoria, observacoes } = body;
    if (!text(nome) || !text(tipo) || !isAmount(valor) || !isDate(data)) return null;
    return {
        nome: text(nome),
        tipo: text(tipo, 100),
        valor: Number(valor),
        data,
        frequencia: text(frequencia, 50),
        categoria: text(categoria, 100),
        observacoes: text(observacoes, 5000)
    };
}

// Rejeita IDs não numéricos em qualquer rota /:id
app.param('id', (req, res, next, id) => isId(id) ? next() : res.status(400).json({ error: 'ID inválido' }));

// Encaminha os erros das rotas assíncronas para o tratamento central no fim do ficheiro
const rota = (fn) => (req, res, next) => fn(req, res).catch(next);

// ========== API ROTAS ==========

// Saldo atual
app.get('/api/balance', rota(async (req, res) => {
    const balance = await db.getCurrentBalance();
    res.json({ balance });
}));

// Transações
app.get('/api/transactions', rota(async (req, res) => {
    const { tipo, mes, ano } = req.query;
    const periodo = parseMonth(req.query);
    if ((mes || ano) && !periodo) return res.status(400).json({ error: 'mes (1-12) e ano têm de ser indicados juntos' });
    if (tipo && !['ganho', 'gasto'].includes(tipo)) return res.status(400).json({ error: 'tipo inválido (ganho|gasto)' });
    const transactions = await db.getTransactions(tipo, periodo?.mes, periodo?.ano);
    res.json(transactions);
}));

app.get('/api/transactions/:id', rota(async (req, res) => {
    const transaction = await db.getTransactionById(req.params.id);
    if (!transaction) return res.status(404).json({ error: 'Transação não encontrada' });
    res.json(transaction);
}));

app.post('/api/transactions', rota(async (req, res) => {
    const { tipo, descricao, valor, data, categoria } = req.body;
    if (!['ganho', 'gasto'].includes(tipo) || !text(descricao) || !isAmount(valor) || !isDate(data)) {
        return res.status(400).json({ error: 'Campos obrigatórios: tipo (ganho|gasto), descricao, valor > 0, data (AAAA-MM-DD)' });
    }
    const id = await db.addTransaction(tipo, text(descricao), Number(valor), data, text(categoria, 100));
    res.status(201).json({ id, message: 'Transação adicionada com sucesso' });
}));

app.put('/api/transactions/:id', rota(async (req, res) => {
    const { descricao, valor, data, categoria } = req.body;
    if (!text(descricao) || !isAmount(valor) || !isDate(data)) {
        return res.status(400).json({ error: 'Campos obrigatórios: descricao, valor > 0, data' });
    }
    const found = await db.updateTransaction(req.params.id, text(descricao), Number(valor), data, text(categoria, 100));
    if (!found) return res.status(404).json({ error: 'Transação não encontrada' });
    res.json({ message: 'Transação atualizada' });
}));

app.delete('/api/transactions/:id', rota(async (req, res) => {
    await db.deleteTransaction(req.params.id);
    res.json({ message: 'Transação removida' });
}));

// Settings
app.get('/api/settings/:key', rota(async (req, res) => {
    const value = await db.getSetting(req.params.key);
    res.json({ key: req.params.key, value });
}));

app.post('/api/settings', rota(async (req, res) => {
    const { key, value } = req.body;
    if (!text(key, 100)) return res.status(400).json({ error: 'key obrigatória' });
    await db.setSetting(text(key, 100), value === null || value === undefined ? null : text(value));
    res.json({ message: 'Configuração salva' });
}));

// Totais do mês
app.get('/api/monthly-totals', rota(async (req, res) => {
    const periodo = parseMonth(req.query);
    if (!periodo) return res.status(400).json({ error: 'Parâmetros mes (1-12) e ano obrigatórios' });
    const totals = await db.getMonthlyTotals(periodo.mes, periodo.ano);
    res.json(totals);
}));

// ========== DINHEIRO FÍSICO ==========
app.get('/api/physical-cash', rota(async (req, res) => {
    const valor = await db.getPhysicalCash();
    res.json({ valor });
}));

app.post('/api/physical-cash', rota(async (req, res) => {
    const { valor } = req.body;
    if (!Number.isFinite(Number(valor)) || Number(valor) < 0) return res.status(400).json({ error: 'Valor inválido' });
    await db.setPhysicalCash(Number(valor));
    res.json({ message: 'Dinheiro físico atualizado' });
}));

// ========== SUBSCRIÇÕES ==========
app.get('/api/subscriptions', rota(async (req, res) => {
    const ativas = req.query.ativas !== 'false';
    const subs = await db.getSubscriptions(ativas);
    res.json(subs);
}));

app.get('/api/subscriptions/upcoming', rota(async (req, res) => {
    const periodo = parseMonth(req.query);
    if (!periodo) return res.status(400).json({ error: 'mes (1-12) e ano obrigatórios' });
    const subs = await db.getSubscriptionsByMonth(periodo.mes, periodo.ano);
    res.json(subs);
}));

app.get('/api/subscriptions/:id', rota(async (req, res) => {
    const sub = await db.getSubscriptionById(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Subscrição não encontrada' });
    res.json(sub);
}));

app.post('/api/subscriptions', rota(async (req, res) => {
    const sub = parseSubscription(req.body);
    if (!sub) return res.status(400).json({ error: SUB_ERROR });
    const id = await db.addSubscription(sub);
    res.status(201).json({ id, message: 'Subscrição adicionada' });
}));

app.put('/api/subscriptions/:id', rota(async (req, res) => {
    const sub = parseSubscription(req.body);
    if (!sub) return res.status(400).json({ error: SUB_ERROR });
    const found = await db.updateSubscription(req.params.id, { ...sub, ativo: req.body.ativo ? 1 : 0 });
    if (!found) return res.status(404).json({ error: 'Subscrição não encontrada' });
    res.json({ message: 'Subscrição atualizada' });
}));

app.delete('/api/subscriptions/:id', rota(async (req, res) => {
    await db.deleteSubscription(req.params.id);
    res.json({ message: 'Subscrição removida' });
}));

app.post('/api/subscriptions/process', rota(async (req, res) => {
    const count = await db.processSubscriptions();
    res.json({ message: `${count} subscrições processadas` });
}));

// ========== INVESTIMENTOS ==========
app.get('/api/investments', rota(async (req, res) => {
    const invs = await db.getInvestments();
    res.json(invs);
}));

app.get('/api/investments/:id', rota(async (req, res) => {
    const inv = await db.getInvestmentById(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Investimento não encontrado' });
    res.json(inv);
}));

app.post('/api/investments', rota(async (req, res) => {
    const inv = parseInvestment(req.body);
    if (!inv) return res.status(400).json({ error: INV_ERROR });
    const id = await db.addInvestment(inv);
    res.status(201).json({ id, message: 'Investimento registado' });
}));

app.put('/api/investments/:id', rota(async (req, res) => {
    const inv = parseInvestment(req.body);
    if (!inv) return res.status(400).json({ error: INV_ERROR });
    const found = await db.updateInvestment(req.params.id, inv);
    if (!found) return res.status(404).json({ error: 'Investimento não encontrado' });
    res.json({ message: 'Investimento atualizado' });
}));

app.delete('/api/investments/:id', rota(async (req, res) => {
    await db.deleteInvestment(req.params.id);
    res.json({ message: 'Investimento removido' });
}));

// ========== FRONTEND ==========
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada' }));

app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Erro interno do servidor' : 'Pedido inválido' });
});

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Servidor a correr em http://localhost:${PORT}`);
    });
}

module.exports = app;
