
import { createHash } from "node:crypto";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import type { ClickHouseClient } from "@clickhouse/client";
import type { EvaluationJob } from "./evaluation-queue";
import type { Config } from "./config";
import { Evaluator } from "./evaluator";
import type { Logger } from "./logger";

interface EvaluationSpan {
  span_id: string;
  input: string;
  output: string;
}

interface EventPublisher {
  publishEvent(event: Record<string, unknown>): Promise<void>;
}

function deterministicUuid(value: string): string {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);

  // Set UUID version 5 and RFC 4122 variant bits.
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString("hex");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function createEvaluationWorker(
  redisUrl: string,
  clickhouse: ClickHouseClient,
  evaluator: Pick<Evaluator, "evaluate">,
  publisher: EventPublisher,
  config: Config,
  logger: Logger,
) {
  const connection = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
  });

  const worker = new Worker<EvaluationJob>(
    "trace-evaluations",
    async (job) => {
      const { tenant_id, trace_id, eval_name } = job.data;

      logger.info("evaluation started", {
        tenant_id,
        trace_id,
        eval_name,
        job_id: job.id,
      });

      const result = await clickhouse.query({
        query: `
          SELECT
            span_id,
            input,
            output
          FROM spans FINAL
          WHERE tenant_id = {tenant_id:String}
            AND trace_id = {trace_id:UUID}
            AND type = 'llm'
            AND end_time IS NOT NULL
            AND input != ''
            AND output != ''
          ORDER BY start_time DESC
          LIMIT 1
        `,
        query_params: {
          tenant_id,
          trace_id,
        },
        format: "JSONEachRow",
      });

      const spans = await result.json<EvaluationSpan>();
      const span = spans[0];

      if (!span) {
        throw new Error(
          "No completed LLM span with input and output was found for this trace",
        );
      }

      const evaluation = await evaluator.evaluate({
        input: span.input,
        output: span.output,
      });

      const stableKey = `${tenant_id}:${trace_id}:${eval_name}`;
      const evalId = deterministicUuid(`eval:${stableKey}`);
      const eventId = deterministicUuid(`event:${stableKey}`);
      const now = new Date().toISOString();

      await publisher.publishEvent({
        schema_version: "0.1",
        event_id: eventId,
        sent_at: now,
        event_type: "eval_result",
        tenant_id,
        received_at: now,
        data: {
          eval_id: evalId,
          trace_id,
          span_id: span.span_id,
          name: eval_name,
          score: evaluation.score,
          reasoning: evaluation.reasoning,
          judge_model: config.evalModel,
        },
      });

      logger.info("evaluation completed", {
        tenant_id,
        trace_id,
        eval_name,
        score: evaluation.score,
        job_id: job.id,
      });
    },
    {
      connection,
      concurrency: 1,
    },
  );

  worker.on("failed", (job, error) => {
    logger.error("evaluation job failed", {
      job_id: job?.id,
      tenant_id: job?.data.tenant_id,
      trace_id: job?.data.trace_id,
      error: error.message,
    });
  });

  worker.on("error", (error) => {
    logger.error("evaluation worker error", {
      error: error.message,
    });
  });

  async function close(): Promise<void> {
    await worker.close();
    await connection.quit();
  }

  return { worker, close };
}
