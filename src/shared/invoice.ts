import { z } from "zod";

/*
 * Invoice schema and branding options. The frontend (PromptToInvoice repo, lib/invoice.ts)
 * has the same definitions: when you change a field, change both.
 */

export const CURRENCIES = ["USD", "EUR"] as const;
export type Currency = (typeof CURRENCIES)[number];

/**
 * What the AI fills in. Totals are deliberately NOT part of this schema:
 * we compute them in code so the math is always exact.
 */
export const InvoiceDraftSchema = z.object({
  client: z.object({
    name: z.string().describe("Client or company being billed"),
    email: z.string().nullable(),
    address: z.string().nullable(),
  }),
  currency: z.enum(CURRENCIES),
  issueDate: z.string().describe("ISO date, YYYY-MM-DD"),
  dueDate: z.string().describe("ISO date, YYYY-MM-DD"),
  lineItems: z
    .array(
      z.object({
        description: z.string(),
        quantity: z.number(),
        unitPrice: z
          .number()
          .describe("Price per unit, in the invoice currency"),
      }),
    )
    .describe("At least one line item"),
  taxRate: z
    .number()
    .describe("Tax percentage, e.g. 20 for 20%. 0 if none was mentioned."),
  discount: z
    .number()
    .describe("Flat discount amount in the invoice currency. 0 if none."),
  notes: z
    .string()
    .nullable()
    .describe("Payment terms or a short thank-you note"),
});

export type InvoiceDraft = z.infer<typeof InvoiceDraftSchema>;

export const TEMPLATES = [
  { id: "classic", name: "Classic" },
  { id: "modern", name: "Modern" },
  { id: "minimal", name: "Minimal" },
] as const;
export type TemplateId = (typeof TEMPLATES)[number]["id"];

/** Branded templates are a Professional+ feature; Starter always renders DEFAULT_BRANDING. */
export type Branding = {
  template: TemplateId;
  /** Accent color, #rrggbb */
  color: string;
  /** Logo as a data: URL (max ~200 KB image) */
  logo: string | null;
};

export const DEFAULT_BRANDING: Branding = { template: "classic", color: "#3b6fe0", logo: null };
