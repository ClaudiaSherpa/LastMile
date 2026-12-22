import { MigrationInterface, QueryRunner } from 'typeorm';

/** Admin override of an interviewer's "not eligible" decision (who + when). */
export class EligibilityOverride1781340000000 implements MigrationInterface {
  name = 'EligibilityOverride1781340000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "eligibilityOverrideAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "driver_profiles" ADD COLUMN IF NOT EXISTS "eligibilityOverrideById" uuid`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "driver_profiles" DROP COLUMN IF EXISTS "eligibilityOverrideById"`);
    await q.query(`ALTER TABLE "driver_profiles" DROP COLUMN IF EXISTS "eligibilityOverrideAt"`);
  }
}
