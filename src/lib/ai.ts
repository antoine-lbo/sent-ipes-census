import { generateObject, generateText } from 'ai';
import { createGateway } from '@ai-sdk/gateway';
import { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const gatewayKey = process.env.VERCEL_AI_GATEWAY_API_KEY;
if (!gatewayKey) throw new Error('VERCEL_AI_GATEWAY_API_KEY not set');

export const gateway = createGateway({ apiKey: gatewayKey });

const CACHE_DIR = '.cache/llm';
await fs.mkdir(CACHE_DIR, { recursive: true });

function hashKey(model: string, prompt: string, schemaKey: string): string {
  return crypto.createHash('sha256').update(`${model}::${schemaKey}::${prompt}`).digest('hex').slice(0, 24);
}

export async function generateObjectCached<T>({
  model,
  prompt,
  schema,
  cacheKey,
  temperature = 0,
}: {
  model: string;
  prompt: string;
  schema: z.ZodType<T>;
  cacheKey: string;
  temperature?: number;
}): Promise<{ object: T; cached: boolean; usage?: any }> {
  const hash = hashKey(model, prompt, cacheKey);
  const cachePath = path.join(CACHE_DIR, `${cacheKey}__${hash}.json`);
  try {
    const raw = await fs.readFile(cachePath, 'utf8');
    return { object: JSON.parse(raw) as T, cached: true };
  } catch {}
  const { object, usage } = await generateObject({
    model: gateway(model),
    schema,
    prompt,
    temperature,
  });
  await fs.writeFile(cachePath, JSON.stringify(object, null, 2));
  return { object, cached: false, usage };
}

export async function generateTextCached({
  model,
  prompt,
  cacheKey,
  temperature = 0.2,
}: {
  model: string;
  prompt: string;
  cacheKey: string;
  temperature?: number;
}): Promise<{ text: string; cached: boolean; usage?: any }> {
  const hash = hashKey(model, prompt, cacheKey);
  const cachePath = path.join(CACHE_DIR, `${cacheKey}__${hash}.md`);
  try {
    const text = await fs.readFile(cachePath, 'utf8');
    return { text, cached: true };
  } catch {}
  const { text, usage } = await generateText({
    model: gateway(model),
    prompt,
    temperature,
  });
  await fs.writeFile(cachePath, text);
  return { text, cached: false, usage };
}

export const MODELS = {
  BULK: 'anthropic/claude-sonnet-4.6',
  RELEVANCE: 'anthropic/claude-opus-4.7',
  REPORT: 'anthropic/claude-opus-4.7',
} as const;
