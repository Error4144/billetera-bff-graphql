import { Injectable, type OnModuleDestroy } from '@nestjs/common'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { Client, credentials, loadPackageDefinition, Metadata, type ServiceError } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { GraphQLError } from 'graphql'
import { readBffSettings, readNotificationsSettings } from './settings'
import { graphError, type Timestamp } from './users.gateway'

export type Notification = { id: string; type: string; createdAt: Timestamp; readAt: Timestamp | null;
  budget: { budgetId: string; period: string; warningPercentage: number } | null;
  commitment: { commitmentId: string; dueDate: string; commitmentType: string } | null }
export type NotificationRule = { type: string; enabled: boolean; version: string; updatedAt: Timestamp | null;
  budget: { warningPercentage: number } | null; upcoming: { daysAhead: number } | null }
type DynamicClient = Client & Record<string, Function>

@Injectable()
export class NotificationsGateway implements OnModuleDestroy {
  private readonly client: DynamicClient
  constructor() {
    const tls = readNotificationsSettings(process.env)
    const definition = loadSync(resolve('proto/billetera/notificaciones/v1/notificaciones.proto'), { longs: String, enums: String, defaults: true, oneofs: true })
    const api = loadPackageDefinition(definition) as unknown as { billetera: { notificaciones: { v1: { NotificationsService: new(address: string, creds: ReturnType<typeof credentials.createSsl>) => DynamicClient } } } }
    this.client = new api.billetera.notificaciones.v1.NotificationsService(readBffSettings(process.env).grpc.notificaciones,
      credentials.createSsl(readFileSync(tls.ca), readFileSync(tls.key), readFileSync(tls.cert)))
  }
  call<T>(method: string, request: object, owner: string): Promise<T> {
    if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(owner)) {
      throw new GraphQLError('No se pudo validar la identidad.', { extensions: { code: 'INTERNAL_SERVER_ERROR' } })
    }
    const metadata = new Metadata()
    metadata.set('x-user-id', owner)
    metadata.set('x-correlation-id', randomUUID())
    return new Promise((resolve, reject) => this.client[method](request, metadata, { deadline: Date.now() + 6000 }, (error: ServiceError | null, response: T) => error ? reject(graphError(error)) : resolve(response)))
  }
  onModuleDestroy() { this.client.close() }
}
