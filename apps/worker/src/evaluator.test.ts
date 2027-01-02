
import { describe, expect, it, vi } from "vitest";
import { Evaluator } from "./evaluator";

const config = {
  apiKey: "test-api-key",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  timeoutMs: 1000,
};

function mockResponse(
  content: string,
  status = 200,
): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: { content },
        },
      ],
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

describe("Evaluator", () => {
  it("converts a valid judge score to normalized format", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      mockResponse(
        JSON.stringify({
          score: 4,
          reasoning: "The response directly addresses the question.",
        }),
      ),
    );

    const evaluator = new Evaluator(config, fetchFn);

    const result = await evaluator.evaluate({
      input: "Explain machine learning.",
      output: "Machine learning enables systems to learn from data.",
    });

    expect(result).toEqual({
      score: 0.8,
      reasoning: "The response directly addresses the question.",
    });

    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("rejects malformed JSON", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn().mockResolvedValue(mockResponse("not valid JSON")),
    );

    await expect(
      evaluator.evaluate({
        input: "Explain AI.",
        output: "AI is artificial intelligence.",
      }),
    ).rejects.toThrow("Judge returned malformed JSON");
  });

  it("rejects scores outside the 1–5 range", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn().mockResolvedValue(
        mockResponse(
          JSON.stringify({
            score: 6,
            reasoning: "Invalid score.",
          }),
        ),
      ),
    );

    await expect(
      evaluator.evaluate({
        input: "Explain AI.",
        output: "AI is artificial intelligence.",
      }),
    ).rejects.toThrow(
      "Judge score must be an integer between 1 and 5",
    );
  });

  it("rejects non-integer scores", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn().mockResolvedValue(
        mockResponse(
          JSON.stringify({
            score: 3.5,
            reasoning: "Partial relevance.",
          }),
        ),
      ),
    );

    await expect(
      evaluator.evaluate({
        input: "Explain AI.",
        output: "AI is artificial intelligence.",
      }),
    ).rejects.toThrow(
      "Judge score must be an integer between 1 and 5",
    );
  });

  it("rejects missing reasoning", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn().mockResolvedValue(
        mockResponse(
          JSON.stringify({
            score: 4,
          }),
        ),
      ),
    );

    await expect(
      evaluator.evaluate({
        input: "Explain AI.",
        output: "AI is artificial intelligence.",
      }),
    ).rejects.toThrow(
      "Judge response is missing score or reasoning",
    );
  });

  it("rejects empty input", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn(),
    );

    await expect(
      evaluator.evaluate({
        input: " ",
        output: "Some response.",
      }),
    ).rejects.toThrow("Evaluation input cannot be empty");
  });

  it("rejects empty output", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn(),
    );

    await expect(
      evaluator.evaluate({
        input: "Some question.",
        output: " ",
      }),
    ).rejects.toThrow("Evaluation output cannot be empty");
  });

  it("reports API errors", async () => {
    const evaluator = new Evaluator(
      config,
      vi.fn().mockResolvedValue(
        new Response("Service unavailable", {
          status: 503,
        }),
      ),
    );

    await expect(
      evaluator.evaluate({
        input: "Explain AI.",
        output: "AI is artificial intelligence.",
      }),
    ).rejects.toThrow(
      "Judge API request failed (503)",
    );
  });
});
