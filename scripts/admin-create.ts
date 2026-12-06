/**
 * Phase R1 — create (or reset) an admin account.
 *
 *   npm run admin:create -- --email you@example.com --password 'long passphrase'
 *   npm run admin:create -- --email you@example.com --password '…' --role owner
 *
 * The password is never logged and never stored: only the scrypt hash is.
 */
import "dotenv/config";
import { eq } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import { hashPassword } from "../src/server/admin/auth";

function arg(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

async function main() {
  const email = arg("email")?.trim().toLowerCase();
  const password = arg("password");
  const role = arg("role") ?? "admin";

  if (!email || !password) {
    console.error("usage: npm run admin:create -- --email=you@example.com --password='…'");
    process.exitCode = 2;
    return;
  }
  if (password.length < 12) {
    console.error("password must be at least 12 characters");
    process.exitCode = 2;
    return;
  }

  const db = getDb();
  const passwordHash = await hashPassword(password);
  const existing = await db
    .select({ id: schema.adminUsers.id })
    .from(schema.adminUsers)
    .where(eq(schema.adminUsers.email, email))
    .limit(1);

  if (existing[0]) {
    await db
      .update(schema.adminUsers)
      .set({ passwordHash, role, disabledAt: null })
      .where(eq(schema.adminUsers.id, existing[0].id));
    console.log(`Updated password for ${email} (role ${role}). Existing sessions keep working until they expire.`);
  } else {
    await db.insert(schema.adminUsers).values({ email, passwordHash, role });
    console.log(`Created admin ${email} (role ${role}).`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
