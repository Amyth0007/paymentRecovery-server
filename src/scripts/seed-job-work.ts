/**
 * Fills the Job Work module of the demo organization ("Vertex Distribution Pvt Ltd") with working data.
 * Only that organization's job-work rows are replaced; nothing else is touched.
 *
 *   npm run seed:job-work
 */
import "dotenv/config";
import { and, eq, like } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { connectDatabase, db, disconnectDatabase } from "../database/connection.js";
import { databaseOptions } from "../database/options.js";
import * as t from "../database/schema.js";
import type { AuthContext } from "../common/auth/auth-context.js";
import { seedJobWork } from "./job-work-demo-data.js";

const ORG_NAME = "Vertex Distribution Pvt Ltd";
const DOMAIN = "vertexdistribution.test";

const env = loadEnv();
await connectDatabase({ ...databaseOptions(env), runMigrations: false });
try {
  const [org] = await db
    .select({ id: t.organizations.id })
    .from(t.organizations)
    .where(eq(t.organizations.name, ORG_NAME))
    .limit(1);
  if (!org) throw new Error(`${ORG_NAME} not found. Run "npm run seed:demo" first.`);
  const [admin] = await db
    .select({ id: t.users.id })
    .from(t.users)
    .where(and(eq(t.users.organizationId, org.id), eq(t.users.role, "org_admin"), like(t.users.email, `%@${DOMAIN}`)))
    .limit(1);
  if (!admin) throw new Error(`No demo org admin found in ${ORG_NAME}; refusing to touch it.`);
  const actor: AuthContext = {
    userId: admin.id,
    role: "org_admin",
    organizationId: org.id,
    tokenVersion: 0,
    mustChangePassword: false,
  };
  const summary = await seedJobWork(actor, { ip: "103.21.58.14", userAgent: "demo-seed" });
  console.log(`\nJob Work data ready for ${ORG_NAME}`);
  const { orderStatuses: _o, billStatuses: _b, ...counts } = summary;
  console.table(counts);
  console.log("Order statuses:", summary.orderStatuses);
  console.log("Bill statuses:", summary.billStatuses);
} finally {
  await disconnectDatabase();
}
