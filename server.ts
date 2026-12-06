import "dotenv/config";
import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { MODEL_IDS, resolveModelRequest } from "./src/models";

// All Gemini traffic goes through these routes so GEMINI_API_KEY never reaches the browser.

// Current Gemini models (4.x, 3.5+) ignore or reject sampling parameters.
const UNSUPPORTED_CONFIG_KEYS = ["temperature", "topP", "topK", "candidateCount"];

function resolveModelAndConfig(requestedModel: string, rawConfig?: Record<string, any>) {
  const { model, thinkingLevel } = resolveModelRequest(requestedModel);
  let config: Record<string, any> | undefined = rawConfig ? { ...rawConfig } : undefined;

  if (config) {
    for (const key of UNSUPPORTED_CONFIG_KEYS) delete config[key];
  }

  if (thinkingLevel) {
    config = config ?? {};
    config.thinkingConfig = {
      ...(config.thinkingConfig || {}),
      thinkingLevel: ThinkingLevel[thinkingLevel],
    };
  }

  if (config && Object.keys(config).length === 0) config = undefined;
  return { model, config };
}

let cachedAI: GoogleGenAI | null = null;
function getServerAI() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw Object.assign(new Error("GEMINI_API_KEY is not configured on the server."), { status: 500 });
  }
  if (!cachedAI) {
    cachedAI = new GoogleGenAI({ apiKey });
  }
  return cachedAI;
}

function isRetryable(error: any) {
  const msg = error?.message || "";
  const status = error?.status || error?.code;
  return (
    status === 429 ||
    status === 503 ||
    msg.includes("429") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("503") ||
    msg.includes("UNAVAILABLE")
  );
}

async function withRetry<T>(fn: () => Promise<T>, retries = 3, delay = 1000): Promise<T> {
  try {
    return await fn();
  } catch (error: any) {
    if (isRetryable(error) && retries > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return withRetry(fn, retries - 1, delay * 2);
    }
    throw error;
  }
}

function extractGeminiError(error: any): { status: number; message: string } {
  const rawMessage = error?.message || String(error) || "Gemini API request failed";
  let status = typeof error?.status === "number" ? error.status : 500;
  if (status === 500) {
    if (rawMessage.includes("429") || rawMessage.includes("RESOURCE_EXHAUSTED")) status = 429;
    else if (rawMessage.includes("403") || rawMessage.includes("PERMISSION_DENIED")) status = 403;
    else if (rawMessage.includes("404") || rawMessage.includes("NOT_FOUND")) status = 404;
    else if (rawMessage.includes("400") || rawMessage.includes("INVALID_ARGUMENT") || rawMessage.includes("API_KEY_INVALID")) status = 400;
  }
  return { status, message: rawMessage };
}

