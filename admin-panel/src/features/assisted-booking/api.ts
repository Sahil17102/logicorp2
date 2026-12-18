import { api } from "@/lib/api";
import type {
  AssistedBootstrap,
  AssistedOrder,
  AssistedOrderPayload,
  AssistedRate,
  AssistedSeller,
  PickupAddress,
} from "./types";

export const assistedBookingApi = {
  bootstrap: async (search = ""): Promise<AssistedBootstrap> => {
    const { data } = await api.get("/assisted-booking", { params: search ? { search } : undefined });
    return data;
  },

  warehouses: async (sellerId: string): Promise<{
    seller: AssistedSeller;
    wallet: { balance: number; currency: string };
    addresses: PickupAddress[];
  }> => {
    const { data } = await api.get(`/assisted-booking/sellers/${sellerId}/warehouses`);
    return data;
  },

  rates: async (payload: {
    sellerId: string;
    pickupAddressId: string;
    destination: string;
    weight: number;
    length: number;
    breadth: number;
    height: number;
    paymentType: "prepaid" | "cod";
    orderAmount: number;
  }): Promise<AssistedRate[]> => {
    const { data } = await api.post("/assisted-booking/rates", payload);
    return data.data;
  },

  book: async (payload: AssistedOrderPayload): Promise<{
    order: AssistedOrder;
    warning?: string;
    wallet: { balance: number; currency: string };
  }> => {
    const { data } = await api.post("/assisted-booking/orders", payload);
    return data;
  },

  lookupPincode: async (pincode: string): Promise<{ city?: string; state?: string }> => {
    const { data } = await api.get(`/locations/pincode-lookup/${pincode}`);
    return data.location ?? data;
  },
};
