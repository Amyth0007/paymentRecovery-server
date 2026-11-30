CREATE TABLE "job_work_counters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_service_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_defect_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_vendors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"contact_person" text DEFAULT '' NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"mobile" text DEFAULT '' NOT NULL,
	"gst_number" text DEFAULT '' NOT NULL,
	"pan_number" text DEFAULT '' NOT NULL,
	"address" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"services" text[] DEFAULT '{}'::text[] NOT NULL,
	"payment_terms" text DEFAULT '' NOT NULL,
	"bank_details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"order_number" text NOT NULL,
	"vendor_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"order_date" text NOT NULL,
	"expected_delivery_date" text NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text DEFAULT '' NOT NULL,
	"hold_reason" text DEFAULT '' NOT NULL,
	"previous_status" text,
	"completion_note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_order_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"product_name" text NOT NULL,
	"product_code" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"processing_type" text DEFAULT '' NOT NULL,
	"quantity" double precision NOT NULL,
	"unit" text DEFAULT 'pcs' NOT NULL,
	"rate_minor" bigint DEFAULT 0 NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_dispatches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"dispatch_number" text NOT NULL,
	"order_id" uuid NOT NULL,
	"vendor_id" uuid NOT NULL,
	"challan_number" text DEFAULT '' NOT NULL,
	"dispatch_date" text NOT NULL,
	"expected_return_date" text DEFAULT '' NOT NULL,
	"transporter" text DEFAULT '' NOT NULL,
	"vehicle_number" text DEFAULT '' NOT NULL,
	"remarks" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'dispatched' NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by_name" text DEFAULT '' NOT NULL,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_dispatch_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"dispatch_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"quantity" double precision NOT NULL,
	"adjustment_reason" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"receipt_number" text NOT NULL,
	"dispatch_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"vendor_id" uuid NOT NULL,
	"received_date" text NOT NULL,
	"remarks" text DEFAULT '' NOT NULL,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_receipt_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"dispatch_item_id" uuid NOT NULL,
	"received_qty" double precision NOT NULL,
	"accepted_qty" double precision NOT NULL,
	"rejected_qty" double precision NOT NULL,
	"damaged_qty" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_inspections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"receipt_item_id" uuid NOT NULL,
	"inspected_qty" double precision NOT NULL,
	"accepted_qty" double precision NOT NULL,
	"rejected_qty" double precision NOT NULL,
	"rework_qty" double precision NOT NULL,
	"defect_category" text DEFAULT '' NOT NULL,
	"rejection_reason" text DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"inspection_date" text NOT NULL,
	"inspector_name" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_bills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"bill_number" text NOT NULL,
	"vendor_id" uuid NOT NULL,
	"order_id" uuid,
	"vendor_invoice_number" text DEFAULT '' NOT NULL,
	"invoice_date" text NOT NULL,
	"due_date" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"tax_minor" bigint DEFAULT 0 NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"paid_on" text NOT NULL,
	"method" text DEFAULT '' NOT NULL,
	"reference" text DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work_reconciliations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_work_counters" ADD CONSTRAINT "job_work_counters_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_service_categories" ADD CONSTRAINT "job_work_service_categories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_defect_categories" ADD CONSTRAINT "job_work_defect_categories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_vendors" ADD CONSTRAINT "job_work_vendors_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_vendors" ADD CONSTRAINT "job_work_vendors_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_orders" ADD CONSTRAINT "job_work_orders_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_orders" ADD CONSTRAINT "job_work_orders_vendor_id_job_work_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."job_work_vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_orders" ADD CONSTRAINT "job_work_orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_orders" ADD CONSTRAINT "job_work_orders_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_order_items" ADD CONSTRAINT "job_work_order_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_order_items" ADD CONSTRAINT "job_work_order_items_order_id_job_work_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."job_work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatches" ADD CONSTRAINT "job_work_dispatches_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatches" ADD CONSTRAINT "job_work_dispatches_order_id_job_work_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."job_work_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatches" ADD CONSTRAINT "job_work_dispatches_vendor_id_job_work_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."job_work_vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatches" ADD CONSTRAINT "job_work_dispatches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatch_items" ADD CONSTRAINT "job_work_dispatch_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatch_items" ADD CONSTRAINT "job_work_dispatch_items_dispatch_id_job_work_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."job_work_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_dispatch_items" ADD CONSTRAINT "job_work_dispatch_items_order_item_id_job_work_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."job_work_order_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipts" ADD CONSTRAINT "job_work_receipts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipts" ADD CONSTRAINT "job_work_receipts_dispatch_id_job_work_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."job_work_dispatches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipts" ADD CONSTRAINT "job_work_receipts_order_id_job_work_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."job_work_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipts" ADD CONSTRAINT "job_work_receipts_vendor_id_job_work_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."job_work_vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipts" ADD CONSTRAINT "job_work_receipts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipt_items" ADD CONSTRAINT "job_work_receipt_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipt_items" ADD CONSTRAINT "job_work_receipt_items_receipt_id_job_work_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."job_work_receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_receipt_items" ADD CONSTRAINT "job_work_receipt_items_dispatch_item_id_job_work_dispatch_items_id_fk" FOREIGN KEY ("dispatch_item_id") REFERENCES "public"."job_work_dispatch_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_inspections" ADD CONSTRAINT "job_work_inspections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_inspections" ADD CONSTRAINT "job_work_inspections_receipt_id_job_work_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."job_work_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_inspections" ADD CONSTRAINT "job_work_inspections_receipt_item_id_job_work_receipt_items_id_fk" FOREIGN KEY ("receipt_item_id") REFERENCES "public"."job_work_receipt_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_inspections" ADD CONSTRAINT "job_work_inspections_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_inspections" ADD CONSTRAINT "job_work_inspections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_bills" ADD CONSTRAINT "job_work_bills_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_bills" ADD CONSTRAINT "job_work_bills_vendor_id_job_work_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."job_work_vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_bills" ADD CONSTRAINT "job_work_bills_order_id_job_work_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."job_work_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_bills" ADD CONSTRAINT "job_work_bills_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_payments" ADD CONSTRAINT "job_work_payments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_payments" ADD CONSTRAINT "job_work_payments_bill_id_job_work_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."job_work_bills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_payments" ADD CONSTRAINT "job_work_payments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_reconciliations" ADD CONSTRAINT "job_work_reconciliations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work_reconciliations" ADD CONSTRAINT "job_work_reconciliations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_counters_org_kind" ON "job_work_counters" USING btree ("organization_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_service_categories_org_code" ON "job_work_service_categories" USING btree ("organization_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_defect_categories_org_name" ON "job_work_defect_categories" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_vendors_org_code" ON "job_work_vendors" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "job_work_vendors_org_status" ON "job_work_vendors" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_orders_org_number" ON "job_work_orders" USING btree ("organization_id","order_number");--> statement-breakpoint
