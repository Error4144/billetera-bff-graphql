const assert = require('node:assert/strict')
const { generateKeyPairSync, verify } = require('node:crypto')
const { test } = require('node:test')
const { createResolvers } = require('../dist/auth.schema')
const { syntheticToken } = require('../dist/assistant.gateway')

test('authenticates through Usuarios and gates the agent before and after each consultation', async () => {
  const cookie = 'A'.repeat(43)
  const valid = { req: { headers: { cookie: 'session=' + cookie } }, res: { setHeader() {} } }
  let granted = false
  let version = '0'
  let revokeDuringQuery = false
  const calls = []
  const users = {
    auth: { cookieName: 'session', secure: false },
    async call(method, input, token) {
      assert.equal(token, cookie)
      if (method === 'validateSession') return { userId: 'real-internal-user', expiresAt: { seconds: '1800000000', nanos: 0 } }
      if (method === 'setAssistantConsent') {
        assert.equal(input.expectedVersion, version)
        granted = input.granted
        version = String(Number(version) + 1)
      }
      return { granted, version, updatedAt: null }
    },
  }
  const agent = { async query(preset) {
    calls.push(preset)
    if (revokeDuringQuery) { granted = false; version = '2' }
    return { answer: 'Dato de prueba', provider: 'GEMINI', simulated: true }
  } }
  const { Query, Mutation } = createResolvers(users, undefined, undefined, agent)
  const query = ctx => Mutation.queryAssistant(null, { preset: 'BALANCE' }, ctx)
  const code = expected => error => error.extensions.code === expected
  await assert.rejects(query({ req: { headers: {} }, res: valid.res }), code('UNAUTHENTICATED'))
  await assert.rejects(query(valid), code('ASSISTANT_CONSENT_REQUIRED'))
  assert.deepEqual(calls, [])
  await Mutation.setAssistantConsent(null, { granted: true, expectedVersion: '0' }, valid)
  assert.deepEqual(await Query.assistantConsent(null, null, valid), { granted: true, version: '1', updatedAt: null })
  assert.equal((await query(valid)).provider, 'GEMINI')
  revokeDuringQuery = true
  await assert.rejects(query(valid), code('ASSISTANT_CONSENT_REQUIRED'))
  await assert.rejects(query(valid), code('ASSISTANT_CONSENT_REQUIRED'))
  assert.deepEqual(calls, ['BALANCE', 'BALANCE'])
})

test('the internal JWT only contains the short-lived synthetic identity', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const [header, payload, signature] = syntheticToken('bff', 'agent', privateKey, 1234).split('.')
  const decode = segment => JSON.parse(Buffer.from(segment, 'base64url').toString())
  assert.deepEqual(decode(header), { alg: 'ES256', typ: 'wallet-internal+jwt' })
  assert.deepEqual(decode(payload), { iss: 'bff', aud: 'agent', sub: 'bff-synthetic', account_id: 'demo-account', scope: 'wallet:read', iat: 1234, exp: 1264 })
  assert.equal(verify('sha256', Buffer.from(header + '.' + payload), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true)
})
