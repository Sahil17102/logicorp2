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
  pincodeCount: number;
  shipmentCount: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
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
