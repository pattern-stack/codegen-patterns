CREATE TABLE IF NOT EXISTS "accounts" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT(255) NOT NULL,
  CONSTRAINT "accounts_name_len" CHECK (length("name") <= 255)
);
CREATE TABLE IF NOT EXISTS "catalog_entries" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "sku" TEXT(64) NOT NULL,
  "title" TEXT NOT NULL,
  "price_cents" INTEGER,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deleted_at" TEXT,
  CONSTRAINT "catalog_entries_sku_len" CHECK (length("sku") <= 64)
);
CREATE INDEX IF NOT EXISTS "catalog_entries_user_id_idx" ON "catalog_entries" ("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS "catalog_entries_tenant_id_sku_uniq" ON "catalog_entries" (ifnull("tenant_id", X'00'), ifnull("sku", X'00'));
CREATE INDEX IF NOT EXISTS "catalog_entries_tenant_id_idx" ON "catalog_entries" ("tenant_id");
CREATE TABLE IF NOT EXISTS "communications" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "occurred_at" TEXT NOT NULL,
  "source" TEXT(32) NOT NULL,
  "external_id" TEXT NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT "communications_id_kind_uniq" UNIQUE ("id", "kind"),
  CONSTRAINT "communications_id_tenant_id_uniq" UNIQUE ("id", "tenant_id"),
  CONSTRAINT "communications_kind_in" CHECK ("kind" IN ('meeting', 'email', 'message')),
  CONSTRAINT "communications_source_len" CHECK (length("source") <= 32)
);
CREATE UNIQUE INDEX IF NOT EXISTS "communications_tenant_id_source_external_id_uniq" ON "communications" (ifnull("tenant_id", X'00'), ifnull("source", X'00'), ifnull("external_id", X'00'));
CREATE INDEX IF NOT EXISTS "communications_tenant_id_idx" ON "communications" ("tenant_id");
CREATE TABLE IF NOT EXISTS "tenants" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT(255) NOT NULL,
  CONSTRAINT "tenants_name_len" CHECK (length("name") <= 255)
);
CREATE TABLE IF NOT EXISTS "persons" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id"),
  "email" TEXT(255) NOT NULL,
  "first_name" TEXT(100) NOT NULL,
  "last_name" TEXT(100) NOT NULL,
  "nicknames" TEXT,
  "preferred_channels" TEXT NOT NULL DEFAULT '["email"]',
  CONSTRAINT "persons_email_len" CHECK (length("email") <= 255),
  CONSTRAINT "persons_first_name_len" CHECK (length("first_name") <= 100),
  CONSTRAINT "persons_last_name_len" CHECK (length("last_name") <= 100)
);
CREATE INDEX IF NOT EXISTS "persons_tenant_id_idx" ON "persons" ("tenant_id");
CREATE INDEX IF NOT EXISTS "persons_email_idx" ON "persons" ("email");
CREATE TABLE IF NOT EXISTS "users" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "person_id" TEXT REFERENCES "persons"("id") ON DELETE RESTRICT,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id"),
  "email" TEXT(255) NOT NULL,
  CONSTRAINT "users_email_len" CHECK (length("email") <= 255)
);
CREATE INDEX IF NOT EXISTS "users_tenant_id_idx" ON "users" ("tenant_id");
CREATE INDEX IF NOT EXISTS "users_email_idx" ON "users" ("email");
CREATE INDEX IF NOT EXISTS "users_person_id_idx" ON "users" ("person_id");
CREATE TABLE IF NOT EXISTS "contacts" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "account_id" TEXT REFERENCES "accounts"("id") ON DELETE RESTRICT,
  "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "first_name" TEXT(100) NOT NULL,
  "last_name" TEXT(100) NOT NULL,
  "email" TEXT(255) NOT NULL,
  "title" TEXT(200),
  "phone" TEXT(50),
  "linkedin_url" TEXT(500),
  "external_id" TEXT,
  "provider" TEXT,
  "provider_metadata" TEXT,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deleted_at" TEXT,
  "deleted_at_source" TEXT,
  CONSTRAINT "contacts_first_name_len" CHECK (length("first_name") <= 100),
  CONSTRAINT "contacts_last_name_len" CHECK (length("last_name") <= 100),
  CONSTRAINT "contacts_email_len" CHECK (length("email") <= 255),
  CONSTRAINT "contacts_title_len" CHECK (length("title") <= 200),
  CONSTRAINT "contacts_phone_len" CHECK (length("phone") <= 50),
  CONSTRAINT "contacts_linkedin_url_len" CHECK (length("linkedin_url") <= 500)
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_contacts_provider_external_id" ON "contacts" ("provider", "external_id");
CREATE INDEX IF NOT EXISTS "contacts_account_id_idx" ON "contacts" ("account_id");
CREATE INDEX IF NOT EXISTS "contacts_user_id_idx" ON "contacts" ("user_id");
CREATE TABLE IF NOT EXISTS "customers" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "name" TEXT(255) NOT NULL,
  "status" TEXT NOT NULL,
  CONSTRAINT "customers_id_tenant_id_uniq" UNIQUE ("id", "tenant_id"),
  CONSTRAINT "customers_name_len" CHECK (length("name") <= 255),
  CONSTRAINT "customers_status_in" CHECK ("status" IN ('open', 'won', 'lost'))
);
CREATE INDEX IF NOT EXISTS "customers_status_idx" ON "customers" ("status");
CREATE INDEX IF NOT EXISTS "customers_tenant_id_idx" ON "customers" ("tenant_id");
CREATE TABLE IF NOT EXISTS "deal_states" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tenant_id" TEXT REFERENCES "tenants"("id"),
  "name" TEXT(50) NOT NULL,
  "display_name" TEXT(100) NOT NULL,
  "state_type" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "probability_default" INTEGER,
  "color" TEXT(20),
  "weight" INTEGER NOT NULL DEFAULT 0,
  "description" TEXT,
  "metadata" TEXT,
  CONSTRAINT "deal_states_probability_default_range_check" CHECK ("probability_default" >= 0 AND "probability_default" <= 100),
  CONSTRAINT "deal_states_name_len" CHECK (length("name") <= 50),
  CONSTRAINT "deal_states_display_name_len" CHECK (length("display_name") <= 100),
  CONSTRAINT "deal_states_state_type_in" CHECK ("state_type" IN ('open', 'won', 'lost', 'stalled')),
  CONSTRAINT "deal_states_color_len" CHECK (length("color") <= 20)
);
CREATE INDEX IF NOT EXISTS "deal_states_tenant_id_idx" ON "deal_states" ("tenant_id");
CREATE TABLE IF NOT EXISTS "deals" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "closed_by_id" TEXT REFERENCES "users"("id") ON DELETE RESTRICT,
  "account_id" TEXT NOT NULL REFERENCES "accounts"("id") ON DELETE RESTRICT,
  "name" TEXT(255) NOT NULL,
  "amount" TEXT,
  "stage" TEXT NOT NULL,
  "close_date" TEXT,
  "probability" INTEGER,
  "external_id" TEXT,
  "provider" TEXT,
  "provider_metadata" TEXT,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deleted_at" TEXT,
  "deleted_at_source" TEXT,
  CONSTRAINT "deals_amount_range_check" CHECK ("amount" NOT GLOB '*[^0-9.eE+-]*' AND "amount" GLOB '*[0-9]*'),
  CONSTRAINT "deals_name_len" CHECK (length("name") <= 255),
  CONSTRAINT "deals_stage_in" CHECK ("stage" IN ('prospecting', 'qualification', 'proposal', 'negotiation', 'closed_won', 'closed_lost')),
  CONSTRAINT "deals_close_date_date" CHECK ("close_date" is date("close_date"))
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_deals_provider_external_id" ON "deals" ("provider", "external_id");
CREATE INDEX IF NOT EXISTS "deals_owner_id_idx" ON "deals" ("owner_id");
CREATE INDEX IF NOT EXISTS "deals_closed_by_id_idx" ON "deals" ("closed_by_id");
CREATE INDEX IF NOT EXISTS "deals_account_id_idx" ON "deals" ("account_id");
CREATE TABLE IF NOT EXISTS "email_threads" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "topic" TEXT
);
CREATE TABLE IF NOT EXISTS "emails" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'email',
  "tenant_id" TEXT NOT NULL,
  "thread_id" TEXT REFERENCES "email_threads"("id") ON DELETE RESTRICT,
  "subject" TEXT NOT NULL,
  CONSTRAINT "emails_communication_kind_fk" FOREIGN KEY ("id", "kind") REFERENCES "communications"("id", "kind") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "emails_communication_tenant_fk" FOREIGN KEY ("id", "tenant_id") REFERENCES "communications"("id", "tenant_id") ON DELETE CASCADE,
  CONSTRAINT "emails_kind_check" CHECK ("kind" = 'email')
);
CREATE INDEX IF NOT EXISTS "emails_thread_id_idx" ON "emails" ("thread_id");
CREATE INDEX IF NOT EXISTS "emails_tenant_id_idx" ON "emails" ("tenant_id");
CREATE TABLE IF NOT EXISTS "invoices" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "customer_id" TEXT NOT NULL REFERENCES "accounts"("id") ON DELETE RESTRICT,
  "number" TEXT(32) NOT NULL,
  "share_slug" TEXT,
  "contact_email" TEXT,
  "status" TEXT NOT NULL,
  "line_count" INTEGER NOT NULL,
  "discount_percent" TEXT,
  "issued_at" TEXT NOT NULL,
  "due_at" TEXT,
  "paid_at" TEXT,
  "tenant_id" TEXT NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deleted_at" TEXT,
  CONSTRAINT "invoices_line_count_range_check" CHECK ("line_count" >= 1),
  CONSTRAINT "invoices_discount_percent_range_check" CHECK ("discount_percent" NOT GLOB '*[^0-9.eE+-]*' AND "discount_percent" GLOB '*[0-9]*' AND CAST("discount_percent" AS REAL) >= 0 AND CAST("discount_percent" AS REAL) <= 100),
  CONSTRAINT "invoices_paid_has_a_date" CHECK ("status" <> 'paid' OR "paid_at" IS NOT NULL),
  CONSTRAINT "invoices_due_not_before_issued" CHECK ("due_at" IS NULL OR "due_at" >= "issued_at"),
  CONSTRAINT "invoices_number_len" CHECK (length("number") <= 32),
  CONSTRAINT "invoices_status_in" CHECK ("status" IN ('open', 'paid'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "invoices_number_lower_uniq" ON "invoices" ("tenant_id", (lower("number"))) WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "invoices_share_slug_uniq" ON "invoices" ("share_slug") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "invoices_tenant_id_customer_id_issued_at_idx" ON "invoices" ("tenant_id", "customer_id", "issued_at" DESC);
CREATE INDEX IF NOT EXISTS "invoices_customer_id_issued_at_idx" ON "invoices" ("customer_id", "issued_at");
CREATE INDEX IF NOT EXISTS "invoices_unpaid_due_idx" ON "invoices" ("tenant_id", "due_at") WHERE "paid_at" IS NULL AND "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "invoices_contact_email_lower_idx" ON "invoices" ("tenant_id", (lower("contact_email")));
CREATE INDEX IF NOT EXISTS "invoices_tenant_id_idx" ON "invoices" ("tenant_id");
CREATE TABLE IF NOT EXISTS "meetings" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'meeting',
  "tenant_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "starts_at" TEXT NOT NULL,
  "ends_at" TEXT,
  "link" TEXT,
  CONSTRAINT "meetings_id_tenant_id_uniq" UNIQUE ("id", "tenant_id"),
  CONSTRAINT "meetings_communication_kind_fk" FOREIGN KEY ("id", "kind") REFERENCES "communications"("id", "kind") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "meetings_communication_tenant_fk" FOREIGN KEY ("id", "tenant_id") REFERENCES "communications"("id", "tenant_id") ON DELETE CASCADE,
  CONSTRAINT "meetings_kind_check" CHECK ("kind" = 'meeting')
);
CREATE INDEX IF NOT EXISTS "meetings_tenant_id_idx" ON "meetings" ("tenant_id");
CREATE TABLE IF NOT EXISTS "meeting_transcripts" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "meeting_id" TEXT NOT NULL,
  "language" TEXT,
  "tenant_id" TEXT NOT NULL,
  CONSTRAINT "meeting_transcripts_meeting_fk" FOREIGN KEY ("meeting_id", "tenant_id") REFERENCES "meetings"("id", "tenant_id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "meeting_transcripts_meeting_id_idx" ON "meeting_transcripts" ("meeting_id");
CREATE INDEX IF NOT EXISTS "meeting_transcripts_tenant_id_idx" ON "meeting_transcripts" ("tenant_id");
CREATE TABLE IF NOT EXISTS "members" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT(255) NOT NULL,
  "tenant_id" TEXT NOT NULL,
  CONSTRAINT "members_id_tenant_id_uniq" UNIQUE ("id", "tenant_id"),
  CONSTRAINT "members_name_len" CHECK (length("name") <= 255)
);
CREATE INDEX IF NOT EXISTS "members_tenant_id_idx" ON "members" ("tenant_id");
CREATE TABLE IF NOT EXISTS "orders" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "customer_id" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  CONSTRAINT "orders_id_customer_id_tenant_id_uniq" UNIQUE ("id", "customer_id", "tenant_id"),
  CONSTRAINT "orders_customer_fk" FOREIGN KEY ("customer_id", "tenant_id") REFERENCES "customers"("id", "tenant_id") ON DELETE RESTRICT,
  CONSTRAINT "orders_status_in" CHECK ("status" IN ('open', 'shipped'))
);
CREATE INDEX IF NOT EXISTS "orders_customer_id_idx" ON "orders" ("customer_id");
CREATE INDEX IF NOT EXISTS "orders_tenant_id_idx" ON "orders" ("tenant_id");
CREATE TABLE IF NOT EXISTS "notes" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "author_id" TEXT NOT NULL,
  "customer_id" TEXT NOT NULL,
  "order_id" TEXT REFERENCES "orders"("id") ON DELETE SET NULL,
  "source_id" TEXT REFERENCES "notes"("id") ON DELETE RESTRICT,
  "body" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  CONSTRAINT "notes_author_fk" FOREIGN KEY ("author_id", "tenant_id") REFERENCES "members"("id", "tenant_id") ON DELETE RESTRICT,
  CONSTRAINT "notes_customer_fk" FOREIGN KEY ("customer_id", "tenant_id") REFERENCES "customers"("id", "tenant_id") ON DELETE CASCADE,
  CONSTRAINT "notes_order_customer_id_tenant_id_fk" FOREIGN KEY ("order_id", "customer_id", "tenant_id") REFERENCES "orders"("id", "customer_id", "tenant_id") ON DELETE NO ACTION
);
CREATE INDEX IF NOT EXISTS "notes_author_id_idx" ON "notes" ("author_id");
CREATE INDEX IF NOT EXISTS "notes_customer_id_idx" ON "notes" ("customer_id");
CREATE INDEX IF NOT EXISTS "notes_order_id_idx" ON "notes" ("order_id");
CREATE INDEX IF NOT EXISTS "notes_source_id_idx" ON "notes" ("source_id");
CREATE INDEX IF NOT EXISTS "notes_tenant_id_idx" ON "notes" ("tenant_id");
CREATE TABLE IF NOT EXISTS "organizations" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "parent_id" TEXT REFERENCES "organizations"("id") ON DELETE RESTRICT,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id"),
  "name" TEXT(255) NOT NULL,
  "domain" TEXT(255),
  CONSTRAINT "organizations_name_len" CHECK (length("name") <= 255),
  CONSTRAINT "organizations_domain_len" CHECK (length("domain") <= 255)
);
CREATE INDEX IF NOT EXISTS "organizations_tenant_id_idx" ON "organizations" ("tenant_id");
CREATE INDEX IF NOT EXISTS "organizations_domain_idx" ON "organizations" ("domain");
CREATE INDEX IF NOT EXISTS "organizations_parent_id_idx" ON "organizations" ("parent_id");
CREATE TABLE IF NOT EXISTS "opportunities" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
  "owner_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "state_id" TEXT NOT NULL REFERENCES "deal_states"("id") ON DELETE RESTRICT,
  "tenant_id" TEXT NOT NULL REFERENCES "tenants"("id"),
  "name" TEXT(255) NOT NULL,
  "amount" TEXT,
  "currency" TEXT(3) DEFAULT 'USD',
  "expected_close_date" TEXT,
  "closed_at" TEXT,
  CONSTRAINT "opportunities_amount_range_check" CHECK ("amount" NOT GLOB '*[^0-9.eE+-]*' AND "amount" GLOB '*[0-9]*'),
  CONSTRAINT "opportunities_name_len" CHECK (length("name") <= 255),
  CONSTRAINT "opportunities_currency_len" CHECK (length("currency") <= 3),
  CONSTRAINT "opportunities_expected_close_date_date" CHECK ("expected_close_date" is date("expected_close_date"))
);
CREATE INDEX IF NOT EXISTS "opportunities_tenant_id_idx" ON "opportunities" ("tenant_id");
CREATE INDEX IF NOT EXISTS "opportunities_organization_id_idx" ON "opportunities" ("organization_id");
CREATE INDEX IF NOT EXISTS "opportunities_owner_id_idx" ON "opportunities" ("owner_id");
CREATE INDEX IF NOT EXISTS "opportunities_state_id_idx" ON "opportunities" ("state_id");
CREATE TABLE IF NOT EXISTS "opportunity_line_items" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "opportunity_id" TEXT NOT NULL REFERENCES "opportunities"("id") ON DELETE CASCADE,
  "product_name" TEXT(255) NOT NULL,
  "quantity" INTEGER NOT NULL,
  "unit_price" TEXT,
  CONSTRAINT "opportunity_line_items_unit_price_range_check" CHECK ("unit_price" NOT GLOB '*[^0-9.eE+-]*' AND "unit_price" GLOB '*[0-9]*'),
  CONSTRAINT "opportunity_line_items_product_name_len" CHECK (length("product_name") <= 255)
);
CREATE INDEX IF NOT EXISTS "opportunity_line_items_opportunity_id_idx" ON "opportunity_line_items" ("opportunity_id");
CREATE TABLE IF NOT EXISTS "price_lists" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT(255) NOT NULL,
  CONSTRAINT "price_lists_name_len" CHECK (length("name") <= 255)
);
CREATE TABLE IF NOT EXISTS "price_changes" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "price_list_id" TEXT NOT NULL REFERENCES "price_lists"("id") ON DELETE CASCADE,
  "entry" INTEGER NOT NULL,
  "note" TEXT(255) NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT "price_changes_note_len" CHECK (length("note") <= 255)
);
CREATE UNIQUE INDEX IF NOT EXISTS "price_changes_price_list_id_entry_uniq" ON "price_changes" ("price_list_id", "entry");
CREATE TABLE IF NOT EXISTS "price_list_versions" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "price_list_id" TEXT NOT NULL REFERENCES "price_lists"("id") ON DELETE CASCADE,
  "currency" TEXT(3) NOT NULL,
  "number" INTEGER,
  "label" TEXT,
  "frozen_at" TEXT,
  "live_from" TEXT,
  "live_until" TEXT,
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT "price_list_versions_numbered_check" CHECK (("number" IS NULL) = ("frozen_at" IS NULL)),
  CONSTRAINT "price_list_versions_live_check" CHECK ("live_from" IS NULL OR "frozen_at" IS NOT NULL),
  CONSTRAINT "price_list_versions_until_check" CHECK ("live_until" IS NULL OR ("live_from" IS NOT NULL AND "live_until" >= "live_from")),
  CONSTRAINT "price_list_versions_currency_len" CHECK (length("currency") <= 3)
);
CREATE UNIQUE INDEX IF NOT EXISTS "price_list_versions_one_draft_uniq" ON "price_list_versions" ("price_list_id") WHERE "frozen_at" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "price_list_versions_one_waiting_uniq" ON "price_list_versions" ("price_list_id") WHERE "frozen_at" IS NOT NULL AND "live_from" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "price_list_versions_one_live_uniq" ON "price_list_versions" ("price_list_id") WHERE "live_from" IS NOT NULL AND "live_until" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "price_list_versions_price_list_id_number_uniq" ON "price_list_versions" ("price_list_id", "number");
CREATE TABLE IF NOT EXISTS "price_list_lines" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "price_list_version_id" TEXT NOT NULL REFERENCES "price_list_versions"("id") ON DELETE CASCADE,
  "code" TEXT(32) NOT NULL,
  "price" TEXT NOT NULL,
  CONSTRAINT "price_list_lines_price_range_check" CHECK ("price" NOT GLOB '*[^0-9.eE+-]*' AND "price" GLOB '*[0-9]*'),
  CONSTRAINT "price_list_lines_code_len" CHECK (length("code") <= 32)
);
CREATE UNIQUE INDEX IF NOT EXISTS "price_list_lines_price_list_version_id_code_uniq" ON "price_list_lines" ("price_list_version_id", "code");
CREATE TABLE IF NOT EXISTS "warehouses" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "name" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "warehouses_tenant_id_idx" ON "warehouses" ("tenant_id");
