import { defineConfig } from 'drizzle-kit';

// One migration history per service: SVC=payments npx drizzle-kit generate
const svc = process.env.SVC!;
export default defineConfig({
  dialect: 'postgresql',
  schema: `./src/services/${svc}/schema.ts`,
  out: `./drizzle/${svc}`,
});