CREATE INDEX "job_work_orders_org_status" ON "job_work_orders" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "job_work_orders_org_vendor" ON "job_work_orders" USING btree ("organization_id","vendor_id");--> statement-breakpoint
CREATE INDEX "job_work_order_items_order" ON "job_work_order_items" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_dispatches_org_number" ON "job_work_dispatches" USING btree ("organization_id","dispatch_number");--> statement-breakpoint
CREATE INDEX "job_work_dispatches_org_order" ON "job_work_dispatches" USING btree ("organization_id","order_id");--> statement-breakpoint
CREATE INDEX "job_work_dispatch_items_dispatch" ON "job_work_dispatch_items" USING btree ("dispatch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_receipts_org_number" ON "job_work_receipts" USING btree ("organization_id","receipt_number");--> statement-breakpoint
CREATE INDEX "job_work_receipts_org_dispatch" ON "job_work_receipts" USING btree ("organization_id","dispatch_id");--> statement-breakpoint
CREATE INDEX "job_work_receipt_items_receipt" ON "job_work_receipt_items" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "job_work_receipt_items_dispatch_item" ON "job_work_receipt_items" USING btree ("dispatch_item_id");--> statement-breakpoint
CREATE INDEX "job_work_inspections_org_receipt_item" ON "job_work_inspections" USING btree ("organization_id","receipt_item_id");--> statement-breakpoint
CREATE INDEX "job_work_inspections_receipt" ON "job_work_inspections" USING btree ("receipt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_work_bills_org_number" ON "job_work_bills" USING btree ("organization_id","bill_number");--> statement-breakpoint
CREATE INDEX "job_work_bills_org_vendor" ON "job_work_bills" USING btree ("organization_id","vendor_id");--> statement-breakpoint
CREATE INDEX "job_work_bills_org_status" ON "job_work_bills" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "job_work_payments_bill" ON "job_work_payments" USING btree ("bill_id");--> statement-breakpoint
CREATE INDEX "job_work_reconciliations_org_created" ON "job_work_reconciliations" USING btree ("organization_id","created_at");
