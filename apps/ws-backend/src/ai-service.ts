import { randomUUID } from "node:crypto";
import { type AILimiter, MemoryAILimiter } from "./ai-limiter.js";
import { DocumentManager } from "./document-manager.js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { AIWritingRequest, AIChunk } from "@repo/types";

/** Models temporarily skipped after 404/429/503 (model name -> epoch ms). */
const modelCooldownUntil = new Map<string, number>();

export interface AIService {
  startWriting(request: AIWritingRequest): AsyncGenerator<AIChunk>;
  cancelWriting(requestId: string): void;
}

export class GeminiAIService implements AIService {
  private readonly activeStreams = new Map<string, AbortController>();
  private readonly documentManager: DocumentManager;
  private readonly genAI: GoogleGenerativeAI;

  private readonly limiter: AILimiter;

  public constructor(
    documentManager: DocumentManager,
    limiter: AILimiter = new MemoryAILimiter(),
  ) {
    this.limiter = limiter;
    this.documentManager = documentManager;
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error(
        "[GeminiAIService] Error: GEMINI_API_KEY is not set in environment",
      );
    }
    this.genAI = new GoogleGenerativeAI(apiKey ?? "");
  }

  public cancelWriting(requestId: string): void {
    const controller = this.activeStreams.get(requestId);
    if (controller) {
      controller.abort();
      this.activeStreams.delete(requestId);
    }
  }

  public async *startWriting(
    request: AIWritingRequest,
  ): AsyncGenerator<AIChunk> {
    // 1. Concurrency limits
    // The request id comes from the client, so the lease needs its own id.
    const release = await this.limiter.acquire(
      request.docId,
      request.userId,
      randomUUID(),
    );

    const controller = new AbortController();
    this.activeStreams.set(request.requestId, controller);

    try {
      // 2. Get document text for context (read-only; Y.Doc is mutated client-side via Tiptap)
      const entry = await this.documentManager.getOrCreate(request.docId);
      const currentContent = entry.doc.getXmlFragment("content").toString();

      // Dev/test only: stream a canned answer so the UI can be exercised
      // without a Gemini key. Never enabled unless AI_MOCK=1 is set explicitly.
      if (process.env.AI_MOCK === "1") {
        const canned = [
          "## Mock AI draft\n\n",
          `You asked: **${request.prompt.slice(0, 80)}**.\n\n`,
          "- Point one about the note\n- Point two with a link to [[Sourdough Bread]]\n\n",
          "This text is streamed word by word by the development mock.",
        ].join("");
        for (const word of canned.match(/\S+\s*/g) ?? []) {
          if (controller.signal.aborted) break;
          await new Promise((r) => setTimeout(r, 90));
          yield {
            requestId: request.requestId,
            text: word,
            update: new Uint8Array(0),
            isDone: false,
          };
        }
        yield {
          requestId: request.requestId,
          text: "",
          update: new Uint8Array(0),
          isDone: true,
        };
        return;
      }

      // 3. Initialize Gemini model. Models get retired / overloaded, so try the
      // configured one (GEMINI_MODEL) and then stable aliases.
      const systemInstruction = [
        "You are a writing assistant for a Markdown-based Knowdex app.",
        "Generate ONLY the requested content in clean Markdown.",
        "Use proper Markdown: # for headings, **bold**, *italic*, - for lists, etc.",
        "Do NOT include preamble, explanations, or meta-commentary.",
        "Start directly with the content.",
      ].join(" ");

      // 4. Stream from Gemini.
      // Tokens are sent as raw text to the client. The client inserts them via
      // Tiptap's Markdown extension so formatting is preserved in the Y.Doc.
      const prompt = `Current document context:\n\n${currentContent}\n\nTask: ${request.prompt}`;
      console.log(
        `[AI] Starting stream for request ${request.requestId}, prompt length: ${request.prompt.length}, context length: ${currentContent.length}`,
      );

      const modelNames = [
        ...new Set(
          [
            process.env.GEMINI_MODEL,
            "gemini-3-flash-preview",
            "gemini-flash-latest",
            "gemini-3.1-flash-lite",
          ].filter((m): m is string => Boolean(m)),
        ),
      ].filter((m) => (modelCooldownUntil.get(m) ?? 0) <= Date.now());
      if (modelNames.length === 0)
        modelNames.push("gemini-3-flash-preview", "gemini-flash-latest");
      let result: Awaited<
        ReturnType<
          ReturnType<
            GoogleGenerativeAI["getGenerativeModel"]
          >["generateContentStream"]
        >
      > | null = null;
      let lastErr: unknown;
      for (const name of modelNames) {
        // Thinking off (faster first token); retry once without it if a model rejects the field.
        for (const fast of [true, false]) {
          try {
            result = await this.genAI
              .getGenerativeModel(
                {
                  model: name,
                  systemInstruction,
                  ...(fast && {
                    generationConfig: {
                      thinkingConfig: { thinkingBudget: 0 },
                    } as Record<string, unknown>,
                  }),
                },
                {
                  ...(process.env.GEMINI_BASE_URL && {
                    baseUrl: process.env.GEMINI_BASE_URL,
                  }),
                },
              )
              .generateContentStream(prompt, { signal: controller.signal });
            modelCooldownUntil.delete(name);
            break;
          } catch (e) {
            lastErr = e;
            if (controller.signal.aborted) throw e;
            const status = (e as { status?: number }).status;
            console.warn(
              `[AI] model ${name} failed (${status ?? "?"}): ${(e as Error).message?.slice(0, 120)}`,
            );
            if (status === 400 && fast) continue;
            // Quotas are per model and models get retired: skip a failing model for a while.
            const ms =
              status === 404
                ? 3_600_000
                : status === 429
                  ? 120_000
                  : status === 503 || status === 500
                    ? 20_000
                    : 0;
            if (ms > 0) modelCooldownUntil.set(name, Date.now() + ms);
            break;
          }
        }
        if (result) break;
      }
      if (!result) throw lastErr;

      const emptyUpdate = new Uint8Array(0);

      try {
        for await (const responseChunk of result.stream) {
          if (controller.signal.aborted) {
            console.log(`[AI] Stream aborted for request ${request.requestId}`);
            break;
          }

          let token = "";
          try {
            token = responseChunk.text();
          } catch (textError) {
            console.warn(
              `[AI] Failed to get text from chunk:`,
              JSON.stringify(responseChunk, null, 2),
            );
            // If we can't get text, maybe it's a safety block or other issue
            if (
              responseChunk.candidates &&
              responseChunk.candidates[0]?.finishReason
            ) {
              console.warn(
                `[AI] Finish reason: ${responseChunk.candidates[0].finishReason}`,
              );
              if (responseChunk.candidates[0].finishReason === "SAFETY") {
                throw new Error("AI output was blocked by safety filters");
              }
            }
            continue;
          }

          if (!token) continue;

          yield {
            requestId: request.requestId,
            text: token,
            update: emptyUpdate,
            isDone: false,
          };
        }
      } catch (streamError: any) {
        // Handle "Failed to parse stream" and other SDK errors
        if (streamError?.message?.includes("Failed to parse stream")) {
          console.error(
            `[AI] Stream parsing failed. This can happen if the API returns an error without a body or is overloaded.`,
          );
          throw new Error("AI service temporarily unavailable (stream error)");
        }
        console.error(
          `[AI] Stream iteration error for request ${request.requestId}:`,
          streamError,
        );
        throw streamError;
      }

      yield {
        requestId: request.requestId,
        text: "",
        update: emptyUpdate,
        isDone: true,
      };
    } catch (error: unknown) {
      if (error instanceof Error && error.name === "AbortError") {
        yield {
          requestId: request.requestId,
          text: "",
          update: new Uint8Array(0),
          isDone: true,
        };
      } else {
        throw error;
      }
    } finally {
      this.activeStreams.delete(request.requestId);
      await release();
    }
  }
}
