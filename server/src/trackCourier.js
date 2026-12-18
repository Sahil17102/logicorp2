export const TRACKCOURIER_COURIERS = [
  ["bluedart", "Blue Dart"],
  ["delhivery", "Delhivery"],
  ["dtdc", "DTDC"],
  ["indiapost", "India Post"],
  ["speedpost", "Speed Post"],
  ["xpressbees", "XpressBees"],
  ["shadowfax", "Shadowfax"],
  ["ekart", "Ekart Logistics"],
  ["trackon", "Trackon Courier"],
  ["shreemaruti", "Shree Maruti"],
  ["professional", "Professional Courier"],
  ["gati", "Gati"],
  ["safexpress", "Safexpress"],
  ["canadapost", "Canada Post"],
  ["shreetirupati", "Shree Tirupati Courier"],
  ["shreeanjani", "Shree Anjani Courier"],
  ["stcourier", "ST Courier"],
  ["vrl", "VRL Logistics"],
  ["skyking", "Skyking"],
  ["shreemahavir", "Shree Mahavir Courier"],
  ["shreenandan", "Shree Nandan Courier"],
  ["shiprocket", "Shiprocket"],
  ["indiapostinternational", "India Post International"],
  ["tciexpress", "TCI Express"],
  ["omlogistics", "Om Logistics"],
  ["vtrans", "V-Trans"],
  ["rivigo", "Rivigo"],
  ["tcifreight", "TCI Freight"],
  ["arccarrier", "ARC Carrier"],
  ["madhur", "Madhur Courier"],
  ["registeredpost", "Registered Post"],
  ["vxpress", "V-Xpress"],
  ["nitco", "NITCO Roadways"],
  ["poslaju", "Pos Laju"],
  ["gmsworldwide", "GMS Worldwide"],
  ["markexpress", "Mark Express"],
  ["dpworld", "DP World Express"],
  ["movin", "MOVIN Express"],
  ["valmo", "Valmo"],
  ["rworldexpress", "RWorld Express"],
  ["xindus", "Xindus"],
  ["allcargo", "Allcargo"],
  ["amazonshipping", "Amazon Shipping"],
].map(([slug, name]) => ({ slug, name }));

function comparable(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function resolveTrackCourier(value) {
  const candidate = comparable(value);
  if (!candidate) return null;
  if (["dlvystandard", "delhiverystandard"].includes(candidate)) return "delhivery";
  return TRACKCOURIER_COURIERS.find((courier) => (
    comparable(courier.slug) === candidate || comparable(courier.name) === candidate
  ))?.slug || null;
}

function checkpointTimestamp(checkpoint = {}) {
  const date = String(checkpoint.Date || "").trim();
  const time = String(checkpoint.Time || "").trim();
  if (!date && !time) return null;
  const parsed = new Date([date, time].filter(Boolean).join(" "));
  return Number.isNaN(parsed.getTime()) ? [date, time].filter(Boolean).join(" ") : parsed.toISOString();
}

export function normalizeTrackCourierResponse(payload, context = {}) {
  const data = payload?.data || {};
  const checkpoints = Array.isArray(data.Checkpoints) ? data.Checkpoints : [];
  const noRecord = data.CourierHasNoRecordOfShipment === true || (
    checkpoints.length === 0 && String(data.ShipmentState || "").toLowerCase() === "exception"
  );
  if (!payload?.success || noRecord) {
    return {
      found: false,
      message: "The courier has no record of this tracking number yet.",
    };
  }

  const courierName = checkpoints.find((checkpoint) => checkpoint?.CourierName)?.CourierName;
  return {
    found: true,
    awb: context.trackingNumber || null,
    orderId: context.orderId || null,
    status: data.ShipmentState || null,
    courierStatus: data.MostRecentStatus || null,
    courier: courierName || context.courierName || context.courier || null,
    origin: context.origin || null,
    destination: context.destination || null,
    weightKg: context.weightKg ?? null,
    events: checkpoints.map((checkpoint) => ({
      statusText: checkpoint.Activity || null,
      statusCode: checkpoint.CheckpointState || null,
      location: checkpoint.Location || null,
      remarks: null,
      timestamp: checkpointTimestamp(checkpoint),
    })),
  };
}

export function toInternalTrackingEvents(result, context = {}) {
  if (!result?.found || !Array.isArray(result.events)) return [];
  return result.events.map((event, index) => ({
    id: `trackcourier-${context.orderId || context.trackingNumber || "shipment"}-${index}`,
    orderId: context.orderId || null,
    awb: context.trackingNumber || result.awb || "",
    statusCode: event.statusCode || result.status || "in_transit",
    statusText: event.statusText || result.courierStatus || result.status || "In transit",
    location: event.location || null,
    remarks: event.remarks || null,
    eventTimestamp: event.timestamp || null,
    createdAt: event.timestamp || null,
    source: "trackcourier",
  }));
}
