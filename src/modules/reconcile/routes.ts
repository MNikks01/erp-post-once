import { Router } from "express";
import { z } from "zod";
import { HttpError, keyOf, requireRole } from "../../lib/http.js";
import { IdParams, line } from "../../lib/params.js";
import { reconcile, type ReconcileDeps } from "./reconciler.js";

const ListQuery = z.object({
  status: z.enum(["open", "resolved"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const ResolveBody = z.object({ note: line(500) });

export function reconcileRoutes(deps: ReconcileDeps): Router {
  const router = Router();
  const reviewer = requireRole("approver", "admin");

  router.get("/v1/discrepancies", reviewer, async (req, res) => {
    const q = ListQuery.parse(req.query);
    res.json({ items: await deps.repo.list(keyOf(res).org, q.status, q.limit, q.offset), limit: q.limit, offset: q.offset });
  });

  router.post("/v1/discrepancies/:id/resolve", reviewer, async (req, res) => {
    const { id } = IdParams.parse(req.params);
    const key = keyOf(res);
    const r = await deps.repo.resolve(key.org, id, `key:${key.name}`, ResolveBody.parse(req.body).note);
    if (!r) throw new HttpError(404, "No open discrepancy with that id");
    res.json(r);
  });

  // The worker reconciles on a timer; this runs a scan now, for an operator who just fixed something in the ERP.
  router.post("/v1/reconcile", requireRole("admin"), async (_req, res) => {
    const summary = await reconcile(deps);
    res.status(summary.ran ? 200 : 409).json(summary.ran ? summary : { error: "A reconciliation is already running", ...summary });
  });

  return router;
}
