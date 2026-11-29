import { GraphQLError } from 'graphql'
import { date } from './users.gateway'
import { type NotificationsGateway, type Notification, type NotificationRule } from './notifications.gateway'
import type { Context } from './auth.schema'

export function nonnegativeVersion(value: string) {
  if (!/^(0|[1-9]\d{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) invalid()
  return value
}
function invalid(): never { throw new GraphQLError('Revisa los parámetros de notificaciones.', { extensions: { code: 'BAD_USER_INPUT' } }) }
function notification(item: Notification) {
  return { ...item, createdAt: date(item.createdAt), readAt: item.readAt ? date(item.readAt) : null,
    budget: item.budget ?? null, commitment: item.commitment ?? null }
}
function rule(item: NotificationRule) {
  return { type: item.type, enabled: item.enabled, version: item.version, updatedAt: item.updatedAt ? date(item.updatedAt) : null,
    warningPercentage: item.budget?.warningPercentage ?? null, daysAhead: item.upcoming?.daysAhead ?? null }
}
type RuleInput = { type: string; enabled: boolean; expectedVersion: string; warningPercentage?: number | null; daysAhead?: number | null }
export function ruleRequest(input: RuleInput) {
  const { type, enabled, warningPercentage, daysAhead } = input
  const expectedVersion = nonnegativeVersion(input.expectedVersion)
  const base = { type, enabled, expectedVersion }
  if (type === 'PRESUPUESTO_UMBRAL') {
    if (daysAhead != null || !Number.isInteger(warningPercentage) || warningPercentage! < 1 || warningPercentage! > 100) invalid()
    return { ...base, budget: { warningPercentage } }
  }
  if (type === 'VENCIMIENTO_PROXIMO') {
    if (warningPercentage != null || !Number.isInteger(daysAhead) || daysAhead! < 0 || daysAhead! > 30) invalid()
    return { ...base, upcoming: { daysAhead } }
  }
  if (type !== 'PAGO_VENCIDO' || warningPercentage != null || daysAhead != null) invalid()
  return { ...base, overdue: {} }
}
export function createNotificationResolvers(gateway: NotificationsGateway, owner: (ctx: Context) => Promise<string>) {
  return {
    Query: {
      notifications: async (_: unknown, args: { pageSize?: number | null; cursor?: string | null; unreadOnly?: boolean | null }, ctx: Context) => {
        const user = await owner(ctx)
        const pageSize = args.pageSize ?? 20
        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || (args.cursor?.length ?? 0) > 512) invalid()
        const result = await gateway.call<{ items: Notification[]; nextCursor: string }>('listNotifications', { pageSize, cursor: args.cursor ?? '', unreadOnly: args.unreadOnly ?? false }, user)
        return { items: result.items.map(notification), nextCursor: result.nextCursor || null }
      },
      unreadNotificationCount: async (_: unknown, __: unknown, ctx: Context) => {
        const result = await gateway.call<{ count: string }>('getUnreadCount', {}, await owner(ctx))
        return result.count
      },
      notificationRules: async (_: unknown, __: unknown, ctx: Context) => {
        const result = await gateway.call<{ items: NotificationRule[] }>('listNotificationRules', {}, await owner(ctx))
        return result.items.map(rule)
      },
    },
    Mutation: {
      markNotificationRead: async (_: unknown, args: { id: string }, ctx: Context) => {
        const user = await owner(ctx)
        if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(args.id)) invalid()
        return notification(await gateway.call<Notification>('markNotificationRead', { notificationId: args.id }, user))
      },
      updateNotificationRule: async (_: unknown, args: { input: RuleInput }, ctx: Context) => {
        const user = await owner(ctx)
        return rule(await gateway.call<NotificationRule>('updateNotificationRule', ruleRequest(args.input), user))
      },
    },
  }
}
