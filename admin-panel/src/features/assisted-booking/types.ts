export interface AssistedSeller {
  id: string;
  name: string | null;
  businessName: string | null;
  email: string | null;
  phone: string | null;
  plan: string;
  wallet: { balance: number; currency: string };
}

export interface PickupAddress {
  id: string;
  nickname: string;
  contactName: string;
  phone: string;
  addressLine1: string;
  addressLine2?: string;
  city: string;
  state: string;
  pincode: string;
}

export interface AssistedRate {
  courierId: string;
  name: string;
  serviceProvider: string;
  serviceProviderDisplayName: string;
  mode: "air" | "surface";
  chargeableWeight: number;
  rate: {
    forward: number;
    rto: number;
    codCharges: number;
    otherCharges: number;
    freightCharge: number;
    totalCharge: number;
  };
  tag?: "economy" | "fastest";
}

export interface AssistedOrder {
  id: string;
  orderId: string;
  awb: string;
  userId: string;
  assistedSellerId?: string;
  status: string;
  paymentType: "prepaid" | "cod";
  orderAmount: number;
  courierName?: string;
  createdAt: string;
  deliveryAddress?: { contactName?: string };
}

export interface AssistedBootstrap {
  sellers: AssistedSeller[];
  stats: { total: number; recent: number; delivered: number };
  orders: AssistedOrder[];
}

export interface AssistedProduct {
  name: string;
  sku?: string;
  hsn?: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
}

export interface AssistedOrderPayload {
  sellerId: string;
  pickupAddressId: string;
  orderDate: string;
  preferredPickupDate: string;
  preferredPickupTime?: string;
  paymentType: "prepaid" | "cod";
  buyerName: string;
  buyerPhone: string;
  buyerEmail?: string;
  pincode: string;
  city: string;
  state: string;
  address: string;
  address2?: string;
  products: AssistedProduct[];
  weight: number;
  length: number;
  breadth: number;
  height: number;
  chargeableWeight: number;
  orderAmount: number;
  codAmount: number;
  courierId: string;
  courierName: string;
  serviceProvider: string;
  rate: AssistedRate["rate"];
}
