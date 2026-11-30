// Prueba de punta a punta de finanzas: navegador → BFF (GraphQL) → ms-transacciones (gRPC mTLS).
// Requiere el entorno levantado con compose.dev.yaml + ../billetera-ms-transacciones/compose.integracion.yaml.
// Uso: node scripts/integration/test-finance.mjs      (BFF_ORIGIN cambia la URL; por defecto http://127.0.0.1:8080)
// Crea dos usuarios de prueba con correos @example.test; sus datos quedan en las bases locales.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const origin = process.env.BFF_ORIGIN ?? 'http://127.0.0.1:8080'
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date())
const password = 'Una frase extensa para probar finanzas'

class Client {
  cookie = ''
  async request(query, variables = {}, extraHeaders = {}) {
    const headers = { 'content-type': 'application/json', origin, 'x-billetera-request': '1', ...extraHeaders }
    if (this.cookie) headers.cookie = this.cookie
    const response = await fetch(origin + '/graphql', { method: 'POST', headers, body: JSON.stringify({ query, variables }), redirect: 'error' })
    const cookies = response.headers.getSetCookie()
    if (cookies.length) this.cookie = cookies.at(-1).split(';')[0]
    return response.json()
  }
  async data(query, variables, extraHeaders) {
    const body = await this.request(query, variables, extraHeaders)
    assert.ok(!body.errors, JSON.stringify(body.errors))
    return body.data
  }
  async error(query, variables) {
    const body = await this.request(query, variables)
    assert.ok(body.errors, 'Se esperaba un error')
    return body.errors[0]
  }
}

const records = `query { financialRecords {
  categories { id name type status version }
  accounts { id name type initialBalance status version }
  movements { id type accountId amount categoryId destinationId commitmentId version }
  adjustments { id accountId difference }
  budgets { id categoryId period limit version }
  commitments { id status movementId version }
  savingsGoals { id status version }
  reservations { id type amount }
} }`
const saveAccount = 'mutation($input:FinanceAccountInput!){saveAccount(input:$input)}'
const saveMovement = 'mutation($input:FinanceMovementInput!,$key:ID!){saveMovement(input:$input,idempotencyKey:$key)}'

async function user(name) {
  const client = new Client()
  const email = `finanzas-${name}-${randomUUID()}@example.test`
  await client.data('mutation($e:String!,$p:String!){registerUser(email:$e,password:$p,displayName:"Prueba Finanzas"){profile{id}}}', { e: email, p: password })
  await client.data('mutation($e:String!,$p:String!){login(email:$e,password:$p){profile{id}}}', { e: email, p: password })
  return client
}

const a = await user('a')
const b = await user('b')
let state = (await a.data(records)).financialRecords
assert.equal(state.categories.length, 9, 'categorías iniciales')
assert.equal(state.accounts.length, 0)
const expense = state.categories.find(item => item.type === 'gasto').id
console.log('1) Sesión iniciada y categorías iniciales listas')

await a.data(saveAccount, { input: { name: 'Corriente', type: 'corriente', icon: 'corriente', color: '#10B981', description: '', initialBalance: '100000' } })
await a.data(saveAccount, { input: { name: 'Efectivo', type: 'efectivo', icon: 'efectivo', color: '#60A5FA', description: '', initialBalance: '0' } })
state = (await a.data(records)).financialRecords
const [main, cash] = [state.accounts.find(item => item.name === 'Corriente'), state.accounts.find(item => item.name === 'Efectivo')]
console.log('2) Dos cuentas creadas')

await a.data(saveMovement, { key: randomUUID(), input: { type: 'gasto', accountId: main.id, amount: '15000', date: today, description: 'Supermercado', categoryId: expense, classification: 'necesario' } })
const tooMuch = await a.error(saveMovement, { key: randomUUID(), input: { type: 'transferencia', accountId: main.id, destinationId: cash.id, amount: '200000', date: today, description: '' } })
assert.equal(tooMuch.extensions.code, 'BAD_USER_INPUT')
assert.match(tooMuch.message, /insuficiente/)
await a.data(saveMovement, { key: randomUUID(), input: { type: 'transferencia', accountId: main.id, destinationId: cash.id, amount: '5000', date: today, description: '' } })
console.log(`3) Gasto y transferencia registrados; transferencia excesiva rechazada: "${tooMuch.message}"`)

await a.data('mutation($input:FinanceBudgetInput!){saveBudget(input:$input)}', { input: { categoryId: expense, period: today.slice(0, 7), limit: '20000', warningThreshold: 80, description: '' } })
await a.data('mutation($input:FinanceCommitmentInput!){saveCommitment(input:$input)}', { input: { type: 'pago', name: 'Luz', amount: '3000', accountId: main.id, categoryId: expense, dueDate: today, notes: '' } })
state = (await a.data(records)).financialRecords
const commitment = state.commitments[0]
await a.data('mutation($id:ID!,$d:String!,$v:String!){confirmCommitment(id:$id,effectiveDate:$d,expectedVersion:$v)}', { id: commitment.id, d: today, v: commitment.version })
console.log('4) Presupuesto creado y pago confirmado')

await a.data('mutation($input:FinanceSavingsGoalInput!,$acc:ID,$amt:String){saveSavingsGoal(input:$input,initialAccountId:$acc,initialAmount:$amt)}',
  { input: { name: 'Vacaciones', description: '', target: '50000', targetDate: '', template: 'viajes', icon: 'viajes', color: '#2DD4BF' }, acc: main.id, amt: '10000' })
state = (await a.data(records)).financialRecords
await a.data('mutation($input:FinanceReservationInput!){recordReservation(type:"liberacion",input:$input)}',
  { input: { goalId: state.savingsGoals[0].id, accountId: main.id, date: today, amount: '2000', description: '' } })
const spendReserved = await a.error(saveMovement, { key: randomUUID(), input: { type: 'transferencia', accountId: main.id, destinationId: cash.id, amount: '75000', date: today, description: '' } })
assert.match(spendReserved.message, /reservados/)
console.log('5) Meta de ahorro con aporte y liberación; el dinero reservado está protegido')

await a.data('mutation($input:FinanceAdjustmentInput!){adjustAccount(input:$input)}',
  { input: { accountId: cash.id, date: today, previousBalance: '5000', actualBalance: '4500', reason: 'Conteo de caja' } })
state = (await a.data(records)).financialRecords
assert.equal(state.movements.length, 3)
assert.ok(state.movements.some(item => item.commitmentId === commitment.id))
assert.equal(state.commitments[0].status, 'confirmado')
assert.equal(state.budgets.length, 1)
assert.deepEqual(state.reservations.map(item => item.type).sort(), ['aporte', 'liberacion'])
assert.equal(state.adjustments[0].difference, '-500')
console.log('6) Ajuste de saldo registrado y todos los datos se leen de vuelta')

const other = (await b.data(records, {}, { 'x-user-id': randomUUID() })).financialRecords
assert.equal(other.accounts.length, 0, 'otro usuario no ve las cuentas')
console.log('7) Otro usuario no ve nada ajeno, aunque envíe cabeceras falsas')

await a.data('mutation{logout}')
const closed = await a.error(records)
assert.equal(closed.extensions.code, 'UNAUTHENTICATED')
console.log('8) Tras cerrar sesión, las finanzas exigen iniciar sesión')
console.log('Finanzas de punta a punta: todo funcionó.')
