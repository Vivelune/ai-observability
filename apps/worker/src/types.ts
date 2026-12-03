export type TableName = "spans" | "traces" | "evals";
export type Row = Record<string, unknown>;

/** A Kafka record, reduced to what the processor needs. */
export interface InboundMessage {
  topic: string;
  partition: number;
  offset: string;
  key: string | null;
  value: string | null;
  timestamp?: string;
}

export interface Offset {
  topic: string;
  partition: number;
  /** The NEXT offset to read, i.e. last processed offset + 1 (Kafka's commit convention). */
  offset: string;
}

export interface DeadLetter {
  source: InboundMessage;
  /** invalid_message: can never be inserted. insert_failed: ClickHouse rejected this row. */
  code: "invalid_message" | "insert_failed";
  reason: string;
}

export interface Sink {
  insert(table: TableName, rows: Row[]): Promise<void>;
}

export interface OffsetCommitter {
  commit(offsets: Offset[]): Promise<void>;
}

export interface DeadLetterQueue {
  send(letters: DeadLetter[]): Promise<void>;
}
