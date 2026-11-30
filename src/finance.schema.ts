import { randomUUID } from 'node:crypto'
import { GraphQLError } from 'graphql'
import { date, type Timestamp } from './users.gateway'
import type { TransactionsGateway } from './transactions.gateway'
import type { Context } from './auth.schema'

// Traducción entre el vocabulario del frontend y los enums de ms-transacciones.
function mapping(pairs: Record<string, string>) {
  const back = Object.fromEntries(Object.entries(pairs).map(([front, proto]) => [proto, front]))
  return {
    toProto(value: unknown) {
      const result = typeof value === 'string' ? pairs[value] : undefined
      if (!result) invalid()
      return result
    },
    toFront(value: string) { return back[value] ?? '' },
  }
}
const accountType = mapping({ efectivo: 'ACCOUNT_TYPE_CASH', corriente: 'ACCOUNT_TYPE_CHECKING', vista: 'ACCOUNT_TYPE_VISTA', ahorro: 'ACCOUNT_TYPE_SAVINGS', digital: 'ACCOUNT_TYPE_DIGITAL', otra: 'ACCOUNT_TYPE_OTHER' })
const recordStatus = mapping({ activa: 'RECORD_STATUS_ACTIVE', archivada: 'RECORD_STATUS_ARCHIVED' })
const categoryType = mapping({ ingreso: 'CATEGORY_TYPE_INCOME', gasto: 'CATEGORY_TYPE_EXPENSE' })
const movementType = mapping({ gasto: 'MOVEMENT_TYPE_EXPENSE', ingreso: 'MOVEMENT_TYPE_INCOME', transferencia: 'MOVEMENT_TYPE_TRANSFER' })
const classification = mapping({ automatica: 'MICRO_EXPENSE_CLASSIFICATION_AUTOMATIC', necesario: 'MICRO_EXPENSE_CLASSIFICATION_NECESSARY', prescindible: 'MICRO_EXPENSE_CLASSIFICATION_DISPENSABLE', excluido: 'MICRO_EXPENSE_CLASSIFICATION_EXCLUDED' })
const commitmentType = mapping({ cobro: 'COMMITMENT_TYPE_RECEIPT', pago: 'COMMITMENT_TYPE_PAYMENT' })
const commitmentStatus = mapping({ pendiente: 'COMMITMENT_STATUS_PENDING', confirmado: 'COMMITMENT_STATUS_CONFIRMED', cancelado: 'COMMITMENT_STATUS_CANCELLED' })
const goalStatus = mapping({ 'en-progreso': 'SAVINGS_GOAL_STATUS_IN_PROGRESS', pausada: 'SAVINGS_GOAL_STATUS_PAUSED', alcanzada: 'SAVINGS_GOAL_STATUS_REACHED', finalizada: 'SAVINGS_GOAL_STATUS_FINISHED', cancelada: 'SAVINGS_GOAL_STATUS_CANCELLED' })
const goalAction = mapping({ pausar: 'SAVINGS_GOAL_ACTION_PAUSE', reactivar: 'SAVINGS_GOAL_ACTION_RESUME', finalizar: 'SAVINGS_GOAL_ACTION_FINISH', cancelar: 'SAVINGS_GOAL_ACTION_CANCEL' })
const operationType = mapping({ aporte: 'SAVINGS_OPERATION_TYPE_CONTRIBUTION', liberacion: 'SAVINGS_OPERATION_TYPE_RELEASE' })

function invalid(): never { throw new GraphQLError('Revisa los datos ingresados.', { extensions: { code: 'BAD_USER_INPUT' } }) }

// Enteros como texto decimal exacto (CLP sin decimales, versiones int64).
export function integerText(value: unknown, { allowNegative = false, allowZero = true } = {}) {
  if (typeof value !== 'string' || !(allowNegative ? /^-?(0|[1-9]\d{0,17})$/ : /^(0|[1-9]\d{0,17})$/).test(value)) invalid()
  if (!allowZero && value === '0') invalid()
  return value
}
const version = (value: unknown) => integerText(value, { allowZero: false })
const optionalId = (value: unknown) => (typeof value === 'string' && value ? value : '')
const key = (value: unknown) => (typeof value === 'string' && value ? value : randomUUID())
function movementKey(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value)) {
    throw new GraphQLError('El alta de movimientos requiere una clave de idempotencia UUID estable.', { extensions: { code: 'BAD_USER_INPUT' } })
  }
  return value
}
const stamp = (value: Timestamp | null | undefined) => (value ? date(value) : null)
const text = (value: string) => value || null

type Raw = Record<string, any>

