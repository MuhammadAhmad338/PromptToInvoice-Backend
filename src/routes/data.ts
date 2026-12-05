import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { DEFAULT_BRANDING, InvoiceDraftSchema, TEMPLATES, type Branding } from "../../../lib/invoice";
import type { Invoice as InvoiceRow, Profile as ProfileRow } from "../../generated/prisma/client";
import { getAccount } from "../account";
import { requireUser } from "../auth";
import { prisma } from "../db";

/*
 * Business profiles and saved invoices. Shapes match what lib/store.ts used to keep in
 * localStorage, so the frontend components are unchanged.
 */

export const dataRouter = Router();
dataRouter.use(["/profiles", "/invoices", "/import"], requireUser);

// ---------- validation ----------

const Id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const MAX_LOGO_CHARS = 400_000; // ~200 KB image as a data: URL

const BrandingSchema = z.object({
  template: z.enum(TEMPLATES.map((t) => t.id) as [string, ...string[]]),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  logo: z.string().startsWith("data:image/").max(MAX_LOGO_CHARS).nullable(),
});

const ProfilePatch = z.object({
  name: z.string().max(200).optional(),
  email: z.string().max(254).optional(),
  address: z.string().max(1000).optional(),
  branding: BrandingSchema.optional(),
});

const InvoiceHeader = z.object({
  number: z.string().max(100),
  from: z.object({ name: z.string().max(200), email: z.string().max(254), address: z.string().max(1000) }),
});

const Status = z.enum(["draft", "sent", "paid"]);

/** The full invoice document: AI draft fields plus number and sender. */
function parseInvoice(value: unknown) {
  const draft = InvoiceDraftSchema.safeParse(value);
  const header = InvoiceHeader.safeParse(value);
  return draft.success && header.success ? { ...draft.data, ...header.data } : null;
}

// ---------- serialization ----------

function toProfile(p: ProfileRow) {
  return {
    id: p.id,
    name: p.name,
    email: p.email,
    address: p.address,
    branding: { ...DEFAULT_BRANDING, ...(p.branding as Partial<Branding>) },
  };
}

function toSaved(i: InvoiceRow) {
  return {
    id: i.id,
    invoice: i.data,
    profileId: i.profileId,
    status: i.status,
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
    paidAt: i.paidAt?.toISOString() ?? null,
  };
}

// ---------- profiles ----------

async function profileState(userId: string) {
  let profiles = await prisma.profile.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  if (profiles.length === 0) {
    // Every account starts with one profile.
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    profiles = [
      await prisma.profile.create({
        data: { id: randomUUID(), userId, email: user.email, branding: DEFAULT_BRANDING },
      }),
    ];
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { activeProfileId: true } });
  const activeId = profiles.some((p) => p.id === user.activeProfileId) ? user.activeProfileId! : profiles[0].id;
  return { activeId, profiles: profiles.map(toProfile) };
}

dataRouter.get("/profiles", async (req, res) => {
  res.set("Cache-Control", "private, no-store").json(await profileState(req.user!.id));
});

/** Add a profile. The client may pick the id (a UUID) so it can show it immediately. */
dataRouter.post("/profiles", async (req, res) => {
  const userId = req.user!.id;
  const body = ProfilePatch.extend({ id: Id.optional() }).safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: "Invalid profile." });

  const [{ entitlements }, count] = await Promise.all([
    getAccount(userId),
    prisma.profile.count({ where: { userId } }),
  ]);
  if (count >= entitlements.maxProfiles) {
    return void res.status(403).json({ error: "Your plan doesn't allow more business profiles.", code: "plan_limit" });
  }
  const { id, branding, ...fields } = body.data;
  const profile = await prisma.profile.create({
    data: { id: id ?? randomUUID(), userId, ...fields, branding: branding ?? DEFAULT_BRANDING },
  });
  await prisma.user.update({ where: { id: userId }, data: { activeProfileId: profile.id } });
  res.status(201).json(toProfile(profile));
});

dataRouter.patch("/profiles/:id", async (req, res) => {
  const body = ProfilePatch.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: "Invalid profile." });
  const { count } = await prisma.profile.updateMany({
    where: { id: req.params.id, userId: req.user!.id },
    data: body.data,
  });
  if (!count) return void res.status(404).json({ error: "Profile not found." });
  res.json(toProfile(await prisma.profile.findUniqueOrThrow({ where: { id: req.params.id } })));
});

dataRouter.delete("/profiles/:id", async (req, res) => {
  const userId = req.user!.id;
  if ((await prisma.profile.count({ where: { userId } })) <= 1) {
    return void res.status(400).json({ error: "You need at least one business profile." });
  }
  const { count } = await prisma.profile.deleteMany({ where: { id: req.params.id, userId } });
  if (!count) return void res.status(404).json({ error: "Profile not found." });
  res.json(await profileState(userId));
});

