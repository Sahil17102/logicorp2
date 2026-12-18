import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Checkbox,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Table,
  Tag,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import {
  CalendarClock,
  CheckCircle2,
  IndianRupee,
  PackageCheck,
  Plus,
  RefreshCw,
  Store,
  Trash2,
  Truck,
  UserRound,
  Wallet,
} from "lucide-react";
import { Link } from "react-router-dom";
import PageHeader from "@/components/common/PageHeader";
import { assistedBookingApi } from "./api";
import type { AssistedOrder, AssistedOrderPayload, AssistedProduct, AssistedRate } from "./types";

const today = new Date().toISOString().slice(0, 10);
const defaultPickupTime = "14:00";

function money(value: number | undefined) {
  return `₹${Number(value || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function chargeableWeight(weight: number, length: number, breadth: number, height: number) {
  const dead = Number(weight || 0);
  const volumetric = ((Number(length) || 0) * (Number(breadth) || 0) * (Number(height) || 0)) / 5;
  return Math.max(dead, volumetric, 500);
}

function sellerLabel(seller: { businessName: string | null; name: string | null; email: string | null; phone: string | null }) {
  return seller.businessName || seller.name || seller.email || seller.phone || "Seller";
}

function FieldLabel({ children }: { children: ReactNode }) {
  return <span className="text-xs font-semibold text-foreground">{children}</span>;
}

export default function AssistedBookingPage() {
  const [form] = Form.useForm();
  const queryClient = useQueryClient();
  const [sellerSearch, setSellerSearch] = useState("");
  const [selectedSellerId, setSelectedSellerId] = useState("");
  const [rates, setRates] = useState<AssistedRate[]>([]);
  const [selectedRate, setSelectedRate] = useState<AssistedRate | null>(null);

  const bootstrap = useQuery({
    queryKey: ["assisted-booking", sellerSearch],
    queryFn: () => assistedBookingApi.bootstrap(sellerSearch),
  });
  const warehouses = useQuery({
    queryKey: ["assisted-booking", "warehouses", selectedSellerId],
    queryFn: () => assistedBookingApi.warehouses(selectedSellerId),
    enabled: Boolean(selectedSellerId),
  });
  const rateMutation = useMutation({ mutationFn: assistedBookingApi.rates });
  const bookMutation = useMutation({ mutationFn: assistedBookingApi.book });

  const products = (Form.useWatch("products", form) || []) as AssistedProduct[];
  const paymentType = Form.useWatch("paymentType", form) || "prepaid";
  const selectedPickupId = Form.useWatch("pickupAddressId", form);
  const subtotal = products.reduce((sum, product) => sum + Number(product?.quantity || 0) * Number(product?.unitPrice || 0), 0);
  const productTax = products.reduce((sum, product) => {
    const line = Number(product?.quantity || 0) * Number(product?.unitPrice || 0);
    return sum + (line * Number(product?.taxRate || 0)) / 100;
  }, 0);
  const orderValue = subtotal + productTax;
  const selectedSeller = bootstrap.data?.sellers.find((seller) => seller.id === selectedSellerId);
  const activeSeller = selectedSeller || warehouses.data?.seller;
  const currentWallet = warehouses.data?.wallet.balance ?? selectedSeller?.wallet.balance ?? 0;

  function resetRates() {
    setRates([]);
    setSelectedRate(null);
    rateMutation.reset();
  }

  async function handleSellerChange(sellerId: string) {
    setSelectedSellerId(sellerId);
    form.setFieldValue("pickupAddressId", undefined);
    resetRates();
  }

  async function lookupPincode() {
    const pincode = String(form.getFieldValue("pincode") || "");
    if (!/^\d{6}$/.test(pincode)) return;
    try {
      const location = await assistedBookingApi.lookupPincode(pincode);
      form.setFieldsValue({ city: location.city || form.getFieldValue("city"), state: location.state || form.getFieldValue("state") });
    } catch {
      // City/state remain editable when a pincode is not present in the serviceability database.
    }
  }

  async function checkRates() {
    try {
      const values = await form.validateFields([
        "pickupAddressId", "pincode", "paymentType", "products", "weight", "length", "breadth", "height",
      ]);
      if (!selectedSellerId) return message.error("Select an approved seller first.");
      const result = await rateMutation.mutateAsync({
        sellerId: selectedSellerId,
        pickupAddressId: values.pickupAddressId,
        destination: values.pincode,
        weight: Number(values.weight),
        length: Number(values.length),
        breadth: Number(values.breadth),
        height: Number(values.height),
        paymentType: values.paymentType,
        orderAmount: orderValue,
      });
      setRates(result);
      setSelectedRate(null);
      if (!result.length) message.info("No courier is currently available for these shipment details.");
    } catch (error) {
      if (error instanceof Error) message.error(error.message);
    }
  }

  async function performBooking() {
    if (!selectedSellerId || !selectedRate) return;
    try {
      const values = await form.validateFields();
      const weight = Number(values.weight);
      const billable = chargeableWeight(weight, Number(values.length), Number(values.breadth), Number(values.height));
      const payload: AssistedOrderPayload = {
        sellerId: selectedSellerId,
        pickupAddressId: values.pickupAddressId,
        orderDate: values.orderDate,
        preferredPickupDate: values.preferredPickupDate,
        preferredPickupTime: values.preferredPickupTime,
        paymentType: values.paymentType,
        buyerName: values.buyerName,
        buyerPhone: values.buyerPhone,
        buyerEmail: values.buyerEmail,
        pincode: values.pincode,
        city: values.city,
        state: values.state,
        address: values.address,
        address2: values.address2,
        products: values.products,
        weight,
        length: Number(values.length),
        breadth: Number(values.breadth),
        height: Number(values.height),
        chargeableWeight: billable,
        orderAmount: orderValue,
        codAmount: values.paymentType === "cod" ? orderValue : 0,
        courierId: selectedRate.courierId,
        courierName: selectedRate.name,
        serviceProvider: selectedRate.serviceProvider,
        rate: selectedRate.rate,
      };
      const result = await bookMutation.mutateAsync(payload);
      message.success(`Shipment ${result.order.orderId} booked successfully${result.order.awb ? ` · AWB ${result.order.awb}` : ""}`);
      if (result.warning) message.warning(result.warning);
      form.resetFields();
      setSelectedSellerId("");
      resetRates();
      await queryClient.invalidateQueries({ queryKey: ["assisted-booking"] });
    } catch (error) {
      if (error instanceof Error) message.error(error.message);
    }
  }

  async function confirmBooking() {
    try {
      await form.validateFields();
    } catch {
      return;
    }
    if (!selectedRate) return message.error("Check rates and select a courier first.");
    Modal.confirm({
      title: "Confirm assisted shipment booking",
      content: `${money(selectedRate.rate.totalCharge)} will be debited from ${activeSeller ? sellerLabel(activeSeller) : "the seller"}'s wallet and the shipment will be submitted to ${selectedRate.name}.`,
      okText: "Book shipment",
      cancelText: "Review order",
      onOk: performBooking,
    });
  }

  const orderColumns: ColumnsType<AssistedOrder> = useMemo(() => [
    { title: "Order ID", dataIndex: "orderId", render: (value, row) => <Link to={`/orders/${row.id}`} className="font-medium text-primary">{value}</Link> },
    { title: "AWB", dataIndex: "awb", render: (value) => value || "Pending" },
    { title: "Seller", dataIndex: "assistedSellerId", render: (value) => sellerLabel(bootstrap.data?.sellers.find((item) => item.id === value) || { businessName: null, name: null, email: null, phone: null }) },
    { title: "Customer", render: (_, row) => row.deliveryAddress?.contactName || "—" },
    { title: "Status", dataIndex: "status", render: (value) => <Tag color={value === "delivered" ? "green" : value === "cancelled" ? "red" : "blue"}>{String(value).replace(/_/g, " ").toUpperCase()}</Tag> },
    { title: "Amount", dataIndex: "orderAmount", render: money },
    { title: "Courier", dataIndex: "courierName", render: (value) => value || "—" },
    { title: "Booked", dataIndex: "createdAt", render: (value) => new Date(value).toLocaleString("en-IN") },
  ], [bootstrap.data?.sellers]);

  const stats = bootstrap.data?.stats ?? { total: 0, recent: 0, delivered: 0 };
  const statCards = [
    { label: "Assisted orders", value: stats.total, icon: PackageCheck },
    { label: "Recently booked", value: stats.recent, icon: CalendarClock },
    { label: "Delivered", value: stats.delivered, icon: CheckCircle2 },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        icon={PackageCheck}
        title="Assisted Booking"
        subtitle="Book B2C shipments for approved sellers using their warehouse, rate card, wallet and courier flow"
        titleExtra={(
          <div className="flex gap-2">
            <Button icon={<RefreshCw className="w-4 h-4" />} loading={bootstrap.isFetching} onClick={() => bootstrap.refetch()}>Refresh</Button>
            <Link to="/orders"><Button type="primary">View All Orders</Button></Link>
          </div>
        )}
      />

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {statCards.map(({ label, value, icon: Icon }) => (
          <div key={label} className="bg-background-elevated border border-border-light rounded-xl p-4 flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-primary-bg flex items-center justify-center"><Icon className="w-5 h-5 text-primary" /></div>
            <div><p className="text-xs text-muted">{label}</p><p className="text-xl font-bold text-foreground">{value}</p></div>
          </div>
        ))}
      </div>

      <Form
        form={form}
        layout="vertical"
        initialValues={{
          orderDate: today,
          preferredPickupDate: today,
          preferredPickupTime: defaultPickupTime,
          paymentType: "prepaid",
          products: [{ name: "", sku: "", hsn: "", quantity: 1, unitPrice: 0, taxRate: 0 }],
          weight: 500,
          length: 10,
          breadth: 10,
          height: 10,
          rtoSameAsPickup: true,
        }}
        onValuesChange={(changed) => {
          if (["pickupAddressId", "pincode", "paymentType", "products", "weight", "length", "breadth", "height"].some((key) => key in changed)) resetRates();
        }}
      >
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-5 items-start">
          <div className="space-y-5">
            <section className="bg-background-elevated border border-border-light rounded-xl p-5">
              <h2 className="font-semibold text-foreground mb-1">Assisted B2C order form</h2>
              <p className="text-sm text-muted mb-5">Order number is generated automatically. Only active, KYC-approved sellers are available.</p>

              <div className="flex items-center gap-2 mb-3"><UserRound className="w-4 h-4 text-primary" /><h3 className="font-semibold text-sm">Seller and Pickup</h3></div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
                <Form.Item label={<FieldLabel>Select approved seller</FieldLabel>} required>
                  <Select
                    showSearch
                    value={selectedSellerId || undefined}
                    placeholder="Search seller by company, email or phone"
                    filterOption={false}
                    onSearch={setSellerSearch}
                    onChange={handleSellerChange}
                    loading={bootstrap.isFetching}
                    options={(bootstrap.data?.sellers || []).map((seller) => ({
                      value: seller.id,
                      label: `${sellerLabel(seller)} · ${seller.email || seller.phone || "Approved"}`,
                    }))}
                  />
                </Form.Item>
                <Form.Item name="pickupAddressId" label={<FieldLabel>Select warehouse</FieldLabel>} rules={[{ required: true, message: "Select the seller's warehouse" }]}>
                  <Select
                    placeholder={selectedSellerId ? "Select warehouse" : "Select seller first"}
                    disabled={!selectedSellerId}
                    loading={warehouses.isFetching}
                    options={(warehouses.data?.addresses || []).map((address) => ({ value: address.id, label: `${address.nickname} · ${address.pincode}` }))}
                  />
                </Form.Item>
                <Form.Item name="preferredPickupDate" label={<FieldLabel>Pickup date</FieldLabel>} rules={[{ required: true }]}><Input type="date" min={today} /></Form.Item>
                <Form.Item name="preferredPickupTime" label={<FieldLabel>Pickup time</FieldLabel>}><Input type="time" /></Form.Item>
              </div>
              {selectedSellerId && (
                <Alert
                  type={currentWallet > 0 ? "info" : "warning"}
                  showIcon
                  message={`${activeSeller ? sellerLabel(activeSeller) : "Selected seller"} · ${activeSeller?.plan || "basic"} plan · Wallet ${money(currentWallet)}`}
                  className="mb-5"
                />
              )}

              <div className="flex items-center gap-2 mb-3"><CalendarClock className="w-4 h-4 text-primary" /><h3 className="font-semibold text-sm">Order Information</h3></div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
                <Form.Item name="orderDate" label={<FieldLabel>Order date</FieldLabel>} rules={[{ required: true }]}><Input type="date" /></Form.Item>
                <Form.Item name="paymentType" label={<FieldLabel>Payment type</FieldLabel>} rules={[{ required: true }]}>
                  <Select options={[{ value: "prepaid", label: "Prepaid" }, { value: "cod", label: "Cash on Delivery (COD)" }]} />
                </Form.Item>
              </div>

              <div className="flex items-center gap-2 mb-3"><UserRound className="w-4 h-4 text-primary" /><h3 className="font-semibold text-sm">Recipient Details</h3></div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
                <Form.Item name="buyerName" label={<FieldLabel>Buyer name</FieldLabel>} rules={[{ required: true }]}><Input /></Form.Item>
                <Form.Item name="buyerPhone" label={<FieldLabel>Buyer phone</FieldLabel>} rules={[{ required: true }, { pattern: /^\d{10}$/, message: "Enter a 10-digit phone number" }]}><Input maxLength={10} /></Form.Item>
                <Form.Item name="buyerEmail" label={<FieldLabel>Buyer email</FieldLabel>} rules={[{ type: "email" }]}><Input /></Form.Item>
                <Form.Item name="pincode" label={<FieldLabel>Delivery pincode</FieldLabel>} rules={[{ required: true }, { pattern: /^\d{6}$/, message: "Enter a 6-digit pincode" }]}><Input maxLength={6} onBlur={lookupPincode} /></Form.Item>
                <Form.Item name="city" label={<FieldLabel>Delivery city</FieldLabel>} rules={[{ required: true }]}><Input /></Form.Item>
                <Form.Item name="state" label={<FieldLabel>Delivery state</FieldLabel>} rules={[{ required: true }]}><Input /></Form.Item>
                <Form.Item name="address2" label={<FieldLabel>Locality / landmark</FieldLabel>}><Input /></Form.Item>
                <Form.Item name="address" label={<FieldLabel>Delivery address</FieldLabel>} rules={[{ required: true }]}><Input.TextArea rows={2} /></Form.Item>
              </div>

              <div className="flex items-center gap-2 mb-3"><Store className="w-4 h-4 text-primary" /><h3 className="font-semibold text-sm">Shipment Details</h3></div>
              <Form.List name="products">
                {(fields, { add, remove }) => (
                  <div className="space-y-3">
                    {fields.map((field, index) => (
                      <div key={field.key} className="border border-border-light rounded-xl p-3 bg-background">
                        <div className="flex justify-between items-center mb-2"><span className="text-xs font-semibold">Product {index + 1}</span>{fields.length > 1 && <Button danger type="text" size="small" icon={<Trash2 className="w-3.5 h-3.5" />} onClick={() => remove(field.name)}>Remove</Button>}</div>
                        <div className="grid grid-cols-1 md:grid-cols-6 gap-x-3">
                          <Form.Item name={[field.name, "name"]} label="Product name" className="md:col-span-2" rules={[{ required: true }]}><Input /></Form.Item>
                          <Form.Item name={[field.name, "sku"]} label="SKU"><Input /></Form.Item>
                          <Form.Item name={[field.name, "hsn"]} label="HSN"><Input /></Form.Item>
                          <Form.Item name={[field.name, "quantity"]} label="Qty" rules={[{ required: true }]}><InputNumber min={1} precision={0} className="!w-full" /></Form.Item>
                          <Form.Item name={[field.name, "unitPrice"]} label="Price" rules={[{ required: true }]}><InputNumber min={0} className="!w-full" /></Form.Item>
                          <Form.Item name={[field.name, "taxRate"]} label="Tax %"><InputNumber min={0} max={100} className="!w-full" /></Form.Item>
                        </div>
                      </div>
                    ))}
                    <Button type="dashed" block icon={<Plus className="w-4 h-4" />} onClick={() => add({ name: "", sku: "", hsn: "", quantity: 1, unitPrice: 0, taxRate: 0 })}>Add Product</Button>
                  </div>
                )}
              </Form.List>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-x-3 mt-4">
                <Form.Item name="weight" label={<FieldLabel>Weight (g)</FieldLabel>} rules={[{ required: true }]}><InputNumber min={1} className="!w-full" /></Form.Item>
                <Form.Item name="length" label={<FieldLabel>Length (cm)</FieldLabel>} rules={[{ required: true }]}><InputNumber min={1} className="!w-full" /></Form.Item>
                <Form.Item name="breadth" label={<FieldLabel>Breadth (cm)</FieldLabel>} rules={[{ required: true }]}><InputNumber min={1} className="!w-full" /></Form.Item>
                <Form.Item name="height" label={<FieldLabel>Height (cm)</FieldLabel>} rules={[{ required: true }]}><InputNumber min={1} className="!w-full" /></Form.Item>
              </div>
              <Form.Item name="rtoSameAsPickup" valuePropName="checked"><Checkbox>RTO address is same as pickup address</Checkbox></Form.Item>
            </section>

            <section className="bg-background-elevated border border-border-light rounded-xl p-5">
              <div className="flex items-center justify-between mb-4"><div><h2 className="font-semibold text-foreground">Courier Selection</h2><p className="text-sm text-muted">Rates use the selected seller's plan and warehouse.</p></div><Tag>{rates.length} found</Tag></div>
              {!rates.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Complete shipment details, then check rates to select a courier." /> : (
                <div className="space-y-3">
                  {rates.map((rate) => (
                    <button key={rate.courierId} type="button" onClick={() => setSelectedRate(rate)} className={`w-full text-left border rounded-xl p-4 transition ${selectedRate?.courierId === rate.courierId ? "border-primary bg-primary-bg" : "border-border-light bg-background hover:border-primary/40"}`}>
                      <div className="flex justify-between gap-4 items-center"><div><div className="font-semibold text-foreground flex gap-2 items-center"><Truck className="w-4 h-4 text-primary" />{rate.name}{rate.tag && <Tag color="green">{rate.tag}</Tag>}</div><div className="text-xs text-muted mt-1">{rate.mode} · Chargeable {rate.chargeableWeight} g · RTO {money(rate.rate.rto)}</div></div><div className="text-right"><div className="text-xs text-muted">Total</div><div className="text-lg font-bold text-primary">{money(rate.rate.totalCharge)}</div></div></div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>

          <aside className="bg-background-elevated border border-border-light rounded-xl p-5 xl:sticky xl:top-5">
            <h2 className="font-semibold text-foreground mb-4">Order Summary</h2>
            <div className="grid grid-cols-2 gap-3 mb-5">
              <div className="rounded-lg border border-border-light p-3"><p className="text-xs text-muted">Products</p><p className="font-semibold">{products.length}</p></div>
              <div className="rounded-lg border border-border-light p-3"><p className="text-xs text-muted">Payment</p><p className="font-semibold capitalize">{paymentType}</p></div>
              <div className="rounded-lg border border-border-light p-3"><p className="text-xs text-muted">Wallet</p><p className="font-semibold">{money(currentWallet)}</p></div>
              <div className="rounded-lg border border-border-light p-3"><p className="text-xs text-muted">Shipping</p><p className="font-semibold">{money(selectedRate?.rate.totalCharge)}</p></div>
            </div>
            <div className="rounded-xl bg-primary-bg p-4 space-y-2 text-sm mb-5">
              <div className="flex justify-between"><span className="text-muted">Product subtotal</span><strong>{money(subtotal)}</strong></div>
              <div className="flex justify-between"><span className="text-muted">Product tax</span><strong>{money(productTax)}</strong></div>
              <div className="flex justify-between"><span className="text-muted">Customer order value</span><strong>{money(orderValue)}</strong></div>
              <div className="flex justify-between border-t border-primary/20 pt-2"><span className="font-semibold">Collectable value</span><strong className="text-primary">{money(paymentType === "cod" ? orderValue : 0)}</strong></div>
            </div>
            <div className="space-y-2">
              <Button block size="large" icon={<Truck className="w-4 h-4" />} loading={rateMutation.isPending} onClick={checkRates}>Check rates</Button>
              <Button block size="large" type="primary" icon={<PackageCheck className="w-4 h-4" />} loading={bookMutation.isPending} disabled={!selectedRate || currentWallet < Number(selectedRate?.rate.totalCharge || 0)} onClick={confirmBooking}>Book shipment</Button>
            </div>
            {selectedRate && currentWallet < selectedRate.rate.totalCharge && <Alert className="mt-3" type="error" showIcon message="Seller wallet balance is insufficient for this rate." />}
            <div className="mt-5 space-y-3 text-sm">
              <div className="flex gap-2"><UserRound className="w-4 h-4 text-muted mt-0.5" /><div><p className="text-xs text-muted">Seller</p><p>{activeSeller ? sellerLabel(activeSeller) : "Not selected"}</p></div></div>
              <div className="flex gap-2"><Store className="w-4 h-4 text-muted mt-0.5" /><div><p className="text-xs text-muted">Warehouse</p><p>{warehouses.data?.addresses.find((item) => item.id === selectedPickupId)?.nickname || "Not selected"}</p></div></div>
              <div className="flex gap-2"><Truck className="w-4 h-4 text-muted mt-0.5" /><div><p className="text-xs text-muted">Courier</p><p>{selectedRate?.name || "Not selected"}</p></div></div>
              <div className="flex gap-2"><Wallet className="w-4 h-4 text-muted mt-0.5" /><div><p className="text-xs text-muted">Wallet debit</p><p>{selectedRate ? money(selectedRate.rate.totalCharge) : "Check rates first"}</p></div></div>
            </div>
          </aside>
        </div>
      </Form>

      <section className="bg-background-elevated border border-border-light rounded-xl p-5">
        <div className="flex items-center gap-2 mb-1"><IndianRupee className="w-4 h-4 text-primary" /><h2 className="font-semibold text-foreground">Assisted booking orders</h2></div>
        <p className="text-sm text-muted mb-4">These shipments also appear in All Orders and inside the selected seller's client panel.</p>
        <Table rowKey="id" columns={orderColumns} dataSource={bootstrap.data?.orders || []} loading={bootstrap.isLoading} pagination={{ pageSize: 10 }} scroll={{ x: 1000 }} locale={{ emptyText: "No assisted shipments booked yet." }} />
      </section>
    </div>
  );
}
