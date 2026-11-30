import { Injectable, type OnModuleDestroy } from '@nestjs/common'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { Client, credentials, loadPackageDefinition, Metadata, status, type ServiceError } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { GraphQLError } from 'graphql'
import { readBffSettings, readTransactionsSettings } from './settings'

type DynamicClient = Client & Record<string, Function>

// Mensajes de ms-transacciones: están en español, pensados para el usuario y sin
// datos internos, así que se muestran tal cual para errores de validación y estado.
const visible: Record<number, string> = {
  [status.INVALID_ARGUMENT]: 'BAD_USER_INPUT', [status.FAILED_PRECONDITION]: 'FAILED_PRECONDITION',
  [status.ALREADY_EXISTS]: 'CONFLICT', [status.NOT_FOUND]: 'NOT_FOUND',
}
const hidden: Record<number, [string, string]> = {
  [status.UNAUTHENTICATED]: ['UNAUTHENTICATED', 'Credenciales incorrectas o sesión vencida.'],
  [status.PERMISSION_DENIED]: ['FORBIDDEN', 'Operación no autorizada.'],
  [status.UNAVAILABLE]: ['SERVICE_UNAVAILABLE', 'El servicio de finanzas no está disponible temporalmente.'],
  [status.DEADLINE_EXCEEDED]: ['SERVICE_UNAVAILABLE', 'El servicio de finanzas no está disponible temporalmente.'],
}

export function financeError(error: ServiceError): GraphQLError {
  if (error.code === status.ALREADY_EXISTS && typeof error.details === 'string' && error.details.length <= 300 && /^IDEMPOTENCY_(CONFLICT|LEGACY_KEY): /.test(error.details)) {
    const [code, message] = error.details.split(': ', 2)
    return new GraphQLError(message, { extensions: { code } })
  }
  const code = visible[error.code]
  if (code && typeof error.details === 'string' && error.details.length > 0 && error.details.length <= 300) {
    return new GraphQLError(error.details, { extensions: { code } })
  }
  const [fallback, message] = hidden[error.code] ?? ['INTERNAL_SERVER_ERROR', 'No se pudo completar la operación.']
  return new GraphQLError(message, { extensions: { code: fallback } })
}

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i

// Si el BFF no tiene configurados los certificados de Transacciones, el resto del
// BFF sigue funcionando y las operaciones financieras responden "no disponible".
@Injectable()
export class TransactionsGateway implements OnModuleDestroy {
  private readonly client?: DynamicClient
  constructor() {
    const tls = readTransactionsSettings(process.env)
    if (!tls) return
    const definition = loadSync(resolve('proto/billetera/transacciones/v1/transacciones.proto'), { longs: String, enums: String, defaults: true, oneofs: true })
    const api = loadPackageDefinition(definition) as unknown as { billetera: { transacciones: { v1: { FinanceService: new(address: string, creds: ReturnType<typeof credentials.createSsl>) => DynamicClient } } } }
    let creds: ReturnType<typeof credentials.createSsl>
    try {
      creds = credentials.createSsl(readFileSync(tls.ca), readFileSync(tls.key), readFileSync(tls.cert))
    } catch {
      console.warn('No se pudieron leer los certificados de Transacciones; las finanzas quedan desactivadas.')
      return
    }
    this.client = new api.billetera.transacciones.v1.FinanceService(readBffSettings(process.env).grpc.transacciones, creds)
  }
  get available() { return Boolean(this.client) }
  call<T>(method: string, request: object, owner: string): Promise<T> {
    if (!this.client) {
      return Promise.reject(new GraphQLError('Las finanzas aún no están conectadas en este entorno.', { extensions: { code: 'SERVICE_UNAVAILABLE' } }))
    }
    if (!UUID.test(owner)) {
      return Promise.reject(new GraphQLError('No se pudo validar la identidad.', { extensions: { code: 'INTERNAL_SERVER_ERROR' } }))
    }
    const metadata = new Metadata()
    metadata.set('x-user-id', owner)
    metadata.set('x-correlation-id', randomUUID())
    return new Promise((resolve, reject) => this.client![method](request, metadata, { deadline: Date.now() + 8000 },
      (error: ServiceError | null, response: T) => error ? reject(financeError(error)) : resolve(response)))
  }
  onModuleDestroy() { this.client?.close() }
}
