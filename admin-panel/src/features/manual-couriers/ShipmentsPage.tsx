import { useState } from "react";
import { Button, Input, Select, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { AlertTriangle, Eye, Package, PackageCheck, RefreshCw, Search, Truck } from "lucide-react";
import { useNavigate } from "react-router-dom";
import PageHeader from "@/components/common/PageHeader";
import { useDebounce } from "@/hooks/useDebounce";
import { useManualShipments } from "./queries";
import type { ManualShipment } from "./types";
import ShipmentDrawer from "./components/ShipmentDrawer";

export default function ManualShipmentsPage() {
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const { data, isLoading, refetch, isFetching } = useManualShipments({ search: useDebounce(search, 350), mode, status });

  const columns: ColumnsType<ManualShipment> = [
    { title: "Local AWB", key: "awb", render: (_, row) => <div><div className="font-mono font-semibold">{row.localAwb || "Not assigned"}</div><Tag className="mt-1">{row.orderType.toUpperCase()}</Tag></div> },
    { title: "Order", key: "order", render: (_, row) => <div><div className="font-medium">{row.displayOrderId}</div><div className="text-xs text-muted">{row.paymentType.toUpperCase()} · ₹{row.orderAmount.toLocaleString("en-IN")}</div></div> },
    { title: "Courier", dataIndex: "courierName" },
    { title: "Merchant", key: "merchant", render: (_, row) => <div><div>{row.merchant?.name || "—"}</div><div className="text-xs text-muted">{row.merchant?.email}</div></div> },
    { title: "Customer", key: "customer", render: (_, row) => <div><div>{row.customer?.contactName || "—"}</div><div className="text-xs text-muted">{row.customer?.city}, {row.customer?.state} {row.customer?.pincode}</div></div> },
    { title: "Mode", dataIndex: "fulfilmentMode", render: (value: string) => <Tag color={value === "manual" ? "orange" : value === "provider_mapped" ? "blue" : undefined}>{value.replace(/_/g, " ")}</Tag> },
    { title: "Status", dataIndex: "status", render: (value: string) => <Tag color={value === "delivered" ? "green" : ["ndr", "lost", "cancelled"].includes(value) ? "red" : "default"}>{value.replace(/_/g, " ")}</Tag> },
    { title: "Booked", dataIndex: "bookedAt", render: (value: string) => value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—" },
    { title: "", key: "actions", fixed: "right", width: 110, render: (_, row) => <Button icon={<Eye size={15} />} onClick={() => setSelected(row.orderId)}>Manage</Button> },
  ];

  return <div className="space-y-4">
    <PageHeader
      icon={Package}
      title="Manual Courier Shipments"
      subtitle="Domestic customer orders remain in the main order list and are handled here as an operations queue"
      stats={data ? [
        { icon: Package, iconColor: "text-blue-500", value: data.stats.total, label: "total" },
        { icon: AlertTriangle, iconColor: "text-amber-500", value: data.stats.unassigned, label: "unassigned" },
        { icon: PackageCheck, iconColor: "text-orange-500", value: data.stats.manual, label: "manual" },
        { icon: Truck, iconColor: "text-violet-500", value: data.stats.providerMapped, label: "provider mapped" },
      ] : undefined}
      titleExtra={<div className="flex gap-2"><Button onClick={() => navigate("/manual-couriers")}>Courier setup</Button><Button icon={<RefreshCw size={15} className={isFetching ? "animate-spin" : ""} />} onClick={() => refetch()} /></div>}
      filters={<div className="grid grid-cols-1 sm:grid-cols-3 gap-2"><Input prefix={<Search size={15} />} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search AWB, order, courier or merchant" allowClear /><Select allowClear value={mode} onChange={setMode} placeholder="All fulfilment modes" options={[{ label: "Unassigned", value: "unassigned" }, { label: "Fully manual", value: "manual" }, { label: "Provider mapped", value: "provider_mapped" }]} /><Select allowClear value={status} onChange={setStatus} placeholder="All statuses" options={["created", "booked", "in_transit", "out_for_delivery", "delivered", "ndr", "rto_initiated", "rto_delivered", "cancelled", "lost"].map((value) => ({ value, label: value.replace(/_/g, " ") }))} /></div>}
    />
    {data && data.stats.actionRequired > 0 && <div className="border border-red-200 bg-red-50 text-red-700 rounded-xl px-4 py-3 text-sm font-medium">{data.stats.actionRequired} shipment{data.stats.actionRequired === 1 ? "" : "s"} require attention.</div>}
    <div className="bg-background-elevated border border-border-light rounded-xl overflow-hidden themed-table"><Table rowKey="orderId" columns={columns} dataSource={data?.shipments ?? []} loading={isLoading} pagination={{ pageSize: 20, showSizeChanger: true }} scroll={{ x: 1350 }} /></div>
    <ShipmentDrawer shipmentId={selected} onClose={() => setSelected(undefined)} />
  </div>;
}
