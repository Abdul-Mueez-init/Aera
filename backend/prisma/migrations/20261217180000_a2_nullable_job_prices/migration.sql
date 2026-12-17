-- A2: technicians never supply prices; the office prices afterwards.
-- Non-destructive: relaxes two NOT NULL constraints, no data is changed.
-- NULL means "not priced yet" (never $0).

-- AlterTable
ALTER TABLE "job_parts" ALTER COLUMN "unitPriceMinor" DROP NOT NULL;

-- AlterTable
ALTER TABLE "job_change_requests" ALTER COLUMN "estimatedPriceMinor" DROP NOT NULL;
