import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeTrackCourierResponse,
  resolveTrackCourier,
  toInternalTrackingEvents,
  TRACKCOURIER_COURIERS,
} from "../src/trackCourier.js";

test("exposes every courier listed in the TrackCourier documentation", () => {
  assert.equal(TRACKCOURIER_COURIERS.length, 43);
  assert.equal(resolveTrackCourier("Blue Dart"), "bluedart");
  assert.equal(resolveTrackCourier("DLVY Standard"), "delhivery");
  assert.equal(resolveTrackCourier("amazonshipping"), "amazonshipping");
  assert.equal(resolveTrackCourier("unknown courier"), null);
});

test("normalizes a successful TrackCourier response for the public UI", () => {
  const result = normalizeTrackCourierResponse({
    success: true,
    data: {
      ShipmentState: "delivered",
      MostRecentStatus: "Delivered",
      CourierHasNoRecordOfShipment: false,
      Checkpoints: [{
        Activity: "Delivered",
        CheckpointState: "delivered",
        CourierName: "DTDC",
        Date: "18-Sep-2026",
        Time: "17:08",
        Location: "Delhi",
      }],
    },
  }, { trackingNumber: "7X118822611", courier: "dtdc" });

  assert.equal(result.found, true);
  assert.equal(result.status, "delivered");
  assert.equal(result.courier, "DTDC");
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].location, "Delhi");
  assert.match(result.events[0].timestamp, /^2026-09-18T/);
});

test("returns a safe not-found result when the courier has no record", () => {
  assert.deepEqual(normalizeTrackCourierResponse({
    success: true,
    data: {
      ShipmentState: "exception",
      CourierHasNoRecordOfShipment: true,
      Checkpoints: [],
    },
  }), {
    found: false,
    message: "The courier has no record of this tracking number yet.",
  });
});

test("converts live checkpoints into the tracking shape used across seller and admin panels", () => {
  const events = toInternalTrackingEvents({
    found: true,
    awb: "51998693515",
    status: "delivered",
    events: [{
      statusText: "Shipment Delivered",
      statusCode: "delivered",
      location: "Delhi",
      timestamp: "2026-12-18T12:30:00.000Z",
    }],
  }, { orderId: "order-1", trackingNumber: "51998693515" });

  assert.equal(events.length, 1);
  assert.equal(events[0].orderId, "order-1");
  assert.equal(events[0].awb, "51998693515");
  assert.equal(events[0].source, "trackcourier");
  assert.equal(events[0].statusCode, "delivered");
});