dataRouter.put("/profiles/active", async (req, res) => {
  const userId = req.user!.id;
  const id = String(req.body?.id ?? "");
  const exists = await prisma.profile.count({ where: { id, userId } });
  if (!exists) return void res.status(404).json({ error: "Profile not found." });
  await prisma.user.update({ where: { id: userId }, data: { activeProfileId: id } });
  res.json({ activeId: id });
});

// ---------- invoices ----------

dataRouter.get("/invoices", async (req, res) => {
  const rows = await prisma.invoice.findMany({ where: { userId: req.user!.id }, orderBy: { createdAt: "desc" } });
  res.set("Cache-Control", "private, no-store").json(rows.map(toSaved));
});

/** Create or update an invoice under a client-chosen id. */
dataRouter.put("/invoices/:id", async (req, res) => {
  const userId = req.user!.id;
  const id = Id.safeParse(req.params.id);
  const invoice = parseInvoice(req.body?.invoice);
  const profileId = Id.safeParse(req.body?.profileId);
  if (!id.success || !invoice || !profileId.success) {
    return void res.status(400).json({ error: "This invoice has invalid fields. Check amounts and dates." });
  }

  const existing = await prisma.invoice.findUnique({ where: { id: id.data }, select: { userId: true } });
  if (existing && existing.userId !== userId) return void res.status(409).json({ error: "Invoice id is taken." });

  const row = await prisma.invoice.upsert({
    where: { id: id.data },
    create: { id: id.data, userId, profileId: profileId.data, data: invoice },
    update: { profileId: profileId.data, data: invoice },
  });
  res.json(toSaved(row));
});

dataRouter.patch("/invoices/:id/status", async (req, res) => {
  const status = Status.safeParse(req.body?.status);
  if (!status.success) return void res.status(400).json({ error: "Invalid status." });
  const where = { id: req.params.id, userId: req.user!.id };
  const current = await prisma.invoice.findFirst({ where });
  if (!current) return void res.status(404).json({ error: "Invoice not found." });
  const row = await prisma.invoice.update({
    where: { id: current.id },
    data: {
      status: status.data,
      paidAt: status.data === "paid" ? (current.paidAt ?? new Date()) : null,
    },
  });
  res.json(toSaved(row));
});

dataRouter.delete("/invoices/:id", async (req, res) => {
  await prisma.invoice.deleteMany({ where: { id: req.params.id, userId: req.user!.id } });
  res.json({ ok: true });
});

// ---------- one-time import from browser storage ----------

const ImportSchema = z.object({
  profiles: z
    .array(ProfilePatch.extend({ id: z.string().max(64) }))
    .max(50)
    .default([]),
  activeId: z.string().max(64).optional(),
  invoices: z
    .array(
      z.object({
        invoice: z.unknown(),
        profileId: z.string().max(64),
        status: Status.catch("draft"),
        createdAt: z.string().optional(),
        paidAt: z.string().nullable().optional(),
      }),
    )
    .max(5000)
    .default([]),
});

const isBlank = (p: ProfileRow, email: string) =>
  !p.name && !p.address && (!p.email || p.email === email) && !(p.branding as Partial<Branding>)?.logo;

const toDate = (s: string | null | undefined) => {
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

/** Copies profiles and invoices saved in the browser before accounts existed. New ids are issued. */
dataRouter.post("/import", async (req, res) => {
  const userId = req.user!.id;
  const body = ImportSchema.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: "Nothing to import." });

  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const existing = await prisma.profile.findMany({ where: { userId } });
  const idMap = new Map<string, string>();

  await prisma.$transaction(async (tx) => {
    // Drop the untouched starter profile so imported ones take its place.
    const invoiceCount = await tx.invoice.count({ where: { userId } });
    if (body.data.profiles.length && existing.length === 1 && isBlank(existing[0], user.email) && !invoiceCount) {
      await tx.profile.delete({ where: { id: existing[0].id } });
    }

    for (const p of body.data.profiles) {
      const id = randomUUID();
      idMap.set(p.id, id);
      const branding = BrandingSchema.safeParse(p.branding);
      await tx.profile.create({
        data: {
          id,
          userId,
          name: p.name ?? "",
          email: p.email ?? "",
          address: p.address ?? "",
          branding: branding.success ? branding.data : DEFAULT_BRANDING,
        },
      });
    }
    const activeId = body.data.activeId && idMap.get(body.data.activeId);
    if (activeId) await tx.user.update({ where: { id: userId }, data: { activeProfileId: activeId } });

    const fallbackProfile = idMap.values().next().value ?? existing[0]?.id ?? "";
    for (const s of body.data.invoices) {
      const invoice = parseInvoice(s.invoice);
      if (!invoice) continue;
      await tx.invoice.create({
        data: {
          id: randomUUID(),
          userId,
          profileId: idMap.get(s.profileId) ?? fallbackProfile,
          data: invoice,
          status: s.status,
          paidAt: s.status === "paid" ? (toDate(s.paidAt) ?? new Date()) : null,
          createdAt: toDate(s.createdAt),
        },
      });
    }
  });

  res.json({ profiles: idMap.size, ok: true });
});
