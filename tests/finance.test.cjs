const { test } = require('node:test')
const assert = require('node:assert/strict')
const { GraphQLError, buildSchema } = require('graphql')
const { status } = require('@grpc/grpc-js')
const { createResolvers, typeDefs } = require('../dist/auth.schema')
const { financeError } = require('../dist/transactions.gateway')
const { integerText } = require('../dist/finance.schema')
const owner = '11111111-1111-4111-8111-111111111111'
const stamp = { seconds: '1795878000', nanos: 0 }

function setup(responses = {}, authenticate) {
  const calls = []
  const users = { auth: { cookieName: 'billetera_session', secure: false }, call: authenticate ?? (async () => ({ userId: owner, expiresAt: stamp })) }
  const transactions = { async call(method, request, user) { calls.push({ method, request, user }); return { total: 0, ...responses[method] } } }
  const context = { req: { headers: { cookie: 'billetera_session=' + 'A'.repeat(43), 'x-user-id': 'attacker' } }, res: { setHeader() {} } }
  return { calls, context, resolvers: createResolvers(users, undefined, transactions) }
}

test('schema exposes financial records and mutations without owner arguments', () => {
  const schema = buildSchema(typeDefs)
  assert.ok(schema.getQueryType().getFields().financialRecords)
  for (const name of ['saveMovement', 'confirmCommitment', 'recordReservation', 'duplicateBudgets']) assert.ok(schema.getMutationType().getFields()[name])
  for (const field of Object.values(schema.getMutationType().getFields())) assert.ok(!field.args.some(arg => /usuario|owner|userId/i.test(arg.name)))
})

test('owner comes from ValidateSession and values are translated to the frontend vocabulary', async () => {
  const { calls, context, resolvers } = setup({
    ListAccounts: { accounts: [{ id: 'a1', name: 'Caja', type: 'ACCOUNT_TYPE_CASH', icon: 'efectivo', color: '#112233', description: '', initialBalance: '9007199254740993', currency: 'CLP', openedOn: '2026-11-01', createdAt: stamp, status: 'RECORD_STATUS_ACTIVE', version: '2' }], total: 1 },
    ListMovements: { movements: [{ id: 'm1', type: 'MOVEMENT_TYPE_EXPENSE', accountId: 'a1', amount: '500', date: '2026-11-02', description: '', categoryId: 'c1', destinationId: '', classification: 'MICRO_EXPENSE_CLASSIFICATION_UNSPECIFIED', commitmentId: '', version: '1' }], total: 1 },
    ListSavingsGoals: { goals: [{ id: 'g1', status: 'SAVINGS_GOAL_STATUS_IN_PROGRESS', monthlyPlan: '0', createdAt: stamp, version: '1' }] },
  })
  const records = await resolvers.Query.financialRecords(null, {}, context)
  assert.ok(calls.length >= 8 && calls.every(call => call.user === owner))
  assert.equal(records.accounts[0].type, 'efectivo')
  assert.equal(records.accounts[0].status, 'activa')
  assert.equal(records.accounts[0].initialBalance, '9007199254740993')
  assert.equal(records.movements[0].type, 'gasto')
  assert.equal(records.movements[0].classification, 'automatica')
  assert.equal(records.movements[0].destinationId, null)
  assert.equal(records.savingsGoals[0].status, 'en-progreso')
  assert.equal(records.savingsGoals[0].monthlyPlan, null)
})

test('pages are followed until the last one', async () => {
  let page = 0
  const { context, resolvers } = setup()
  const transactions = { async call(method, request) {
    if (method !== 'ListMovements') return { total: 0 }
    page++
    return { movements: [{ id: 'm' + page, type: 'MOVEMENT_TYPE_INCOME', version: '1' }], total: 2, nextPageToken: request.page.pageToken ? '' : 'siguiente' }
  } }
  const users = { auth: { cookieName: 'billetera_session', secure: false }, call: async () => ({ userId: owner, expiresAt: stamp }) }
  const records = await createResolvers(users, undefined, transactions).Query.financialRecords(null, {}, context)
  assert.deepEqual(records.movements.map(item => item.id), ['m1', 'm2'])
  void resolvers
})

test('financialRecords rejects an oversized or incomplete history instead of returning partial balances', async () => {
  for (const [response, code] of [
    [{ total: 5001 }, 'FINANCIAL_RECORDS_LIMIT'],
    [{ total: 2, movements: [{ id: 'one' }] }, 'FINANCIAL_RECORDS_INCOMPLETE'],
    [{ total: 2, movements: [{ id: 'one' }, { id: 'one' }] }, 'FINANCIAL_RECORDS_INCOMPLETE'],
  ]) {
    const { context, resolvers } = setup({ ListMovements: response })
    await assert.rejects(() => resolvers.Query.financialRecords(null, {}, context), error => error.extensions.code === code)
  }
})

