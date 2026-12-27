
import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import cors from "cors";
import { AppModule } from "./app.module";
import { loadQueryConfig } from "./config";

async function bootstrap(): Promise<void> {
  const logger = new Logger("QueryAPI");
  const config = loadQueryConfig();

  const app = await NestFactory.create(AppModule);

  // Enable graceful shutdown when the process receives SIGTERM or SIGINT.
  app.enableShutdownHooks();

  // Configure browser access for the frontend.
  const allowedOrigins = config.corsOrigin
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: allowedOrigins,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Authorization",
        "X-API-Key",
        "Content-Type",
      ],
    }),
  );

  await app.listen(config.port);

  logger.log(`Query API listening on port ${config.port}`);
}

bootstrap().catch((error: unknown) => {
  Logger.error(
    error instanceof Error ? error.stack : String(error),
    "QueryAPI",
  );

  process.exitCode = 1;
});
