import { useEffect, useState } from "react";
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Spin } from "antd";
import { MapPin, Search } from "lucide-react";
import { useDebounce } from "@/hooks/useDebounce";
import { useLocations } from "@/features/serviceability/queries";
import { useSaveManualCourier } from "../queries";
import type { ManualCourier, ManualCourierPayload } from "../types";

interface Props { open: boolean; courier: ManualCourier | null; onClose: () => void }

export default function CourierModal({ open, courier, onClose }: Props) {
  const [form] = Form.useForm<ManualCourierPayload>();
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search, 350);
  const save = useSaveManualCourier();
  const allIndia = Form.useWatch("allIndia", form);
  const selected = Form.useWatch("pincodes", form) || [];
  const excluded = Form.useWatch("excludedPincodes", form) || [];
  const { data, isFetching } = useLocations({ search: debouncedSearch || undefined, isActive: "true", page: 1, limit: 100 });
  const { data: totalData } = useLocations({ isActive: "true", page: 1, limit: 1 });

  useEffect(() => {
    if (!open) return;
    form.setFieldsValue(courier ? {
      name: courier.name,
      internalCode: courier.internalCode,
      minWeightKg: courier.minWeightKg,
      maxWeightKg: courier.maxWeightKg,
      serviceTypes: courier.serviceTypes,
      paymentModes: courier.paymentModes,
      allIndia: courier.allIndia,
      pincodes: courier.pincodes,
      excludedPincodes: courier.excludedPincodes || [],
      isActive: courier.isActive,
    } : {
      name: "", internalCode: "", minWeightKg: 0.5, maxWeightKg: 30,
      serviceTypes: ["b2c"], paymentModes: ["prepaid", "cod"], allIndia: true,
      pincodes: [], excludedPincodes: [], isActive: true,
    });
    setSearch("");
  }, [open, courier, form]);

  async function submit() {
    const payload = await form.validateFields();
    if (!payload.allIndia && !payload.pincodes.length) {
      form.setFields([{ name: "pincodes", errors: ["Select at least one pincode or use Select all"] }]);
      return;
    }
    save.mutate({ id: courier?.id, payload }, { onSuccess: onClose });
  }

  const locations = data?.locations ?? [];
  const totalPincodes = totalData?.pagination?.total ?? 0;
  const selectedCount = allIndia ? Math.max(0, totalPincodes - excluded.length) : selected.length;
  const isSelected = (code: string) => allIndia ? !excluded.includes(code) : selected.includes(code);

  function togglePincode(code: string, checked: boolean) {
    if (allIndia) {
      form.setFieldValue("excludedPincodes", checked
        ? excluded.filter((item: string) => item !== code)
        : Array.from(new Set([...excluded, code])));
      return;
    }
    form.setFieldValue("pincodes", checked
      ? Array.from(new Set([...selected, code]))
      : selected.filter((item: string) => item !== code));
  }

  function toggleAll(checked: boolean) {
    form.setFieldsValue({ allIndia: checked, pincodes: [], excludedPincodes: [] });
  }

  return (
    <Modal
      open={open}
      title={courier ? "Edit manual courier" : "Create manual courier"}
      onCancel={onClose}
      width={780}
      destroyOnClose
      footer={[
        <Button key="cancel" onClick={onClose}>Cancel</Button>,
        <Button key="save" type="primary" loading={save.isPending} onClick={submit}>{courier ? "Save changes" : "Create courier"}</Button>,
      ]}
    >
      <Form form={form} layout="vertical" className="pt-2">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
          <Form.Item name="name" label="Courier name" rules={[{ required: true, message: "Courier name is required" }]}>
            <Input placeholder="Northline Express" />
          </Form.Item>
          <Form.Item name="internalCode" label="Internal code" rules={[{ required: true, pattern: /^[A-Za-z0-9_-]+$/, message: "Use letters, numbers, dash or underscore" }]}>
            <Input placeholder="NORTHLINE" onChange={(event) => form.setFieldValue("internalCode", event.target.value.toUpperCase())} />
          </Form.Item>
          <Form.Item name="minWeightKg" label="Minimum weight (kg)" rules={[{ required: true }]}>
            <InputNumber min={0.01} step={0.5} className="w-full" />
          </Form.Item>
          <Form.Item name="maxWeightKg" label="Maximum weight (kg)" dependencies={["minWeightKg"]} rules={[
            { required: true },
            ({ getFieldValue }) => ({ validator(_, value) { return value >= getFieldValue("minWeightKg") ? Promise.resolve() : Promise.reject(new Error("Must be at least the minimum weight")); } }),
          ]}>
            <InputNumber min={0.01} step={0.5} className="w-full" />
          </Form.Item>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
          <Form.Item name="serviceTypes" label="Shipment types" rules={[{ required: true }]}>
            <Checkbox.Group options={[{ label: "B2C", value: "b2c" }, { label: "B2B", value: "b2b" }]} />
          </Form.Item>
          <Form.Item name="paymentModes" label="Payment support" rules={[{ required: true }]}>
            <Checkbox.Group options={[{ label: "Prepaid", value: "prepaid" }, { label: "COD", value: "cod" }]} />
          </Form.Item>
        </div>

        <Alert
          className="mb-4"
          type="info"
          showIcon
          message="Pricing is managed from Configuration → B2C Pricing"
          description="Manual courier rates use the same B2C weight slabs, zones, COD and RTO charges as the order rate calculation."
        />

        <div className="border border-border-light rounded-xl p-4 bg-background-subtle">
          <div className="mb-3">
            <h3 className="font-semibold text-foreground flex items-center gap-2"><MapPin size={17} /> Domestic pincode coverage</h3>
            <p className="text-xs text-muted mt-1">Search and select individual serviceable pincodes, or select all India and remove only the exceptions.</p>
          </div>
          <Form.Item name="allIndia" hidden><Input /></Form.Item>
          <Form.Item name="pincodes" hidden><Input /></Form.Item>
          <Form.Item name="excludedPincodes" hidden><Input /></Form.Item>
          <div className="flex items-center justify-between gap-3 mb-3">
            <Checkbox
              checked={Boolean(allIndia) && excluded.length === 0}
              indeterminate={(Boolean(allIndia) && excluded.length > 0) || (!allIndia && selected.length > 0)}
              onChange={(event) => toggleAll(event.target.checked)}
            >
              Select all India pincodes
            </Checkbox>
            <span className="text-sm font-medium whitespace-nowrap">{selectedCount.toLocaleString("en-IN")} selected</span>
          </div>
          <Input prefix={<Search size={15} />} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search pincode, city or state" allowClear />
          <div className="border border-border-light rounded-lg max-h-64 overflow-y-auto bg-background-elevated mt-3">
            {isFetching ? <div className="p-8 text-center"><Spin /></div> : locations.map((location) => (
              <label key={location.pincode} className="flex items-center gap-3 px-3 py-2.5 border-b border-border-light last:border-0 cursor-pointer hover:bg-primary-bg">
                <Checkbox checked={isSelected(location.pincode)} onChange={(event) => togglePincode(location.pincode, event.target.checked)} />
                <span className="font-mono font-semibold text-sm">{location.pincode}</span>
                <span className="text-sm text-muted truncate">{location.city}, {location.state}</span>
              </label>
            ))}
            {!isFetching && locations.length === 0 && <div className="p-6 text-center text-muted">No matching pincodes</div>}
          </div>
          {allIndia && excluded.length > 0 && <div className="text-xs text-amber-600 mt-2">{excluded.length.toLocaleString("en-IN")} pincode{excluded.length === 1 ? "" : "s"} excluded from all-India coverage.</div>}
          {!allIndia && selected.length === 0 && <div className="text-xs text-red-500 mt-2">Select at least one pincode or use Select all.</div>}
        </div>
      </Form>
    </Modal>
  );
}
