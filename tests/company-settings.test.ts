import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCompanyPayload, getCompanyDueStatus } from '../../frontend/src/services/api';

test('normaliza payload ao criar empresa sem perder credenciais, alertEmail, mês e valor mensal', () => {
  const payload = normalizeCompanyPayload({
    name: '  ACME  ',
    displayName: '  Acme Ltda  ',
    sidebarColor: '#0f172a',
    headerColor: '#00ADEF',
    alertEmail: '  alerta@acme.com  ',
    email: '  admin@acme.com  ',
    password: '  123456  ',
    dueMonth: ' 9 ',
    monthlyAmount: ' 2500.50 ',
  });

  assert.deepEqual(payload, {
    name: 'ACME',
    displayName: 'Acme Ltda',
    sidebarColor: '#0f172a',
    headerColor: '#00ADEF',
    alertEmail: 'alerta@acme.com',
    email: 'admin@acme.com',
    password: '123456',
    dueMonth: 9,
    monthlyAmount: 2500.5,
    status: 'active',
  });
});

test('empresa nova deve entrar como ativa por padrão', () => {
  const payload = normalizeCompanyPayload({
    name: 'ACME',
    displayName: 'Acme Ltda',
    email: 'admin@acme.com',
    password: '123456',
  });

  assert.equal(payload.status, 'active');
  assert.equal(payload.monthlyAmount, 0);
});

test('cria empresa vazia mantendo valor mensal zerado e sem dados do perfil', () => {
  const payload = normalizeCompanyPayload({
    email: 'admin@empresa.com',
    password: '123456',
  });

  assert.deepEqual(payload, {
    email: 'admin@empresa.com',
    password: '123456',
    monthlyAmount: 0,
    status: 'active',
  });
});

test('calcula status de vencimento e atraso da empresa com base no dia do vencimento', () => {
  const dueStatus = getCompanyDueStatus({
    status: 'active',
    dueDay: 10,
    referenceDate: new Date('2026-08-12T00:00:00.000Z'),
  });

  assert.equal(dueStatus.isOverdue, true);
  assert.equal(dueStatus.label, 'Atrasado');
  assert.equal(dueStatus.daysLate, 2);

  const paidStatus = getCompanyDueStatus({
    status: 'paid',
    dueDay: 10,
    referenceDate: new Date('2026-08-12T00:00:00.000Z'),
  });

  assert.equal(paidStatus.isOverdue, false);
  assert.equal(paidStatus.label, 'Em dia');
});

test('empresa com pagamento confirmado no mês atual não fica atrasada', () => {
  const dueStatus = getCompanyDueStatus({
    status: 'active',
    dueDay: 10,
    lastPaymentDate: '2026-08-08T10:00:00.000Z',
    referenceDate: new Date('2026-08-12T00:00:00.000Z'),
  });

  assert.equal(dueStatus.isOverdue, false);
  assert.equal(dueStatus.label, 'Pago este mês');
  assert.equal(dueStatus.daysLate, 0);
});

test('empresa sem pagamento no mês atual continua atrasada no mês recorrente', () => {
  const dueStatus = getCompanyDueStatus({
    status: 'active',
    dueDay: 10,
    lastPaymentDate: '2026-07-08T10:00:00.000Z',
    referenceDate: new Date('2026-08-12T00:00:00.000Z'),
  });

  assert.equal(dueStatus.isOverdue, true);
  assert.equal(dueStatus.label, 'Atrasado');
  assert.equal(dueStatus.daysLate, 2);
});
