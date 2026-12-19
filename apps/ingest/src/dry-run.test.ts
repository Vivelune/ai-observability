import "reflect-metadata";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { AppModule } from "./app.module";
import { loadConfig } from "./config";
import { JsonLogger } from "./logger";
import { NullEventProducer } from "./null-producer";
import { configureApp } from "./setup";
import { FakeStore, spanEvent, uuid } from "./testing/harness";
import { API_KEY_STORE, EVENT_PRODUCER } from "./tokens";

describe("dry-run mode", () => {
  afterEach(() => {
    delete process.env.INGEST_DRY_RUN;
  });

  it("is off by default and switched on by INGEST_DRY_RUN", () => {
    expect(loadConfig({}).dryRun).toBe(false);
    expect(loadConfig({ INGEST_DRY_RUN: "1" }).dryRun).toBe(true);
    expect(loadConfig({ INGEST_DRY_RUN: "true" }).dryRun).toBe(true);
    expect(loadConfig({ INGEST_DRY_RUN: "0" }).dryRun).toBe(false);
  });

  it("the null producer counts and discards, and warns loudly", async () => {
    const logs: string[] = [];
    const producer = new NullEventProducer(new JsonLogger("debug", (line) => logs.push(line)));
    await producer.send([{ key: "k", value: "{}", headers: {} }]);
    expect(producer.discarded).toBe(1);
    expect(await producer.ping()).toBe(true);
    expect(logs.join("\n")).toContain("DRY RUN");
  });

  it("still authenticates and validates, and answers 202 without publishing anywhere", async () => {
    process.env.INGEST_DRY_RUN = "1";
    const store = new FakeStore();
    const key = store.addKey("tenant-dry");
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(API_KEY_STORE)
      .useValue(store)
      .compile();
    const app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();

    expect(moduleRef.get(EVENT_PRODUCER)).toBeInstanceOf(NullEventProducer);
    const http = app.getHttpServer();
    const trace = uuid();
    const ok = await request(http)
      .post("/v1/events")
      .set("Authorization", `Bearer ${key}`)
      .send({ events: [spanEvent(trace), { bad: true }] });
    expect(ok.status).toBe(202);
    expect(ok.body.accepted).toBe(1);
    expect(ok.body.rejected).toHaveLength(1);
    expect(
      (
        await request(http)
          .post("/v1/events")
          .send({ events: [spanEvent(trace)] })
      ).status,
    ).toBe(401);
    await app.close();
  });
});
