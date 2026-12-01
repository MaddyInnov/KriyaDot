// SPDX-License-Identifier: Apache-2.0
// Doctor REST surface (A14 + H9 repair mode):
//   GET  /api/doctor      → { ok, report }          (diagnosis only)
//   POST /api/doctor/fix  → { ok, dryRun, before, fixes, after }
//
// The GET report is the same DoctorReport the `kriyadot doctor` CLI
// verb renders (doctor.ts is the contract). HTTP status stays 200 even
// when checks fail — a failing check is data for the operator, not a
// failed request; the CLI maps report.exitCode to its process exit
// code.
//
// H9: the POST fix route is the repair counterpart. It lives on THIS
// router, under the same /api/doctor mount, so it carries exactly the
// same authentication as the diagnosis route — no separate surface, no
// separate policy. It runs runDoctorFix(): diagnose, apply only the
// registered safely-fixable repairs (see DOCTOR_FIX_CLASSIFICATION in
// doctor.ts), then diagnose again. Body: { dryRun?: boolean } — a dry
// run reports what would change and changes nothing. The route is
// never invoked by the plain diagnosis path; repair happens only when
// an operator explicitly asks (the CLI's --fix flag).
//
// HOST WIRING (index.ts):
//   app.use('/api/doctor', createDoctorRouter({
//     dataDir: config.dataDir, guard: resourceGuard, pcAccessStore,
//     counts: () => ({ activeTurns: agentRuntime.turnStates.size }),
//   }));

import express, { type Router } from 'express';
import { runDoctor, runDoctorFix, type DoctorHost } from './doctor.js';

export function createDoctorRouter(host: DoctorHost): Router {
  const router = express.Router();
  // The fix route reads a small JSON body. The host app installs a
  // global JSON parser before this mount; parsing here too keeps the
  // router correct when mounted standalone (tests) — a second parse of
  // an already-parsed body is a no-op in express.
  router.use(express.json());
  router.get('/', async (_req, res) => {
    try {
      const report = await runDoctor({ dataDir: host.dataDir, host });
      res.json({ ok: true, report });
    } catch (err) {
      // runDoctor degrades per-section and should not throw; this is a
      // last-resort guard so the route still answers honestly.
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
  router.post('/fix', async (req, res) => {
    try {
      const dryRun = (req.body as { dryRun?: unknown } | undefined)?.dryRun === true;
      const fixReport = await runDoctorFix({ dataDir: host.dataDir, host }, { dryRun });
      res.json({ ok: true, ...fixReport });
    } catch (err) {
      // runDoctorFix degrades per-check and per-handler; same last-resort
      // guard as the diagnosis route.
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
  return router;
}
