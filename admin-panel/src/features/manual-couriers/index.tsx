import { useState } from "react";
import { Button, Input, Popconfirm, Select, Switch, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Edit3, MapPin, PackageCheck, Plus, Search, Trash2, Truck } from "lucide-react";
import { useNavigate } from "react-router-dom";
import PageHeader from "@/components/common/PageHeader";
import { useDebounce } from "@/hooks/useDebounce";
import { useDeleteManualCourier, useManualCouriers, useToggleManualCourier } from "./queries";
import type { ManualCourier } from "./types";
import CourierModal from "./components/CourierModal";

export default function ManualCouriersPage() {
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>();
  const [editing, setEditing] = useState<ManualCourier | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const { data, isLoading } = useManualCouriers({ search: useDebounce(search, 350), status });
  const toggle = useToggleManualCourier();
  const remove = useDeleteManualCourier();

  const columns: ColumnsType<ManualCourier> = [
    { title: "Courier", key: "courier", render: (_, row) => <div><div className="font-semibold text-foreground">{row.name}</div><div className="text-xs text-muted">{row.internalCode}</div></div> },
    { title: "Services", dataIndex: "serviceTypes", render: (items: string[]) => <div className="flex gap-1">{items.map((item) => <Tag key={item} color={item === "b2b" ? "magenta" : "blue"}>{item.toUpperCase()}</Tag>)}</div> },
    { title: "Payments", dataIndex: "paymentModes", render: (items: string[]) => <div className="flex gap-1">{items.map((item) => <Tag key={item} color={item === "cod" ? "green" : undefined}>{item === "cod" ? "COD" : "Prepaid"}</Tag>)}</div> },
    { title: "Weight", key: "weight", render: (_, row) => <span>{row.minWeightKg}–{row.maxWeightKg} kg</span> },
    { title: "Rate", key: "rate", render: (_, row) => <div><span className="font-semibold">₹{row.pricing?.baseRate ?? 0}</span><div className="text-xs text-muted">up to {row.pricing?.baseWeightKg ?? row.minWeightKg} kg</div></div> },
    { title: "Pincodes", key: "pincodes", render: (_, row) => <div><span className="font-semibold">{row.pincodeCount.toLocaleString("en-IN")}</span>{row.allIndia && <div className="text-xs text-emerald-600">All India</div>}</div> },
    { title: "Shipments", dataIndex: "shipmentCount", align: "right" },
    { title: "Status", key: "status", render: (_, row) => <Switch size="small" checked={row.isActive} loading={toggle.isPending} onChange={() => toggle.mutate(row.id)} /> },
    { title: "Actions", key: "actions", align: "right", render: (_, row) => <div className="flex justify-end gap-1">
      <Button type="text" icon={<Edit3 size={15} />} onClick={() => { setEditing(row); setModalOpen(true); }} />
      <Popconfirm title="Delete manual courier?" description="Couriers with assigned shipments cannot be deleted." onConfirm={() => remove.mutate(row.id)} okButtonProps={{ danger: true }}><Button danger type="text" icon={<Trash2 size={15} />} /></Popconfirm>
    </div> },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        icon={Truck}
        title="Manual Courier Setup"
        subtitle="Configure domestic courier identities, serviceable pincodes, weight limits and payment support"
        stats={data ? [
          { icon: Truck, iconColor: "text-blue-500", value: data.stats.total, label: "configured" },
          { icon: PackageCheck, iconColor: "text-emerald-500", value: data.stats.active, label: "active" },
          { icon: MapPin, iconColor: "text-violet-500", value: data.stats.pincodeCoverage, label: "pincodes" },
        ] : undefined}
        titleExtra={<div className="flex gap-2"><Button onClick={() => navigate("/manual-couriers/shipments")}>Shipment operations</Button><Button type="primary" icon={<Plus size={16} />} onClick={() => { setEditing(null); setModalOpen(true); }}>Add courier</Button></div>}
        filters={<div className="flex flex-col sm:flex-row gap-2"><Input prefix={<Search size={15} />} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name, code or courier ID" allowClear className="sm:max-w-md" /><Select allowClear value={status} onChange={setStatus} placeholder="All statuses" className="w-full sm:w-48" options={[{ label: "Active", value: "active" }, { label: "Inactive", value: "inactive" }]} /></div>}
      />
      <div className="bg-background-elevated border border-border-light rounded-xl overflow-hidden themed-table">
        <Table rowKey="id" columns={columns} dataSource={data?.couriers ?? []} loading={isLoading} pagination={false} scroll={{ x: 900 }} locale={{ emptyText: "No manual couriers configured" }} />
      </div>
      <CourierModal open={modalOpen} courier={editing} onClose={() => setModalOpen(false)} />
    </div>
  );
}
