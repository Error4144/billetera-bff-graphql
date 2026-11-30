import { Global, Module } from '@nestjs/common'
import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo'
import { GraphQLModule } from '@nestjs/graphql'
import { UsersGateway } from './users.gateway'
import { NotificationsGateway } from './notifications.gateway'
import { TransactionsGateway } from './transactions.gateway'
import { AssistantGateway } from './assistant.gateway'
import { createResolvers, typeDefs, type HttpRequest, type HttpResponse } from './auth.schema'

export { readBffSettings } from './settings'

@Global()
@Module({ providers: [UsersGateway, NotificationsGateway, TransactionsGateway, AssistantGateway], exports: [UsersGateway, NotificationsGateway, TransactionsGateway, AssistantGateway] })
class UsersModule {}

@Module({
  imports: [UsersModule, GraphQLModule.forRootAsync<ApolloDriverConfig>({
    driver: ApolloDriver,
    imports: [UsersModule],
    inject: [UsersGateway, NotificationsGateway, TransactionsGateway, AssistantGateway],
    useFactory: (users: UsersGateway, notifications: NotificationsGateway, transactions: TransactionsGateway, assistant: AssistantGateway) => ({
      driver: ApolloDriver, path: '/graphql', typeDefs, resolvers: createResolvers(users, notifications, transactions, assistant),
      csrfPrevention: true, includeStacktraceInErrorResponses: false,
      context: ({ req, res }: { req: HttpRequest; res: HttpResponse }) => ({ req, res }),
    }),
  })],
})
export class AppModule {}
