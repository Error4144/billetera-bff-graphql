import { Injectable, type OnModuleDestroy } from '@nestjs/common'
import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Agent, request } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { GraphQLError } from 'graphql'
import { readAssistantSettings } from './settings'

export type AssistantPreset = 'BALANCE' | 'SUMMARY'
const expectedTools: Record<AssistantPreset, string> = { BALANCE: 'get_balance', SUMMARY: 'get_financial_summary' }
const messages = {
  ASSISTANT_UNAVAILABLE: 'El asistente no está disponible. Intenta más tarde.',
  ASSISTANT_TIMEOUT: 'El asistente excedió el tiempo de espera. Intenta nuevamente.',
  ASSISTANT_QUOTA: 'Gemini alcanzó su cuota. Intenta más tarde.',
  ASSISTANT_BUSY: 'El asistente está atendiendo demasiadas consultas. Intenta más tarde.',
  ASSISTANT_REJECTED: 'Gemini rechazó la consulta.',
}
type FailureCode = keyof typeof messages
const failure = (code: FailureCode) => new GraphQLError(messages[code], { extensions: { code } })

export function syntheticToken(issuer: string, audience: string, key: KeyObject, now = Math.floor(Date.now() / 1000)) {
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url')
  const header = encode({ alg: 'ES256', typ: 'wallet-internal+jwt' })
  const payload = encode({ iss: issuer, aud: audience, sub: 'bff-synthetic', account_id: 'demo-account', scope: 'wallet:read', iat: now, exp: now + 30 })
  const content = header + '.' + payload
  return content + '.' + sign('sha256', Buffer.from(content), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
}

async function readAgentResponse(response: IncomingMessage): Promise<Record<string, unknown>> {
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > 8192) throw failure('ASSISTANT_UNAVAILABLE')
    chunks.push(buffer)
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw failure('ASSISTANT_UNAVAILABLE')
  return data as Record<string, unknown>
}

@Injectable()
export class AssistantGateway implements OnModuleDestroy {
  private readonly settings = readAssistantSettings(process.env)
  private readonly transport?: Agent
  private readonly signingKey?: KeyObject

  constructor() {
    if (!this.settings) return
    const { ca, cert, key, jwtKey } = this.settings
    this.transport = new Agent({ ca: readFileSync(ca), cert: readFileSync(cert), key: readFileSync(key),
      minVersion: 'TLSv1.3', rejectUnauthorized: true, keepAlive: true, maxSockets: 4 })
    this.signingKey = createPrivateKey(readFileSync(jwtKey))
    if (this.signingKey.asymmetricKeyType !== 'ec' || this.signingKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error('Se requiere una clave P-256 para el agente')
    }
  }

  async query(preset: AssistantPreset, deadline: number) {
    if (!this.settings || !this.transport || !this.signingKey) throw failure('ASSISTANT_UNAVAILABLE')
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw failure('ASSISTANT_TIMEOUT')
    const signal = AbortSignal.timeout(remaining)
    const { url, issuer, audience } = this.settings
    const body = JSON.stringify({ preset })
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(url, {
          method: 'POST', agent: this.transport, signal,
          headers: {
            Authorization: 'Bearer ' + syntheticToken(issuer, audience, this.signingKey!),
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          },
        }, resolve)
        req.on('error', reject)
        req.end(body)
      })
      if (response.statusCode === 504) { response.resume(); throw failure('ASSISTANT_TIMEOUT') }
      if (response.statusCode === 422) { response.resume(); throw failure('ASSISTANT_REJECTED') }
      if (response.statusCode === 429) {
        const { error } = await readAgentResponse(response)
        throw failure(error && typeof error === 'object' && 'code' in error && error.code === 'llm_quota' ? 'ASSISTANT_QUOTA' : 'ASSISTANT_BUSY')
      }
      if (response.statusCode !== 200) { response.resume(); throw failure('ASSISTANT_UNAVAILABLE') }
      const result = await readAgentResponse(response)
      if (result.source !== 'simulated' || result.llmSource !== 'real' || result.provider !== 'gemini' || result.currency !== 'CLP' ||
          typeof result.answer !== 'string' || !result.answer.trim() || result.answer.length > 4096 ||
          !Array.isArray(result.toolsUsed) || result.toolsUsed.length !== 1 || result.toolsUsed[0] !== expectedTools[preset]) {
        throw failure('ASSISTANT_UNAVAILABLE')
      }
      return { answer: result.answer, provider: 'GEMINI', simulated: true }
    } catch (error) {
      if (signal.aborted) throw failure('ASSISTANT_TIMEOUT')
      throw error instanceof GraphQLError ? error : failure('ASSISTANT_UNAVAILABLE')
    }
  }

  onModuleDestroy() { this.transport?.destroy() }
}
