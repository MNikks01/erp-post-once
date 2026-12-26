-- One org per deployment customer. A key acts as an agent (submits decisions), an approver (approves and resolves)
-- or an admin (both, plus master data).
CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  org         text NOT NULL,
  name        text NOT NULL,
  role        text NOT NULL CHECK (role IN ('agent', 'approver', 'admin')),
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

CREATE TABLE idempotency_keys (
  api_key_id    bigint NOT NULL REFERENCES api_keys(id),
  key           text NOT NULL,
  request_hash  char(64) NOT NULL,
  status_code   int,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, key)
);

-- Master data, synced from the ERP. Rules are checked against it before anything is posted.
CREATE TABLE vendors (
  org              text NOT NULL,
  code             text NOT NULL,
  name             text NOT NULL,
  currency         char(3) NOT NULL,
  status           text NOT NULL CHECK (status IN ('active', 'blocked')),
  -- A payment soon after a bank-detail change is the classic payment-fraud pattern, so it needs a person.
  bank_changed_at  timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org, code)
);

CREATE TABLE purchase_orders (
  org           text NOT NULL,
  number        text NOT NULL,
  vendor_code   text NOT NULL,
  currency      char(3) NOT NULL,
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org, number),
  FOREIGN KEY (org, vendor_code) REFERENCES vendors (org, code)
);

-- An agent's decision and its way into the ERP. external_id is sent with every create and is how the ERP
-- and the reconciler find the record again.
CREATE TABLE decisions (
  id                uuid PRIMARY KEY,
  org               text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('post_bill', 'pay_bill')),
  external_id       text NOT NULL UNIQUE,
  submitted_by      bigint NOT NULL REFERENCES api_keys(id),
  agent_run_id      text,
  reason            text NOT NULL,
  vendor_code       text NOT NULL,
  invoice_number    text,
  po_number         text,
  bill_id           uuid REFERENCES decisions(id),
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  currency          char(3) NOT NULL,
  due_or_pay_date   date NOT NULL,
  status            text NOT NULL CHECK (status IN ('pending_approval', 'queued', 'posting', 'posted', 'rejected', 'failed')),
  violations        jsonb NOT NULL DEFAULT '[]',
  approved_by       text,
  attempts          int NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  lease_until       timestamptz,
  -- Set before the first create request leaves. Once true, the next attempt looks the record up before sending again.
  maybe_sent        boolean NOT NULL DEFAULT false,
  erp_doc_id        text,
  posted_by         text CHECK (posted_by IN ('create', 'duplicate', 'lookup', 'reconcile')),
  posted_at         timestamptz,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
-- One live bill per vendor invoice number: two agents racing on the same invoice cannot both get through.
CREATE UNIQUE INDEX decisions_one_live_invoice ON decisions (org, vendor_code, invoice_number)
  WHERE kind = 'post_bill' AND status NOT IN ('rejected', 'failed');
CREATE INDEX decisions_due ON decisions (next_attempt_at) WHERE status = 'queued';
CREATE INDEX decisions_leased ON decisions (lease_until) WHERE status = 'posting';
CREATE INDEX decisions_list ON decisions (org, created_at DESC, id);
CREATE INDEX decisions_by_status ON decisions (org, status, created_at DESC);
-- The reconciler matches hand-keyed ERP bills to ours by vendor invoice, across orgs.
CREATE INDEX decisions_invoice ON decisions (vendor_code, invoice_number) WHERE kind = 'post_bill';
CREATE INDEX decisions_po ON decisions (org, po_number) WHERE kind = 'post_bill';
-- The look-alike check: same vendor, same amount, another invoice number.
CREATE INDEX decisions_lookalike ON decisions (org, vendor_code, amount_minor) WHERE kind = 'post_bill';
CREATE INDEX decisions_bill ON decisions (bill_id) WHERE kind = 'pay_bill';

-- Every try at the ERP, with what came back.
CREATE TABLE attempts (
  id            bigserial PRIMARY KEY,
  decision_id   uuid NOT NULL REFERENCES decisions(id),
  attempt       int NOT NULL,
  action        text NOT NULL CHECK (action IN ('create', 'lookup')),
  outcome       text NOT NULL,
  detail        text,
  latency_ms    int NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attempts_decision ON attempts (decision_id, id);

CREATE TABLE discrepancies (
  id            bigserial PRIMARY KEY,
  org           text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('amount_mismatch', 'voided_in_erp', 'duplicate_in_erp')),
  decision_id   uuid NOT NULL REFERENCES decisions(id),
  erp_doc_id    text NOT NULL,
  detail        jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolved_by   text,
  note          text,
  found_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  UNIQUE (kind, erp_doc_id)
);
CREATE INDEX discrepancies_list ON discrepancies (org, status, id DESC);

-- Where the reconciler got to: it rescans from a little before this, so a clock skew between it and the ERP loses nothing.
CREATE TABLE reconcile_state (
  id          int PRIMARY KEY CHECK (id = 1),
  scanned_to  timestamptz NOT NULL
);

-- Append-only, hash-chained per org: an edited, removed or reordered event breaks the chain.
CREATE TABLE audit_heads (
  org        text PRIMARY KEY,
  last_seq   int NOT NULL,
  last_hash  char(64) NOT NULL
);
CREATE TABLE audit_events (
  org          text NOT NULL,
  seq          int NOT NULL,
  type         text NOT NULL,
  actor        text NOT NULL,
  decision_id  uuid,
  data         jsonb NOT NULL,
  created_at   timestamptz NOT NULL,
  prev_hash    char(64) NOT NULL,
  hash         char(64) NOT NULL,
  PRIMARY KEY (org, seq)
);
CREATE INDEX audit_events_decision ON audit_events (decision_id, seq) WHERE decision_id IS NOT NULL;