const pageSize = 100
const maxPages = 50
const snapshotIncomplete = () => new GraphQLError('El historial cambió o quedó incompleto durante la consulta. Vuelve a cargarlo.', {
  extensions: { code: 'FINANCIAL_RECORDS_INCOMPLETE' },
})

async function all(fetch: (pageToken: string) => Promise<{ items: Raw[]; next?: string; total: number }>) {
  const items: Raw[] = []
  const ids = new Set<string>()
  const tokens = new Set<string>()
  let total: number | undefined
  let token = ''
  for (let page = 0; page < maxPages; page++) {
    const result = await fetch(token)
    if (!Number.isSafeInteger(result.total) || result.total < 0 || (total !== undefined && total !== result.total)) {
      throw snapshotIncomplete()
    }
    total = result.total
    if (total > pageSize * maxPages) break
    for (const item of result.items) {
      if (typeof item.id !== 'string' || ids.has(item.id)) throw snapshotIncomplete()
      ids.add(item.id)
    }
    items.push(...result.items)
    if (items.length > total) throw snapshotIncomplete()
    if (!result.next) {
      if (items.length !== total) throw snapshotIncomplete()
      return items
    }
    if (!result.items.length || items.length === total || tokens.has(result.next)) throw snapshotIncomplete()
    tokens.add(result.next)
    token = result.next
  }
  throw new GraphQLError('El historial excede el límite de la consulta completa. No se calcularon saldos parciales.', {
    extensions: { code: 'FINANCIAL_RECORDS_LIMIT' },
  })
}

