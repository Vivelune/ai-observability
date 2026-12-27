import { Module } from "@nestjs/common";
import { createClient } from "@clickhouse/client";
import { loadQueryConfig, type QueryConfig } from "./config";
import { PgCachedApiKeyStore, TenantAuthGuard } from "./auth.guard";
import { QueryController } from "./query.controller";
import { QueryService } from "./query.service";
import { AUTH_STORE, CLICKHOUSE_CLIENT, QUERY_CONFIG, QUERY_SERVICE } from "./tokens";

@Module({
  controllers: [QueryController],
  providers: [
    { provide: QUERY_CONFIG, useFactory: () => loadQueryConfig() },
    {
      provide: AUTH_STORE,
      useFactory: (config: QueryConfig) =>
        new PgCachedApiKeyStore(config.databaseUrl, config.keyCacheTtlMs),
      inject: [QUERY_CONFIG],
    },
    {
      provide: CLICKHOUSE_CLIENT,
      useFactory: (config: QueryConfig) =>
        createClient({
          url: config.clickhouseUrl,
          database: config.clickhouseDb,
          username: config.clickhouseUser,
          password: config.clickhousePassword,
        }),
      inject: [QUERY_CONFIG],
    },
    {
      provide: QUERY_SERVICE,
      useClass: QueryService,
    },
    TenantAuthGuard,
  ],
})
export class AppModule {}
