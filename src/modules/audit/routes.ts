import { Router } from "express";
import { z } from "zod";
import { keyOf, requireRole } from "../../lib/http.js";
import { verifyChain } from "./chain.js";
import type { AuditRepository } from "./repository.js";

const AuditQuery = z.object({
  before: z.coerce.number().int().positive().max(2_147_483_647).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function auditRoutes(repo: AuditRepository): Router {
  const router = Router();
  const reviewer = requireRole("approver", "admin");

  router.get("/v1/audit", reviewer, async (req, res) => {
    const { before, limit } = AuditQuery.parse(req.query);
    const events = await repo.list(keyOf(res).org, before, limit);
    res.json({ events, nextBefore: events.length === limit ? events.at(-1)!.seq : null });
  });

  router.get("/v1/audit/verify", reviewer, async (_req, res) => {
    const org = keyOf(res).org;
    res.json(await verifyChain(org, repo.all(org), await repo.head(org)));
  });

  return router;
}
