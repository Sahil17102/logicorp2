import { useEffect, useState } from "react";
import { Button, Descriptions, Drawer, Empty, Form, Input, Select, Spin, Statistic, Tabs, Tag, Timeline } from "antd";
import { Link2, MapPin, PackageCheck } from "lucide-react";
import { useManualCouriers, useManualShipmentAction, useManualShipmentDetail } from "../queries";

interface Props { shipmentId?: string; onClose: () => void }

const STATUS_OPTIONS = [
  "booked", "pickup_initiated", "shipped", "in_transit", "out_for_delivery", "delivered",
  "ndr", "rto_initiated", "rto_in_transit", "rto_delivered", "cancelled", "lost",
].map((value) => ({ value, label: value.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) }));

export default function ShipmentDrawer({ shipmentId, onClose }: Props) {
  const [tab, setTab] = useState("overview");
  const [assignForm] = Form.useForm();
  const [trackingForm] = Form.useForm();
  const [providerForm] = Form.useForm();
  const [reconcileForm] = Form.useForm();
  const { data, isLoading, refetch } = useManualShipmentDetail(shipmentId);
  const { data: couriers } = useManualCouriers({ status: "active" });
  const action = useManualShipmentAction();

  useEffect(() => {
    if (!data) return;
    assignForm.setFieldsValue({ courierId: data.shipment.courierId });
    providerForm.setFieldsValue({ providerName: data.shipment.providerName, providerAwb: data.shipment.providerAwb });
    reconcileForm.setFieldsValue({ localAwb: data.shipment.localAwb, providerAwb: data.shipment.providerAwb });
  }, [data, assignForm, providerForm, reconcileForm]);

  function run(actionName: "assign" | "unassign" | "tracking" | "provider" | "reconcile", payload?: any) {
    if (!shipmentId) return;
    action.mutate({ action: actionName, id: shipmentId, payload }, { onSuccess: () => { refetch(); if (actionName === "assign") setTab("tracking"); } });
  }

  const shipment = data?.shipment;
  const order = data?.order;
  return (
    <Drawer open={!!shipmentId} onClose={onClose} width={Math.min(1080, window.innerWidth)} title="Shipment operations" destroyOnClose>
      {isLoading || !shipment || !order ? <div className="h-64 grid place-items-center"><Spin /></div> : <div className="space-y-5">
        <div>
          <div className="text-lg font-bold text-foreground">{shipment.localAwb || shipment.displayOrderId}</div>
          <div className="text-sm text-muted">{shipment.displayOrderId} · {shipment.courierName}</div>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="border border-border-light rounded-xl p-4"><Statistic title="Order value" value={shipment.orderAmount} prefix="₹" precision={2} /></div>
          <div className="border border-border-light rounded-xl p-4"><Statistic title="Freight" value={shipment.freight} prefix="₹" precision={2} /></div>
          <div className="border border-border-light rounded-xl p-4"><Statistic title="Wallet debit" value={shipment.walletDebit} prefix="₹" precision={2} /></div>
          <div className="border border-border-light rounded-xl p-4"><Statistic title="Tracking events" value={data.tracking.length} /></div>
        </div>
        {shipment.rateBreakdown && <div className="border border-border-light rounded-xl px-4 py-3 flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <span>Weight: <strong>{shipment.rateBreakdown.weightKg} kg</strong></span>
          <span>Base: <strong>₹{shipment.rateBreakdown.baseCharge}</strong></span>
          <span>Extra weight: <strong>₹{shipment.rateBreakdown.additionalCharge}</strong></span>
          <span>COD: <strong>₹{shipment.rateBreakdown.codCharge}</strong></span>
          <span>GST: <strong>₹{shipment.rateBreakdown.gst}</strong></span>
          <span>Total: <strong>₹{shipment.rateBreakdown.total}</strong></span>
        </div>}

        <div className="border border-border-light rounded-xl p-4">
          <div className="font-semibold text-base mb-1">Choose fulfilment workflow</div>
          <p className="text-sm text-muted mb-3">Keep Logicorp's local AWB for the customer and complete this domestic shipment manually or map an integrated provider.</p>
          <div className="grid md:grid-cols-2 gap-3">
            <Button size="large" onClick={() => setTab("tracking")} icon={<PackageCheck size={17} />}>Open manual tracking</Button>
            <Button size="large" type="primary" onClick={() => setTab("provider")} icon={<Link2 size={17} />}>Map integrated provider</Button>
          </div>
        </div>

        <Tabs activeKey={tab} onChange={setTab} items={[
          { key: "overview", label: "Overview", children: <div className="space-y-5">
            <Descriptions column={{ xs: 1, md: 2 }} size="small">
              <Descriptions.Item label="Merchant">{shipment.merchant?.name || "—"}</Descriptions.Item>
              <Descriptions.Item label="Customer">{shipment.customer?.contactName || "—"} / {shipment.customer?.phone || "—"}</Descriptions.Item>
              <Descriptions.Item label="Destination"><span className="inline-flex items-center gap-1"><MapPin size={14} />{shipment.customer?.city}, {shipment.customer?.state} {shipment.customer?.pincode}</span></Descriptions.Item>
              <Descriptions.Item label="Fulfilment"><Tag color={shipment.fulfilmentMode === "manual" ? "orange" : shipment.fulfilmentMode === "provider_mapped" ? "blue" : undefined}>{shipment.fulfilmentMode.replace(/_/g, " ")}</Tag></Descriptions.Item>
              <Descriptions.Item label="Payment">{shipment.paymentType.toUpperCase()} · ₹{shipment.orderAmount.toLocaleString("en-IN")}</Descriptions.Item>
              <Descriptions.Item label="Shipment type">{shipment.orderType.toUpperCase()}</Descriptions.Item>
            </Descriptions>
            <div className="border-t border-border-light pt-4">
              <h3 className="font-semibold mb-2">Manual courier assignment</h3>
              <Form form={assignForm} layout="inline" onFinish={(values) => run("assign", values)}>
                <Form.Item name="courierId" rules={[{ required: true, message: "Select courier" }]} className="!flex-1 min-w-64"><Select placeholder="Select active domestic courier" options={(couriers?.couriers ?? []).map((courier) => ({ label: `${courier.name} (${courier.internalCode})`, value: courier.id }))} /></Form.Item>
                <Form.Item><Button htmlType="submit" type="primary" loading={action.isPending}>{shipment.courierId ? "Reassign" : "Assign & generate AWB"}</Button></Form.Item>
                {shipment.courierId && <Form.Item><Button danger onClick={() => run("unassign")} loading={action.isPending}>Unassign</Button></Form.Item>}
              </Form>
            </div>
          </div> },
          { key: "tracking", label: "Tracking", children: <div className="space-y-5">
            <Form form={trackingForm} layout="vertical" initialValues={{ status: "in_transit", customerMessage: "Shipment in transit", eventTimestamp: new Date().toISOString().slice(0, 16) }} onFinish={(values) => run("tracking", values)}>
              <div className="grid md:grid-cols-2 gap-x-4">
                <Form.Item name="status" label="Status" rules={[{ required: true }]}><Select options={STATUS_OPTIONS} /></Form.Item>
                <Form.Item name="eventTimestamp" label="Event time" rules={[{ required: true }]}><Input type="datetime-local" /></Form.Item>
                <Form.Item name="customerMessage" label="Customer message" rules={[{ required: true }]}><Input placeholder="Shipment in transit" /></Form.Item>
                <Form.Item name="location" label="Location"><Input placeholder="City or hub" /></Form.Item>
              </div>
              <Form.Item name="remarks" label="Internal remarks"><Input.TextArea rows={3} /></Form.Item>
              <Button type="primary" htmlType="submit" loading={action.isPending}>Publish tracking update</Button>
            </Form>
            {data.tracking.length ? <Timeline items={data.tracking.map((event) => ({ color: "green", children: <div><div className="font-semibold">{event.statusText}</div><div className="text-xs text-muted">{event.location || "Location not supplied"} · {new Date(event.eventTimestamp || event.createdAt).toLocaleString("en-IN")}</div>{event.remarks && <div className="text-sm mt-1">{event.remarks}</div>}</div> }))} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No tracking updates yet" />}
          </div> },
          { key: "provider", label: "Provider booking", children: <div className="max-w-2xl">
            <p className="text-sm text-muted mb-4">Map the local Logicorp AWB to a domestic booking made with an integrated provider.</p>
            <Form form={providerForm} layout="vertical" onFinish={(values) => run("provider", values)}>
              <Form.Item name="providerName" label="Provider" rules={[{ required: true }]}><Select options={[{ label: "Teampafex", value: "Teampafex" }, { label: "Shadowfax", value: "Shadowfax" }, { label: "Other domestic provider", value: "Other" }]} /></Form.Item>
              <Form.Item name="providerAwb" label="Provider AWB" rules={[{ required: true }]}><Input placeholder="Enter provider AWB" /></Form.Item>
              <Button type="primary" htmlType="submit" loading={action.isPending}>Save provider mapping</Button>
            </Form>
          </div> },
          { key: "reconcile", label: "Reconcile AWB", children: <div className="max-w-2xl">
            <Form form={reconcileForm} layout="vertical" onFinish={(values) => run("reconcile", values)}>
              <Form.Item name="localAwb" label="Logicorp local AWB" rules={[{ required: true }]}><Input /></Form.Item>
              <Form.Item name="providerAwb" label="Provider AWB"><Input /></Form.Item>
              <Form.Item name="notes" label="Reconciliation notes"><Input.TextArea rows={3} /></Form.Item>
              <Button type="primary" htmlType="submit" loading={action.isPending}>Save reconciliation</Button>
            </Form>
          </div> },
        ]} />
      </div>}
    </Drawer>
  );
}
