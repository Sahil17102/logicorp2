import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { message } from "antd";
import { manualCouriersApi, manualShipmentsApi } from "./api";
import type { ManualCourierPayload } from "./types";

export const MANUAL_COURIERS_KEY = ["manual-couriers"] as const;
export const MANUAL_SHIPMENTS_KEY = ["manual-shipments"] as const;

function useRefresh() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: MANUAL_COURIERS_KEY });
    qc.invalidateQueries({ queryKey: MANUAL_SHIPMENTS_KEY });
  };
}

export function useManualCouriers(filters: { search?: string; status?: string } = {}) {
  return useQuery({ queryKey: [...MANUAL_COURIERS_KEY, filters], queryFn: () => manualCouriersApi.list(filters) });
}

export function useSaveManualCourier() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, payload }: { id?: string; payload: ManualCourierPayload }) => id ? manualCouriersApi.update(id, payload) : manualCouriersApi.create(payload),
    onSuccess: () => { message.success("Manual courier saved"); refresh(); },
    onError: (error: Error) => message.error(error.message),
  });
}

export function useToggleManualCourier() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: manualCouriersApi.toggle, onSuccess: refresh, onError: (error: Error) => message.error(error.message) });
}

export function useDeleteManualCourier() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: manualCouriersApi.remove, onSuccess: () => { message.success("Manual courier deleted"); refresh(); }, onError: (error: Error) => message.error(error.message) });
}

export function useManualShipments(filters: { search?: string; mode?: string; status?: string } = {}) {
  return useQuery({ queryKey: [...MANUAL_SHIPMENTS_KEY, filters], queryFn: () => manualShipmentsApi.list(filters) });
}

export function useManualShipmentDetail(id?: string) {
  return useQuery({ queryKey: [...MANUAL_SHIPMENTS_KEY, "detail", id], queryFn: () => manualShipmentsApi.detail(id!), enabled: !!id });
}

export function useManualShipmentAction() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async ({ action, id, payload }: { action: "assign" | "unassign" | "tracking" | "provider" | "reconcile"; id: string; payload?: any }) => {
      if (action === "assign") return manualShipmentsApi.assign(id, payload.courierId);
      if (action === "unassign") return manualShipmentsApi.unassign(id);
      if (action === "tracking") return manualShipmentsApi.tracking(id, payload);
      if (action === "provider") return manualShipmentsApi.providerBooking(id, payload);
      return manualShipmentsApi.reconcile(id, payload);
    },
    onSuccess: (_data, variables) => { message.success(variables.action === "tracking" ? "Tracking update published" : "Shipment updated"); refresh(); },
    onError: (error: Error) => message.error(error.message),
  });
}
