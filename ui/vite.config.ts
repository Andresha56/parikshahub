import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// /api/<service>/... goes to that service (nginx does the same in Docker; see nginx.conf).
const ports = { applicant: 4001, payments: 4002, allocation: 4003, admitcard: 4004, scanning: 4005, scoring: 4006, results: 4007, notification: 4008, gateway: 4100 };
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: Object.fromEntries(Object.entries(ports).map(([svc, port]) => [`/api/${svc}`, { target: `http://127.0.0.1:${port}`, rewrite: (p: string) => p.replace(`/api/${svc}`, '') }])),
  },
});
