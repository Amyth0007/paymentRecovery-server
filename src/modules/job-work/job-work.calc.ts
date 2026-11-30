export const ORDER_STATUSES = [
  "draft",
  "created",
  "approved",
  "material_pending",
  "dispatched",
  "in_progress",
  "partially_received",
  "completed",
  "on_hold",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

const MANUAL: Record<OrderStatus, OrderStatus[]> = {
  draft: ["created", "cancelled"],
  created: ["approved", "cancelled", "on_hold"],
  approved: ["material_pending", "in_progress", "cancelled", "on_hold"],
  material_pending: ["in_progress", "cancelled", "on_hold"],
  dispatched: ["in_progress", "cancelled", "on_hold"],
  in_progress: ["completed", "on_hold"],
  partially_received: ["in_progress", "completed", "on_hold"],
  completed: [],
  on_hold: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus) {
  return MANUAL[from]?.includes(to) ?? false;
}

export function roundQty(value: number) {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

export function qtyEqual(a: number, b: number) {
  return Math.abs(a - b) < 0.0000005;
}

export function inspectionStatus(accepted: number, rejected: number, rework: number) {
  if (accepted > 0 && rejected <= 0 && rework <= 0) return "passed";
  if (accepted > 0) return "partially_passed";
  if (rework > 0) return "rework_required";
  return "rejected";
}

/** Next order status after material movement. Null means leave the current status alone. */
export function progressStatus(current: string, dispatched: number, received: number): string | null {
  if (["draft", "created", "cancelled", "completed", "on_hold"].includes(current)) {
    if (dispatched > 0.0000005 && (current === "approved" || current === "material_pending")) {
      if (received <= 0.0000005) return "dispatched";
      return received + 0.0000005 < dispatched ? "partially_received" : "in_progress";
    }
    return null;
  }
  if (dispatched <= 0.0000005) return "approved";
  if (received <= 0.0000005) return current === "in_progress" ? "in_progress" : "dispatched";
  if (received + 0.0000005 < dispatched) return "partially_received";
  return current === "partially_received" ? "in_progress" : current;
}

export function billStatus(amountMinor: number, taxMinor: number, paidMinor: number, cancelled: boolean) {
  if (cancelled) return "cancelled";
  const total = amountMinor + taxMinor;
  if (paidMinor <= 0) return "issued";
  if (paidMinor + 0.5 < total) return "partially_paid";
  return "paid";
}

export const DEFAULT_SERVICES = [
  { code: "cnc", name: "CNC Machining" },
  { code: "heat_treatment", name: "Heat Treatment" },
  { code: "powder_coating", name: "Powder Coating" },
  { code: "electroplating", name: "Electroplating" },
  { code: "welding", name: "Welding" },
  { code: "painting", name: "Painting" },
  { code: "fabrication", name: "Fabrication" },
  { code: "other", name: "Other" },
] as const;

export const DEFAULT_DEFECTS = ["Dimension", "Surface finish", "Coating", "Crack", "Incomplete process", "Other"];

export const DISPATCHABLE = new Set(["approved", "material_pending", "dispatched", "in_progress", "partially_received"]);
