import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { Router } from "express";
import { CURRENCIES, InvoiceDraftSchema } from "../../../lib/invoice";
import { getAccount, incrementUsage, readUsage } from "../account";
import { requireUser } from "../auth";

// Created lazily so the server starts without an Anthropic key.
let _client: Anthropic | null = null;
const client = () => (_client ??= new Anthropic());

// Temporary: when AIML_API_KEY is set, use AIML API's OpenAI-compatible endpoint
// instead of Anthropic. Remove once ANTHROPIC_API_KEY is available.
const AIML_API_KEY = process.env.AIML_API_KEY;
const AIML_BASE_URL = process.env.AIML_BASE_URL ?? "https://api.aimlapi.com/v1";
const AIML_MODEL = process.env.AIML_MODEL ?? "alibaba/qwen3.7-max";

class ProviderError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type DraftResult =
  | { kind: "ok"; draft: z.infer<typeof InvoiceDraftSchema> }
  | { kind: "refusal" }
  | { kind: "incomplete" };

function callAiml(userContent: string, schema: string) {
  return fetch(`${AIML_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${AIML_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: AIML_MODEL,
      max_tokens: 4000,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `${SYSTEM_PROMPT}\n\nRespond with a single JSON object only (no markdown, no commentary) matching this JSON Schema:\n${schema}`,
        },
        { role: "user", content: userContent },
      ],
    }),
  });
}

async function generateWithAiml(userContent: string): Promise<DraftResult> {
  const schema = JSON.stringify(z.toJSONSchema(InvoiceDraftSchema));
  // Providers like Gemini return transient 503/429s under load; retry briefly.
  let res = await callAiml(userContent, schema);
  for (let attempt = 1; attempt < 3 && (res.status === 503 || res.status === 429); attempt++) {
    await new Promise((r) => setTimeout(r, 1000 * attempt));
    res = await callAiml(userContent, schema);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      const body = JSON.parse(text);
      const err = Array.isArray(body) ? body[0] : body;
      message = err?.error?.message ?? err?.message ?? text;
    } catch {}
    throw new ProviderError(res.status, message || res.statusText);
  }
  const data = (await res.json()) as {
    choices?: { finish_reason?: string; message?: { content?: string } }[];
  };
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "length") return { kind: "incomplete" };
  const content: string | undefined = choice?.message?.content;
  if (!content) return { kind: "incomplete" };
  const json = content.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "");
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { kind: "incomplete" };
  }
  const parsed = InvoiceDraftSchema.safeParse(raw);
  return parsed.success ? { kind: "ok", draft: parsed.data } : { kind: "incomplete" };
}

async function generateWithAnthropic(userContent: string): Promise<DraftResult> {
  const response = await client().beta.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    output_config: {
      effort: "low",
      format: betaZodOutputFormat(InvoiceDraftSchema),
    },
    // If the model declines, the API retries on a fallback model automatically.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: userContent }],
  });
  if (response.stop_reason === "refusal") return { kind: "refusal" };
  if (response.stop_reason === "max_tokens" || !response.parsed_output) {
    return { kind: "incomplete" };
  }
  return { kind: "ok", draft: response.parsed_output };
}

const SYSTEM_PROMPT = `You turn a freelancer's or small business's plain-language description of work into a structured invoice draft.

Guidelines:
- Split the work into clear, professional line items. Rewrite casual wording into concise invoice descriptions (e.g. "fixed their wordpress site" -> "WordPress site maintenance and bug fixes").
- Hourly work: quantity = hours, unitPrice = hourly rate. Fixed-price work: quantity = 1.
- Use the currency the user mentions ($ / USD -> USD, € / EUR -> EUR). If none is mentioned, use the default currency provided.
- Dates: issueDate defaults to today. Resolve relative terms like "due in 30 days", "net 15" or "end of month" against today's date. If no due date is given, use 14 days after issueDate.
- taxRate is a percentage (VAT 20% -> 20). Use 0 if tax isn't mentioned; never invent a tax rate.
- discount is a flat amount; convert a percentage discount into an amount based on the subtotal. Use 0 if none.
- Use null for any client email or address that wasn't provided. Never invent contact details.
- notes: short payment terms or a thank-you line, based on what the user said. Use null if nothing fits.
- If the client's name isn't given, use "Client".`;

const RequestSchema = z.object({
  prompt: z.string().trim().min(3).max(4000),
  defaultCurrency: z.enum(CURRENCIES).default("USD"),
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const generateRouter = Router();

generateRouter.post("/generate", requireUser, async (req, res) => {
  const userId = req.user!.id;
  const body = RequestSchema.safeParse(req.body);
  if (!body.success) {
    return void res.status(400).json({ error: "Please describe the work you want to invoice." });
  }
  const { prompt, defaultCurrency, today } = body.data;

  // Starter has a monthly AI quota; paid plans are unlimited.
  const [account, usage] = await Promise.all([getAccount(userId), readUsage(userId)]);
  const limit = account.entitlements.monthlyInvoiceLimit;
  if (limit !== null && usage.used >= limit) {
    return void res.status(402).json({
        error: `You've used all ${limit} AI invoices included in Starter this month. Upgrade to Professional for unlimited invoices.`,
        code: "limit_reached",
        usage: { used: usage.used, limit },
      });
  }

  try {
    const userContent = `Today's date: ${today}\nDefault currency: ${defaultCurrency}\n\nWork description:\n${prompt}`;
    const result = AIML_API_KEY
      ? await generateWithAiml(userContent)
      : await generateWithAnthropic(userContent);

    if (result.kind === "refusal") {
      return void res.status(422).json({
          error:
            "This request couldn't be turned into an invoice. Try rephrasing it.",
        });
    }
    if (result.kind === "incomplete") {
      return void res.status(502).json({ error: "The AI response was incomplete. Please try again." });
    }

    const draft = result.draft;
    if (draft.lineItems.length === 0) {
      draft.lineItems.push({
        description: "Services rendered",
        quantity: 1,
        unitPrice: 0,
      });
    }
    // Only successful generations count toward the quota.
    const used = limit !== null ? await incrementUsage(userId) : usage.used;
    return void res.json({ draft, usage: { used, limit } });
  } catch (error) {
    if (error instanceof ProviderError) {
      console.error(`AIML API error ${error.status}:`, error.message);
      if (error.status === 429) {
        return void res.status(429).json({ error: "Too many requests. Please wait a moment and retry." });
      }
      const detail =
        process.env.NODE_ENV !== "production" ? ` (${error.status}: ${error.message})` : "";
      return void res.status(502).json({ error: `The AI service returned an error. Please try again.${detail}` });
    }
    if (error instanceof Anthropic.AuthenticationError) {
      console.error("Anthropic auth failed:", error.message);
      return void res.status(500).json({
          error:
            "AI service is not configured. Set ANTHROPIC_API_KEY or AIML_API_KEY in backend/.env.",
        });
    }
    if (error instanceof Anthropic.RateLimitError) {
      return void res.status(429).json({ error: "Too many requests. Please wait a moment and retry." });
    }
    if (error instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${error.status}:`, error.message);
      const detail =
        process.env.NODE_ENV !== "production" ? ` (${error.status}: ${error.message})` : "";
      return void res.status(502).json({ error: `The AI service returned an error. Please try again.${detail}` });
    }
    console.error("Invoice generation failed:", error);
    const hint =
      process.env.NODE_ENV !== "production"
        ? " (Dev hint: is an AI key set in backend/.env? Check the backend log.)"
        : "";
    return void res.status(500).json({ error: `Something went wrong generating the invoice.${hint}` });
  }
});
