-- Billing moves from Stripe to Paddle. Additive only, so the previous deploy keeps working
-- until the new one is live; "stripeCustomerId" can be dropped in a later migration.
ALTER TABLE "User" ADD COLUMN "paddleCustomerId" TEXT;

CREATE UNIQUE INDEX "User_paddleCustomerId_key" ON "User"("paddleCustomerId");