async function startServer() {
  const app = express();
  // Using process.env.PORT is critical for deployment platforms!
  const PORT = Number(process.env.PORT) || 3000;

  // Attachments and generated images travel as base64, so allow large bodies.
  app.use(express.json({ limit: "50mb" }));

  // API routes FIRST
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, keySet: !!process.env.GEMINI_API_KEY });
  });

  app.post("/api/gemini/generate", async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    try {
      const { model: rawModel, contents, config: rawConfig } = req.body || {};
      if (!rawModel || contents === undefined) {
        return res.status(400).json({ error: "Missing required fields: model and contents." });
      }
      const { model, config } = resolveModelAndConfig(rawModel, rawConfig);
      const response = await withRetry(() =>
        getServerAI().models.generateContent({ model, contents, ...(config ? { config } : {}) })
      );
      return res.json({
        text: response.text ?? "",
        // The model that answered, so the UI can show it ("Models that answered").
        modelVersion: response.modelVersion ?? model,
        candidates: response.candidates ?? [],
        usageMetadata: response.usageMetadata ?? null,
      });
    } catch (error: any) {
      const { status, message } = extractGeminiError(error);
      console.error("Server /api/gemini/generate error:", message);
      return res.status(status).json({ error: message });
    }
  });

  app.post("/api/gemini/stream", async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    let aborted = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    res.on("close", () => {
      if (!res.writableEnded) {
        aborted = true;
        if (heartbeat) clearInterval(heartbeat);
      }
    });

    const { model: rawModel, contents, config: rawConfig } = req.body || {};
    if (!rawModel || contents === undefined) {
      return res.status(400).json({ error: "Missing required fields: model and contents." });
    }
    const { model, config } = resolveModelAndConfig(rawModel, rawConfig);

    try {
      const responseStream = await withRetry(() =>
        getServerAI().models.generateContentStream({ model, contents, ...(config ? { config } : {}) })
      );

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      // Deep-reasoning models can think for minutes before the first token. Send a
      // keepalive event so proxies hold the connection and the client's per-chunk
      // timeout keeps resetting.
      heartbeat = setInterval(() => {
        if (!aborted && !res.writableEnded) {
          res.write(`data: {"keepalive":true}\n\n`);
        }
      }, 10000);

      let sentModel = false;
      for await (const chunk of responseStream) {
        if (aborted) break;
        // Forward only what the client reads: text, token usage and grounding metadata
        // (the Grounded Ledger relies on candidates[0].groundingMetadata).
        const candidate = chunk.candidates?.[0];
        const payload: Record<string, any> = {
          text: chunk.text ?? "",
          usageMetadata: chunk.usageMetadata ?? null,
        };
        if (!sentModel) {
          // The model that answered, once per stream.
          payload.modelVersion = chunk.modelVersion ?? model;
          sentModel = true;
        }
        if (candidate?.groundingMetadata) {
          payload.candidates = [{ groundingMetadata: candidate.groundingMetadata }];
        }
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }

      if (!aborted) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } catch (error: any) {
      const { status, message } = extractGeminiError(error);
      console.error("Server /api/gemini/stream error:", message);
      if (!res.headersSent) {
        return res.status(status).json({ error: message });
      }
      if (!aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: message, status })}\n\n`);
        res.end();
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  });

  app.post("/api/gemini/live-context", async (req, res) => {
    try {
      const { userPrompt } = req.body || {};
      if (!userPrompt) {
        return res.status(400).json({ error: "Missing userPrompt." });
      }
      const response = await withRetry(() =>
        getServerAI().models.generateContent({
          model: MODEL_IDS.GROUNDING,
          contents: userPrompt,
          config: {
            tools: [{ googleSearch: {} }],
            systemInstruction:
              "You are a neutral global news aggregator. Search the web for the user's topic and provide a concise, highly factual, 3-bullet-point summary of the current reality. Do not offer opinions.",
          },
        })
      );
      return res.json({ text: response.text ?? "" });
    } catch (error: any) {
      const { status, message } = extractGeminiError(error);
      console.error("Server /api/gemini/live-context error:", message);
      return res.status(status).json({ error: message });
    }
  });

  app.post("/api/gemini/image", async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const { prompt } = req.body || {};
    if (!prompt) {
      return res.status(400).json({ error: "Missing prompt." });
    }
    let lastError: any;
    for (const model of [MODEL_IDS.IMAGE, MODEL_IDS.IMAGE_FALLBACK]) {
      try {
        const response = await withRetry(() =>
          getServerAI().models.generateContent({ model, contents: { parts: [{ text: prompt }] } })
        );
        const parts = response.candidates?.[0]?.content?.parts ?? [];
        const image = parts.find((p) => p.inlineData?.data);
        if (image?.inlineData) {
          return res.json({
            model,
            imageUrl: `data:${image.inlineData.mimeType};base64,${image.inlineData.data}`,
          });
        }
        lastError = new Error(`Model ${model} returned no image.`);
      } catch (error: any) {
        lastError = error;
        console.warn(`Image generation with ${model} failed:`, error?.message);
      }
    }
    const { status, message } = extractGeminiError(lastError);
    return res.status(status).json({ error: message });
  });

  app.post("/api/gemini/count-tokens", async (req, res) => {
    try {
      const { model: rawModel, contents } = req.body || {};
      if (!rawModel || contents === undefined) {
        return res.status(400).json({ error: "Missing required fields: model and contents." });
      }
      const { model } = resolveModelRequest(rawModel);
      // countTokens doesn't accept systemInstruction, tools or generation params.
      const response = await getServerAI().models.countTokens({ model, contents });
      return res.json({ totalTokens: response.totalTokens || 0 });
    } catch (error: any) {
      const { status, message } = extractGeminiError(error);
      console.error("Server /api/gemini/count-tokens error:", message);
      return res.status(status).json({ error: message });
    }
  });

  // Frontend Serving Logic
  if (process.env.NODE_ENV !== "production") {
    // DEVELOPMENT MODE: Let Vite handle the frontend
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // PRODUCTION MODE: Serve the built static files
    // 1. Tell Express to serve files from the 'dist' folder
    app.use(express.static(path.join(process.cwd(), "dist")));

    // 2. Catch-all route to serve index.html for SPA routing
    app.get("*", (_req, res) => {
      res.sendFile(path.join(process.cwd(), "dist", "index.html"));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
    console.log("GEMINI_API_KEY status:", process.env.GEMINI_API_KEY ? "Set" : "Not set");
  });
  server.requestTimeout = 0;
}

startServer();
