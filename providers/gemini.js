import fs from "fs";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { GEMINI_RATES, GEMINI_BACKGROUND_MODELS } from "../models.js";
import { runBatch } from "./batch.js";

// Estimates cost from token usage and the published per-token rates.
function estimateCost(model, usage) {
  const rate = GEMINI_RATES[model];
  if (!rate || !usage) return null;
  const usd = ((usage.promptTokenCount ?? 0) * rate.in + (usage.candidatesTokenCount ?? 0) * rate.out) / 1e6;
  return { usd, estimated: true };
}

// A single response can hold several images (layer decomposition, multi-object segmentation), so all are kept.
async function requestOne(genModel, model, contents, size, background) {
  const imageConfig = {
    ...(size && { imageSize: size }),
    ...(background && GEMINI_BACKGROUND_MODELS.has(model) && { background }),
  };

  const result = await genModel.generateContent({
    contents,
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      ...(Object.keys(imageConfig).length > 0 && { imageConfig }),
    },
  });

  const parts = result.response.candidates?.[0]?.content?.parts ?? [];
  const buffers = parts.filter((part) => part.inlineData).map((part) => Buffer.from(part.inlineData.data, "base64"));
  if (buffers.length === 0) throw new Error("Gemini returned no image data");
  return { buffers, cost: estimateCost(model, result.response.usageMetadata) };
}

// Gemini takes one request per generation, so several images mean several concurrent requests.
export async function generateGemini({ prompt, sourceImages, model, size, background, count }) {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const genModel = genAI.getGenerativeModel({ model });

  const imageParts = sourceImages.map((src) => {
    const imageBuffer = fs.readFileSync(src);
    const mimeType = src.endsWith(".png") ? "image/png" : "image/jpeg";
    return { inlineData: { data: imageBuffer.toString("base64"), mimeType } };
  });
  const contents = [{ role: "user", parts: [...imageParts, { text: prompt }] }];

  return runBatch(count, () => requestOne(genModel, model, contents, size, background));
}