export function createFinanceResolvers(gateway: TransactionsGateway, owner: (ctx: Context) => Promise<string>) {
  const run = async (ctx: Context, method: string, request: object) => {
    await gateway.call(method, request, await owner(ctx))
    return true
  }
  return {
    Query: {
      financialRecords: async (_: unknown, __: unknown, ctx: Context) => {
        const user = await owner(ctx)
        const call = <T>(method: string, request: object) => gateway.call<T>(method, request, user)
        const list = (method: string, field: string) => all(async pageToken => {
          const result = await call<Raw>(method, { page: { pageSize, pageToken } })
          return { items: result[field] ?? [], next: result.nextPageToken, total: result.total }
        })
        const [categories, accounts, movements, adjustments, budgets, commitments, goals, reservations] = await Promise.all([
          call<Raw>('ListCategories', {}).then(r => (r.categories ?? []) as Raw[]),
          list('ListAccounts', 'accounts'),
          list('ListMovements', 'movements'),
          list('ListAccountAdjustments', 'adjustments'),
          call<Raw>('ListBudgets', {}).then(r => (r.budgets ?? []) as Raw[]),
          list('ListCommitments', 'commitments'),
          call<Raw>('ListSavingsGoals', {}).then(r => (r.goals ?? []) as Raw[]),
          list('ListSavingsOperations', 'operations'),
        ])
        return {
          categories: categories.map(c => ({ id: c.id, name: c.name, type: categoryType.toFront(c.type), icon: c.icon, color: c.color, description: c.description,
            status: recordStatus.toFront(c.status), builtIn: c.builtIn, inUse: c.inUse, createdAt: stamp(c.createdAt), version: c.version })),
          accounts: accounts.map(a => ({ id: a.id, name: a.name, type: accountType.toFront(a.type), icon: a.icon, color: a.color, description: a.description,
            initialBalance: a.initialBalance, currency: a.currency, openedOn: a.openedOn, createdAt: stamp(a.createdAt), status: recordStatus.toFront(a.status), version: a.version })),
          movements: movements.map(m => ({ id: m.id, type: movementType.toFront(m.type), accountId: m.accountId, amount: m.amount, date: m.date, description: m.description,
            categoryId: text(m.categoryId), destinationId: text(m.destinationId),
            classification: m.type === 'MOVEMENT_TYPE_EXPENSE' ? classification.toFront(m.classification) || 'automatica' : null,
            commitmentId: text(m.commitmentId), version: m.version })),
          adjustments: adjustments.map(a => ({ id: a.id, accountId: a.accountId, date: a.date, reason: a.reason,
            previousBalance: a.previousBalance, actualBalance: a.actualBalance, difference: a.difference })),
          budgets: budgets.map(b => ({ id: b.id, categoryId: b.categoryId, period: b.period, limit: b.limit, warningThreshold: b.warningThreshold,
            description: b.description, version: b.version })),
          commitments: commitments.map(c => ({ id: c.id, type: commitmentType.toFront(c.type), name: c.name, amount: c.amount, accountId: c.accountId,
            categoryId: c.categoryId, dueDate: c.dueDate, originalDueDate: text(c.originalDueDate), notes: c.notes, status: commitmentStatus.toFront(c.status),
            createdAt: stamp(c.createdAt), effectiveDate: text(c.effectiveDate), confirmedAt: stamp(c.confirmedAt), movementId: text(c.movementId),
            cancelledAt: stamp(c.cancelledAt), version: c.version })),
          savingsGoals: goals.map(g => ({ id: g.id, name: g.name, description: g.description, target: g.target, targetDate: g.targetDate,
            monthlyPlan: g.monthlyPlan && g.monthlyPlan !== '0' ? g.monthlyPlan : null, template: g.template, icon: g.icon, color: g.color,
            status: goalStatus.toFront(g.status), createdOn: g.createdOn, createdAt: stamp(g.createdAt), reachedOn: text(g.reachedOn),
            closedOn: text(g.closedOn), version: g.version })),
          reservations: reservations.map(o => ({ id: o.id, goalId: o.goalId, accountId: o.accountId, type: operationType.toFront(o.type),
            date: o.date, amount: o.amount, description: o.description, recordedAt: stamp(o.recordedAt) })),
        }
      },
    },
    Mutation: {
      saveCategory: async (_: unknown, args: { input: Raw; id?: string | null; expectedVersion?: string | null }, ctx: Context) => {
        const { input } = args
        const base = { name: input.name, icon: input.icon, color: input.color, description: input.description }
        return args.id
          ? run(ctx, 'UpdateCategory', { ...base, id: args.id, expectedVersion: version(args.expectedVersion) })
          : run(ctx, 'CreateCategory', { ...base, type: categoryType.toProto(input.type) })
      },
      changeCategory: async (_: unknown, args: { id: string; action: string; expectedVersion: string }, ctx: Context) => {
        const expectedVersion = version(args.expectedVersion)
        if (args.action === 'delete') return run(ctx, 'DeleteCategory', { id: args.id, expectedVersion })
        if (args.action !== 'archive' && args.action !== 'restore') invalid()
        return run(ctx, 'ChangeCategoryStatus', { id: args.id, expectedVersion, status: args.action === 'archive' ? 'RECORD_STATUS_ARCHIVED' : 'RECORD_STATUS_ACTIVE' })
      },
      saveMovement: async (_: unknown, args: { input: Raw; id?: string | null; expectedVersion?: string | null; idempotencyKey?: string | null }, ctx: Context) => {
        const { input } = args
        const type = movementType.toProto(input.type)
        const body = {
          type, accountId: input.accountId, amount: integerText(input.amount, { allowZero: false }), date: input.date, description: input.description,
          categoryId: optionalId(input.categoryId), destinationId: optionalId(input.destinationId),
          classification: type === 'MOVEMENT_TYPE_EXPENSE' && input.classification ? classification.toProto(input.classification) : 'MICRO_EXPENSE_CLASSIFICATION_UNSPECIFIED',
        }
        return args.id
          ? run(ctx, 'UpdateMovement', { ...body, id: args.id, expectedVersion: version(args.expectedVersion) })
          : run(ctx, 'CreateMovement', { ...body, idempotencyKey: movementKey(args.idempotencyKey) })
      },
      removeMovement: async (_: unknown, args: { id: string; expectedVersion: string }, ctx: Context) =>
        run(ctx, 'DeleteMovement', { id: args.id, expectedVersion: version(args.expectedVersion) }),
      classifyExpenses: async (_: unknown, args: { ids: string[]; classification: string }, ctx: Context) =>
        run(ctx, 'ClassifyMicroExpenses', { movementIds: args.ids, classification: classification.toProto(args.classification) }),
      saveAccount: async (_: unknown, args: { input: Raw; id?: string | null; expectedVersion?: string | null }, ctx: Context) => {
        const { input } = args
        const base = { name: input.name, type: accountType.toProto(input.type), icon: input.icon, color: input.color, description: input.description }
        return args.id
          ? run(ctx, 'UpdateAccount', { ...base, id: args.id, expectedVersion: version(args.expectedVersion) })
          : run(ctx, 'CreateAccount', { ...base, initialBalance: integerText(input.initialBalance) })
      },
      setAccountStatus: async (_: unknown, args: { id: string; status: string; expectedVersion: string }, ctx: Context) =>
        run(ctx, 'ChangeAccountStatus', { id: args.id, expectedVersion: version(args.expectedVersion), status: recordStatus.toProto(args.status) }),
      removeAccount: async (_: unknown, args: { id: string; expectedVersion: string }, ctx: Context) =>
        run(ctx, 'DeleteAccount', { id: args.id, expectedVersion: version(args.expectedVersion) }),
      adjustAccount: async (_: unknown, args: { input: Raw; idempotencyKey?: string | null }, ctx: Context) =>
        run(ctx, 'AdjustAccountBalance', {
          accountId: args.input.accountId, date: args.input.date, reason: args.input.reason,
          actualBalance: integerText(args.input.actualBalance, { allowNegative: true }),
          previousBalance: integerText(args.input.previousBalance, { allowNegative: true }), idempotencyKey: key(args.idempotencyKey),
        }),
      saveBudget: async (_: unknown, args: { input: Raw; id?: string | null; expectedVersion?: string | null }, ctx: Context) => {
        const { input } = args
        const limit = integerText(input.limit, { allowZero: false })
        return args.id
          ? run(ctx, 'UpdateBudget', { id: args.id, expectedVersion: version(args.expectedVersion), limit, warningThreshold: input.warningThreshold, description: input.description })
          : run(ctx, 'CreateBudget', { categoryId: input.categoryId, period: input.period, limit, warningThreshold: input.warningThreshold, description: input.description })
      },
      removeBudget: async (_: unknown, args: { id: string; expectedVersion: string }, ctx: Context) =>
        run(ctx, 'DeleteBudget', { id: args.id, expectedVersion: version(args.expectedVersion) }),
      duplicateBudgets: async (_: unknown, args: { ids: string[]; period: string; idempotencyKey?: string | null }, ctx: Context) =>
        run(ctx, 'DuplicateBudgets', { budgetIds: args.ids, targetPeriod: args.period, idempotencyKey: key(args.idempotencyKey) }),
      saveCommitment: async (_: unknown, args: { input: Raw; id?: string | null; expectedVersion?: string | null }, ctx: Context) => {
        const { input } = args
        const base = { name: input.name, amount: integerText(input.amount, { allowZero: false }), accountId: input.accountId,
          categoryId: input.categoryId, dueDate: input.dueDate, notes: input.notes }
        return args.id
          ? run(ctx, 'UpdateCommitment', { ...base, id: args.id, expectedVersion: version(args.expectedVersion) })
          : run(ctx, 'CreateCommitment', { ...base, type: commitmentType.toProto(input.type) })
      },
      confirmCommitment: async (_: unknown, args: { id: string; effectiveDate: string; expectedVersion: string; idempotencyKey?: string | null }, ctx: Context) =>
        run(ctx, 'ConfirmCommitment', { id: args.id, effectiveDate: args.effectiveDate, expectedVersion: version(args.expectedVersion), idempotencyKey: key(args.idempotencyKey) }),
      cancelCommitment: async (_: unknown, args: { id: string; expectedVersion: string }, ctx: Context) =>
        run(ctx, 'CancelCommitment', { id: args.id, expectedVersion: version(args.expectedVersion) }),
      saveSavingsGoal: async (_: unknown, args: { input: Raw; id?: string | null; expectedVersion?: string | null; initialAccountId?: string | null; initialAmount?: string | null; idempotencyKey?: string | null }, ctx: Context) => {
        const { input } = args
        const base = { name: input.name, description: input.description, target: integerText(input.target, { allowZero: false }),
          targetDate: input.targetDate, monthlyPlan: input.monthlyPlan ? integerText(input.monthlyPlan) : '0', icon: input.icon, color: input.color }
        if (args.id) return run(ctx, 'UpdateSavingsGoal', { ...base, id: args.id, expectedVersion: version(args.expectedVersion) })
        return run(ctx, 'CreateSavingsGoal', { ...base, template: input.template, initialAccountId: optionalId(args.initialAccountId),
          initialAmount: args.initialAmount ? integerText(args.initialAmount) : '0', idempotencyKey: key(args.idempotencyKey) })
      },
      recordReservation: async (_: unknown, args: { type: string; input: Raw; idempotencyKey?: string | null }, ctx: Context) => {
        const method = operationType.toProto(args.type) === 'SAVINGS_OPERATION_TYPE_CONTRIBUTION' ? 'ReserveSavings' : 'ReleaseSavings'
        return run(ctx, method, { goalId: args.input.goalId, accountId: args.input.accountId, date: args.input.date,
          amount: integerText(args.input.amount, { allowZero: false }), description: args.input.description, idempotencyKey: key(args.idempotencyKey) })
      },
      changeSavingsGoalStatus: async (_: unknown, args: { id: string; action: string; expectedVersion: string }, ctx: Context) =>
        run(ctx, 'ChangeSavingsGoalStatus', { id: args.id, expectedVersion: version(args.expectedVersion), action: goalAction.toProto(args.action) }),
    },
  }
}
