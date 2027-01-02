
import { Queue } from "bullmq";
import IORedis from "ioredis";

export interface EvaluationJob {
  tenant_id: string;
  trace_id: string;
  eval_name: string;
}

export function createEvaluationQueue(redisUrl: string) {
  const connection = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
  });

  const queue = new Queue<EvaluationJob>("trace-evaluations", {
    connection,
  });

  async function enqueue(job: EvaluationJob): Promise<void> {
    await queue.add("eval:relevance", job, {
      jobId: `eval-${job.tenant_id}-${job.trace_id}-${job.eval_name}`,
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 2000,
      },
      removeOnComplete: false,
      removeOnFail: false,
    });
  }

  async function close(): Promise<void> {
    await queue.close();
    await connection.quit();
  }

  return { enqueue, close };
}