test('mutations translate inputs, require versions for edits and add idempotency keys to creations', async () => {
  const { calls, context, resolvers } = setup()
  const stableKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  await resolvers.Mutation.saveMovement(null, { idempotencyKey: stableKey, input: { type: 'transferencia', accountId: 'a1', destinationId: 'a2', amount: '10', date: '2026-11-02', description: 'x' } }, context)
  assert.equal(calls[0].method, 'CreateMovement')
  assert.equal(calls[0].request.type, 'MOVEMENT_TYPE_TRANSFER')
  assert.match(calls[0].request.idempotencyKey, /^[0-9a-f-]{36}$/)
  assert.equal(calls[0].request.idempotencyKey, stableKey)
  assert.equal(calls[0].user, owner)
  await resolvers.Mutation.changeCategory(null, { id: 'c1', action: 'archive', expectedVersion: '3' }, context)
  assert.deepEqual(calls[1], { method: 'ChangeCategoryStatus', request: { id: 'c1', expectedVersion: '3', status: 'RECORD_STATUS_ARCHIVED' }, user: owner })
  await resolvers.Mutation.recordReservation(null, { type: 'liberacion', input: { goalId: 'g', accountId: 'a', date: '2026-11-02', amount: '5', description: '' } }, context)
  assert.equal(calls[2].method, 'ReleaseSavings')
  await assert.rejects(() => resolvers.Mutation.saveMovement(null, { input: { type: 'gasto', accountId: 'a', amount: '1', date: 'x', description: '' }, id: 'm1' }, context),
    error => error.extensions.code === 'BAD_USER_INPUT')
  await assert.rejects(() => resolvers.Mutation.setAccountStatus(null, { id: 'a', status: 'borrada', expectedVersion: '1' }, context),
    error => error.extensions.code === 'BAD_USER_INPUT')
  assert.equal(calls.length, 3)
})

test('movement creations require a stable key; edits remain compatible', async () => {
  const {calls,context,resolvers}=setup()
  const input={type:'ingreso',accountId:'a1',amount:'1',date:'2026-11-02',description:'',categoryId:'c1'}
  for(const idempotencyKey of [undefined,'','invalid']) {
    await assert.rejects(()=>resolvers.Mutation.saveMovement(null,{input,idempotencyKey},context),e=>e.extensions.code==='BAD_USER_INPUT')
  }
  assert.equal(calls.length,0)
  await resolvers.Mutation.saveMovement(null,{input,id:'m1',expectedVersion:'2'},context)
  assert.equal(calls[0].method,'UpdateMovement')
  assert.equal(calls[0].request.expectedVersion,'2')
})

test('idempotency conflicts have stable explicit codes; outages stay unavailable',()=>{
  for(const code of ['IDEMPOTENCY_CONFLICT','IDEMPOTENCY_LEGACY_KEY']) {
    const error=financeError({code:status.ALREADY_EXISTS,details:code+': Revisa la operación original.'})
    assert.equal(error.extensions.code,code)
    assert.equal(error.message,'Revisa la operación original.')
  }
  assert.equal(financeError({code:status.DEADLINE_EXCEEDED,details:'timeout'}).extensions.code,'SERVICE_UNAVAILABLE')
})

test('expired session blocks finance before any downstream call', async () => {
  const { calls, context, resolvers } = setup({}, async () => { throw new GraphQLError('Expired', { extensions: { code: 'UNAUTHENTICATED' } }) })
  await assert.rejects(() => resolvers.Query.financialRecords(null, {}, context), error => error.extensions.code === 'UNAUTHENTICATED')
  assert.equal(calls.length, 0)
})

test('validation messages from Transacciones are shown; internal ones are hidden', () => {
  const visible = financeError({ code: status.INVALID_ARGUMENT, details: 'Saldo disponible insuficiente en la cuenta de origen.' })
  assert.equal(visible.message, 'Saldo disponible insuficiente en la cuenta de origen.')
  assert.equal(visible.extensions.code, 'BAD_USER_INPUT')
  assert.equal(financeError({ code: status.FAILED_PRECONDITION, details: 'La cuenta cambió.' }).extensions.code, 'FAILED_PRECONDITION')
  const internal = financeError({ code: status.INTERNAL, details: 'relation "cuentas" does not exist' })
  assert.equal(internal.message, 'No se pudo completar la operación.')
  assert.equal(financeError({ code: status.UNAVAILABLE, details: 'connect ECONNREFUSED 10.0.0.5' }).extensions.code, 'SERVICE_UNAVAILABLE')
})

test('integer text keeps exact values and rejects decimals or overflow', () => {
  assert.equal(integerText('999999999999'), '999999999999')
  assert.equal(integerText('-5', { allowNegative: true }), '-5')
  for (const value of ['1.5', '01', '-1', '', '1e3', 1]) assert.throws(() => integerText(value))
  assert.throws(() => integerText('0', { allowZero: false }))
})
