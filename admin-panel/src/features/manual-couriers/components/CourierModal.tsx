import { useEffect, useState } from "react";
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Select, Spin, Switch, Tag } from "antd";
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
  const { data, isFetching } = useLocations({ search: debouncedSearch || undefined, isActive: "true", page: 1, limit: 100 });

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
      pricing: courier.pricing,
      isActive: courier.isActive,
    } : {
      name: "", internalCode: "", minWeightKg: 0.5, maxWeightKg: 30,
      serviceTypes: ["b2c"], paymentModes: ["prepaid", "cod"], allIndia: true, pincodes: [], isActive: true,
      pricing: { baseWeightKg: 0.5, baseRate: 60, additionalWeightKg: 0.5, additionalRate: 25, codFeeType: "fixed", codFee: 35, minimumCodFee: 35, gstPercent: 18, rtoRate: 60 },
    });
    setSearch("");
  }, [open, courier, form]);

  async function submit() {
    const payload = await form.validateFields();
    save.mutate({ id: courier?.id, payload }, { onSuccess: onClose });
  }

  const locations = data?.locations ?? [];
  const visibleCodes = locations.map((item) => item.pincode);
  const allVisibleSelected = visibleCodes.length > 0 && visibleCodes.every((code) => selected.includes(code));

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

        <div className="border border-border-light rounded-xl p-4 mb-4">
          <h3 className="font-semibold text-foreground mb-1">Domestic shipping price</h3>
          <p className="text-xs text-muted mb-4">This rate is applied automatically when an order is assigned to this manual courier.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-3">
            <Form.Item name={["pricing", "baseWeightKg"]} label="Base weight (kg)" rules={[{ required: true }]}><InputNumber min={0.01} step={0.5} className="w-full" /></Form.Item>
            <Form.Item name={["pricing", "baseRate"]} label="Base rate (₹)" rules={[{ required: true }]}><InputNumber min={0} precision={2} className="w-full" /></Form.Item>
            <Form.Item name={["pricing", "additionalWeightKg"]} label="Additional slab (kg)" rules={[{ required: true }]}><InputNumber min={0.01} step={0.5} className="w-full" /></Form.Item>
            <Form.Item name={["pricing", "additionalRate"]} label="Per slab charge (₹)" rules={[{ required: true }]}><InputNumber min={0} precision={2} className="w-full" /></Form.Item>
            <Form.Item name={["pricing", "codFeeType"]} label="COD charge type" rules={[{ required: true }]}><Select options={[{ label: "Fixed amount", value: "fixed" }, { label: "Order percentage", value: "percentage" }]} /></Form.Item>
            <Form.Item noStyle shouldUpdate={(before, after) => before.pricing?.codFeeType !== after.pricing?.codFeeType}>{({ getFieldValue }) => <Form.Item name={["pricing", "codFee"]} label={getFieldValue(["pricing", "codFeeType"]) === "percentage" ? "COD charge (%)" : "COD charge (₹)"} rules={[{ required: true }]}><InputNumber min={0} precision={2} className="w-full" /></Form.Item>}</Form.Item>
            <Form.Item name={["pricing", "minimumCodFee"]} label="Minimum COD fee (₹)" rules={[{ required: true }]}><InputNumber min={0} precision={2} className="w-full" /></Form.Item>
            <Form.Item name={["pricing", "gstPercent"]} label="GST (%)" rules={[{ required: true }]}><InputNumber min={0} max={100} precision={2} className="w-full" /></Form.Item>
            <Form.Item name={["pricing", "rtoRate"]} label="RTO charge (₹)" rules={[{ required: true }]}><InputNumber min={0} precision={2} className="w-full" /></Form.Item>
          </div>
          <div className="text-xs text-muted bg-primary-bg rounded-lg px-3 py-2">Formula: base rate + extra weight slabs + COD charge + GST. RTO charge is stored separately for return processing.</div>
        </div>

        <div className="border border-border-light rounded-xl p-4 bg-background-subtle">
          <div className="flex items-start justify-between gap-4 mb-3">
            <div>
              <h3 className="font-semibold text-foreground flex items-center gap-2"><MapPin size={17} /> Domestic pincode coverage</h3>
              <p className="text-xs text-muted mt-1">India only. Choose all active Indian pincodes or select specific serviceable pincodes.</p>
            </div>
            <Form.Item name="allIndia" valuePropName="checked" noStyle><Switch checkedChildren="All India" unCheckedChildren="Selected" /></Form.Item>
          </div>
          {allIndia ? (
            <Alert type="success" showIcon message={`All active India pincodes are covered${data?.pagination?.total ? ` (${data.pagination.total.toLocaleString("en-IN")})` : ""}.`} />
          ) : (
            <>
              <Input prefix={<Search size={15} />} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search pincode, city or state" allowClear />
              <div className="flex items-center justify-between mt-3 mb-2">
                <span className="text-sm font-medium">{selected.length.toLocaleString("en-IN")} pincodes selected</span>
                <Checkbox
                  checked={allVisibleSelected}
                  indeterminate={!allVisibleSelected && visibleCodes.some((code) => selected.includes(code))}
                  onChange={(event) => form.setFieldValue("pincodes", event.target.checked
                    ? Array.from(new Set([...selected, ...visibleCodes]))
                    : selected.filter((code: string) => !visibleCodes.includes(code)))}
                >Select visible</Checkbox>
              </div>
              <Form.Item name="pincodes" rules={[{ validator: (_, value) => value?.length ? Promise.resolve() : Promise.reject(new Error("Select at least one pincode")) }]} className="!mb-0">
                <Checkbox.Group className="w-full">
                  <div className="border border-border-light rounded-lg max-h-56 overflow-y-auto bg-background-elevated">
                    {isFetching ? <div className="p-8 text-center"><Spin /></div> : locations.map((location) => (
                      <label key={location.pincode} className="flex items-center gap-3 px-3 py-2.5 border-b border-border-light last:border-0 cursor-pointer hover:bg-primary-bg">
                        <Checkbox value={location.pincode} />
                        <span className="font-mono font-semibold text-sm">{location.pincode}</span>
                        <span className="text-sm text-muted truncate">{location.city}, {location.state}</span>
                      </label>
                    ))}
                    {!isFetching && locations.length === 0 && <div className="p-6 text-center text-muted">No matching pincodes</div>}
                  </div>
                </Checkbox.Group>
              </Form.Item>
              {selected.length > 0 && <div className="flex gap-1 flex-wrap mt-2 max-h-16 overflow-y-auto">{selected.slice(0, 20).map((code: string) => <Tag key={code}>{code}</Tag>)}{selected.length > 20 && <Tag>+{selected.length - 20} more</Tag>}</div>}
            </>
          )}
        </div>
      </Form>
    </Modal>
  );
}
