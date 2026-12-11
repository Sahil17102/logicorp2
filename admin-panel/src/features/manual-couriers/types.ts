import type { OrderAddress, OrderListItem, TrackingEvent } from "@/features/orders/types";

export type ManualShipmentMode = "unassigned" | "manual" | "provider_mapped";

export interface ManualCourier {
  id: string;
  name: string;
  internalCode: string;
  country: "India";
  minWeightKg: number;
  maxWeightKg: number;
  serviceTypes: ("b2c" | "b2b")[];
  paymentModes: ("prepaid" | "cod")[];
  allIndia: boolean;
  pincodes: string[];
  excludedPincodes: string[];
  pricing: ManualCourierPricing;
  pincodeCount: number;
  shipmentCount: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ManualCourierPricing {
  baseWeightKg: number;
  baseRate: number;
  additionalWeightKg: number;
  additionalRate: number;
  codFeeType: "fixed" | "percentage";
  codFee: number;
  minimumCodFee: number;
  gstPercent: number;
  rtoRate: number;
}

export interface ManualCourierPayload {
  name: string;
  internalCode: string;
  minWeightKg: number;
  maxWeightKg: number;
  serviceTypes: string[];
  paymentModes: string[];
  allIndia: boolean;
  pincodes: string[];
  excludedPincodes: string[];
  isActive?: boolean;
}

export interface ManualCourierListResponse {
  couriers: ManualCourier[];
  stats: { total: number; active: number; pincodeCoverage: number; shipments: number };
}

export interface ManualShipment {
  id: string;
  orderId: string;
  displayOrderId: string;
  localAwb: string;
  providerAwb: string;
  providerName?: string;
  courierId: string | null;
  courierName: string;
  merchant: { id: string; name: string; email?: string } | null;
  customer: OrderAddress;
  paymentType: "prepaid" | "cod";
  orderType: "b2c" | "b2b";
  orderAmount: number;
  freight: number;
  walletDebit: number;
  rateBreakdown?: {
    source?: "b2c_pricing_slabs" | "manual_courier_default";
    plan?: string;
    zoneCode?: string;
    slabIndex?: number;
    weightKg: number;
    baseCharge: number;
    additionalCharge: number;
    codCharge: number;
    gst: number;
    rtoRate: number;
    total: number;
  } | null;
  fulfilmentMode: ManualShipmentMode;
  status: string;
  bookedAt: string;
  createdAt: string;
}

export interface ManualShipmentListResponse {
  shipments: ManualShipment[];
  stats: { total: number; unassigned: number; manual: number; providerMapped: number; actionRequired: number };
}

export interface ManualShipmentDetailResponse {
  shipment: ManualShipment;
  order: OrderListItem;
  tracking: TrackingEvent[];
}
