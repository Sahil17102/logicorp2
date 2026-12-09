import { api } from "@/lib/api";
import type {
  ManualCourier,
  ManualCourierListResponse,
  ManualCourierPayload,
  ManualShipmentDetailResponse,
  ManualShipmentListResponse,
} from "./types";

export const manualCouriersApi = {
  list: async (params?: { search?: string; status?: string }): Promise<ManualCourierListResponse> =>
    (await api.get("/manual-couriers", { params })).data,
  create: async (payload: ManualCourierPayload): Promise<{ courier: ManualCourier }> =>
    (await api.post("/manual-couriers", payload)).data,
  update: async (id: string, payload: ManualCourierPayload): Promise<{ courier: ManualCourier }> =>
    (await api.patch(`/manual-couriers/${id}`, payload)).data,
  toggle: async (id: string): Promise<void> => { await api.patch(`/manual-couriers/${id}/toggle`); },
  remove: async (id: string): Promise<void> => { await api.delete(`/manual-couriers/${id}`); },
};

export const manualShipmentsApi = {
  list: async (params?: { search?: string; mode?: string; status?: string }): Promise<ManualShipmentListResponse> =>
    (await api.get("/manual-shipments", { params })).data,
  detail: async (id: string): Promise<ManualShipmentDetailResponse> =>
    (await api.get(`/manual-shipments/${id}`)).data,
  assign: async (id: string, courierId: string): Promise<void> => { await api.post(`/manual-shipments/${id}/assign`, { courierId }); },
  unassign: async (id: string): Promise<void> => { await api.post(`/manual-shipments/${id}/unassign`); },
  tracking: async (id: string, payload: Record<string, unknown>): Promise<void> => { await api.post(`/manual-shipments/${id}/tracking`, payload); },
  providerBooking: async (id: string, payload: { providerName: string; providerAwb: string }): Promise<void> => { await api.post(`/manual-shipments/${id}/provider-booking`, payload); },
  reconcile: async (id: string, payload: { localAwb: string; providerAwb?: string; notes?: string }): Promise<void> => { await api.post(`/manual-shipments/${id}/reconcile`, payload); },
};
