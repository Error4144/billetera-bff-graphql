import { GraphQLError } from 'graphql'
import type { Context } from './auth.schema'
import type { AssistantGateway, AssistantPreset } from './assistant.gateway'
import { date, type Timestamp, type UsersGateway } from './users.gateway'

type AssistantConsent = { granted: boolean; version: string; updatedAt: Timestamp | null }
const publicConsent = (consent: AssistantConsent) => ({ ...consent, updatedAt: consent.updatedAt ? date(consent.updatedAt) : null })
const requireConsent = () => new GraphQLError('Autoriza el asistente antes de consultar.', { extensions: { code: 'ASSISTANT_CONSENT_REQUIRED' } })

function consentVersion(value: string) {
  if (!/^(0|[1-9]\d{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new GraphQLError('La versión del consentimiento es inválida.', { extensions: { code: 'BAD_USER_INPUT' } })
  }
  return value
}

export function createAssistantResolvers(
  users: Pick<UsersGateway, 'call'>,
  authorized: (ctx: Context, deadline?: number) => Promise<string>,
  agent?: Pick<AssistantGateway, 'query'>,
) {
  const read = (token: string, deadline?: number) => users.call<AssistantConsent>('getAssistantConsent', {}, token, deadline)
  return {
    Query: {
      assistantConsent: async (_: unknown, __: unknown, ctx: Context) => publicConsent(await read(await authorized(ctx))),
    },
    Mutation: {
      setAssistantConsent: async (_: unknown, args: { granted: boolean; expectedVersion: string }, ctx: Context) => {
        const token = await authorized(ctx)
        return publicConsent(await users.call<AssistantConsent>('setAssistantConsent',
          { granted: args.granted, expectedVersion: consentVersion(args.expectedVersion) }, token))
      },
      queryAssistant: async (_: unknown, { preset }: { preset: AssistantPreset }, ctx: Context) => {
        const deadline = Date.now() + 13_000
        const token = await authorized(ctx, deadline)
        const start = await read(token, deadline)
        if (!start.granted) throw requireConsent()
        if (!agent) throw new GraphQLError('El asistente no está disponible. Intenta más tarde.', { extensions: { code: 'ASSISTANT_UNAVAILABLE' } })
        const answer = await agent.query(preset, deadline - 500)
        const current = await read(token, deadline)
        if (!current.granted || current.version !== start.version) throw requireConsent()
        return answer
      },
    },
  }
}
