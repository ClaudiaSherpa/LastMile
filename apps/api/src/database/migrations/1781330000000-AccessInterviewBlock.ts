import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * - users: admin can disable sign-in for any user (disabledAt / disabledReason)
 * - driver_profiles: interviewer record + decision, and permanent misconduct block
 * - document_types: optional CV upload
 */
export class AccessInterviewBlock1781330000000 implements MigrationInterface {
  name = 'AccessInterviewBlock1781330000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "disabledAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "disabledReason" text`);

    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "interviewerId" uuid`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "interviewedAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "interviewDecision" character varying`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "interviewNotes" text`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "blockedAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "blockedReason" text`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "blockedById" uuid`);

    await q.query(`
      INSERT INTO "document_types" ("key", "nameEs", "nameEn", "appliesTo", "required", "tracksExpiry", "acceptedFileTypes", "reminderOffsets", "sortOrder", "active")
      SELECT 'cv', 'Hoja de vida (CV) — opcional', 'CV / résumé (optional)', 'driver', false, false,
             '["application/pdf","image/jpeg","image/png","application/msword","application/vnd.openxmlformats-officedocument.wordprocessingml.document"]'::jsonb,
             '[]'::jsonb, COALESCE((SELECT MAX("sortOrder") FROM "document_types"), 0) + 1, true
      WHERE NOT EXISTS (SELECT 1 FROM "document_types" WHERE "key" = 'cv')`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM "document_types" WHERE "key" = 'cv' AND NOT EXISTS (SELECT 1 FROM "documents" d WHERE d."documentTypeId" = "document_types"."id")`);
    for (const c of ['blockedById', 'blockedReason', 'blockedAt', 'interviewNotes', 'interviewDecision', 'interviewedAt', 'interviewerId']) {
      await q.query(`ALTER TABLE "driver_profiles" DROP COLUMN IF EXISTS "${c}"`);
    }
    await q.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "disabledReason"`);
    await q.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "disabledAt"`);
  }
}
