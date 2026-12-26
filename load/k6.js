// Load test: AP agents submitting freight bills (some retried with the same Idempotency-Key) while reviewers read.
// Run against the API on the host, with a worker and the mock ERP running:
//   k6 run -e BASE=http://localhost:3811 -e ADMIN=<admin key> -e AGENT=<agent key> -e REVIEWER=<approver key> load/k6.js
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const BASE = __ENV.BASE || "http://localhost:3000";
const json = (key, extra = {}) => ({ headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...extra } });
const replayed = new Counter("idempotent_replays");

export const options = {
  scenarios: {
    agents: { executor: "constant-arrival-rate", rate: 100, timeUnit: "1s", duration: "45s", preAllocatedVUs: 40, exec: "submit" },
    reviewers: { executor: "constant-vus", vus: 20, duration: "45s", exec: "review" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{name:submit}": ["p(95)<150"],
    "http_req_duration{name:list}": ["p(95)<150"],
    "http_req_duration{name:get}": ["p(95)<100"],
  },
};

export function setup() {
  const put = (url, body) =>
    check(http.put(`${BASE}${url}`, JSON.stringify(body), json(__ENV.ADMIN)), { "seed 200": (r) => r.status === 200 });
  put("/v1/vendors/MAERSK", { name: "Maersk Line", currency: "USD" });
  // Bills spread over 50 POs, as in real AP: each submit locks its PO, so one PO for everything would queue every agent.
  for (let i = 0; i < 50; i++)
    put(`/v1/purchase-orders/PO-LOAD-${i}`, { vendor: "MAERSK", currency: "USD", amountMinor: 1_000_000_000_000 });
  return { run: Date.now() };
}

export function submit({ run }) {
  const n = `${run}-${__VU}-${__ITER}`;
  const body = JSON.stringify({
    kind: "post_bill",
    vendor: "MAERSK",
    invoiceNumber: `LOAD-${n}`,
    poNumber: `PO-LOAD-${(__VU * 7 + __ITER) % 50}`,
    // Distinct per bill: the same vendor and amount under another invoice number is parked as a possible duplicate.
    amountMinor: 100_000 + __VU * 20_000 + __ITER, // stays under the auto-approve limit
    currency: "USD",
    dueDate: "2027-02-01",
    reason: "Load test: rates match the tariff",
  });
  const params = { ...json(__ENV.AGENT, { "idempotency-key": `load-${n}` }), tags: { name: "submit" } };
  check(http.post(`${BASE}/v1/decisions`, body, params), { "submit 201": (r) => r.status === 201 });
  // One agent in ten times out on its side and retries: the API must replay, not create.
  if (__ITER % 10 === 0) {
    const again = http.post(`${BASE}/v1/decisions`, body, params);
    if (check(again, { "retry replayed": (r) => r.status === 201 && r.headers["Idempotent-Replayed"] === "true" })) replayed.add(1);
  }
}

export function review() {
  const list = http.get(`${BASE}/v1/decisions?status=posted&limit=25`, { ...json(__ENV.REVIEWER), tags: { name: "list" } });
  check(list, { "list 200": (r) => r.status === 200 });
  const items = list.json("items") || [];
  if (items.length) {
    const id = items[Math.floor(Math.random() * items.length)].id;
    check(http.get(`${BASE}/v1/decisions/${id}`, { ...json(__ENV.REVIEWER), tags: { name: "get" } }), {
      "get 200": (r) => r.status === 200,
    });
  }
}
