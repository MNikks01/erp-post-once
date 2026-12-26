import { type RequestHandler, Router } from "express";
import { HttpError, keyOf, requireRole } from "../../lib/http.js";
import type { AuditRepository } from "../audit/repository.js";
import type { DecisionRepository } from "./repository.js";
import { ListQuery, PoBody, PoParams, RejectBody, ReviewBody, SubmitBody, UuidParams, VendorBody, VendorParams } from "./schemas.js";
import { type DecisionService, view } from "./service.js";

export function decisionRoutes(deps: {
  service: DecisionService;
  repo: DecisionRepository;
  audit: AuditRepository;
  idempotency: RequestHandler;
  submitLimit: RequestHandler;
}): Router {
  const router = Router();
  const reviewer = requireRole("approver", "admin");

  // Agents retry on timeouts, so a create without an Idempotency-Key is refused rather than risk a second decision.
  router.post("/v1/decisions", requireRole("agent", "admin"), deps.submitLimit, (req, res, next) =>
    req.header("idempotency-key") ? next() : void res.status(400).json({ error: "Idempotency-Key header is required" }),
  );
  router.post("/v1/decisions", deps.idempotency, async (req, res) => {
    const result = await deps.service.submit(keyOf(res), SubmitBody.parse(req.body));
    if ("duplicateOf" in result)
      return void res.status(409).json({ error: "This vendor invoice already has a live bill", existingId: result.duplicateOf });
    res.status(201).json(view(result.decision));
  });

  router.get("/v1/decisions", async (req, res) => {
    const q = ListQuery.parse(req.query);
    const items = await deps.repo.list(keyOf(res).org, q);
    res.json({ items: items.map(view), limit: q.limit, offset: q.offset });
  });

  router.get("/v1/decisions/:id", async (req, res) => {
    const { id } = UuidParams.parse(req.params);
    const org = keyOf(res).org;
    const d = await deps.repo.get(org, id);
    if (!d) throw new HttpError(404, "Decision not found");
    const [attempts, audit] = await Promise.all([deps.repo.attempts(id), deps.audit.forDecision(org, id)]);
    res.json({ ...view(d), attemptLog: attempts, audit });
  });

  router.post("/v1/decisions/:id/approve", reviewer, async (req, res) => {
    const { id } = UuidParams.parse(req.params);
    res.json(view(await deps.service.review(keyOf(res), id, true, ReviewBody.parse(req.body ?? {}).note)));
  });

  router.post("/v1/decisions/:id/reject", reviewer, async (req, res) => {
    const { id } = UuidParams.parse(req.params);
    res.json(view(await deps.service.review(keyOf(res), id, false, RejectBody.parse(req.body).note)));
  });

  // Master data, normally synced from the ERP. Rules read it at submit time.
  router.put("/v1/vendors/:code", requireRole("admin"), async (req, res) => {
    const { code } = VendorParams.parse(req.params);
    const v = VendorBody.parse(req.body);
    await deps.repo.upsertVendor(keyOf(res).org, { code, ...v });
    res.json({ code, ...v });
  });

  router.put("/v1/purchase-orders/:number", requireRole("admin"), async (req, res) => {
    const { number } = PoParams.parse(req.params);
    const p = PoBody.parse(req.body);
    if (!(await deps.repo.upsertPo(keyOf(res).org, { number, ...p })))
      throw new HttpError(422, `Vendor ${p.vendor} is not in the vendor master`);
    res.json({ number, ...p });
  });

  return router;
}
