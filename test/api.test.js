// Integração com MySQL real, numa base de dados própria criada e apagada aqui.
process.env.DB_NAME = 'teste_despesas';

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const db = require('../db');
const app = require('../server');

let admin;
let server;
let base;

before(async () => {
    admin = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT) || 3306,
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true
    });
    await admin.query('DROP DATABASE IF EXISTS teste_despesas');
    const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    await admin.query(schema.replace(/--.*$/gm, '').replace(/\bdespesas\b/g, 'teste_despesas'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
    server?.close();
    await db.pool.end();
    await admin.query('DROP DATABASE IF EXISTS teste_despesas');
    await admin.end();
});

beforeEach(async () => {
    for (const t of ['investments', 'subscriptions', 'transactions']) await db.pool.query(`DELETE FROM ${t}`);
});

async function api(method, url, body) {
    const res = await fetch(base + url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
}

const gasto = (extra) => ({ tipo: 'gasto', descricao: 'Café', valor: 1.2, data: '2026-03-31', ...extra });
const sub = (extra) => ({ nome: 'Música', valor: 7, frequencia: 'mensal', data_proximo_pagamento: '2099-01-31', ...extra });

test('nextDate respeita meses curtos sem perder o dia original', () => {
    assert.equal(db.nextDate('2026-01-31', 'mensal', 31), '2026-02-28');
    assert.equal(db.nextDate('2026-02-28', 'mensal', 31), '2026-03-31');
    assert.equal(db.nextDate('2026-12-15', 'mensal', 15), '2027-01-15');
    assert.equal(db.nextDate('2028-02-29', 'anual', 29), '2029-02-28');
    assert.equal(db.nextDate('2026-12-28', 'semanal'), '2027-01-04');
});

test('saldo e totais mensais', async () => {
    await api('POST', '/transactions', gasto({ tipo: 'ganho', valor: 100 }));
    await api('POST', '/transactions', gasto({ valor: 30.5 }));
    await api('POST', '/transactions', gasto({ valor: 10, data: '2026-04-01' }));
    assert.equal((await api('GET', '/balance')).body.balance, 59.5);
    assert.deepEqual((await api('GET', '/monthly-totals?mes=3&ano=2026')).body, { ganhos: 100, gastos: 30.5 });
    assert.equal((await api('GET', '/transactions?mes=4&ano=2026')).body.length, 1);
});

test('subscrição só com campos obrigatórios guarda o dia da primeira data', async () => {
    const { status, body } = await api('POST', '/subscriptions', sub());
    assert.equal(status, 201);
    assert.equal((await api('GET', `/subscriptions/${body.id}`)).body.dia_pagamento, 31);
});

test("frequência 'outro' é aceite e nunca cobrada automaticamente", async () => {
    assert.equal((await api('POST', '/subscriptions', sub({ frequencia: 'outro', data_proximo_pagamento: '2020-01-01' }))).status, 201);
    await api('POST', '/subscriptions/process');
    assert.deepEqual((await api('GET', '/transactions')).body, []);
});

test('processar subscrições cobra uma vez, mesmo com pedidos simultâneos', async () => {
    await api('POST', '/subscriptions', sub({ frequencia: 'semanal', data_proximo_pagamento: db.today() }));
    await Promise.all([api('POST', '/subscriptions/process'), api('POST', '/subscriptions/process')]);
    assert.equal((await api('GET', '/transactions')).body.length, 1);
});

test('investimento e gasto espelhado ficam sempre sincronizados', async () => {
    const inv = { nome: 'ETF', tipo: 'pontual', valor: 50, data: '2026-03-01' };
    const { status, body: { id } } = await api('POST', '/investments', inv);
    assert.equal(status, 201);
    await api('PUT', `/investments/${id}`, { ...inv, valor: 80 });
    assert.equal((await api('GET', '/balance')).body.balance, -80);
    await api('DELETE', `/investments/${id}`);
    assert.equal((await api('GET', '/balance')).body.balance, 0);
});

test('pedidos inválidos devolvem 400', async () => {
    const casos = [
        ['POST', '/transactions', gasto({ data: '2026-02-31' })],
        ['POST', '/transactions', gasto({ valor: -1 })],
        ['POST', '/subscriptions', sub({ dia_pagamento: 40 })],
        ['GET', '/transactions?mes=13&ano=2026'],
        ['GET', '/transactions?mes=3'],
        ['GET', '/monthly-totals?mes=abc&ano=2026'],
        ['GET', '/transactions/abc']
    ];
    for (const [method, url, body] of casos) {
        assert.equal((await api(method, url, body)).status, 400, `${method} ${url}`);
    }
});

test('atualizar um registo inexistente devolve 404', async () => {
    assert.equal((await api('PUT', '/transactions/999999', gasto())).status, 404);
    assert.equal((await api('PUT', '/subscriptions/999999', sub())).status, 404);
    assert.equal((await api('PUT', '/investments/999999', { nome: 'E', tipo: 't', valor: 1, data: '2026-01-01' })).status, 404);
});
