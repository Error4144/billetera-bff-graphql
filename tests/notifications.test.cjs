const { test } = require('node:test')
const assert = require('node:assert/strict')
const { GraphQLError, buildSchema } = require('graphql')
const { createResolvers, typeDefs } = require('../dist/auth.schema')
const { nonnegativeVersion, ruleRequest } = require('../dist/notifications.schema')
const { graphError } = require('../dist/users.gateway')
const { status } = require('@grpc/grpc-js')
const owner = '11111111-1111-4111-8111-111111111111'
const stamp = { seconds: '1795878000', nanos: 0 }
function setup(authenticate) {
  const calls = []
  const users = { auth: { cookieName: 'billetera_session', secure: false }, call: authenticate ?? (async () => ({ userId: owner, expiresAt: stamp })) }
  const notifications = { async call(method, request, user) { calls.push({ method, request, user }); return { count: '9007199254740993' } } }
  const context = { req: { headers: { cookie: 'billetera_session=' + 'A'.repeat(43), 'x-user-id': 'attacker', 'x-correlation-id': 'attacker' } }, res: { setHeader() {} } }
  return { calls, context, resolvers: createResolvers(users,notifications) }
}
test('schema exposes five operations and never accepts public owner identity', () => {
  const schema = buildSchema(typeDefs)
  assert.ok(schema.getQueryType().getFields().notifications)
  assert.ok(schema.getMutationType().getFields().updateNotificationRule)
  assert.ok(!schema.getQueryType().getFields().notifications.args.some(argument => argument.name === 'usuarioId'))
})
test('notification ownership comes from ValidateSession, never browser headers; counts remain exact', async () => {
  const { calls, context, resolvers } = setup()
  assert.equal(await resolvers.Query.unreadNotificationCount(null,{},context),'9007199254740993')
  assert.equal(calls[0].user,owner)
  assert.deepEqual(calls[0].request,{})
})
test('expired session blocks notifications before any downstream call', async () => {
  const { calls, context, resolvers } = setup(async () => { throw new GraphQLError('Expired',{ extensions: { code: 'UNAUTHENTICATED' } }) })
  await assert.rejects(() => resolvers.Query.unreadNotificationCount(null,{},context), error => error.extensions.code === 'UNAUTHENTICATED')
  assert.equal(calls.length,0)
})
test('virtual default version zero, bounds and matching oneof are enforced', () => {
  assert.equal(nonnegativeVersion('0'),'0')
  assert.equal(nonnegativeVersion('9007199254740993'),'9007199254740993')
  for (const value of ['-1','00','1.5','9223372036854775808']) assert.throws(() => nonnegativeVersion(value))
  const base = { type:'VENCIMIENTO_PROXIMO',enabled:true,expectedVersion:'0',daysAhead:0 }
  assert.deepEqual(ruleRequest(base).upcoming,{ daysAhead:0 })
  assert.throws(() => ruleRequest({ ...base, daysAhead:31 }))
  assert.throws(() => ruleRequest({ ...base, warningPercentage:80 }))
  assert.deepEqual(ruleRequest({ type:'PAGO_VENCIDO',enabled:false,expectedVersion:'1' }).overdue,{})
  assert.equal(graphError({ code:status.NOT_FOUND,details:'private SQL' }).extensions.code,'NOT_FOUND')
})
