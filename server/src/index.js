import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import axios from "axios";
import cors from "cors";
import express from "express";
import multer from "multer";
import nodemailer from "nodemailer";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { normalizeTrackCourierResponse, resolveTrackCourier, toInternalTrackingEvents, TRACKCOURIER_COURIERS } from "./trackCourier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const DATA_FILE = path.join(DATA_DIR, "logicorp.json");
const CLIENT_DIST_DIR = path.join(__dirname, "..", "..", "client-panel", "dist");
const TEAMPAFEX_BASE_URL = (process.env.TEAMPAFEX_API_URL || "https://teampafex.in").replace(/\/+$/, "");
const TEAMPAFEX_EMAIL = process.env.TEAMPAFEX_EMAIL || "";
const TEAMPAFEX_PASSWORD = process.env.TEAMPAFEX_PASSWORD || "";
const TEAMPAFEX_API_TOKEN = process.env.TEAMPAFEX_API_TOKEN || "";
const TEAMPAFEX_PROVIDER_ID = "sp-teampafex";
const SHADOWFAX_BASE_URL = (process.env.SHADOWFAX_API_URL || "https://dale.shadowfax.in/api").replace(/\/+$/, "");
const SHADOWFAX_API_TOKEN = process.env.SHADOWFAX_API_TOKEN || "";
const SHADOWFAX_WEBHOOK_SECRET = process.env.SHADOWFAX_WEBHOOK_SECRET || "";
const SHADOWFAX_PROVIDER_ID = "sp-shadowfax";
const SHADOWFAX_FORWARD_COURIER_ID = "shadowfax:forward";
const TRACKCOURIER_BASE_URL = (process.env.TRACKCOURIER_API_URL || "https://api.trackcourier.io/v1").replace(/\/+$/, "");
const TRACKCOURIER_API_KEY = process.env.TRACKCOURIER_API_KEY || "";
const SEED_CREATED_AT = "2026-09-03T00:00:00.000Z";
const APP_EMAIL = process.env.APP_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER || "support@logicorp.in";
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "true") !== "false";
const SMTP_USER = process.env.SMTP_USER || APP_EMAIL;
const SMTP_PASS = process.env.SMTP_PASS || "";
const OTP_TTL_MS = 10 * 60 * 1000;
const R2_ENDPOINT_RAW = process.env.R2_ENDPOINT || "";
const R2_ENDPOINT = R2_ENDPOINT_RAW.replace(/\/+$/, "").replace(/\/shipzilla-prod$/i, "");
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || "";
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || "";
const R2_BUCKET = process.env.PROD_BUCKET || process.env.R2_BUCKET || "";
const R2_PREFIX = cleanPathSegment(process.env.R2_PREFIX || "logicorp");
const ORDER_SYNC_INTERVAL_MS = Number(process.env.ORDER_SYNC_INTERVAL_MS || 2 * 60 * 1000);
const ORDER_SYNC_INITIAL_WAIT_MS = Number(process.env.ORDER_SYNC_INITIAL_WAIT_MS || 500);
const ADMIN_PROVIDER_WAIT_MS = Number(process.env.ADMIN_PROVIDER_WAIT_MS || 1200);
const DEFAULT_PLANS = [
  { id: "plan-basic", name: "Basic", slug: "basic", description: "Starter pricing for new Logicorp sellers.", sortOrder: 1, isDefault: true, isActive: true },
  { id: "plan-standard", name: "Standard", slug: "standard", description: "Better rates for growing sellers with regular shipment volume.", sortOrder: 2, isDefault: false, isActive: true },
  { id: "plan-premium", name: "Premium", slug: "premium", description: "Preferred pricing for high-volume Logicorp sellers.", sortOrder: 3, isDefault: false, isActive: true },
];
const PINCODE_DATASET_URL = process.env.PINCODE_DATASET_URL || "https://raw.githubusercontent.com/dropdevrahul/pincodes-india/main/pincode.csv";
const PINCODE_DATASET_FALLBACK_URL = process.env.PINCODE_DATASET_FALLBACK_URL || "https://raw.githubusercontent.com/kishorek/India-Codes/master/csv/pincodes.csv";
let serviceabilityHydrationPromise = null;

let cachedToken = TEAMPAFEX_API_TOKEN || null;
let cachedTokenKey = TEAMPAFEX_API_TOKEN ? "env-token" : null;
let mailTransporter = null;
let r2Client = null;
let ordersSyncPromise = null;
let lastOrderSyncAt = 0;

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Number(process.env.MAX_UPLOAD_BYTES || 10 * 1024 * 1024) },
});
app.use(express.json({ limit: "2mb" }));
app.use(cors({
  origin(origin, cb) {
    const allowed = (process.env.CORS_ORIGIN || "*").split(",").map((item) => item.trim());
    if (!origin || allowed.includes("*") || allowed.includes(origin)) return cb(null, true);
    return cb(new Error("Origin not allowed"));
  },
  credentials: true,
}));

function nowIso() {
  return new Date().toISOString();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBaseUrl(value) {
  return String(value || TEAMPAFEX_BASE_URL).replace(/\/+$/, "");
}

function providerHttp(baseUrl = TEAMPAFEX_BASE_URL) {
  return axios.create({
    baseURL: normalizeBaseUrl(baseUrl),
    timeout: 60_000,
    headers: { Accept: "application/json", "Content-Type": "application/json" },
  });
}

function readData() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    return { orders: [], pickupAddresses: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return { orders: [], pickupAddresses: [] };
  }
}

function writeData(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  return data;
}

function ensurePlansSeed(data = readData()) {
  const current = Array.isArray(data.plans) ? data.plans : [];
  const now = nowIso();
  let changed = !Array.isArray(data.plans);
  const plans = [...current];
  if (data.plansSeedVersion !== 1) {
    for (const seed of DEFAULT_PLANS) {
      if (plans.some((plan) => String(plan.slug).toLowerCase() === seed.slug)) continue;
      plans.push({ ...seed, createdAt: SEED_CREATED_AT, updatedAt: now });
      changed = true;
    }
    data.plansSeedVersion = 1;
    changed = true;
  }
  if (!plans.some((plan) => plan.isDefault)) {
    const basic = plans.find((plan) => plan.slug === "basic") || plans[0];
    if (basic) basic.isDefault = true;
    changed = true;
  }
  data.plans = plans.sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0) || String(a.name).localeCompare(String(b.name)));
  return changed ? writeData(data) : data;
}

function cleanPlanSlug(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function plansResponse(query = {}) {
  const data = ensurePlansSeed(readData());
  let plans = data.plans || [];
  if (query.isActive === "true" || query.isActive === true) plans = plans.filter((plan) => plan.isActive);
  if (query.isActive === "false" || query.isActive === false) plans = plans.filter((plan) => !plan.isActive);
  return { plans, pagination: { page: 1, limit: Math.max(1, plans.length), total: plans.length, totalPages: 1 } };
}

function cleanPathSegment(value) {
  return String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((part) => part.replace(/[^a-zA-Z0-9._=-]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join("/");
}

function safeFileName(value) {
  const fallback = "upload.bin";
  const base = path.basename(String(value || fallback)).replace(/[^a-zA-Z0-9._-]+/g, "-");
  return base || fallback;
}

function r2Configured() {
  return Boolean(R2_ENDPOINT && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET);
}

function getR2Client() {
  if (!r2Configured()) return null;
  if (!r2Client) {
    r2Client = new S3Client({
      region: "auto",
      endpoint: R2_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: R2_ACCESS_KEY_ID,
        secretAccessKey: R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return r2Client;
}

function ensureFileStore(data) {
  if (!Array.isArray(data.files)) data.files = [];
  return data;
}

function storageKey(category, fileName) {
  const date = new Date().toISOString().slice(0, 10);
  const folder = cleanPathSegment(category || "general") || "general";
  const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${safeFileName(fileName)}`;
  return [R2_PREFIX, folder, date, name].filter(Boolean).join("/");
}

async function storeUploadedFile(data, file, options = {}) {
  if (!file?.buffer) {
    throw Object.assign(new Error("No file uploaded."), { status: 400 });
  }
  if (!r2Configured()) {
    throw Object.assign(new Error("Cloud storage is not configured on this server."), { status: 500 });
  }

  ensureFileStore(data);
  const id = `file-${crypto.randomUUID()}`;
  const category = cleanPathSegment(options.category || "general") || "general";
  const key = storageKey(category, file.originalname);
  await getR2Client().send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    Body: file.buffer,
    ContentType: file.mimetype || "application/octet-stream",
    Metadata: {
      app: "logicorp",
      category,
      originalName: safeFileName(file.originalname),
    },
  }));

  const record = {
    id,
    app: "logicorp",
    category,
    bucket: R2_BUCKET,
    key,
    url: `/files/${id}`,
    originalName: file.originalname,
    mime: file.mimetype || "application/octet-stream",
    size: file.size,
    createdAt: nowIso(),
    ...options.extra,
  };
  data.files = [record, ...data.files.filter((item) => item.id !== id)];
  return record;
}

async function sendStoredFile(req, res, next) {
  try {
    const data = ensureFileStore(readData());
    const file = data.files.find((item) => item.id === req.params.id);
    if (!file) return res.status(404).json({ error: "File not found" });
    const response = await getR2Client().send(new GetObjectCommand({
      Bucket: file.bucket || R2_BUCKET,
      Key: file.key,
    }));
    res.setHeader("Content-Type", response.ContentType || file.mime || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${safeFileName(file.originalName)}"`);
    if (response.ContentLength) res.setHeader("Content-Length", String(response.ContentLength));
    return response.Body.pipe(res);
  } catch (err) {
    return next(err);
  }
}

function appEmail() {
  return APP_EMAIL;
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function otpEmailHtml(code) {
  return `
    <div style="font-family:Inter,Arial,sans-serif;line-height:1.5;color:#111827">
      <h2 style="margin:0 0 12px;color:#111827">Your Logicorp verification code</h2>
      <p style="margin:0 0 16px">Use this OTP to sign in to your Logicorp account.</p>
      <div style="display:inline-block;padding:14px 18px;border-radius:12px;background:#eef4ff;color:#1d4ed8;font-size:28px;font-weight:800;letter-spacing:8px">
        ${code}
      </div>
      <p style="margin:18px 0 0;color:#6b7280;font-size:13px">This code expires in 10 minutes. If you did not request it, you can ignore this email.</p>
    </div>
  `;
}

function getMailTransporter() {
  if (!SMTP_USER || !SMTP_PASS) {
    throw Object.assign(new Error("SMTP_USER and SMTP_PASS are required for email OTP."), { status: 500 });
  }
  if (!mailTransporter) {
    mailTransporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
  }
  return mailTransporter;
}

async function sendAppMail({ to, subject, text, html }) {
  const transporter = getMailTransporter();
  return transporter.sendMail({
    from: `"Logicorp" <${appEmail()}>`,
    to,
    subject,
    text,
    html,
  });
}

function normalizeIdentifier(value) {
  return String(value || "").trim().toLowerCase();
}

function defaultAuthUser(identifier) {
  const clean = normalizeIdentifier(identifier);
  const now = nowIso();
  return {
    id: clean ? `client-${clean.replace(/[^a-z0-9]+/g, "-")}` : "demo-client-user",
    email: clean.includes("@") ? clean : appEmail(),
    phone: clean && !clean.includes("@") ? clean : null,
    name: clean === appEmail() ? "Sahil Mittal" : null,
    firstName: clean === appEmail() ? "Sahil" : null,
    lastName: clean === appEmail() ? "Mittal" : null,
    role: "user",
    teamRole: "owner",
    parentUserId: null,
    isVerified: true,
    onboardingComplete: false,
    hasPassword: false,
    createdAt: now,
    updatedAt: now,
  };
}

function toNumber(value, fallback = 0) {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

function round(value, digits = 2) {
  return Math.round(value * 10 ** digits) / 10 ** digits;
}

function kgFromGrams(grams) {
  return round(Math.max(toNumber(grams), 0) / 1000, 3);
}

function volumetricKg(length = 0, breadth = 0, height = 0) {
  if (!length || !breadth || !height) return 0;
  return round((toNumber(length) * toNumber(breadth) * toNumber(height)) / 5000, 3);
}

function b2cChargeableKg(weight, length, breadth, height) {
  return Math.max(kgFromGrams(weight), volumetricKg(length, breadth, height), 0.5);
}

const DEFAULT_B2C_ZONES = [
  { id: "seed-b2c-zone-a", code: "A", name: "Local", description: "Pickup and delivery within the same city", isActive: true, createdAt: SEED_CREATED_AT, updatedAt: SEED_CREATED_AT },
  { id: "seed-b2c-zone-b", code: "B", name: "Regional", description: "Same state or nearby regional lanes", isActive: true, createdAt: SEED_CREATED_AT, updatedAt: SEED_CREATED_AT },
  { id: "seed-b2c-zone-c", code: "C", name: "Metro", description: "Major metro-to-metro lanes", isActive: true, createdAt: SEED_CREATED_AT, updatedAt: SEED_CREATED_AT },
  { id: "seed-b2c-zone-d", code: "D", name: "National", description: "Rest of India standard delivery", isActive: true, createdAt: SEED_CREATED_AT, updatedAt: SEED_CREATED_AT },
  { id: "seed-b2c-zone-e", code: "E", name: "Special", description: "Remote, extended or high-cost lanes", isActive: true, createdAt: SEED_CREATED_AT, updatedAt: SEED_CREATED_AT },
];

const DEFAULT_B2C_WEIGHT_SLABS = [
  { minWeight: 0, maxWeight: 500 },
  { minWeight: 500, maxWeight: 1000 },
  { minWeight: 1000, maxWeight: 2000 },
  { minWeight: 2000, maxWeight: 5000 },
  { minWeight: 5000, maxWeight: null },
];

function messageFromProviderData(data) {
  if (!data) return "";
  if (typeof data === "string") {
    const trimmed = data.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    return trimmed.slice(0, 300);
  }
  if (Array.isArray(data.errors)) {
    return data.errors
      .map((item) => item?.msg || item?.message || item?.error || String(item || ""))
      .filter(Boolean)
      .join(", ");
  }
  if (data.errors && typeof data.errors === "object") {
    return Object.entries(data.errors)
      .flatMap(([field, value]) => {
        const messages = Array.isArray(value) ? value : [value];
        return messages.map((message) => `${field}: ${message}`);
      })
      .join(", ");
  }
  if (typeof data.errors === "string" && data.errors.trim()) return data.errors;
  return data.msg || data.message || data.error || "";
}

function providerError(err) {
  const data = err?.response?.data;
  const providerMessage = messageFromProviderData(data);
  const message = providerMessage || err?.message || "Courier provider request failed";
  const error = new Error(message);
  error.status = err?.response?.status || 500;
  error.providerStatus = err?.response?.status;
  error.providerData = data;
  return error;
}

function redactProviderDebugValue(key, value) {
  const lowerKey = String(key || "").toLowerCase();
  if (/(authorization|token|password|secret|key)/.test(lowerKey)) return "[redacted]";
  if (/(mobile|phone)/.test(lowerKey)) return value ? "[redacted-phone]" : value;
  if (/email/.test(lowerKey)) return value ? "[redacted-email]" : value;
  if (/address/.test(lowerKey) && typeof value === "string") return value ? "[redacted-address]" : value;
  if (typeof value === "string") {
    return value
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
      .replace(/\b[6-9]\d{9}\b/g, "[redacted-phone]")
      .replace(/\(SQL:.*$/s, "(SQL details redacted)");
  }
  if (Array.isArray(value)) return value.map((item) => redactProviderDebugValue(key, item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
      childKey,
      redactProviderDebugValue(childKey, childValue),
    ]));
  }
  return value;
}

function redactedProviderDebug(data) {
  return redactProviderDebugValue("", data);
}

function logProviderOrderAttempt(stage, details) {
  console.warn(`[teampafex:create_order:${stage}]`, JSON.stringify(redactedProviderDebug(details)));
}

function extractProviderToken(data) {
  if (typeof data?.token === "string") return data.token;
  if (typeof data?.jwt === "string") return data.jwt;
  if (typeof data?.jwtToken === "string") return data.jwtToken;
  if (typeof data?.accessToken === "string") return data.accessToken;
  if (typeof data?.access_token === "string") return data.access_token;
  if (typeof data?.token?.token === "string") return data.token.token;
  if (typeof data?.token?.jwt === "string") return data.token.jwt;
  if (typeof data?.token?.jwtToken === "string") return data.token.jwtToken;
  if (typeof data?.token?.accessToken === "string") return data.token.accessToken;
  if (typeof data?.data?.token === "string") return data.data.token;
  if (typeof data?.data?.jwt === "string") return data.data.jwt;
  if (typeof data?.data?.jwtToken === "string") return data.data.jwtToken;
  if (typeof data?.data?.accessToken === "string") return data.data.accessToken;
  if (typeof data?.data?.access_token === "string") return data.data.access_token;
  return null;
}

function defaultProviderCredentialValues() {
  return {
    baseUrl: TEAMPAFEX_BASE_URL,
    email: TEAMPAFEX_EMAIL,
    password: TEAMPAFEX_PASSWORD,
    accessToken: TEAMPAFEX_API_TOKEN,
    jwtToken: "",
  };
}

function defaultShadowfaxCredentialValues() {
  return {
    baseUrl: SHADOWFAX_BASE_URL,
    apiToken: SHADOWFAX_API_TOKEN,
    webhookSecret: SHADOWFAX_WEBHOOK_SECRET,
  };
}

function effectiveCredentialValues(data, type = "b2c") {
  const saved = data.providerCredentials?.[TEAMPAFEX_PROVIDER_ID];
  const values = saved?.[type]?.values || saved?.b2c?.values || {};
  return {
    ...defaultProviderCredentialValues(),
    ...values,
    baseUrl: normalizeBaseUrl(values.baseUrl || TEAMPAFEX_BASE_URL),
  };
}

function effectiveShadowfaxCredentialValues(data, type = "b2c") {
  const saved = data.providerCredentials?.[SHADOWFAX_PROVIDER_ID];
  const values = saved?.[type]?.values || saved?.b2c?.values || {};
  return {
    ...defaultShadowfaxCredentialValues(),
    ...values,
    baseUrl: normalizeBaseUrl(values.baseUrl || SHADOWFAX_BASE_URL),
  };
}

async function loginProvider(credentials) {
  const baseUrl = normalizeBaseUrl(credentials.baseUrl);
  if (!credentials.email || !credentials.password) {
    throw Object.assign(new Error("TEAMPAFEX_EMAIL and TEAMPAFEX_PASSWORD are required on the API server."), { status: 500 });
  }
  try {
    const { data } = await providerHttp(baseUrl).post("/api/login", {
      email: credentials.email,
      password: credentials.password,
    });
    const token = extractProviderToken(data);
    if (!data?.success || !token) throw new Error("Courier API login did not return a token");
    return { token, baseUrl, loginResponse: data };
  } catch (err) {
    throw providerError(err);
  }
}

async function providerAuth(type = "b2c") {
  const store = readData();
  const credentials = effectiveCredentialValues(store, type);
  const baseUrl = normalizeBaseUrl(credentials.baseUrl);
  const configuredToken = credentials.jwtToken || credentials.accessToken || credentials.token || TEAMPAFEX_API_TOKEN;
  const tokenKey = `${baseUrl}|${credentials.email || "token"}|${configuredToken ? "provided" : "login"}`;

  if (cachedToken && cachedTokenKey === tokenKey) return { token: cachedToken, baseUrl };
  if (configuredToken) {
    cachedToken = configuredToken;
    cachedTokenKey = tokenKey;
    return { token: configuredToken, baseUrl };
  }

  const login = await loginProvider(credentials);
  cachedToken = login.token;
  cachedTokenKey = tokenKey;
  return { token: login.token, baseUrl: login.baseUrl };
}

async function refreshProviderJwt(type = "b2c") {
  const data = ensureProviderCredentialsSeed(readData());
  const credentials = effectiveCredentialValues(data, type);
  const login = await loginProvider(credentials);
  data.providerCredentials[TEAMPAFEX_PROVIDER_ID][type].values = {
    ...data.providerCredentials[TEAMPAFEX_PROVIDER_ID][type].values,
    jwtToken: login.token,
    accessToken: "",
  };
  if (type === "b2c" && data.providerCredentials[TEAMPAFEX_PROVIDER_ID].b2b?.sameAsB2c) {
    data.providerCredentials[TEAMPAFEX_PROVIDER_ID].b2b.values = data.providerCredentials[TEAMPAFEX_PROVIDER_ID].b2c.values;
  }
  cachedToken = login.token;
  cachedTokenKey = `${login.baseUrl}|${credentials.email || "token"}|provided`;
  writeData(data);
  return { token: login.token, baseUrl: login.baseUrl };
}

async function providerRequest(method, url, data, type = "b2c", config = {}) {
  const { token, baseUrl } = await providerAuth(type);
  try {
    const res = await providerHttp(baseUrl).request({
      method,
      url,
      data,
      ...config,
      headers: { ...(config.headers || {}), Authorization: `Bearer ${token}` },
    });
    return res.data;
  } catch (err) {
    if (err?.response?.status === 401 && !TEAMPAFEX_API_TOKEN) {
      cachedToken = null;
      cachedTokenKey = null;
      const refreshed = await refreshProviderJwt(type);
      try {
        const retry = await providerHttp(refreshed.baseUrl).request({
          method,
          url,
          data,
          ...config,
          headers: { ...(config.headers || {}), Authorization: `Bearer ${refreshed.token}` },
        });
        return retry.data;
      } catch (retryErr) {
        throw providerError(retryErr);
      }
    }
    throw providerError(err);
  }
}

async function shadowfaxRequest(method, url, data, type = "b2c", config = {}, overrideCredentials = null) {
  const store = ensureProviderCredentialsSeed(readData());
  const credentials = overrideCredentials || effectiveShadowfaxCredentialValues(store, type);
  const baseUrl = normalizeBaseUrl(credentials.baseUrl);
  const apiToken = credentials.apiToken || credentials.token || SHADOWFAX_API_TOKEN;
  if (!apiToken) {
    throw Object.assign(new Error("Shadowfax API token is required on the API server or in admin provider credentials."), { status: 500 });
  }
  try {
    const res = await providerHttp(baseUrl).request({
      method,
      url,
      data,
      ...config,
      headers: {
        ...(config.headers || {}),
        Authorization: `Token ${apiToken}`,
      },
    });
    return res.data;
  } catch (err) {
    throw providerError(err);
  }
}

async function providerCourierPartners(orderType = "B2C") {
  const result = await providerRequest("get", "/api/courier_ids", undefined, providerCredentialType(orderType));
  const partners = result.delivery_patners || result.delivery_partners || [];
  return partners.filter((partner) => (
    !partner.type || String(partner.type).toUpperCase() === String(orderType || "B2C").toUpperCase()
  ));
}

function providerCredentialType(orderType = "B2C") {
  return String(orderType).toUpperCase() === "B2B" ? "b2b" : "b2c";
}

function normalizeCourierName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function matchingPartnerId(partners, courierName) {
  const name = normalizeCourierName(courierName);
  if (!name) return null;
  const exact = partners.find((partner) => normalizeCourierName(partner.name) === name);
  if (exact) return exact.id;
  const loose = partners.find((partner) => {
    const partnerName = normalizeCourierName(partner.name);
    return partnerName && (partnerName.includes(name) || name.includes(partnerName));
  });
  return loose?.id || null;
}

async function resolveDeliveryPartnerId(courierId, courierName, orderType) {
  const partners = await providerCourierPartners(orderType).catch(() => []);
  const byName = matchingPartnerId(partners, courierName);
  if (byName) return byName;
  const id = String(courierId || "").split(":").pop();
  const byId = partners.find((partner) => String(partner.id) === id);
  return byId?.id || id || courierId;
}

function defaultPickupAddress() {
  const createdAt = nowIso();
  return {
    id: "pickup-logicorp-global",
    userId: "demo-client-user",
    nickname: "LOGICORP GLOBAL SOLUTIONS",
    contactName: "MAHENDRA SINGH",
    phone: "8860007910",
    email: appEmail(),
    role: "warehouse_manager",
    landmark: "Near Lumax Sector 18",
    addressLine1: "MAHENDRA SINGH COMPOUND NEAR LUMAX SECTOR 18",
    addressLine2: "",
    city: "Gurgaon",
    state: "Haryana",
    country: "India",
    pincode: "122015",
    gstNumber: "",
    isPrimary: true,
    addressType: "pickup",
    isSameAsRto: true,
    isActive: true,
    createdAt,
    updatedAt: createdAt,
  };
}

function approvedDocument(url) {
  return { url, status: "approved" };
}

function defaultKyc() {
  const createdAt = nowIso();
  return {
    id: "kyc-sahil-mittal",
    userId: "demo-client-user",
    businessStructure: "sole_proprietor",
    status: "approved",
    selfie: approvedDocument("logicorp-approved://sahil-mittal/selfie"),
    panCard: approvedDocument("logicorp-approved://sahil-mittal/pan-card"),
    aadhaar: approvedDocument("logicorp-approved://sahil-mittal/aadhaar"),
    cancelledCheque: approvedDocument("logicorp-approved://sahil-mittal/cancelled-cheque"),
    boardResolution: { status: "not_uploaded" },
    partnershipDeed: { status: "not_uploaded" },
    llpAgreement: { status: "not_uploaded" },
    companyAddressProof: { status: "not_uploaded" },
    businessPan: { status: "not_uploaded" },
    gstCertificate: { status: "not_uploaded" },
    createdAt,
    updatedAt: createdAt,
  };
}

function emptyDocument() {
  return { status: "not_uploaded" };
}

function defaultKycForUser(user = defaultSeller()) {
  const createdAt = nowIso();
  return {
    id: `kyc-${String(user.id || "user").replace(/[^a-zA-Z0-9_-]+/g, "-")}`,
    userId: user.id || "demo-client-user",
    businessStructure: undefined,
    status: "not_submitted",
    selfie: emptyDocument(),
    panCard: emptyDocument(),
    aadhaar: emptyDocument(),
    cancelledCheque: emptyDocument(),
    boardResolution: emptyDocument(),
    partnershipDeed: emptyDocument(),
    llpAgreement: emptyDocument(),
    companyAddressProof: emptyDocument(),
    businessPan: emptyDocument(),
    gstCertificate: emptyDocument(),
    createdAt,
    updatedAt: createdAt,
  };
}

function approvedKyc(existing = {}) {
  const fallback = defaultKyc();
  return {
    ...fallback,
    ...existing,
    id: existing.id || fallback.id,
    userId: existing.userId || fallback.userId,
    businessStructure: existing.businessStructure || fallback.businessStructure,
    status: "approved",
    selfie: { ...fallback.selfie, ...existing.selfie, status: "approved" },
    panCard: { ...fallback.panCard, ...existing.panCard, status: "approved" },
    aadhaar: { ...fallback.aadhaar, ...existing.aadhaar, status: "approved" },
    cancelledCheque: { ...fallback.cancelledCheque, ...existing.cancelledCheque, status: "approved" },
    boardResolution: existing.boardResolution || fallback.boardResolution,
    partnershipDeed: existing.partnershipDeed || fallback.partnershipDeed,
    llpAgreement: existing.llpAgreement || fallback.llpAgreement,
    companyAddressProof: existing.companyAddressProof || fallback.companyAddressProof,
    businessPan: existing.businessPan || fallback.businessPan,
    gstCertificate: existing.gstCertificate || fallback.gstCertificate,
    updatedAt: nowIso(),
  };
}

function ensureKycSeed(data) {
  if (
    data.kyc?.status === "approved" &&
    data.kyc?.businessStructure &&
    data.kyc?.selfie?.status === "approved" &&
    data.kyc?.panCard?.status === "approved" &&
    data.kyc?.aadhaar?.status === "approved" &&
    data.kyc?.cancelledCheque?.status === "approved"
  ) {
    return data;
  }
  const next = approvedKyc(data.kyc || {});
  data.kyc = next;
  return writeData(data);
}

function defaultSeller() {
  const now = nowIso();
  return {
    id: "demo-client-user",
    name: "Sahil Mittal",
    firstName: "Sahil",
    lastName: "Mittal",
    email: appEmail(),
    phone: "9876543210",
    businessName: "Sahil Mittal Store",
    pincode: "110001",
    city: "New Delhi",
    state: "Delhi",
    website: "https://logicorp.in",
    supportEmail: appEmail(),
    contactNumber: "9876543210",
    address: "Connaught Place, New Delhi",
    sellsOn: ["Website", "Shopify"],
    monthlyShipmentVolume: "100-500",
    lastLogin: now,
    isActive: true,
    onboardingComplete: true,
    isVerified: true,
    kycStatus: "approved",
    plan: "basic",
    createdAt: now,
    updatedAt: now,
  };
}

function displayNameFromUser(user = {}) {
  const full = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  if (user.name) return user.name;
  if (full) return full;
  if (user.email) return String(user.email).split("@")[0];
  if (user.phone) return String(user.phone);
  return "Logicorp Seller";
}

function sellerFromUser(user = defaultAuthUser(appEmail()), data = readData()) {
  const fallback = defaultSeller();
  const name = displayNameFromUser(user);
  const kyc = kycForUser(data, user);
  const now = nowIso();
  return {
    ...fallback,
    id: user.id || fallback.id,
    name,
    firstName: user.firstName || (name.includes(" ") ? name.split(" ")[0] : name),
    lastName: user.lastName || (name.includes(" ") ? name.split(" ").slice(1).join(" ") : ""),
    email: user.email || fallback.email,
    phone: user.phone || "",
    businessName: user.businessName || (name ? `${name} Store` : "Logicorp Store"),
    supportEmail: user.email || fallback.supportEmail,
    contactNumber: user.phone || "",
    lastLogin: user.updatedAt || now,
    isActive: user.isActive !== false,
    onboardingComplete: Boolean(user.onboardingComplete),
    isVerified: user.isVerified !== false,
    kycStatus: kyc.status === "approved" ? "approved" : kyc.status === "pending" ? "pending" : "not_submitted",
    plan: user.plan || "basic",
    createdAt: user.createdAt || now,
    updatedAt: user.updatedAt || now,
  };
}

function authUsers(data = readData()) {
  return Array.isArray(data.authUsers) ? data.authUsers : [];
}

function userFromRequest(req, data = readData()) {
  const headerId = String(req.get("x-logicorp-user-id") || "").trim();
  const headerEmail = normalizeIdentifier(req.get("x-logicorp-user-email"));
  const users = authUsers(data);
  const matched = users.find((user) => (
    (headerId && String(user.id) === headerId) ||
    (headerEmail && normalizeIdentifier(user.email) === headerEmail)
  ));
  if (matched) return matched;
  if (headerEmail) return defaultAuthUser(headerEmail);
  return defaultSeller();
}

function ensureKycRecords(data) {
  if (!data.kycRecords || typeof data.kycRecords !== "object" || Array.isArray(data.kycRecords)) {
    data.kycRecords = {};
  }
  return data;
}

function kycForUser(data, user) {
  ensureKycRecords(data);
  const userId = user?.id || defaultSeller().id;
  if (data.kycRecords[userId]) return { ...defaultKycForUser(user), ...data.kycRecords[userId] };
  if (userId === "demo-client-user" && data.kyc) return { ...defaultKyc(), ...data.kyc };
  return defaultKycForUser(user);
}

function setKycForUser(data, user, kyc) {
  ensureKycRecords(data);
  const userId = user?.id || defaultSeller().id;
  data.kycRecords[userId] = { ...kyc, userId, updatedAt: nowIso() };
  if (userId === "demo-client-user") data.kyc = data.kycRecords[userId];
  return data.kycRecords[userId];
}

function allSellers(data = readData()) {
  const users = authUsers(data);
  const sellers = users.map((user) => sellerFromUser(user, data));
  if (!sellers.length) return [defaultSeller()];
  return sellers;
}

function ordersForUser(orders, user) {
  if (!user?.id) return orders;
  if (user.id === defaultSeller().id) {
    return orders.filter((order) => !order.userId || order.userId === user.id);
  }
  return orders.filter((order) => order.userId === user.id);
}

function findOrderForRequest(req, data = readData()) {
  const user = userFromRequest(req, data);
  return ordersForUser(data.orders || [], user).find((item) => (
    item.id === req.params.id ||
    item.orderId === req.params.id ||
    item.providerOrderId === req.params.id ||
    item.awb === req.params.id
  ));
}

function orderWithDocumentContext(order, data = readData()) {
  const storedPickup = (data.pickupAddresses || []).find((item) => (
    String(item.id) === String(order.pickupAddressId) ||
    String(item.providerPickupAddressId || "") === String(order.pickupAddressId)
  ));
  const snapshotPickup = addressLines(order.pickupAddress || {}).length ? order.pickupAddress : null;
  const manualCourier = String(order.courierId || "").startsWith("manual-courier-")
    ? (data.manualCouriers || []).find((item) => item.id === order.courierId)
    : null;
  return {
    ...order,
    pickupAddress: storedPickup || snapshotPickup || {},
    courierName: manualCourier?.name || order.courierName,
  };
}

function pdfEscape(value) {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function formatInr(value) {
  return `INR ${round(toNumber(value || 0), 2).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function truncateText(value, max = 70) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}...` : text;
}

function wrapText(value, maxChars = 42) {
  const words = String(value ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines = [];
  let line = "";
  words.forEach((word) => {
    const next = line ? `${line} ${word}` : word;
    if (next.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  });
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function pdfTextOp(x, y, text, options = {}) {
  const size = options.size || 10;
  const font = options.font || "F1";
  return `BT /${font} ${size} Tf ${x} ${y} Td (${pdfEscape(truncateText(text, options.max || 120))}) Tj ET`;
}

function pdfLineOp(x1, y1, x2, y2) {
  return `${x1} ${y1} m ${x2} ${y2} l S`;
}

function pdfRectOp(x, y, w, h) {
  return `${x} ${y} ${w} ${h} re S`;
}

function pdfFillRectOp(x, y, w, h, rgb = [0.96, 0.98, 1]) {
  return `${rgb.join(" ")} rg ${x} ${y} ${w} ${h} re f 0 0 0 rg`;
}

function drawWrapped(ops, x, y, text, options = {}) {
  const lines = wrapText(text, options.maxChars || 42).slice(0, options.maxLines || 4);
  lines.forEach((line, index) => {
    ops.push(pdfTextOp(x, y - (index * (options.lineHeight || 13)), line, options));
  });
  return y - (lines.length * (options.lineHeight || 13));
}

function addressLines(address = {}) {
  const identityAndAddress = [
    address.contactName || address.buyerName || address.name || address.nickname || "",
    [address.phone, address.email].filter(Boolean).join(" | "),
    [address.addressLine1 || address.address, address.addressLine2].filter(Boolean).join(", "),
    [address.city, address.state, address.pincode].filter(Boolean).join(", "),
  ].filter(Boolean);
  return identityAndAddress.length ? [...identityAndAddress, address.country || "India"] : [];
}

function orderAmount(order) {
  const invoice = Array.isArray(order.invoices) ? order.invoices[0] : null;
  return toNumber(invoice?.invoiceValue || order.totalAmount || order.orderAmount || order.codAmount || 0);
}

function orderWeightKg(order) {
  const rawWeight = toNumber(order.chargeableWeight || order.weight);
  return round(rawWeight > 100 ? rawWeight / 1000 : rawWeight, 3);
}

function orderProducts(order) {
  const products = Array.isArray(order.products) ? order.products : [];
  return products.length ? products : [{ name: "Shipment item", quantity: 1, unitPrice: orderAmount(order) }];
}

function orderInvoice(order) {
  return Array.isArray(order.invoices) && order.invoices[0] ? order.invoices[0] : {};
}

function docHeaderOps(title, subtitle = "") {
  return [
    "0.8 w",
    pdfFillRectOp(36, 770, 523, 42, [0.08, 0.20, 0.42]),
    "1 1 1 rg",
    pdfTextOp(54, 796, "Logicorp", { size: 20, font: "F2", max: 30 }),
    pdfTextOp(54, 779, "Shipping & Logistics", { size: 9, max: 40 }),
    pdfTextOp(362, 794, title, { size: 15, font: "F2", max: 35 }),
    pdfTextOp(362, 779, subtitle || `Generated ${new Date().toLocaleDateString("en-IN")}`, { size: 8, max: 45 }),
    "0 0 0 rg",
  ];
}

function barcodeOps(value, x, y, width, height) {
  const patterns = [
    "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212",
    "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132", "221231", "213212", "223112", "312131",
    "311222", "321122", "321221", "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321",
    "112313", "132113", "132311", "211313", "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121",
    "313121", "211331", "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
    "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214", "112412", "122114",
    "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111", "111242", "121142", "121241", "114212",
    "124112", "124211", "411212", "421112", "421211", "212141", "214121", "412121", "111143", "111341", "131141", "114113",
    "114311", "411113", "411311", "113141", "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
  ];
  const text = String(value || "LOGICORP").replace(/[^\x20-\x7E]/g, "").slice(0, 42) || "LOGICORP";
  const values = [104, ...[...text].map((char) => char.charCodeAt(0) - 32)];
  const checksum = values.reduce((sum, code, index) => sum + (index ? code * index : code), 0) % 103;
  values.push(checksum, 106);
  const quietModules = 20;
  const moduleCount = values.reduce((sum, code) => sum + [...patterns[code]].reduce((total, digit) => total + Number(digit), 0), 0) + quietModules;
  const moduleWidth = (width - 12) / moduleCount;
  const ops = [pdfRectOp(x, y, width, height)];
  let cursor = x + 6 + (quietModules / 2 * moduleWidth);
  values.forEach((code) => {
    [...patterns[code]].forEach((digit, index) => {
      const segmentWidth = Number(digit) * moduleWidth;
      if (index % 2 === 0) ops.push(`0 0 0 rg ${cursor.toFixed(3)} ${(y + 24).toFixed(3)} ${segmentWidth.toFixed(3)} ${(height - 32).toFixed(3)} re f`);
      cursor += segmentWidth;
    });
  });
  const estimatedTextWidth = text.length * 5.2;
  ops.push(pdfTextOp(Math.max(x + 8, x + ((width - estimatedTextWidth) / 2)), y + 9, text, { size: 9, font: "F2", max: 42 }));
  return ops;
}

function makePdf(pages) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  const pageIds = [];
  pages.forEach((content) => {
    const pageId = objects.length + 1;
    const contentId = objects.length + 2;
    pageIds.push(pageId);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}\nendstream`);
  });
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, "utf8");
}

function labelPageOps(order, pageTitle = "Shipping Label") {
  const delivery = order.deliveryAddress || {};
  const pickup = order.pickupAddress || {};
  const ops = docHeaderOps("Logicorp Shipping Label", pageTitle);
  ops.push(pdfRectOp(36, 36, 523, 720));
  ops.push(...barcodeOps(order.awb || order.providerOrderId || order.orderId || order.id, 56, 648, 230, 78));
  ops.push(pdfTextOp(314, 712, "ORDER", { size: 8, font: "F2", max: 20 }));
  ops.push(pdfTextOp(314, 694, order.orderId || order.id, { size: 16, font: "F2", max: 28 }));
  ops.push(pdfTextOp(314, 670, `Courier: ${order.courierName || order.serviceProvider || "Not assigned"}`, { size: 10, max: 38 }));
  ops.push(pdfTextOp(314, 654, `Payment: ${String(order.paymentType || "prepaid").toUpperCase()} | Value: ${formatInr(orderAmount(order))}`, { size: 10, max: 45 }));
  ops.push(pdfFillRectOp(56, 592, 230, 34, [0.93, 0.96, 1]));
  ops.push(pdfTextOp(70, 606, "SHIP TO", { size: 12, font: "F2", max: 20 }));
  let y = 574;
  addressLines(delivery).forEach((line, index) => {
    y = drawWrapped(ops, 70, y - (index ? 0 : 0), line, { size: index === 0 ? 12 : 9, font: index === 0 ? "F2" : "F1", maxChars: 31, maxLines: 2 });
  });
  ops.push(pdfFillRectOp(314, 592, 220, 34, [0.96, 0.98, 1]));
  ops.push(pdfTextOp(328, 606, "PICKUP FROM", { size: 12, font: "F2", max: 22 }));
  y = 574;
  const pickupLines = addressLines(pickup).length ? addressLines(pickup) : ["Logicorp Pickup Location", "Address available in seller panel"];
  pickupLines.forEach((line, index) => {
    y = drawWrapped(ops, 328, y, line, { size: index === 0 ? 12 : 9, font: index === 0 ? "F2" : "F1", maxChars: 29, maxLines: 2 });
  });
  ops.push(pdfFillRectOp(56, 416, 478, 32, [0.08, 0.20, 0.42]));
  ops.push("1 1 1 rg", pdfTextOp(70, 427, "SHIPMENT DETAILS", { size: 12, font: "F2", max: 30 }), "0 0 0 rg");
  const rows = [
    ["Order Type", order.orderType || "B2C"],
    ["Status", order.status || "Created"],
    ["Weight", `${orderWeightKg(order)} kg`],
    ["Dimensions", `${order.length || 0} x ${order.breadth || 0} x ${order.height || 0} cm`],
    ["COD Amount", formatInr(order.codAmount || 0)],
  ];
  rows.forEach((row, index) => {
    const rowY = 388 - (index * 28);
    ops.push(pdfLineOp(56, rowY + 18, 534, rowY + 18));
    ops.push(pdfTextOp(70, rowY, row[0], { size: 9, font: "F2", max: 18 }));
    ops.push(pdfTextOp(180, rowY, row[1], { size: 9, max: 42 }));
  });
  ops.push(pdfTextOp(70, 224, "Products", { size: 11, font: "F2", max: 16 }));
  orderProducts(order).slice(0, 4).forEach((item, index) => {
    ops.push(pdfTextOp(70, 206 - (index * 16), `${index + 1}. ${item.name || item.productName || "Item"} x ${item.quantity || item.qty || 1}`, { size: 9, max: 70 }));
  });
  ops.push(pdfTextOp(70, 64, "If undelivered, return this shipment to the pickup address above.", { size: 8, max: 80 }));
  return ops.join("\n");
}

function invoicePageOps(order) {
  const invoice = orderInvoice(order);
  const products = orderProducts(order);
  const ops = docHeaderOps("Tax Invoice", `Invoice ${invoice.invoiceNumber || order.orderId || order.id}`);
  ops.push(pdfRectOp(36, 36, 523, 720));
  ops.push(pdfTextOp(56, 724, "Invoice Details", { size: 12, font: "F2", max: 30 }));
  [
    ["Invoice No.", invoice.invoiceNumber || order.orderId || order.id],
    ["Invoice Date", invoice.invoiceDate || String(order.createdAt || nowIso()).slice(0, 10)],
    ["Order ID", order.orderId || order.id],
    ["AWB", order.awb || "Not assigned"],
    ["Payment", String(order.paymentType || "").toUpperCase()],
  ].forEach((row, index) => {
    const x = index < 3 ? 56 : 316;
    const yy = index < 3 ? 700 - (index * 18) : 700 - ((index - 3) * 18);
    ops.push(pdfTextOp(x, yy, `${row[0]}:`, { size: 9, font: "F2", max: 18 }));
    ops.push(pdfTextOp(x + 82, yy, row[1], { size: 9, max: 28 }));
  });
  ops.push(pdfFillRectOp(56, 594, 230, 28, [0.93, 0.96, 1]), pdfTextOp(70, 604, "Bill To / Ship To", { size: 11, font: "F2", max: 25 }));
  let y = 576;
  addressLines(order.deliveryAddress || {}).forEach((line, index) => {
    y = drawWrapped(ops, 70, y, line, { size: index === 0 ? 11 : 9, font: index === 0 ? "F2" : "F1", maxChars: 32, maxLines: 2 });
  });
  ops.push(pdfFillRectOp(314, 594, 220, 28, [0.96, 0.98, 1]), pdfTextOp(328, 604, "Seller / Pickup", { size: 11, font: "F2", max: 25 }));
  y = 576;
  const pickupLines = addressLines(order.pickupAddress || {}).length ? addressLines(order.pickupAddress || {}) : ["Logicorp Seller", "Pickup address in seller panel"];
  pickupLines.forEach((line, index) => {
    y = drawWrapped(ops, 328, y, line, { size: index === 0 ? 11 : 9, font: index === 0 ? "F2" : "F1", maxChars: 30, maxLines: 2 });
  });
  ops.push(pdfFillRectOp(56, 404, 478, 30, [0.08, 0.20, 0.42]));
  ops.push("1 1 1 rg", pdfTextOp(70, 415, "Item", { size: 9, font: "F2" }), pdfTextOp(322, 415, "Qty", { size: 9, font: "F2" }), pdfTextOp(378, 415, "Rate", { size: 9, font: "F2" }), pdfTextOp(462, 415, "Amount", { size: 9, font: "F2" }), "0 0 0 rg");
  let total = 0;
  products.slice(0, 8).forEach((item, index) => {
    const qty = toNumber(item.quantity || item.qty || 1) || 1;
    const rate = toNumber(item.unitPrice || item.price || (products.length ? orderAmount(order) / products.length : orderAmount(order)));
    const amount = qty * rate;
    total += amount;
    const rowY = 382 - (index * 24);
    ops.push(pdfLineOp(56, rowY + 16, 534, rowY + 16));
    ops.push(pdfTextOp(70, rowY, `${index + 1}. ${item.name || item.productName || "Item"}`, { size: 9, max: 42 }));
    ops.push(pdfTextOp(326, rowY, qty, { size: 9, max: 8 }));
    ops.push(pdfTextOp(374, rowY, formatInr(rate), { size: 9, max: 16 }));
    ops.push(pdfTextOp(456, rowY, formatInr(amount), { size: 9, max: 18 }));
  });
  const invoiceTotal = orderAmount(order) || total;
  ops.push(pdfLineOp(330, 136, 534, 136));
  ops.push(pdfTextOp(360, 114, "Invoice Total", { size: 12, font: "F2", max: 25 }));
  ops.push(pdfTextOp(456, 114, formatInr(invoiceTotal), { size: 12, font: "F2", max: 22 }));
  ops.push(pdfTextOp(56, 70, "This is a computer generated invoice for the shipment created on Logicorp.", { size: 8, max: 90 }));
  return ops.join("\n");
}

function manifestPageOps(orders) {
  const ops = docHeaderOps("Pickup Manifest", `${orders.length} shipment${orders.length === 1 ? "" : "s"}`);
  ops.push(pdfRectOp(36, 36, 523, 720));
  ops.push(pdfTextOp(56, 724, `Generated: ${new Date().toLocaleString("en-IN")}`, { size: 10, max: 45 }));
  ops.push(pdfFillRectOp(56, 676, 478, 30, [0.08, 0.20, 0.42]));
  ops.push("1 1 1 rg", pdfTextOp(66, 687, "#", { size: 9, font: "F2" }), pdfTextOp(94, 687, "Order", { size: 9, font: "F2" }), pdfTextOp(184, 687, "AWB", { size: 9, font: "F2" }), pdfTextOp(288, 687, "Customer", { size: 9, font: "F2" }), pdfTextOp(414, 687, "Pincode", { size: 9, font: "F2" }), pdfTextOp(474, 687, "Payment", { size: 9, font: "F2" }), "0 0 0 rg");
  orders.slice(0, 24).forEach((order, index) => {
    const yy = 652 - (index * 24);
    ops.push(pdfLineOp(56, yy + 16, 534, yy + 16));
    ops.push(pdfTextOp(66, yy, index + 1, { size: 8, max: 4 }));
    ops.push(pdfTextOp(94, yy, order.orderId || order.id, { size: 8, max: 16 }));
    ops.push(pdfTextOp(184, yy, order.awb || "N/A", { size: 8, max: 18 }));
    ops.push(pdfTextOp(288, yy, order.deliveryAddress?.contactName || order.deliveryAddress?.buyerName || "", { size: 8, max: 22 }));
    ops.push(pdfTextOp(414, yy, order.deliveryAddress?.pincode || "", { size: 8, max: 10 }));
    ops.push(pdfTextOp(474, yy, String(order.paymentType || "").toUpperCase(), { size: 8, max: 10 }));
  });
  ops.push(pdfLineOp(56, 86, 250, 86), pdfTextOp(96, 66, "Pickup Executive Signature", { size: 9, max: 35 }));
  ops.push(pdfLineOp(340, 86, 534, 86), pdfTextOp(386, 66, "Seller Signature", { size: 9, max: 28 }));
  return ops.join("\n");
}

function sendPdfBuffer(res, filename, pdf) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${safeFileName(filename)}"`);
  res.setHeader("Content-Length", String(pdf.length));
  return res.send(pdf);
}

function credentialFields() {
  return [
    { key: "baseUrl", label: "Base URL", type: "text", required: true },
    { key: "email", label: "Email", type: "text", required: true },
    { key: "password", label: "Password", type: "password", required: true },
  ];
}

function shadowfaxCredentialFields() {
  return [
    { key: "baseUrl", label: "Base URL", type: "text", required: true },
    { key: "apiToken", label: "API Token", type: "password", required: true },
    { key: "webhookSecret", label: "Webhook Secret", type: "password", required: false },
  ];
}

function defaultProviderCredentials() {
  const fields = credentialFields();
  const values = defaultProviderCredentialValues();
  return {
    b2c: {
      fields,
      description: "Teampafex B2C login payload credentials",
      values,
    },
    b2b: {
      fields,
      description: "Teampafex B2B login payload credentials",
      values,
      sameAsB2c: true,
    },
  };
}

function defaultShadowfaxProviderCredentials() {
  const fields = shadowfaxCredentialFields();
  const values = defaultShadowfaxCredentialValues();
  return {
    b2c: {
      fields,
      description: "Shadowfax forward warehouse API token credentials",
      values,
    },
    b2b: {
      fields,
      description: "Shadowfax uses the same token credentials for this workspace",
      values,
      sameAsB2c: true,
    },
  };
}

function mergeCredentialValues(current, incoming) {
  const next = { ...current };
  Object.entries(incoming || {}).forEach(([key, value]) => {
    if (typeof value !== "string") return;
    const clean = value.trim();
    if (!clean || clean === "********") return;
    next[key] = clean;
  });
  if (next.baseUrl) next.baseUrl = normalizeBaseUrl(next.baseUrl);
  return next;
}

function ensureProviderCredentialsSeed(data) {
  const defaults = defaultProviderCredentials();
  const shadowfaxDefaults = defaultShadowfaxProviderCredentials();
  const current = data.providerCredentials?.[TEAMPAFEX_PROVIDER_ID];
  const currentShadowfax = data.providerCredentials?.[SHADOWFAX_PROVIDER_ID];
  data.providerCredentials = {
    ...(data.providerCredentials || {}),
    [TEAMPAFEX_PROVIDER_ID]: {
      b2c: {
        ...defaults.b2c,
        ...current?.b2c,
        values: { ...defaults.b2c.values, ...current?.b2c?.values },
      },
      b2b: {
        ...defaults.b2b,
        ...current?.b2b,
        values: { ...defaults.b2b.values, ...current?.b2b?.values },
        sameAsB2c: current?.b2b?.sameAsB2c ?? true,
      },
    },
    [SHADOWFAX_PROVIDER_ID]: {
      b2c: {
        ...shadowfaxDefaults.b2c,
        ...currentShadowfax?.b2c,
        values: { ...shadowfaxDefaults.b2c.values, ...currentShadowfax?.b2c?.values },
      },
      b2b: {
        ...shadowfaxDefaults.b2b,
        ...currentShadowfax?.b2b,
        values: { ...shadowfaxDefaults.b2b.values, ...currentShadowfax?.b2b?.values },
        sameAsB2c: currentShadowfax?.b2b?.sameAsB2c ?? true,
      },
    },
  };
  return data;
}

function redactedCredentials(credentials) {
  const redactBlock = (block) => {
    const values = { ...(block.values || {}) };
    Object.keys(values).forEach((key) => {
      if (/(password|token|secret|key)/i.test(key) && values[key]) values[key] = "********";
    });
    return { ...block, values };
  };
  return {
    b2c: redactBlock(credentials.b2c),
    b2b: { ...redactBlock(credentials.b2b), sameAsB2c: credentials.b2b.sameAsB2c ?? true },
  };
}

function hasUsableCredentials(values) {
  return Boolean(values?.apiToken || values?.jwtToken || values?.accessToken || values?.token || (values?.email && values?.password));
}

function serviceProviderPayload(credentials) {
  const b2cConfigured = hasUsableCredentials(credentials.b2c.values);
  const b2bConfigured = credentials.b2b.sameAsB2c
    ? b2cConfigured
    : hasUsableCredentials(credentials.b2b.values);
  return {
    id: TEAMPAFEX_PROVIDER_ID,
    serviceProvider: "teampafex",
    displayName: "Teampafex",
    logoUrl: "",
    totalCouriers: 3,
    enabledCouriers: 3,
    serviceProviderDisplayName: "Teampafex",
    isEnabled: true,
    b2c: { configured: b2cConfigured },
    b2b: { configured: b2bConfigured, sameAsB2c: credentials.b2b.sameAsB2c ?? true },
    status: "active",
    updatedAt: nowIso(),
  };
}

function shadowfaxServiceProviderPayload(credentials) {
  const b2cConfigured = hasUsableCredentials(credentials.b2c.values);
  return {
    id: SHADOWFAX_PROVIDER_ID,
    serviceProvider: "shadowfax",
    displayName: "Shadowfax",
    logoUrl: "",
    totalCouriers: 1,
    enabledCouriers: 1,
    serviceProviderDisplayName: "Shadowfax",
    isEnabled: true,
    b2c: { configured: b2cConfigured },
    b2b: { configured: b2cConfigured, sameAsB2c: true },
    status: "active",
    updatedAt: nowIso(),
  };
}

function providerConfigStatus() {
  const data = ensureProviderCredentialsSeed(readData());
  const saved = data.providerCredentials[TEAMPAFEX_PROVIDER_ID];
  const savedShadowfax = data.providerCredentials[SHADOWFAX_PROVIDER_ID];
  const b2c = effectiveCredentialValues(data, "b2c");
  const b2b = effectiveCredentialValues(data, "b2b");
  const shadowfax = effectiveShadowfaxCredentialValues(data, "b2c");
  return {
    provider: "teampafex",
    providerBaseUrl: normalizeBaseUrl(b2c.baseUrl),
    shadowfaxBaseUrl: normalizeBaseUrl(shadowfax.baseUrl),
    corsOrigin: process.env.CORS_ORIGIN || "*",
    clientDistServed: fs.existsSync(CLIENT_DIST_DIR),
    env: {
      hasTeampafexEmail: Boolean(TEAMPAFEX_EMAIL),
      hasTeampafexPassword: Boolean(TEAMPAFEX_PASSWORD),
      hasTeampafexApiToken: Boolean(TEAMPAFEX_API_TOKEN),
      hasShadowfaxApiToken: Boolean(SHADOWFAX_API_TOKEN),
      hasShadowfaxWebhookSecret: Boolean(SHADOWFAX_WEBHOOK_SECRET),
    },
    savedCredentials: {
      b2c: {
        configured: hasUsableCredentials(saved.b2c.values),
        hasEmail: Boolean(b2c.email),
        hasPassword: Boolean(b2c.password),
        hasJwtToken: Boolean(b2c.jwtToken),
        hasAccessToken: Boolean(b2c.accessToken || b2c.token),
      },
      b2b: {
        configured: saved.b2b.sameAsB2c ? hasUsableCredentials(saved.b2c.values) : hasUsableCredentials(saved.b2b.values),
        sameAsB2c: saved.b2b.sameAsB2c ?? true,
        hasEmail: Boolean(b2b.email),
        hasPassword: Boolean(b2b.password),
        hasJwtToken: Boolean(b2b.jwtToken),
        hasAccessToken: Boolean(b2b.accessToken || b2b.token),
      },
      shadowfax: {
        configured: hasUsableCredentials(savedShadowfax.b2c.values),
        hasApiToken: Boolean(shadowfax.apiToken || shadowfax.token),
        hasWebhookSecret: Boolean(shadowfax.webhookSecret),
      },
    },
    cachedJwtLoaded: Boolean(cachedToken),
  };
}

async function updateStoredProviderCredentials(type, credentials) {
  const data = ensureProviderCredentialsSeed(readData());
  const current = data.providerCredentials[TEAMPAFEX_PROVIDER_ID];
  const block = current[type] || current.b2c;
  const values = mergeCredentialValues(block.values, credentials);
  const login = await loginProvider(values);
  values.jwtToken = login.token;
  values.accessToken = "";
  data.providerCredentials[TEAMPAFEX_PROVIDER_ID] = {
    ...current,
    [type]: {
      ...block,
      values,
    },
  };
  if (type === "b2c" && current.b2b?.sameAsB2c) {
    data.providerCredentials[TEAMPAFEX_PROVIDER_ID].b2b = {
      ...current.b2b,
      values,
      sameAsB2c: true,
    };
  }
  cachedToken = login.token;
  cachedTokenKey = `${login.baseUrl}|${values.email || "token"}|provided`;
  writeData(data);
  return data.providerCredentials[TEAMPAFEX_PROVIDER_ID];
}

async function updateStoredShadowfaxCredentials(type, credentials) {
  const data = ensureProviderCredentialsSeed(readData());
  const current = data.providerCredentials[SHADOWFAX_PROVIDER_ID];
  const block = current[type] || current.b2c;
  const values = mergeCredentialValues(block.values, credentials);
  if (!values.apiToken && !values.token) {
    throw Object.assign(new Error("Shadowfax API token is required."), { status: 400 });
  }
  data.providerCredentials[SHADOWFAX_PROVIDER_ID] = {
    ...current,
    [type]: {
      ...block,
      values,
    },
  };
  if (type === "b2c" && current.b2b?.sameAsB2c) {
    data.providerCredentials[SHADOWFAX_PROVIDER_ID].b2b = {
      ...current.b2b,
      values,
      sameAsB2c: true,
    };
  }
  writeData(data);
  return data.providerCredentials[SHADOWFAX_PROVIDER_ID];
}

function ensurePickupSeed(data) {
  if (data.pickupAddresses?.length) {
    const users = authUsers(data);
    const approvedUsers = users.filter((user) => sellerFromUser(user, data).kycStatus === "approved");
    if (approvedUsers.length === 1 && !data.pickupAddresses.some((item) => item.userId === approvedUsers[0].id)) {
      let changed = false;
      data.pickupAddresses = data.pickupAddresses.map((item) => {
        if (item.userId && item.userId !== defaultSeller().id) return item;
        changed = true;
        return { ...item, userId: approvedUsers[0].id, updatedAt: nowIso() };
      });
      if (changed) return writeData(data);
    }
    return data;
  }
  const ownerId = authUsers(data)[0]?.id || defaultSeller().id;
  data.pickupAddresses = [{ ...defaultPickupAddress(), userId: ownerId }];
  return writeData(data);
}

const SERVICEABILITY_SEED_LOCATIONS = [
  { pincode: "110001", city: "New Delhi", state: "Delhi", tags: ["north", "metro"] },
  { pincode: "400001", city: "Mumbai", state: "Maharashtra", tags: ["west", "metro"] },
  { pincode: "560102", city: "Bengaluru", state: "Karnataka", tags: ["south", "metro"] },
  { pincode: "700001", city: "Kolkata", state: "West Bengal", tags: ["east", "metro"] },
  { pincode: "800001", city: "Patna", state: "Bihar", tags: ["east"] },
  { pincode: "395001", city: "Surat", state: "Gujarat", tags: ["west"] },
];

const SERVICEABILITY_TAGS = new Set(["north", "south", "east", "west", "metro", "special_zone"]);

function cleanPincode(value) {
  return String(value || "").trim();
}

function normalizeLocationTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map((tag) => String(tag || "").trim()).filter((tag) => SERVICEABILITY_TAGS.has(tag)))];
}

function serviceabilityLocationFromPayload(payload, existing) {
  const pincode = cleanPincode(payload?.pincode ?? existing?.pincode);
  if (!/^\d{6}$/.test(pincode)) {
    throw Object.assign(new Error("Valid 6-digit pincode required."), { status: 400 });
  }

  const city = String(payload?.city ?? existing?.city ?? "").trim();
  const state = String(payload?.state ?? existing?.state ?? "").trim();
  if (!city || !state) {
    throw Object.assign(new Error("City and state are required."), { status: 400 });
  }

  const createdAt = existing?.createdAt || nowIso();
  return {
    id: existing?.id || `loc-${pincode}`,
    pincode,
    city,
    state,
    tags: normalizeLocationTags(payload?.tags ?? existing?.tags),
    isActive: typeof payload?.isActive === "boolean" ? payload.isActive : existing?.isActive ?? true,
    createdAt,
    updatedAt: existing ? nowIso() : createdAt,
  };
}

function ensureServiceabilityLocationsSeed(data) {
  if (Array.isArray(data.serviceabilityLocations) && data.serviceabilityLocations.length > 0) return data;
  const createdAt = SEED_CREATED_AT;
  data.serviceabilityLocations = SERVICEABILITY_SEED_LOCATIONS.map((location) => ({
    id: `loc-${location.pincode}`,
    ...location,
    isActive: true,
    createdAt,
    updatedAt: createdAt,
  }));
  return writeData(data);
}

function serviceabilityTitleCase(value) {
  return String(value || "").trim().toLowerCase().split(/\s+/).filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function serviceabilityCsvFields(line) {
  const fields = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i += 1; } else quoted = !quoted;
    } else if (ch === "," && !quoted) { fields.push(value.trim()); value = ""; } else value += ch;
  }
  fields.push(value.trim());
  return fields;
}

async function hydrateServiceabilityLocations() {
  if (serviceabilityHydrationPromise) return serviceabilityHydrationPromise;
  serviceabilityHydrationPromise = (async () => {
    const data = ensureServiceabilityLocationsSeed(readData());
    if (data.serviceabilityDatasetVersion === 2 && (data.serviceabilityLocations || []).length >= 1000) return data;
    const responses = await Promise.allSettled([
      axios.get(PINCODE_DATASET_URL, { timeout: 30_000, responseType: "text" }),
      axios.get(PINCODE_DATASET_FALLBACK_URL, { timeout: 30_000, responseType: "text" }),
    ]);
    const map = new Map();
    const parseRows = (text, fallback = false) => {
      const lines = String(text || "").split(/\r?\n/);
      for (let i = 1; i < lines.length; i += 1) {
        if (!lines[i]?.trim()) continue;
        const fields = serviceabilityCsvFields(lines[i]);
        if (fields.length < (fallback ? 5 : 9)) continue;
        const pincode = String(fields[fallback ? 1 : 4] || "").trim();
        if (!/^\d{6}$/.test(pincode) || map.has(pincode)) continue;
        const city = serviceabilityTitleCase(fields[fallback ? 3 : 7]);
        const state = serviceabilityTitleCase(fields[fallback ? 4 : 8]);
        const tags = state === "Delhi" ? ["north", "metro"] : state === "Maharashtra" || state === "Gujarat" ? ["west"] : state === "Karnataka" || state === "Tamil Nadu" ? ["south"] : ["east"];
        map.set(pincode, { id: `loc-${pincode}`, pincode, city, state, tags, isActive: true, createdAt: SEED_CREATED_AT, updatedAt: SEED_CREATED_AT });
      }
    };
    if (responses[0].status === "fulfilled") parseRows(responses[0].value.data);
    if (responses[1].status === "fulfilled") parseRows(responses[1].value.data, true);
    (data.serviceabilityLocations || []).forEach((location) => {
      if (!map.has(location.pincode)) map.set(location.pincode, location);
    });
    if (map.size >= 1000) {
      data.serviceabilityLocations = Array.from(map.values()).sort((a, b) => a.pincode.localeCompare(b.pincode));
      data.serviceabilityDatasetVersion = 2;
      writeData(data);
    }
    return data;
  })().catch((error) => {
    console.warn("[serviceability:hydrate]", error.message || error);
    return readData();
  }).finally(() => { serviceabilityHydrationPromise = null; });
  return serviceabilityHydrationPromise;
}

function serviceabilityLocationsResponse(query = {}) {
  const data = ensureServiceabilityLocationsSeed(readData());
  let locations = [...(data.serviceabilityLocations || [])];

  if (query.search) {
    const search = String(query.search).toLowerCase();
    locations = locations.filter((location) =>
      [location.pincode, location.city, location.state]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(search)),
    );
  }
  if (query.state) locations = locations.filter((location) => location.state === String(query.state));
  if (query.tag) locations = locations.filter((location) => (location.tags || []).includes(String(query.tag)));
  if (query.isActive === "true" || query.isActive === "false") {
    locations = locations.filter((location) => location.isActive === (query.isActive === "true"));
  }

  locations.sort((a, b) => String(a.pincode).localeCompare(String(b.pincode)));
  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || 100));
  const total = locations.length;
  const all = data.serviceabilityLocations || [];

  return {
    locations: locations.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    stats: {
      total: all.length,
      active: all.filter((location) => location.isActive).length,
      inactive: all.filter((location) => !location.isActive).length,
    },
  };
}

async function lookupServiceabilityPincode(pincode) {
  const code = cleanPincode(pincode);
  if (!/^\d{6}$/.test(code)) {
    throw Object.assign(new Error("Valid 6-digit pincode required."), { status: 400 });
  }

  const existing = (ensureServiceabilityLocationsSeed(readData()).serviceabilityLocations || [])
    .find((location) => location.pincode === code);
  if (existing) return { city: existing.city, state: existing.state };

  const response = await axios.get(`https://api.postalpincode.in/pincode/${code}`, { timeout: 10_000 });
  const postOffice = response.data?.[0]?.PostOffice?.[0];
  if (!postOffice) {
    throw Object.assign(new Error("Pincode not found."), { status: 404 });
  }

  return {
    city: String(postOffice.District || postOffice.Name || "").trim(),
    state: String(postOffice.State || "").trim(),
  };
}

function pickupRegistrationPayload(address) {
  return {
    address_nick_name: address.nickname,
    contact_name: address.contactName,
    phone: address.phone,
    email: address.email || undefined,
    address_line_1: address.addressLine1,
    address_line_2: address.addressLine2 || undefined,
    pincode: address.pincode,
    city: address.city,
    state: address.state,
  };
}

function rtoAddressForRegistration(address) {
  if (address.isSameAsRto !== false || !address.rtoAddress) return address;
  return {
    ...address.rtoAddress,
    nickname: `${address.nickname || "Pickup"} RTO`,
    email: address.rtoAddress.email || address.email,
    addressLine2: address.rtoAddress.addressLine2 || "",
  };
}

async function resolveProviderAddressIds(pickupAddressId, orderType = "B2C") {
  const credentialType = providerCredentialType(orderType);
  if (/^\d+$/.test(String(pickupAddressId))) {
    const storedAddress = ensurePickupSeed(readData()).pickupAddresses.find((item) =>
      String(item.id) === String(pickupAddressId) ||
      String(item.providerPickupAddressId || "") === String(pickupAddressId)
    );
    const providerAddressId = String(pickupAddressId);
    return {
      pickupAddressId: providerAddressId,
      rtoAddressId: providerAddressId,
      pickupCity: storedAddress?.city || "",
      pickupPincode: storedAddress?.pincode || "",
    };
  }

  const data = ensurePickupSeed(readData());
  const address = data.pickupAddresses.find((item) => item.id === pickupAddressId);
  if (!address) throw Object.assign(new Error("Pickup address not found"), { status: 400 });

  if (!address.providerPickupAddressId) {
    const result = await providerRequest("post", "/api/register_pickup_address", pickupRegistrationPayload(address), credentialType);
    if (!result.status || !result.pickup_address_id) throw Object.assign(new Error(result.msg || "Pickup registration failed"), { status: 400 });
    address.providerPickupAddressId = String(result.pickup_address_id);
    address.updatedAt = nowIso();
    writeData(data);
  }

  if (address.isSameAsRto !== false || !address.rtoAddress) {
    return {
      pickupAddressId: String(address.providerPickupAddressId),
      rtoAddressId: String(address.providerPickupAddressId),
      pickupCity: String(address.city || ""),
      pickupPincode: String(address.pincode || ""),
    };
  }

  if (!address.providerRtoAddressId) {
    const result = await providerRequest("post", "/api/register_pickup_address", pickupRegistrationPayload(rtoAddressForRegistration(address)), credentialType);
    if (!result.status || !result.pickup_address_id) throw Object.assign(new Error(result.msg || "RTO address registration failed"), { status: 400 });
    address.providerRtoAddressId = String(result.pickup_address_id);
    address.updatedAt = nowIso();
    writeData(data);
  }

  return {
    pickupAddressId: String(address.providerPickupAddressId),
    rtoAddressId: String(address.providerRtoAddressId),
    pickupCity: String(address.city || ""),
    pickupPincode: String(address.pincode || ""),
  };
}

function packagePayload(pkg) {
  const weightKg = round(toNumber(pkg.weightKg ?? pkg.weight), 3);
  const length = toNumber(pkg.length);
  const breadth = toNumber(pkg.breadth ?? pkg.width);
  const height = toNumber(pkg.height);
  return {
    count: String(pkg.count ?? 1),
    length: String(length),
    width: String(breadth),
    height: String(height),
    volumetric_weight: String(volumetricKg(length, breadth, height)),
    weight: String(weightKg),
    total_weight: String(round(weightKg * toNumber(pkg.count ?? 1), 3)),
  };
}

function providerCreatePayload(order, providerAddressIds, deliveryPartnerId = order.courierId) {
  const isB2B = order.orderType === "B2B";
  const providerPickupAddressId = providerAddressIds.pickupAddressId;
  const providerRtoAddressId = providerAddressIds.rtoAddressId || providerPickupAddressId;
  const packages = isB2B && Array.isArray(order.packages) && order.packages.length
    ? order.packages.flatMap((pkg) => Array.from({ length: Math.max(1, Math.floor(pkg.quantity ?? 1)) }, () => packagePayload(pkg)))
    : [packagePayload({ weightKg: b2cChargeableKg(order.weight, order.length, order.breadth, order.height), length: order.length, breadth: order.breadth, height: order.height })];
  const totalWeight = round(packages.reduce((sum, pkg) => sum + toNumber(pkg.total_weight ?? pkg.weight), 0), 3);
  const totalVolumetricWeight = round(packages.reduce((sum, pkg) => sum + toNumber(pkg.volumetric_weight), 0), 3);
  const chargeableWeight = Math.max(totalWeight, totalVolumetricWeight, isB2B ? 1 : 0.5);
  const orderValue = round(order.orderAmount, 2);
  const codAmount = order.paymentType === "cod" ? round(order.codAmount, 2) : 0;
  const numericPickupAddressId = /^\d+$/.test(String(providerPickupAddressId)) ? Number(providerPickupAddressId) : providerPickupAddressId;
  const numericRtoAddressId = /^\d+$/.test(String(providerRtoAddressId)) ? Number(providerRtoAddressId) : providerRtoAddressId;
  const products = (order.products || []).map((product) => ({
    product_name: product.name,
    sku: product.hsn || String(product.name || order.orderId).replace(/\s+/g, "-").toUpperCase().slice(0, 32),
    rate: String(product.unitPrice || 0),
    quantity: String(product.quantity || 1),
    tax_rate: String(product.taxRate || 0),
    total: String(round(toNumber(product.unitPrice) * toNumber(product.quantity || 1), 2)),
  }));
  const productNames = products.map((product) => product.product_name);
  const productSkus = products.map((product) => product.sku);
  const productRates = products.map((product) => product.rate);
  const productQuantities = products.map((product) => product.quantity);
  const productTaxes = products.map((product) => product.tax_rate);
  const productTotals = products.map((product) => product.total);
  const selectedRate = order.rate || {};
  const freightCharge = round(toNumber(selectedRate.freightCharge ?? selectedRate.forward), 2);
  const totalCharge = round(toNumber(selectedRate.totalCharge), 2);
  const otherCharges = round(toNumber(selectedRate.otherCharges), 2);
  const selectedCodCharges = round(toNumber(selectedRate.codCharges, codAmount > 0 ? Math.max(35, orderValue * 0.02) : 0), 2);

  return {
    buyer_pincode: order.pincode,
    buyer_city: order.city,
    buyer_state: order.state,
    buyer_name: order.buyerName,
    buyer_mobile: order.buyerPhone,
    alternate_buyer_mobile: "",
    buyer_email: order.buyerEmail || defaultSeller().email,
    buyer_address1: order.address,
    buyer_address2: order.address2 || "",
    invoice_number: order.invoices?.[0]?.invoiceNumber || order.orderId,
    order_date: order.orderDate,
    reseller_name: "",
    eway_bill_no: order.invoices?.[0]?.ebn || "",
    dimension_unit: "cm",
    rov: order.isInsurance ? "Carrier Risk" : "Owner Risk",
    total_order_value: String(orderValue),
    payment_amount: String(orderValue),
    order_amount: String(orderValue),
    products,
    product_name: productNames,
    product_sku: productSkus,
    sku: productSkus,
    rate: productRates,
    quantity: productQuantities,
    tax_rate: productTaxes,
    total: productTotals,
    payment_method: order.paymentType === "cod" ? "COD" : "PREPAID",
    cod_amount: String(codAmount),
    cod_charges: String(selectedCodCharges),
    no_of_box: String(packages.length),
    total_weight: String(totalWeight),
    total_volumetric_weight: String(totalVolumetricWeight),
    chargeable_weight: String(chargeableWeight),
    packages,
    pickup_code: providerAddressIds.pickupPincode || order.origin || "",
    delivery_code: order.pincode,
    freight: String(freightCharge),
    freight_charge: String(freightCharge),
    total_freight: String(freightCharge),
    gst: String(otherCharges),
    shipping_amount: String(totalCharge),
    shipping_charge: String(totalCharge),
    total_charges: String(totalCharge),
    pickup_address_city_name: providerAddressIds.pickupCity || order.city || "",
    pickup_address_id: numericPickupAddressId,
    rto_address_id: numericRtoAddressId,
    submit_value: "Save Order",
    order_type: order.orderType,
    calculator_type: order.orderType,
    delivery_partner_id: /^\d+$/.test(String(deliveryPartnerId)) ? Number(deliveryPartnerId) : deliveryPartnerId,
    courier_id: /^\d+$/.test(String(deliveryPartnerId)) ? Number(deliveryPartnerId) : deliveryPartnerId,
    delivery_patner_id: /^\d+$/.test(String(deliveryPartnerId)) ? Number(deliveryPartnerId) : deliveryPartnerId,
  };
}

function pincodeValue(value) {
  const text = String(value || "").trim();
  return /^\d{6}$/.test(text) ? Number(text) : text;
}

function addressLine(address = {}) {
  return [address.addressLine1, address.addressLine2].filter(Boolean).join(", ").trim();
}

function localPickupAddress(pickupAddressId) {
  const data = ensurePickupSeed(readData());
  const address = (data.pickupAddresses || []).find((item) =>
    String(item.id) === String(pickupAddressId) ||
    String(item.providerPickupAddressId || "") === String(pickupAddressId)
  );
  if (!address) throw Object.assign(new Error("Pickup address not found for Shadowfax shipment"), { status: 400 });
  return address;
}

function localRtoAddress(address) {
  if (address?.isSameAsRto === false && address.rtoAddress) {
    return {
      ...address.rtoAddress,
      nickname: address.rtoAddress.nickname || `${address.nickname || "Pickup"} RTO`,
      contactName: address.rtoAddress.contactName || address.contactName,
      phone: address.rtoAddress.phone || address.phone,
      email: address.rtoAddress.email || address.email,
      addressLine2: address.rtoAddress.addressLine2 || "",
    };
  }
  return address;
}

function shadowfaxAddressDetails(address, fallbackName = "Warehouse") {
  return {
    name: address.contactName || address.nickname || fallbackName,
    contact: String(address.phone || ""),
    address_line_1: String(address.addressLine1 || addressLine(address) || ""),
    address_line_2: String(address.addressLine2 || ""),
    city: String(address.city || ""),
    state: String(address.state || ""),
    pincode: pincodeValue(address.pincode),
    latitude: address.latitude ? String(address.latitude) : "",
    longitude: address.longitude ? String(address.longitude) : "",
    unique_code: String(address.providerShadowfaxUniqueCode || address.uniqueCode || address.id || "").slice(0, 255),
  };
}

function productTaxDetails(product = {}) {
  const total = round(toNumber(product.unitPrice) * toNumber(product.quantity || 1), 2);
  const taxRate = toNumber(product.taxRate);
  const totalTax = taxRate > 0 ? round((total * taxRate) / 100, 2) : 0;
  return {
    cgst: 0,
    sgst: 0,
    igst: totalTax,
    total_tax: totalTax,
  };
}

function shadowfaxProducts(order) {
  const seller = defaultSeller();
  const invoice = order.invoices?.[0];
  const products = Array.isArray(order.products) && order.products.length
    ? order.products
    : [{ name: order.orderId, unitPrice: order.orderAmount, quantity: 1, hsn: "" }];
  return products.map((product, index) => ({
    hsn_code: product.hsn || "",
    invoice_no: invoice?.invoiceNumber || order.orderId,
    sku_name: String(product.name || order.orderId).slice(0, 200),
    sku_id: String(product.sku || product.hsn || `${order.orderId}-${index + 1}`).slice(0, 100),
    category: product.category || "General",
    price: round(toNumber(product.unitPrice || order.orderAmount), 2),
    seller_details: {
      seller_name: order.companyName || seller.businessName || seller.name,
      seller_address: seller.address || "",
      seller_state: seller.state || "",
      gstin_number: order.companyGst || "",
    },
    taxes: productTaxDetails(product),
    additional_details: {
      requires_extra_care: "False",
      type_extra_care: "",
      quantity: Math.max(1, Math.floor(toNumber(product.quantity, 1))),
    },
  }));
}

function shadowfaxForwardPayload(order, pickupAddress) {
  if (String(order.orderType || "B2C").toUpperCase() === "B2B") {
    throw Object.assign(new Error("Shadowfax direct booking currently supports B2C forward shipments from this order form."), { status: 400 });
  }
  const rtoAddress = localRtoAddress(pickupAddress);
  const products = shadowfaxProducts(order);
  const productValue = products.reduce((sum, product) => sum + toNumber(product.price) * toNumber(product.additional_details?.quantity, 1), 0);
  const invoice = order.invoices?.[0];
  return {
    order_type: "warehouse",
    order_details: {
      client_order_id: String(order.orderId).slice(0, 100),
      actual_weight: Math.ceil(toNumber(order.weight)),
      volumetric_weight: Math.ceil(volumetricKg(order.length, order.breadth, order.height) * 1000),
      product_value: round(productValue || order.orderAmount, 2),
      payment_mode: order.paymentType === "cod" ? "COD" : "Prepaid",
      cod_amount: order.paymentType === "cod" ? round(toNumber(order.codAmount), 2) : 0,
      promised_delivery_date: order.preferredDeliveryDate || null,
      total_amount: round(toNumber(order.orderAmount), 2),
      eway_bill: invoice?.ebn || "",
      gstin_number: order.companyGst || "",
      order_service: "regular",
    },
    customer_details: {
      name: String(order.buyerName || "").slice(0, 100),
      contact: String(order.buyerPhone || "").slice(0, 13),
      address_line_1: String(order.address || ""),
      address_line_2: String(order.address2 || ""),
      city: String(order.city || "").slice(0, 50),
      state: String(order.state || "").slice(0, 50),
      pincode: pincodeValue(order.pincode),
      alternate_contact: "",
      latitude: "",
      longitude: "",
      location_type: "residential",
    },
    pickup_details: shadowfaxAddressDetails(pickupAddress, "Pickup"),
    rto_details: shadowfaxAddressDetails(rtoAddress, "RTO"),
    product_details: products,
  };
}

async function assertShadowfaxPincodeServiceable(pincode, service, label) {
  const code = String(pincode || "").trim();
  if (!/^\d{6}$/.test(code)) {
    throw Object.assign(new Error(`${label} pincode must be a valid 6 digit pincode for Shadowfax.`), { status: 400 });
  }
  const result = await shadowfaxRequest(
    "get",
    `/v1/clients/serviceability/?service=${encodeURIComponent(service)}&page=1&count=10&pincodes=${encodeURIComponent(code)}`,
    undefined,
    "b2c",
  );
  if (!Array.isArray(result) || !result.some((item) => String(item.code) === code)) {
    throw Object.assign(new Error(`${label} pincode ${code} is not serviceable by Shadowfax for ${service}.`), { status: 400 });
  }
}

function shadowfaxSucceeded(result = {}) {
  const message = String(result.message || result.responseMsg || "").toLowerCase();
  return message === "success" || result.status === "SUCCESS" || result.status === true || result.responseCode === 200;
}

function shadowfaxData(result = {}) {
  return result.data || result.order_details || result;
}

function shadowfaxOrderId(result = {}) {
  const data = shadowfaxData(result);
  return String(data.id ?? data.client_order_id ?? result.client_request_id ?? result.client_order_number ?? "");
}

function shadowfaxAwb(result = {}) {
  const data = shadowfaxData(result);
  return String(data.awb_number ?? result.awb_number ?? result.client_request_id ?? "");
}

function isShadowfaxCourierSelection(payload = {}) {
  const values = [
    payload.serviceProvider,
    payload.rate?.serviceProvider,
    payload.courierName,
    payload.courierId,
  ].map((value) => String(value || "").toLowerCase());
  return values.some((value) => value.includes("shadowfax")) || String(payload.courierId || "") === "161";
}

async function createShadowfaxOrder(order) {
  const pickupAddress = localPickupAddress(order.pickupAddressId);
  const payload = shadowfaxForwardPayload(order, pickupAddress);
  const rtoAddress = localRtoAddress(pickupAddress);
  await assertShadowfaxPincodeServiceable(pickupAddress.pincode, "warehouse_pickup", "Pickup");
  await assertShadowfaxPincodeServiceable(order.pincode, "customer_delivery", "Delivery");
  await assertShadowfaxPincodeServiceable(rtoAddress.pincode, "warehouse_return", "RTO");
  const result = await shadowfaxRequest("post", "/v3/clients/orders/", payload, "b2c");
  if (!shadowfaxSucceeded(result)) {
    throw Object.assign(new Error(messageFromProviderData(result) || "Shadowfax order creation failed"), { status: 400, providerData: result });
  }
  return { result, pickupAddressId: pickupAddress.id };
}

function providerOrderId(result = {}) {
  return String(result.order_id ?? result.data?.order_id ?? result.id ?? result.data?.id ?? "");
}

function providerAwb(result = {}) {
  return String(
    result.awb_no ??
    result.data?.awb_no ??
    result.awb ??
    result.data?.awb ??
    result.awb_number ??
    result.data?.awb_number ??
    "",
  );
}

function providerSucceeded(result = {}) {
  return result.status === true || result.success === true || result.status === 1 || result.success === 1 || result.status === "true" || result.success === "true";
}

function isGenericOrderCreateFailure(result = {}) {
  const message = messageFromProviderData(result).toLowerCase();
  return !providerSucceeded(result) && (!message || message === "order create failed" || message.includes("order create failed"));
}

function looksLikeProviderOrder(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  return Boolean(
    item.id ||
    item.order_id ||
    item.invoice_number ||
    item.awb_no ||
    item.buyer_name ||
    item.buyer_mobile ||
    item.order_status ||
    item.status,
  );
}

function providerOrderArrays(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) return value.some(looksLikeProviderOrder) ? [value] : [];
  return Object.values(value).flatMap((child) => providerOrderArrays(child, seen));
}

function providerOrdersList(result = {}) {
  const candidates = [
    result.orders?.data,
    result.data?.orders?.data,
    result.data?.data,
    result.orders,
    result.data?.orders,
    result.data,
  ];
  const direct = candidates.find((candidate) => Array.isArray(candidate) && candidate.some(looksLikeProviderOrder));
  if (direct) return direct;
  const nested = providerOrderArrays(result).sort((a, b) => b.length - a.length);
  return nested[0] || [];
}

const PROVIDER_ORDER_LIST_ENDPOINTS = [
  "/api/orders",
  "/api/all_orders",
  "/api/user/orders",
  "/api/users/orders",
  "/api/get_orders",
  "/api/order_list",
];

async function providerOrdersRequest(credentialType = "b2c") {
  const attempts = [];
  let firstSuccessful = null;
  let lastError = null;
  for (const endpoint of PROVIDER_ORDER_LIST_ENDPOINTS) {
    try {
      const raw = await providerRequest("get", endpoint, undefined, credentialType);
      const orders = providerOrdersList(raw);
      const attempt = {
        endpoint,
        ok: true,
        count: orders.length,
        keys: raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw) : [],
        message: messageFromProviderData(raw),
      };
      attempts.push(attempt);
      firstSuccessful = firstSuccessful || { endpoint, raw, orders, attempts };
      if (orders.length > 0) return { endpoint, raw, orders, attempts };
    } catch (err) {
      lastError = err;
      attempts.push({
        endpoint,
        ok: false,
        status: err.status || err.providerStatus,
        message: err.message,
      });
      if (![404, 405].includes(Number(err.status || err.providerStatus))) break;
    }
  }
  if (firstSuccessful) return firstSuccessful;
  if (lastError) {
    lastError.providerOrderAttempts = attempts;
    throw lastError;
  }
  return { endpoint: "", raw: null, orders: [], attempts };
}

function appendFormValue(form, key, value) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => appendFormValue(form, `${key}[${index}]`, item));
    return;
  }
  if (typeof value === "object") {
    Object.entries(value).forEach(([childKey, childValue]) => appendFormValue(form, `${key}[${childKey}]`, childValue));
    return;
  }
  form.append(key, String(value));
}

function toFormPayload(payload) {
  const form = new URLSearchParams();
  Object.entries(payload || {}).forEach(([key, value]) => appendFormValue(form, key, value));
  return form;
}

function providerInvoiceNumber(order = {}) {
  return String(order.invoice_number || order.invoiceNumber || order.order_id || order.orderId || order.id || "");
}

async function findProviderOrderByInvoice(invoiceNumber, orderType = "B2C") {
  if (!invoiceNumber) return null;
  const credentialType = providerCredentialType(orderType);
  const { orders } = await providerOrdersRequest(credentialType);
  return orders.find((item) => providerInvoiceNumber(item) === String(invoiceNumber)) || null;
}

async function createProviderOrder(providerPayload, orderType = "B2C") {
  const credentialType = providerCredentialType(orderType);
  let jsonResult = null;
  try {
    jsonResult = await providerRequest("post", "/api/create_order", providerPayload, credentialType);
    if (providerSucceeded(jsonResult)) return jsonResult;
    logProviderOrderAttempt("json-provider-failure", {
      orderType,
      status: jsonResult.status,
      message: messageFromProviderData(jsonResult),
      response: jsonResult,
      payload: providerPayload,
    });
  } catch (err) {
    logProviderOrderAttempt("json-http-failure", {
      orderType,
      httpStatus: err.providerStatus || err.status,
      message: err.message,
      response: err.providerData,
      payload: providerPayload,
    });
  }

  try {
    const formResult = await providerRequest(
      "post",
      "/api/create_order",
      toFormPayload(providerPayload),
      credentialType,
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    );
    if (!providerSucceeded(formResult)) {
      logProviderOrderAttempt("form-provider-failure", {
        orderType,
        status: formResult.status,
        message: messageFromProviderData(formResult),
        response: formResult,
        payload: providerPayload,
      });
    }
    return formResult;
  } catch (err) {
    logProviderOrderAttempt("form-http-failure", {
      orderType,
      httpStatus: err.providerStatus || err.status,
      message: err.message,
      response: err.providerData,
      payload: providerPayload,
    });
    if (jsonResult) return jsonResult;
    throw err;
  }
}

function courierName(courierId) {
  const id = String(courierId).split(":").pop();
  if (id === "80") return "DLVY Standard";
  if (id === "152") return "Delhivery B2B";
  if (id === "161") return "Shadowfax";
  if (String(courierId || "").includes("shadowfax")) return "Shadowfax";
  return String(courierId || "Teampafex");
}

function firstPresent(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim() !== "");
}

function normalizeOrderCreatePayload(payload = {}) {
  const shipping = payload.shippingAddress || payload.deliveryAddress || {};
  const packageDetails = payload.packageDetails || payload.package || {};
  return {
    ...payload,
    buyerName: firstPresent(payload.buyerName, shipping.contactName, shipping.name, shipping.buyerName),
    buyerPhone: firstPresent(payload.buyerPhone, shipping.phone, shipping.mobile, shipping.contact),
    buyerEmail: firstPresent(payload.buyerEmail, shipping.email),
    address: firstPresent(payload.address, shipping.address, shipping.addressLine1, shipping.address_line_1),
    address2: firstPresent(payload.address2, shipping.address2, shipping.addressLine2, shipping.address_line_2),
    city: firstPresent(payload.city, shipping.city),
    state: firstPresent(payload.state, shipping.state),
    pincode: firstPresent(payload.pincode, shipping.pincode, shipping.postalCode, shipping.zip),
    weight: firstPresent(payload.weight, packageDetails.weight, packageDetails.deadWeight),
    length: firstPresent(payload.length, packageDetails.length),
    breadth: firstPresent(payload.breadth, payload.width, packageDetails.breadth, packageDetails.width),
    height: firstPresent(payload.height, packageDetails.height),
    chargeableWeight: firstPresent(payload.chargeableWeight, packageDetails.chargeableWeight),
  };
}

function orderFromPayload(payload, providerResult, providerPickupAddressId, meta = {}) {
  const now = nowIso();
  const provider = meta.serviceProvider || "teampafex";
  const idFromProvider = provider === "manual"
    ? meta.providerOrderId || `manual-order-${crypto.randomUUID()}`
    : provider === "shadowfax"
      ? shadowfaxOrderId(providerResult) || `shadowfax-${Date.now()}`
      : providerOrderId(providerResult) || `provider-${Date.now()}`;
  const awb = provider === "manual"
    ? String(meta.awb || "")
    : provider === "shadowfax" ? shadowfaxAwb(providerResult) : providerAwb(providerResult);
  return {
    id: idFromProvider,
    userId: "demo-client-user",
    orderId: payload.orderId,
    orderType: payload.orderType,
    paymentType: payload.paymentType,
    status: awb ? "booked" : "processing",
    courierId: String(payload.courierId),
    serviceProvider: provider,
    courierName: meta.courierName || payload.courierName || courierName(payload.courierId),
    awb,
    providerOrderId: idFromProvider,
    pickupAddressId: providerPickupAddressId,
    deliveryAddress: {
      contactName: payload.buyerName,
      phone: payload.buyerPhone,
      email: payload.buyerEmail,
      addressLine1: payload.address,
      addressLine2: payload.address2,
      city: payload.city,
      state: payload.state,
      country: "India",
      pincode: payload.pincode,
    },
    weight: payload.weight,
    length: payload.length,
    breadth: payload.breadth,
    height: payload.height,
    chargeableWeight: payload.chargeableWeight,
    products: payload.products || [],
    orderAmount: payload.orderAmount,
    codAmount: payload.codAmount,
    rate: payload.rate,
    companyName: payload.companyName,
    companyGst: payload.companyGst,
    packages: payload.packages,
    invoices: payload.invoices,
    chargesBreakdown: payload.chargesBreakdown,
    createdAt: now,
    updatedAt: now,
  };
}

function orderStats(orders) {
  const stats = {
    total: orders.length,
    created: 0,
    processing: 0,
    booked: 0,
    pickup_initiated: 0,
    shipped: 0,
    in_transit: 0,
    out_for_delivery: 0,
    delivered: 0,
    ndr: 0,
    rto_initiated: 0,
    rto_in_transit: 0,
    rto_delivered: 0,
    cancelled: 0,
    lost: 0,
    totalRevenue: 0,
  };
  orders.forEach((order) => {
    if (stats[order.status] !== undefined) stats[order.status] += 1;
    stats.totalRevenue += toNumber(order.rate?.totalCharge);
  });
  return stats;
}

const ORDER_STATUSES = [
  "created",
  "processing",
  "booked",
  "pickup_initiated",
  "shipped",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "ndr",
  "rto_initiated",
  "rto_in_transit",
  "rto_delivered",
  "cancelled",
  "lost",
];

function mapProviderStatus(status = "") {
  const value = String(status || "").toLowerCase().replace(/[\s-]+/g, "_");
  if (value.includes("cancel")) return "cancelled";
  if (value.includes("lost")) return "lost";
  if (["rts_d", "rto_d", "returned_to_client", "returned_to_seller"].includes(value)) return "rto_delivered";
  if (["rts", "rto"].includes(value)) return "rto_initiated";
  if (value.includes("rts") || value.includes("rto") || value.includes("in_transit_return")) return "rto_in_transit";
  if (value.includes("ndr")) return "ndr";
  if (["cid", "nc", "na", "reopen_ndr", "not_contactable", "not_attempted"].includes(value)) return "ndr";
  if (value.includes("out_for_delivery") || value === "ofd" || value.includes("assigned_for_delivery")) return "out_for_delivery";
  if (value.includes("delivered") || value.includes("completed")) return "delivered";
  if (value.includes("transit") || value.includes("picked") || value.includes("received") || value.includes("recd_at")) return "in_transit";
  if (value.includes("ship") || value.includes("manifest") || value.includes("bag_")) return "shipped";
  if (value.includes("manifest") || value.includes("book")) return "booked";
  if (value.includes("pickup") || value.includes("warehouse")) return "pickup_initiated";
  if (value.includes("process")) return "processing";
  if (value.includes("pending") || value.includes("new")) return "created";
  return "";
}

function providerOrderMatches(localOrder, providerOrder) {
  const providerId = String(providerOrder.id ?? providerOrder.order_id ?? "");
  const providerAwbNo = String(providerOrder.awb_no ?? providerOrder.awb ?? providerOrder.awb_number ?? "");
  const providerInvoice = providerInvoiceNumber(providerOrder);
  return (
    (providerId && [localOrder.id, localOrder.providerOrderId].map(String).includes(providerId)) ||
    (providerAwbNo && String(localOrder.awb || "") === providerAwbNo) ||
    (providerInvoice && String(localOrder.orderId || "") === providerInvoice)
  );
}

function mergeProviderOrderStatus(localOrder, providerOrder) {
  const status = mapProviderStatus(providerOrder.status ?? providerOrder.order_status ?? providerOrder.admin_status);
  if (!status) return localOrder;
  const awb = String(providerOrder.awb_no ?? providerOrder.awb ?? providerOrder.awb_number ?? localOrder.awb ?? "");
  return {
    ...localOrder,
    status,
    awb,
    providerOrderId: String(providerOrder.id ?? providerOrder.order_id ?? localOrder.providerOrderId ?? localOrder.id),
    shippedAt: providerOrder.manifested_at || providerOrder.shipped_at || localOrder.shippedAt,
    deliveredAt: providerOrder.delivered_at || localOrder.deliveredAt,
    cancelledAt: providerOrder.cancelled_at || (status === "cancelled" ? localOrder.cancelledAt || nowIso() : localOrder.cancelledAt),
    updatedAt: nowIso(),
  };
}

function providerOrderToLocalOrder(providerOrder) {
  const status = mapProviderStatus(providerOrder.status ?? providerOrder.order_status ?? providerOrder.admin_status) || "processing";
  const providerId = String(providerOrder.id ?? providerOrder.order_id ?? `provider-${Date.now()}`);
  const awb = String(providerOrder.awb_no ?? providerOrder.awb ?? providerOrder.awb_number ?? "");
  const courierId = String(providerOrder.delivery_partner_id ?? providerOrder.courier_id ?? "");
  const courier = providerOrder.delivery_partner_name || providerOrder.courier_name || courierName(courierId);
  const orderValue = toNumber(providerOrder.total_order_value ?? providerOrder.order_amount ?? providerOrder.payment_amount);
  const shippingCharge = toNumber(
    providerOrder.shipping_amount ??
    providerOrder.shipping_charges ??
    providerOrder.total_charges ??
    providerOrder.freight_charge ??
    providerOrder.total_freight,
    0,
  );
  const weightKg = toNumber(providerOrder.total_weight ?? providerOrder.weight);
  const createdAt = providerOrder.created_at
    ? new Date(providerOrder.created_at).toISOString()
    : providerOrder.order_date
      ? new Date(providerOrder.order_date).toISOString()
      : nowIso();

  return {
    id: providerId,
    userId: defaultSeller().id,
    orderId: providerInvoiceNumber(providerOrder) || providerId,
    orderType: String(providerOrder.order_type || "B2C").toUpperCase(),
    paymentType: String(providerOrder.payment_method || "PREPAID").toLowerCase() === "cod" ? "cod" : "prepaid",
    status,
    courierId,
    serviceProvider: "teampafex",
    courierName: courier || "Teampafex",
    awb,
    providerOrderId: providerId,
    pickupAddressId: String(providerOrder.pickup_address_id || ""),
    deliveryAddress: {
      contactName: String(providerOrder.buyer_name || ""),
      phone: String(providerOrder.buyer_mobile || ""),
      email: providerOrder.buyer_email || undefined,
      addressLine1: String(providerOrder.buyer_address1 || ""),
      addressLine2: providerOrder.buyer_address2 || undefined,
      city: String(providerOrder.buyer_city || ""),
      state: String(providerOrder.buyer_state || ""),
      country: String(providerOrder.country || "India"),
      pincode: String(providerOrder.buyer_pincode || ""),
    },
    weight: weightKg ? Math.round(weightKg * 1000) : 0,
    length: 0,
    breadth: 0,
    height: 0,
    chargeableWeight: weightKg ? Math.round(weightKg * 1000) : 0,
    products: [],
    orderAmount: orderValue,
    codAmount: toNumber(providerOrder.cod_amount),
    rate: {
      forward: shippingCharge,
      rto: 0,
      codCharges: 0,
      otherCharges: 0,
      freightCharge: shippingCharge,
      totalCharge: shippingCharge,
      zone: "",
    },
    shippedAt: providerOrder.manifested_at || providerOrder.shipped_at || undefined,
    deliveredAt: providerOrder.delivered_at || undefined,
    cancelledAt: providerOrder.cancelled_at || (status === "cancelled" ? nowIso() : undefined),
    createdAt,
    updatedAt: nowIso(),
  };
}

async function shadowfaxTracking(order) {
  const awb = order.awb || order.providerAwb || order.providerOrderId || order.orderId;
  if (!awb) return { events: [], raw: null };
  const raw = await shadowfaxRequest("get", `/v4/clients/orders/${encodeURIComponent(awb)}/track/`, undefined, "b2c");
  const events = (raw.tracking_details || []).map((event, index) => ({
    id: `${awb}-${event.status_id || event.status || index}-${event.created || index}`,
    orderId: order.id,
    awb: String(event.awb_number || awb),
    statusCode: mapProviderStatus(event.status_id || event.status) || "processing",
    statusText: String(event.status || event.status_id || ""),
    location: event.location || "",
    remarks: event.remarks || "",
    source: "shadowfax",
    eventTimestamp: event.created || undefined,
    createdAt: event.created || nowIso(),
  }));
  return { events, raw };
}

function mergeShadowfaxTracking(order, tracking) {
  const details = tracking.raw?.order_details || {};
  const latest = [...(tracking.events || [])].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).at(-1);
  const status = mapProviderStatus(details.status || details.status_display || latest?.statusText || latest?.statusCode) || order.status;
  return {
    ...order,
    status,
    awb: String(details.awb_number || order.awb || latest?.awb || ""),
    providerOrderId: String(details.id || details.client_order_id || order.providerOrderId || order.id),
    trackingUrl: details.customer_track_url || order.trackingUrl,
    deliveredAt: status === "delivered" ? order.deliveredAt || nowIso() : order.deliveredAt,
    cancelledAt: status === "cancelled" ? order.cancelledAt || nowIso() : order.cancelledAt,
    updatedAt: status !== order.status || details.awb_number ? nowIso() : order.updatedAt,
  };
}

async function syncShadowfaxOrders() {
  const data = readData();
  const localOrders = Array.isArray(data.orders) ? data.orders : [];
  const shadowfaxOrders = localOrders.filter((order) => order.serviceProvider === "shadowfax" && order.awb);
  if (!shadowfaxOrders.length) return localOrders;
  if (!hasUsableCredentials(ensureProviderCredentialsSeed(readData()).providerCredentials[SHADOWFAX_PROVIDER_ID].b2c.values)) return localOrders;

  let changed = false;
  const synced = [];
  for (const order of localOrders) {
    if (order.serviceProvider !== "shadowfax" || !order.awb) {
      synced.push(order);
      continue;
    }
    try {
      const tracking = await shadowfaxTracking(order);
      const next = mergeShadowfaxTracking(order, tracking);
      if (JSON.stringify(next) !== JSON.stringify(order)) changed = true;
      synced.push(next);
    } catch {
      synced.push(order);
    }
  }
  if (changed) writeData({ ...data, orders: synced });
  return synced;
}

async function syncOrdersWithProvider(orderType = "B2C") {
  const data = readData();
  const localOrders = Array.isArray(data.orders) ? data.orders : [];
  const { orders: providerOrders } = await providerOrdersRequest(providerCredentialType(orderType));
  if (!Array.isArray(providerOrders) || providerOrders.length === 0) return localOrders;
  let changed = false;
  const synced = localOrders.map((order) => {
    const providerOrder = providerOrders.find((item) => providerOrderMatches(order, item));
    if (!providerOrder) return order;
    const next = mergeProviderOrderStatus(order, providerOrder);
    if (JSON.stringify(next) !== JSON.stringify(order)) changed = true;
    return next;
  });
  providerOrders.forEach((providerOrder) => {
    const exists = synced.some((order) => providerOrderMatches(order, providerOrder));
    if (!exists) {
      synced.push(providerOrderToLocalOrder(providerOrder));
      changed = true;
    }
  });
  if (changed) writeData({ ...data, orders: synced });
  return synced;
}

async function runOrdersSync() {
  await syncOrdersWithProvider("B2C").catch((err) => {
    console.warn("[orders:sync:teampafex]", err.message || err);
  });
  await syncShadowfaxOrders().catch((err) => {
    console.warn("[orders:sync:shadowfax]", err.message || err);
  });
}

function scheduleOrdersSync() {
  const now = Date.now();
  if (ordersSyncPromise) return ordersSyncPromise;
  if (now - lastOrderSyncAt < ORDER_SYNC_INTERVAL_MS) return null;

  lastOrderSyncAt = now;
  ordersSyncPromise = runOrdersSync().finally(() => {
    ordersSyncPromise = null;
  });
  return ordersSyncPromise;
}

async function currentOrders() {
  const localOrders = readData().orders || [];
  const sync = scheduleOrdersSync();
  if (sync && localOrders.length === 0 && ORDER_SYNC_INITIAL_WAIT_MS > 0) {
    await Promise.race([sync, wait(ORDER_SYNC_INITIAL_WAIT_MS)]).catch(() => null);
    return readData().orders || localOrders;
  }
  return localOrders;
}

function listResponse(orders, query = {}) {
  let filtered = [...orders].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (query.orderType) filtered = filtered.filter((order) => order.orderType === query.orderType);
  if (query.paymentType) filtered = filtered.filter((order) => order.paymentType === query.paymentType);
  if (query.status) filtered = filtered.filter((order) => order.status === query.status);
  if (query.userId) filtered = filtered.filter((order) => order.userId === query.userId);
  if (query.courierId) filtered = filtered.filter((order) => order.courierId === query.courierId);
  if (query.search) {
    const needle = String(query.search).toLowerCase();
    filtered = filtered.filter((order) =>
      [order.orderId, order.awb, order.courierName, order.deliveryAddress?.contactName, order.deliveryAddress?.phone]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle)),
    );
  }
  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || 20));
  const start = (page - 1) * limit;
  return {
    orders: filtered.slice(start, start + limit),
    pagination: { page, limit, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / limit)) },
    stats: orderStats(filtered),
  };
}

function parseDateAtStart(value) {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseDateAtEnd(value) {
  if (!value) return null;
  const date = new Date(`${value}T23:59:59.999`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dashboardRange(query = {}) {
  const now = new Date();
  const days = Math.max(1, Number(query.days || 30));
  const end = parseDateAtEnd(query.to || query.endDate) || now;
  const start = parseDateAtStart(query.from || query.startDate) || new Date(end.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
  const span = Math.max(1, end.getTime() - start.getTime() + 1);
  return {
    start,
    end,
    previousStart: new Date(start.getTime() - span),
    previousEnd: new Date(start.getTime() - 1),
  };
}

function orderTime(order) {
  const time = new Date(order.createdAt || order.orderDate || 0).getTime();
  return Number.isFinite(time) ? time : 0;
}

function filterDashboardOrders(orders, query = {}, range = dashboardRange(query)) {
  return orders.filter((order) => {
    const time = orderTime(order);
    if (time < range.start.getTime() || time > range.end.getTime()) return false;
    if (query.orderType && order.orderType !== query.orderType) return false;
    if (query.paymentType && order.paymentType !== query.paymentType) return false;
    if (query.serviceProvider) {
      const provider = String(order.courierName || order.serviceProvider || order.courierId || "");
      if (provider !== String(query.serviceProvider)) return false;
    }
    return true;
  });
}

function statusCount(orders, statuses) {
  return orders.filter((order) => statuses.includes(order.status)).length;
}

function revenueForOrder(order) {
  if (["cancelled", "lost"].includes(order.status)) return 0;
  return toNumber(order.rate?.totalCharge);
}

function deliveryDays(order) {
  if (!order.deliveredAt) return null;
  const start = orderTime(order);
  const end = new Date(order.deliveredAt).getTime();
  if (!start || !Number.isFinite(end) || end < start) return null;
  return round((end - start) / (24 * 60 * 60 * 1000), 1);
}

function ratePercent(part, total) {
  return total > 0 ? round((part / total) * 100, 1) : 0;
}

function groupBy(items, keyFn) {
  return items.reduce((groups, item) => {
    const key = keyFn(item) || "Unknown";
    groups[key] = groups[key] || [];
    groups[key].push(item);
    return groups;
  }, {});
}

function average(values) {
  const usable = values.filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)));
  return usable.length ? round(usable.reduce((sum, value) => sum + Number(value), 0) / usable.length, 1) : null;
}

function buildTrendPoints(orders) {
  const groups = groupBy(orders, (order) => new Date(order.createdAt || nowIso()).toISOString().slice(0, 10));
  return Object.keys(groups).sort().map((date) => {
    const list = groups[date];
    return {
      date,
      orders: list.length,
      delivered: statusCount(list, ["delivered"]),
      rto: statusCount(list, ["rto_initiated", "rto_in_transit", "rto_delivered"]),
      revenue: round(list.reduce((sum, order) => sum + revenueForOrder(order), 0)),
    };
  });
}

function buildPaymentSplit(orders, key = "totalAmount") {
  const bucket = (paymentType) => {
    const list = orders.filter((order) => order.paymentType === paymentType);
    return {
      orders: list.length,
      delivered: statusCount(list, ["delivered"]),
      [key]: round(list.reduce((sum, order) => sum + revenueForOrder(order), 0)),
      codAmount: round(list.reduce((sum, order) => sum + toNumber(order.codAmount), 0)),
    };
  };
  return { prepaid: bucket("prepaid"), cod: bucket("cod") };
}

function buildCourierScorecard(orders) {
  return Object.entries(groupBy(orders, (order) => order.courierName || order.serviceProvider || "Teampafex"))
    .map(([courier, list]) => {
      const delivered = statusCount(list, ["delivered"]);
      const rto = statusCount(list, ["rto_initiated", "rto_in_transit", "rto_delivered"]);
      const failed = rto + statusCount(list, ["ndr", "cancelled", "lost"]);
      const revenue = round(list.reduce((sum, order) => sum + revenueForOrder(order), 0));
      const avgCost = list.length ? round(revenue / list.length) : 0;
      return {
        courier,
        totalOrders: list.length,
        delivered,
        failed,
        successRate: ratePercent(delivered, list.length),
        failureRate: ratePercent(failed, list.length),
        rtoRate: ratePercent(rto, list.length),
        avgDeliveryDays: average(list.map(deliveryDays)),
        avgCost,
        revenue,
      };
    })
    .sort((a, b) => b.totalOrders - a.totalOrders);
}

function buildSellerDashboard(orders, query = {}, context = {}) {
  const range = dashboardRange(query);
  const current = filterDashboardOrders(orders, query, range);
  const previous = filterDashboardOrders(orders, query, { start: range.previousStart, end: range.previousEnd });
  const delivered = statusCount(current, ["delivered"]);
  const previousDelivered = statusCount(previous, ["delivered"]);
  const rtoStatuses = ["rto_initiated", "rto_in_transit", "rto_delivered"];
  const currentRto = statusCount(current, rtoStatuses);
  const previousRto = statusCount(previous, rtoStatuses);
  const paymentSplit = buildPaymentSplit(current);

  return {
    kpis: {
      deliveryRate: { current: ratePercent(delivered, current.length), previous: ratePercent(previousDelivered, previous.length) },
      avgDeliveryDays: { current: average(current.map(deliveryDays)), previous: average(previous.map(deliveryDays)) },
      rtoRate: { current: ratePercent(currentRto, current.length), previous: ratePercent(previousRto, previous.length) },
      totalOrders: { current: current.length, previous: previous.length },
      totalCost: round(current.reduce((sum, order) => sum + revenueForOrder(order), 0)),
    },
    pipeline: {
      created: statusCount(current, ["created"]),
      processing: statusCount(current, ["processing", "booked", "pickup_initiated"]),
      inTransit: statusCount(current, ["shipped", "in_transit"]),
      outForDelivery: statusCount(current, ["out_for_delivery"]),
      ndr: statusCount(current, ["ndr"]),
      rto: currentRto,
    },
    trends: buildTrendPoints(current),
    courierScorecard: buildCourierScorecard(current).map(({ failed, failureRate, revenue, ...item }) => item),
    zonePerformance: Object.entries(groupBy(current, (order) => order.deliveryAddress?.state || order.rate?.zone || "Unknown"))
      .map(([zone, list]) => {
        const zoneDelivered = statusCount(list, ["delivered"]);
        const zoneRto = statusCount(list, rtoStatuses);
        const totalCost = list.reduce((sum, order) => sum + revenueForOrder(order), 0);
        return {
          zone,
          zoneName: zone,
          totalOrders: list.length,
          successRate: ratePercent(zoneDelivered, list.length),
          rtoRate: ratePercent(zoneRto, list.length),
          avgCost: list.length ? round(totalCost / list.length) : 0,
          avgDeliveryDays: average(list.map(deliveryDays)),
        };
      })
      .sort((a, b) => b.totalOrders - a.totalOrders),
    paymentSplit,
    codPending: {
      amount: paymentSplit.cod.codAmount,
      count: paymentSplit.cod.orders,
    },
    topCities: Object.entries(groupBy(current, (order) => order.deliveryAddress?.city || "Unknown"))
      .map(([city, list]) => ({ city, orders: list.length, deliveryRate: ratePercent(statusCount(list, ["delivered"]), list.length) }))
      .sort((a, b) => b.orders - a.orders)
      .slice(0, 8),
  };
}

function buildSellerRows(orders) {
  const user = defaultSeller();
  const sellerOrders = orders.filter((order) => order.userId === user.id);
  if (sellerOrders.length === 0) return [];
  const rto = statusCount(sellerOrders, ["rto_initiated", "rto_in_transit", "rto_delivered"]);
  return [{
    id: user.id,
    name: user.businessName || user.name,
    email: user.email,
    totalOrders: sellerOrders.length,
    delivered: statusCount(sellerOrders, ["delivered"]),
    rto,
    revenue: round(sellerOrders.reduce((sum, order) => sum + revenueForOrder(order), 0)),
    rtoRate: ratePercent(rto, sellerOrders.length),
  }];
}

function buildAdminDashboard(orders, query = {}) {
  const range = dashboardRange(query);
  const current = filterDashboardOrders(orders, query, range);
  const previous = filterDashboardOrders(orders, query, { start: range.previousStart, end: range.previousEnd });
  const delivered = statusCount(current, ["delivered"]);
  const previousDelivered = statusCount(previous, ["delivered"]);
  const revenue = round(current.reduce((sum, order) => sum + revenueForOrder(order), 0));
  const previousRevenue = round(previous.reduce((sum, order) => sum + revenueForOrder(order), 0));
  const courierInsights = buildCourierScorecard(current);
  const margins = courierInsights.map((item) => ({
    courier: item.courier,
    revenue: item.revenue,
    cost: item.revenue,
    margin: 0,
    marginPercent: 0,
    orderCount: item.totalOrders,
    revenuePerOrder: item.totalOrders ? round(item.revenue / item.totalOrders) : 0,
  }));
  const sellerRows = buildSellerRows(current);
  const paymentSplit = buildPaymentSplit(current, "revenue");
  const statusDistribution = ORDER_STATUSES.map((status) => ({ status, count: statusCount(current, [status]) }));
  const today = new Date().toISOString().slice(0, 10);

  return {
    overview: {
      totalOrders: current.length,
      previousOrders: previous.length,
      ordersToday: current.filter((order) => String(order.createdAt || "").slice(0, 10) === today).length,
      activeSellers: new Set(current.map((order) => order.userId).filter(Boolean)).size || (current.length ? 1 : 0),
      revenue,
      previousRevenue,
      deliveryRate: ratePercent(delivered, current.length),
      previousDeliveryRate: ratePercent(previousDelivered, previous.length),
      avgDeliveryDays: average(current.map(deliveryDays)),
    },
    courierInsights,
    trends: buildTrendPoints(current),
    revenue: {
      margins,
      totalRevenue: revenue,
      totalCost: revenue,
      totalMargin: 0,
    },
    sellers: {
      topSellers: sellerRows.sort((a, b) => b.revenue - a.revenue),
      highRtoSellers: sellerRows.filter((seller) => seller.rto > 0).sort((a, b) => b.rtoRate - a.rtoRate),
    },
    alerts: {
      failureSpikes: courierInsights
        .filter((item) => item.failed > 0)
        .map((item) => ({ courier: item.courier, total: item.totalOrders, failed: item.failed, failureRate: item.failureRate })),
      delayedShipments: 0,
      ndrPending: statusCount(current, ["ndr"]),
      totalAlerts: statusCount(current, ["ndr", "lost"]),
    },
    pendingActions: {
      kycPending: context.kyc?.status === "approved" ? 0 : 1,
      bankApprovalsPending: 0,
      codRemittancesPending: paymentSplit.cod.orders,
    },
    paymentSplit,
    topStates: Object.entries(groupBy(current, (order) => order.deliveryAddress?.state || "Unknown"))
      .map(([state, list]) => ({
        state,
        orders: list.length,
        deliveryRate: ratePercent(statusCount(list, ["delivered"]), list.length),
        revenue: round(list.reduce((sum, order) => sum + revenueForOrder(order), 0)),
      }))
      .sort((a, b) => b.orders - a.orders)
      .slice(0, 8),
    statusDistribution,
  };
}

function buildHomeDashboard(orders, user = defaultSeller(), data = readData()) {
  const today = new Date().toISOString().slice(0, 10);
  const wallet = walletForUser(user.id, data);
  const recentOrders = [...orders]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 5)
    .map((order) => ({
      id: order.id,
      orderId: order.orderId,
      awb: order.awb || "",
      status: order.status,
      serviceProvider: order.courierName || order.serviceProvider || "Teampafex",
      city: order.deliveryAddress?.city || "",
      contactName: order.deliveryAddress?.contactName || "",
      createdAt: order.createdAt,
    }));
  const codOrders = orders.filter((order) => order.paymentType === "cod" && !["cancelled", "lost"].includes(order.status));
  return {
    quickStats: {
      ordersToday: orders.filter((order) => String(order.createdAt || "").slice(0, 10) === today).length,
      inTransit: statusCount(orders, ["booked", "pickup_initiated", "shipped", "in_transit", "out_for_delivery"]),
      ndrPending: statusCount(orders, ["ndr"]),
      rtoPending: statusCount(orders, ["rto_initiated", "rto_in_transit"]),
    },
    wallet: { balance: wallet.balance },
    codPending: {
      amount: round(codOrders.reduce((sum, order) => sum + toNumber(order.codAmount), 0)),
      count: codOrders.length,
    },
    statusDistribution: ORDER_STATUSES.map((status) => ({ status, count: statusCount(orders, [status]) })).filter((item) => item.count > 0),
    recentOrders,
  };
}

async function adminCouriersResponse(query = {}) {
  const result = await providerRequest("get", "/api/courier_ids", undefined, "b2c");
  const partners = result.delivery_patners || result.delivery_partners || [];
  let couriers = partners.map((partner) => {
    const businessType = providerCredentialType(partner.type || "B2C");
    return {
      id: `teampafex:${partner.id}`,
      name: partner.name,
      serviceProvider: "teampafex",
      serviceProviderDisplayName: "Teampafex",
      courierType: "delivery",
      businessType: [businessType],
      isEnabled: true,
      logo: null,
      createdAt: "",
      updatedAt: "",
    };
  });
  const manualCouriers = ensureManualCourierStore(readData()).manualCouriers
    .filter((courier) => courier.isActive && courier.serviceTypes.includes("b2c"))
    .map((courier) => ({
      id: courier.id,
      name: courier.name,
      serviceProvider: "manual",
      serviceProviderDisplayName: "Manual Courier",
      courierType: "delivery",
      businessType: courier.serviceTypes,
      isEnabled: courier.isActive,
      logo: null,
      createdAt: courier.createdAt,
      updatedAt: courier.updatedAt,
    }));
  couriers = [...couriers, ...manualCouriers];
  if (query.businessType) {
    const type = String(query.businessType).toLowerCase();
    couriers = couriers.filter((courier) => courier.businessType.includes(type));
  }
  if (query.serviceProvider) {
    couriers = couriers.filter((courier) => courier.serviceProvider === query.serviceProvider);
  }
  if (query.isEnabled === "false") couriers = [];
  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || 50));
  const start = (page - 1) * limit;
  return {
    couriers: couriers.slice(start, start + limit),
    pagination: { page, limit, total: couriers.length, totalPages: Math.max(1, Math.ceil(couriers.length / limit)) },
    stats: {
      total: couriers.length,
      enabled: couriers.length,
      disabled: 0,
      delivery: couriers.length,
    },
  };
}

function defaultCourierRef(courierId) {
  const raw = String(courierId || "");
  if (raw.startsWith("manual-courier-")) {
    const courier = ensureManualCourierStore(readData()).manualCouriers.find((item) => item.id === raw);
    return { id: raw, name: courier?.name || "Manual Courier", serviceProvider: "manual" };
  }
  const id = raw.split(":").pop();
  if (String(courierId || "").startsWith("shadowfax:") || id === "forward") {
    return { id: SHADOWFAX_FORWARD_COURIER_ID, name: "Shadowfax", serviceProvider: "shadowfax" };
  }
  if (id === "80") return { id: "teampafex:80", name: "DLVY Standard", serviceProvider: "teampafex" };
  if (id === "152") return { id: "teampafex:152", name: "Delhivery B2B", serviceProvider: "teampafex" };
  if (id === "161") return { id: SHADOWFAX_FORWARD_COURIER_ID, name: "Shadowfax", serviceProvider: "shadowfax" };
  return { id: String(courierId || ""), name: courierName(courierId), serviceProvider: "teampafex" };
}

function makeSeedB2cPricing(courierId, courierNameValue, mode, zoneRates) {
  const courier = defaultCourierRef(courierId);
  return {
    id: `seed-b2c-pricing-${courierId.replace(/[^a-z0-9]+/gi, "-")}`,
    courier: { ...courier, name: courierNameValue },
    plan: "basic",
    mode,
    otherCharges: 0,
    weightSlabs: DEFAULT_B2C_WEIGHT_SLABS,
    zoneRates: DEFAULT_B2C_ZONES.map((zone, zoneIndex) => {
      const base = zoneRates[zoneIndex] || zoneRates[zoneRates.length - 1];
      return {
        zone: { id: zone.id, name: zone.name, code: zone.code },
        slabRates: DEFAULT_B2C_WEIGHT_SLABS.map((_, slabIndex) => ({
          forward: Math.round(base[0] * (slabIndex + 1)),
          rto: Math.round(base[1] * (slabIndex + 1)),
          codCharges: base[2],
          codPercent: base[3],
        })),
      };
    }),
    createdAt: SEED_CREATED_AT,
    updatedAt: SEED_CREATED_AT,
  };
}

function defaultB2cPricingRows() {
  return [
    makeSeedB2cPricing("teampafex:80", "DLVY Standard", "surface", [
      [38, 32, 45, 2],
      [45, 38, 45, 2],
      [58, 48, 45, 2],
      [72, 58, 45, 2],
      [95, 75, 45, 2],
    ]),
    makeSeedB2cPricing(SHADOWFAX_FORWARD_COURIER_ID, "Shadowfax", "surface", [
      [34, 28, 40, 2],
      [42, 34, 40, 2],
      [54, 44, 40, 2],
      [70, 56, 40, 2],
      [98, 78, 40, 2],
    ]),
  ];
}

function ensureManualCourierPricingRows(data, courier) {
  if (!courier || !courier.id) return false;
  const plans = (data.plans || DEFAULT_PLANS).filter((item) => item.isActive !== false);
  const pricingRows = data.b2cPricing || [];
  const manualRows = pricingRows.filter((item) => item.courier?.serviceProvider === "manual");
  const fallback = makeSeedB2cPricing(courier.id, courier.name, "surface", [
    [60, 60, 35, 2],
    [65, 65, 35, 2],
    [75, 75, 35, 2],
    [90, 90, 35, 2],
    [110, 110, 35, 2],
  ]);
  let changed = false;

  for (const plan of plans) {
    const exists = pricingRows.some((item) => (
      normalizeCourierId(item.courier?.id) === courier.id
      && String(item.plan || "basic").toLowerCase() === String(plan.slug).toLowerCase()
    ));
    if (exists) continue;

    const template = manualRows.find((item) => String(item.plan || "basic").toLowerCase() === String(plan.slug).toLowerCase())
      || manualRows.find((item) => String(item.plan || "basic").toLowerCase() === "basic")
      || fallback;
    const now = nowIso();
    data.b2cPricing.push({
      ...template,
      id: `auto-b2c-pricing-${courier.id}-${plan.slug}`,
      courier: { id: courier.id, name: courier.name, serviceProvider: "manual" },
      plan: plan.slug,
      weightSlabs: (template.weightSlabs || DEFAULT_B2C_WEIGHT_SLABS).map((slab) => ({ ...slab })),
      zoneRates: (template.zoneRates || []).map((zoneRate) => ({
        ...zoneRate,
        zone: { ...zoneRate.zone },
        slabRates: (zoneRate.slabRates || []).map((rate) => ({ ...rate })),
      })),
      createdAt: now,
      updatedAt: now,
    });
    changed = true;
  }
  return changed;
}

function ensureB2cPricingSeed(data = readData()) {
  let changed = false;
  const plans = ensurePlansSeed(data).plans || DEFAULT_PLANS;
  if (!Array.isArray(data.b2cZones) || data.b2cZones.length === 0) {
    data.b2cZones = DEFAULT_B2C_ZONES;
    changed = true;
  }
  if (!Array.isArray(data.b2cPricing) || data.b2cPricing.length === 0) {
    data.b2cPricing = defaultB2cPricingRows();
    changed = true;
  } else {
    data.b2cPricing = data.b2cPricing.map((pricing) => {
      const courierNameValue = String(pricing.courier?.name || "").toLowerCase();
      const courierId = String(pricing.courier?.id || "");
      if (courierNameValue.includes("shadowfax") || courierId === "teampafex:161" || courierId === "161") {
        if (courierId !== SHADOWFAX_FORWARD_COURIER_ID || pricing.courier?.serviceProvider !== "shadowfax") changed = true;
        return {
          ...pricing,
          courier: { ...(pricing.courier || {}), id: SHADOWFAX_FORWARD_COURIER_ID, name: "Shadowfax", serviceProvider: "shadowfax" },
        };
      }
      return pricing;
    });
    if (!data.b2cPricing.some((pricing) => String(pricing.courier?.id) === SHADOWFAX_FORWARD_COURIER_ID)) {
      data.b2cPricing = [...data.b2cPricing, defaultB2cPricingRows()[1]];
      changed = true;
    }
  }
  if (data.b2cPlanPricingSeedVersion !== 1) {
    const baseRows = (data.b2cPricing || []).filter((pricing) => String(pricing.plan || "basic").toLowerCase() === "basic");
    for (const plan of plans.filter((item) => item.isActive && item.slug !== "basic")) {
      for (const base of baseRows) {
        const exists = data.b2cPricing.some((pricing) => (
          normalizeCourierId(pricing.courier?.id) === normalizeCourierId(base.courier?.id) && pricing.plan === plan.slug
        ));
        if (exists) continue;
        data.b2cPricing.push({
          ...base,
          id: `seed-b2c-pricing-${providerCourierId(base.courier?.id)}-${plan.slug}`,
          plan: plan.slug,
          zoneRates: (base.zoneRates || []).map((zoneRate) => ({
            ...zoneRate,
            zone: { ...zoneRate.zone },
            slabRates: (zoneRate.slabRates || []).map((rate) => ({ ...rate })),
          })),
          createdAt: SEED_CREATED_AT,
          updatedAt: nowIso(),
        });
        changed = true;
      }
    }
    data.b2cPlanPricingSeedVersion = 1;
    changed = true;
  }
  for (const courier of data.manualCouriers || []) {
    if (ensureManualCourierPricingRows(data, courier)) changed = true;
  }
  return changed ? writeData(data) : data;
}

function normalizeCourierId(value) {
  const raw = String(value || "");
  if (raw.startsWith("manual-courier-")) return raw;
  if (raw.startsWith("shadowfax:")) return SHADOWFAX_FORWARD_COURIER_ID;
  const id = raw.split(":").pop();
  return id ? `teampafex:${id}` : raw;
}

function providerCourierId(value) {
  const raw = String(value || "");
  if (raw.startsWith("manual-courier-")) return raw;
  return raw.startsWith("shadowfax:") ? raw : raw.split(":").pop();
}

function populatedZoneRate(zoneRate, zones) {
  const zoneId = typeof zoneRate.zone === "string" ? zoneRate.zone : zoneRate.zone?.id;
  const zone = zones.find((item) => item.id === zoneId || item.code === zoneId) || zoneRate.zone || zones[0];
  return {
    zone: {
      id: zone.id || zoneId,
      name: zone.name || zoneId,
      code: zone.code || zoneId,
    },
    slabRates: Array.isArray(zoneRate.slabRates) ? zoneRate.slabRates : [],
  };
}

function normalizeB2cPricingPayload(payload, existing) {
  const data = ensureB2cPricingSeed(readData());
  const courier = defaultCourierRef(payload.courierId || payload.courier?.id || existing?.courier?.id);
  const now = nowIso();
  const id = existing?.id || `b2c-pricing-${providerCourierId(courier.id)}-${String(payload.plan || "basic").toLowerCase()}-${Date.now()}`;
  return {
    id,
    courier,
    plan: payload.plan || existing?.plan || "basic",
    mode: payload.mode || existing?.mode || "surface",
    otherCharges: round(toNumber(payload.otherCharges ?? existing?.otherCharges), 2),
    weightSlabs: Array.isArray(payload.weightSlabs) && payload.weightSlabs.length
      ? payload.weightSlabs
      : existing?.weightSlabs || DEFAULT_B2C_WEIGHT_SLABS,
    zoneRates: (Array.isArray(payload.zoneRates) ? payload.zoneRates : existing?.zoneRates || [])
      .map((zoneRate) => populatedZoneRate(zoneRate, data.b2cZones)),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

function b2cZoneCodeForRoute(origin, destination) {
  const from = String(origin || "");
  const to = String(destination || "");
  if (from.length === 6 && to.length === 6 && from.slice(0, 3) === to.slice(0, 3)) return "A";
  if (from[0] && from[0] === to[0]) return "B";
  const metroPrefixes = new Set(["110", "122", "201", "400", "560", "600", "700", "500", "380", "411"]);
  if (metroPrefixes.has(from.slice(0, 3)) && metroPrefixes.has(to.slice(0, 3))) return "C";
  return "D";
}

function slabIndexForWeight(weightSlabs, chargeableGrams) {
  const index = (weightSlabs || []).findIndex((slab, i) => {
    const min = toNumber(slab.minWeight);
    const max = slab.maxWeight === null || slab.maxWeight === undefined ? null : toNumber(slab.maxWeight);
    if (i === 0 && chargeableGrams <= (max ?? Infinity)) return true;
    return chargeableGrams > min && (max === null || chargeableGrams <= max);
  });
  return index >= 0 ? index : Math.max(0, (weightSlabs || []).length - 1);
}

function b2cRatesFromAdminPricing(params) {
  const data = ensureB2cPricingSeed(readData());
  const chargeableKg = b2cChargeableKg(params.weight, params.length, params.breadth, params.height);
  const chargeableGrams = Math.ceil(chargeableKg * 1000);
  const zoneCode = b2cZoneCodeForRoute(params.origin, params.destination);
  const plan = String(params.plan || defaultSeller().plan || "basic").toLowerCase();
  const pricingRows = (data.b2cPricing || []).filter((item) => String(item.plan || "basic").toLowerCase() === plan);
  const rows = pricingRows.length ? pricingRows : data.b2cPricing || [];

  return rows.flatMap((pricing, index) => {
    const serviceProvider = pricing.courier?.serviceProvider || "teampafex";
    if (serviceProvider === "manual") {
      const courierId = normalizeCourierId(pricing.courier?.id);
      const courier = (data.manualCouriers || []).find((item) => item.id === courierId);
      const unavailableReason = manualCourierUnavailableReason(courier, {
        orderType: "B2C",
        paymentType: params.paymentType,
        pincode: params.destination,
        weightKg: chargeableKg,
      });
      if (unavailableReason) return [];
    }
    const zoneRate = (pricing.zoneRates || []).find((item) => item.zone?.code === zoneCode)
      || (pricing.zoneRates || []).find((item) => item.zone?.code === "D")
      || (pricing.zoneRates || [])[0];
    if (!zoneRate) return [];
    const slabIndex = slabIndexForWeight(pricing.weightSlabs, chargeableGrams);
    const slab = zoneRate.slabRates?.[slabIndex] || zoneRate.slabRates?.[zoneRate.slabRates.length - 1];
    if (!slab) return [];

    const forward = round(toNumber(slab.forward), 2);
    const rto = round(toNumber(slab.rto), 2);
    const cod = params.paymentType === "cod"
      ? Math.max(round(toNumber(slab.codCharges), 2), round(toNumber(params.orderAmount) * toNumber(slab.codPercent) / 100, 2))
      : 0;
    const otherCharges = round(toNumber(pricing.otherCharges), 2);
    const totalCharge = round(forward + cod + otherCharges, 2);
    return [{
      courierId: providerCourierId(pricing.courier?.id),
      name: pricing.courier?.name || courierName(pricing.courier?.id),
      serviceProvider,
      serviceProviderDisplayName: serviceProvider === "manual"
        ? "Manual Courier"
        : serviceProvider === "shadowfax" ? "Shadowfax" : "Teampafex",
      logo: null,
      mode: pricing.mode || "surface",
      zone: { code: zoneRate.zone?.code || zoneCode, name: zoneRate.zone?.name || "National" },
      chargeableWeight: chargeableGrams,
      minWeight: pricing.weightSlabs?.[slabIndex]?.minWeight ?? 500,
      rate: {
        forward,
        rto,
        codCharges: cod,
        otherCharges,
        freightCharge: forward,
        totalCharge,
      },
      tag: index === 0 ? "economy" : undefined,
    }];
  });
}

function overlayAdminPricesOnProviderRates(providerRates, adminRates) {
  const adminByCourierId = new Map((adminRates || []).map((rate) => [String(rate.courierId), rate]));
  return (providerRates || []).map((providerRate, index) => {
    const adminRate = adminByCourierId.get(String(providerRate.courierId));
    if (!adminRate) return { ...providerRate, tag: index === 0 ? "economy" : providerRate.tag };
    return {
      ...providerRate,
      mode: adminRate.mode || providerRate.mode,
      zone: adminRate.zone || providerRate.zone,
      minWeight: adminRate.minWeight ?? providerRate.minWeight,
      rate: adminRate.rate,
      tag: index === 0 ? "economy" : adminRate.tag,
    };
  });
}

function bookableB2cRates(providerRates, adminRates, params) {
  if (Array.isArray(providerRates) && providerRates.length > 0) {
    const overlaid = overlayAdminPricesOnProviderRates(providerRates, adminRates);
    const seen = new Set(overlaid.map((rate) => String(rate.courierId)));
    const manualRates = (adminRates || []).filter((rate) => (
      rate.serviceProvider === "manual" && !seen.has(String(rate.courierId))
    ));
    return [...overlaid, ...manualRates];
  }
  return adminRates.length ? adminRates : fallbackB2cRates(params);
}

function listB2cZonesResponse(query = {}) {
  const data = ensureB2cPricingSeed(readData());
  const search = String(query.search || "").trim().toLowerCase();
  let zones = data.b2cZones || [];
  if (search) {
    zones = zones.filter((zone) => [zone.code, zone.name, zone.description].join(" ").toLowerCase().includes(search));
  }
  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || 50));
  const start = (page - 1) * limit;
  return {
    zones: zones.slice(start, start + limit),
    pagination: { page, limit, total: zones.length, totalPages: Math.max(1, Math.ceil(zones.length / limit)) },
    stats: {
      total: zones.length,
      active: zones.filter((zone) => zone.isActive).length,
      inactive: zones.filter((zone) => !zone.isActive).length,
    },
  };
}

function listB2cPricingResponse(query = {}) {
  const data = ensureB2cPricingSeed(readData());
  let pricing = data.b2cPricing || [];
  if (query.plan) pricing = pricing.filter((item) => item.plan === query.plan);
  if (query.courier) {
    const courier = normalizeCourierId(query.courier);
    pricing = pricing.filter((item) => normalizeCourierId(item.courier?.id) === courier);
  }
  if (query.serviceProvider) pricing = pricing.filter((item) => item.courier?.serviceProvider === query.serviceProvider);
  if (query.mode) pricing = pricing.filter((item) => item.mode === query.mode);
  if (query.minWeight !== undefined) pricing = pricing.filter((item) => toNumber(item.weightSlabs?.[0]?.minWeight) >= toNumber(query.minWeight));
  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || 50));
  const start = (page - 1) * limit;
  return {
    pricing: pricing.slice(start, start + limit),
    pagination: { page, limit, total: pricing.length, totalPages: Math.max(1, Math.ceil(pricing.length / limit)) },
  };
}

async function cancelProviderOrder(order, reason = "") {
  if (order.serviceProvider === "manual") return null;
  if (order.serviceProvider === "shadowfax") {
    const result = await shadowfaxRequest("post", "/v3/clients/orders/cancel/", {
      request_id: String(order.awb || order.orderId || order.providerOrderId),
      cancel_remarks: reason || "Cancelled by Client",
    }, "b2c");
    const code = Number(result.responseCode);
    if (![200, 304].includes(code) && !String(result.responseMsg || result.message || "").toLowerCase().includes("cancel")) {
      throw Object.assign(new Error(messageFromProviderData(result) || "Shadowfax cancel failed"), { status: 400, providerData: result });
    }
    return result;
  }
  if (!order.providerOrderId && !order.id) return null;
  const body = new URLSearchParams({
    order_id: String(order.providerOrderId || order.id),
    reason: reason || "Cancelled from Logicorp",
  });
  const result = await providerRequest(
    "post",
    "/api/cancel_order",
    body,
    providerCredentialType(order.orderType),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
  );
  if (!providerSucceeded(result) && !String(messageFromProviderData(result)).toLowerCase().includes("cancel")) {
    throw Object.assign(new Error(messageFromProviderData(result) || "Teampafex cancel failed"), { status: 400, providerData: result });
  }
  return result;
}

function walletIdForUser(userId = defaultSeller().id) {
  return `wallet-${userId}`;
}

function defaultWalletCredits() {
  const createdAt = nowIso();
  return [
    {
      id: "wallet-seed-sahil-1000",
      walletId: walletIdForUser(defaultSeller().id),
      amount: 1000,
      currency: "INR",
      type: "credit",
      reason: "admin_credit",
      ref: "LGC-SEED-1000",
      meta: { source: "logicorp_seed", notes: "Initial test balance for Sahil Mittal" },
      createdAt,
    },
    {
      id: "wallet-seed-sahil-topup-1000",
      walletId: walletIdForUser(defaultSeller().id),
      amount: 1000,
      currency: "INR",
      type: "credit",
      reason: "admin_credit",
      ref: "LGC-SEED-TOPUP-1000",
      meta: { source: "logicorp_seed", notes: "Additional wallet balance for Sahil Mittal" },
      createdAt,
    },
  ];
}

function ensureWalletSeed(data) {
  const seeds = defaultWalletCredits();
  const transactions = Array.isArray(data.walletTransactions) ? data.walletTransactions : [];
  const missingSeeds = seeds.filter((seed) => (
    !transactions.some((transaction) => transaction.id === seed.id || transaction.ref === seed.ref)
  ));
  data.walletTransactions = missingSeeds.length ? [...missingSeeds, ...transactions] : transactions;
  return missingSeeds.length ? writeData(data) : data;
}

function balanceForUser(userId, transactions) {
  const walletId = walletIdForUser(userId);
  return round(
    transactions
      .filter((transaction) => transaction.walletId === walletId)
      .reduce((sum, transaction) => (
        transaction.type === "credit" ? sum + toNumber(transaction.amount) : sum - toNumber(transaction.amount)
      ), 0),
  );
}

function walletForUser(userId, data = readData()) {
  const user = allSellers(data).find((seller) => seller.id === userId) || sellerFromUser(defaultSeller(), data);
  const balance = balanceForUser(userId, data.walletTransactions || []);
  return {
    id: walletIdForUser(userId),
    userId,
    userName: user.name,
    userEmail: user.email,
    userPhone: user.phone,
    businessName: user.businessName,
    balance,
    currency: "INR",
    plan: user.plan,
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: nowIso(),
  };
}

function walletTransactionsResponse(userId, query = {}) {
  const walletId = walletIdForUser(userId);
  const all = (readData().walletTransactions || []);
  let filtered = all.filter((transaction) => transaction.walletId === walletId);
  if (query.type) filtered = filtered.filter((transaction) => transaction.type === query.type);
  if (query.dateFrom) {
    const from = new Date(`${query.dateFrom}T00:00:00`).getTime();
    filtered = filtered.filter((transaction) => new Date(transaction.createdAt).getTime() >= from);
  }
  if (query.dateTo) {
    const to = new Date(`${query.dateTo}T23:59:59`).getTime();
    filtered = filtered.filter((transaction) => new Date(transaction.createdAt).getTime() <= to);
  }
  const direction = query.sortOrder === "asc" ? 1 : -1;
  filtered.sort((a, b) => {
    if (query.sortField === "amount") return (toNumber(a.amount) - toNumber(b.amount)) * direction;
    return (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * direction;
  });
  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || 20));
  const start = (page - 1) * limit;
  const totalCredits = filtered.filter((transaction) => transaction.type === "credit").reduce((sum, transaction) => sum + toNumber(transaction.amount), 0);
  const totalDebits = filtered.filter((transaction) => transaction.type === "debit").reduce((sum, transaction) => sum + toNumber(transaction.amount), 0);
  return {
    transactions: filtered.slice(start, start + limit),
    pagination: { page, limit, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / limit)) },
    stats: { totalCredits: round(totalCredits), totalDebits: round(totalDebits) },
    courierOptions: [],
  };
}

function adjustWallet(userId, payload) {
  const amount = round(toNumber(payload.amount));
  if (amount <= 0) throw Object.assign(new Error("Wallet amount must be greater than zero"), { status: 400 });
  const type = payload.type === "debit" ? "debit" : "credit";
  const data = readData();
  const transaction = {
    id: `wallet-txn-${Date.now()}`,
    walletId: walletIdForUser(userId),
    amount,
    currency: "INR",
    type,
    reason: payload.reason || "admin_credit",
    ref: `LGC-WLT-${Date.now().toString().slice(-8)}`,
    meta: { notes: payload.notes || "", source: payload.source || "admin_adjustment" },
    createdAt: nowIso(),
  };
  data.walletTransactions = [transaction, ...(data.walletTransactions || [])];
  writeData(data);
  return { transaction, wallet: walletForUser(userId, data) };
}

function fallbackB2cRates(params) {
  const chargeableKg = b2cChargeableKg(params.weight, params.length, params.breadth, params.height);
  const slabs = Math.max(1, Math.ceil(chargeableKg / 0.5));
  const options = [
    { courierId: "80", name: "DLVY Standard", serviceProvider: "teampafex", displayName: "Teampafex", freightPerSlab: 54, rtoPerSlab: 48 },
    { courierId: SHADOWFAX_FORWARD_COURIER_ID, name: "Shadowfax", serviceProvider: "shadowfax", displayName: "Shadowfax", freightPerSlab: 49, rtoPerSlab: 44 },
  ];
  return options.map((option, index) => {
    const freight = round(option.freightPerSlab * slabs);
    const cod = params.paymentType === "cod" ? Math.max(35, round(toNumber(params.orderAmount) * 0.02)) : 0;
    const gst = round((freight + cod) * 0.18);
    return {
      courierId: option.courierId,
      name: option.name,
      serviceProvider: option.serviceProvider,
      serviceProviderDisplayName: option.displayName,
      logo: null,
      mode: "surface",
      zone: { code: "TPX", name: "Teampafex" },
      chargeableWeight: Math.ceil(chargeableKg * 1000),
      minWeight: 500,
      rate: {
        forward: freight,
        rto: round(option.rtoPerSlab * slabs),
        codCharges: cod,
        otherCharges: gst,
        freightCharge: freight,
        totalCharge: round(freight + cod + gst),
      },
      tag: index === 1 ? "economy" : undefined,
    };
  });
}

function mergeCourierOptions(primary, fallback) {
  const seen = new Set();
  return [...(primary || []), ...(fallback || [])].filter((item) => {
    const key = String(item.courierId || item.name || "").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function fallbackB2bRates(params) {
  const packages = Array.isArray(params.packages) && params.packages.length
    ? params.packages.map((pkg) => {
        const deadWeight = toNumber(pkg.weight ?? pkg.weightKg, 1);
        const volumetricWeight = volumetricKg(pkg.length, pkg.breadth ?? pkg.width, pkg.height);
        return {
          deadWeight,
          volumetricWeight,
          billableWeight: Math.max(deadWeight, volumetricWeight),
        };
      })
    : [{ deadWeight: 1, volumetricWeight: 0, billableWeight: 1 }];
  const billableWeight = Math.max(1, round(packages.reduce((sum, pkg) => sum + pkg.billableWeight, 0), 3));
  const baseFreight = round(Math.max(220, billableWeight * 42));
  const fuel = round(baseFreight * 0.18);
  const cod = params.paymentType === "cod" ? Math.max(35, round(toNumber(params.orderAmount || params.declaredValue) * 0.02)) : 0;
  const gst = round((baseFreight + fuel + cod) * 0.18);
  const total = round(baseFreight + fuel + cod + gst);

  return [{
    courierId: "152",
    name: "Delhivery B2B",
    serviceProvider: "delhivery_b2b",
    serviceProviderDisplayName: "Teampafex",
    logo: null,
    zone: {
      originCode: params.origin,
      originName: params.origin,
      destinationCode: params.destination,
      destinationName: params.destination,
    },
    billableWeight,
    packages,
    rate: {
      baseFreight,
      overheads: [
        { code: "FSC", name: "Fuel Surcharge", type: "percent", amount: fuel },
        ...(cod > 0 ? [{ code: "COD", name: "COD Charges", type: "fixed", amount: cod }] : []),
        { code: "GST", name: "GST", type: "percent", amount: gst },
      ],
      rtoRate: round(baseFreight * 0.8),
      total,
      billableWeight,
      packages,
    },
    tag: "economy",
  }];
}

function mapProviderRate(rate, index, params, orderType, partners = []) {
  const name = String(rate.delivery_partner_name || rate.name || courierName(rate.delivery_partner_id || rate.courier_id || rate.id) || `Courier ${index + 1}`);
  const isShadowfax = normalizeCourierName(name).includes("shadowfax") || String(rate.delivery_partner_id ?? rate.courier_id ?? rate.id ?? "") === "161";
  const partnerId = matchingPartnerId(partners, name);
  const freight = toNumber(rate.total_freight ?? rate.freight);
  const gst = toNumber(rate.gst);
  const cod = toNumber(rate.cod_charges);
  const total = toNumber(rate.total_charges ?? rate.total, freight + gst + cod);
  return {
    courierId: isShadowfax ? SHADOWFAX_FORWARD_COURIER_ID : String(rate.delivery_partner_id ?? partnerId ?? rate.courier_id ?? rate.id ?? index + 1),
    name,
    serviceProvider: isShadowfax ? "shadowfax" : name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""),
    serviceProviderDisplayName: isShadowfax ? "Shadowfax" : "Teampafex",
    logo: null,
    mode: "surface",
    zone: { code: "TPX", name: orderType === "B2B" ? `${params.origin}->${params.destination}` : "Teampafex" },
    chargeableWeight: Math.ceil(toNumber(params.weight, 1000)),
    minWeight: orderType === "B2B" ? 1000 : 500,
    rate: {
      forward: freight,
      rto: toNumber(rate.rto),
      codCharges: cod,
      otherCharges: gst,
      freightCharge: freight,
      totalCharge: total,
    },
  };
}

async function shippingRates(params, orderType) {
  const packages = orderType === "B2B" && Array.isArray(params.packages)
    ? params.packages.map((pkg) => packagePayload(pkg))
    : [packagePayload({ weightKg: b2cChargeableKg(params.weight, params.length, params.breadth, params.height), length: params.length, breadth: params.breadth, height: params.height })];
  const totalWeight = round(packages.reduce((sum, pkg) => sum + toNumber(pkg.total_weight ?? pkg.weight), 0), 3);
  const totalVolumetricWeight = round(packages.reduce((sum, pkg) => sum + toNumber(pkg.volumetric_weight), 0), 3);
  const chargeable = orderType === "B2B"
    ? Math.max(totalWeight, totalVolumetricWeight)
    : Math.max(totalWeight, totalVolumetricWeight, 0.5);
  const response = await providerRequest("post", "/api/shipping_charges", {
    pickup_code: params.origin,
    delivery_code: params.destination,
    amount: String(params.orderAmount || params.declaredValue || 0),
    payment_method: params.paymentType === "cod" ? "COD" : "PREPAID",
    rov: params.isInsurance ? "Carrier Risk" : "Owner Risk",
    appointment_delivery: params.isTimeSpecificDelivery ? "Yes" : "No",
    no_of_box: String(packages.length),
    total_weight: String(totalWeight),
    total_volumetric_weight: String(totalVolumetricWeight),
    chargeable_weight: String(chargeable),
    dimension_unit: "cm",
    packages,
    calculator_type: orderType,
  }, providerCredentialType(orderType));
  const partners = await providerCourierPartners(orderType).catch(() => []);
  return (response.shipping_data || []).map((rate, index) => mapProviderRate(rate, index, { ...params, weight: chargeable * 1000 }, orderType, partners));
}

async function assertBookableB2cCourier(order, deliveryPartnerId) {
  if (String(order.orderType || "B2C").toUpperCase() !== "B2C") return;
  const selectedId = String(deliveryPartnerId || "").trim();
  if (!selectedId) return;

  let liveRates = [];
  try {
    liveRates = await shippingRates(order, "B2C");
  } catch (err) {
    const message = String(err.message || "");
    if (message.toLowerCase().includes("no rates found")) {
      throw Object.assign(
        new Error("No live B2C courier rate from Teampafex for this route. Refresh courier rates before creating the order."),
        { status: 400 },
      );
    }
    console.warn("[teampafex:rates:preflight]", err.message || err);
    return;
  }
  if (!Array.isArray(liveRates) || liveRates.length === 0) return;
  if (liveRates.some((rate) => String(rate.courierId) === selectedId)) return;

  const availableCouriers = liveRates.map((rate) => rate.name).filter(Boolean).join(", ");
  const courierLabel = order.courierName || courierName(selectedId);
  throw Object.assign(
    new Error(`${courierLabel} is not available from Teampafex for this B2C route. Refresh courier rates and choose ${availableCouriers || "an available courier"}.`),
    { status: 400 },
  );
}

function ensureManualCourierStore(data = readData()) {
  let changed = false;
  if (!Array.isArray(data.manualCouriers)) {
    data.manualCouriers = [];
    changed = true;
  }
  if (!Array.isArray(data.manualShipments)) {
    data.manualShipments = [];
    changed = true;
  }
  return changed ? writeData(data) : data;
}

function manualCourierUnavailableReason(courier, shipment = {}) {
  if (!courier || !courier.isActive) return "Select an active manual courier.";
  const orderType = String(shipment.orderType || "B2C").toLowerCase();
  const paymentType = String(shipment.paymentType || "prepaid").toLowerCase();
  const pincode = cleanPincode(shipment.pincode || shipment.destination || shipment.deliveryAddress?.pincode);
  const weightKg = toNumber(shipment.weightKg ?? shipment.chargeableWeight ?? shipment.weight);
  if (!courier.serviceTypes.includes(orderType)) return `Courier does not support ${orderType.toUpperCase()} shipments.`;
  if (!courier.paymentModes.includes(paymentType)) return `Courier does not support ${paymentType.toUpperCase()} payments.`;
  if (!/^\d{6}$/.test(pincode)) return "A valid Indian destination pincode is required.";
  if (!manualCourierCoversPincode(courier, pincode)) return `Courier does not cover destination pincode ${pincode}.`;
  if (weightKg && (weightKg < courier.minWeightKg || weightKg > courier.maxWeightKg)) {
    return `Shipment weight ${round(weightKg, 3)} kg is outside this courier's limits.`;
  }
  return "";
}

function manualCourierCoversPincode(courier, pincode) {
  if (courier.allIndia) return !(courier.excludedPincodes || []).includes(pincode);
  return (courier.pincodes || []).includes(pincode);
}

function cleanManualCourierPayload(payload = {}, existing = null) {
  const name = String(payload.name ?? existing?.name ?? "").trim();
  const internalCode = String(payload.internalCode ?? existing?.internalCode ?? "")
    .trim().toUpperCase().replace(/[^A-Z0-9_-]+/g, "_");
  const minWeightKg = toNumber(payload.minWeightKg ?? existing?.minWeightKg, 0.5);
  const maxWeightKg = toNumber(payload.maxWeightKg ?? existing?.maxWeightKg, 30);
  const serviceTypes = [...new Set((payload.serviceTypes ?? existing?.serviceTypes ?? ["b2c"])
    .map((item) => String(item).toLowerCase()).filter((item) => ["b2c", "b2b"].includes(item)))];
  const paymentModes = [...new Set((payload.paymentModes ?? existing?.paymentModes ?? ["prepaid", "cod"])
    .map((item) => String(item).toLowerCase()).filter((item) => ["prepaid", "cod"].includes(item)))];
  const allIndia = Boolean(payload.allIndia ?? existing?.allIndia ?? false);
  const pincodes = allIndia ? [] : [...new Set((payload.pincodes ?? existing?.pincodes ?? [])
    .map(cleanPincode).filter((item) => /^\d{6}$/.test(item)))];
  const excludedPincodes = allIndia ? [...new Set((payload.excludedPincodes ?? existing?.excludedPincodes ?? [])
    .map(cleanPincode).filter((item) => /^\d{6}$/.test(item)))] : [];
  const incomingPricing = payload.pricing || existing?.pricing || {};
  const pricing = {
    baseWeightKg: toNumber(incomingPricing.baseWeightKg, minWeightKg),
    baseRate: toNumber(incomingPricing.baseRate, 0),
    additionalWeightKg: toNumber(incomingPricing.additionalWeightKg, 0.5),
    additionalRate: toNumber(incomingPricing.additionalRate, 0),
    codFeeType: incomingPricing.codFeeType === "percentage" ? "percentage" : "fixed",
    codFee: toNumber(incomingPricing.codFee, 0),
    minimumCodFee: toNumber(incomingPricing.minimumCodFee, 0),
    gstPercent: toNumber(incomingPricing.gstPercent, 18),
    rtoRate: toNumber(incomingPricing.rtoRate, 0),
  };
  if (!name) throw Object.assign(new Error("Courier name is required."), { status: 400 });
  if (!internalCode) throw Object.assign(new Error("Internal code is required."), { status: 400 });
  if (minWeightKg <= 0 || maxWeightKg < minWeightKg) {
    throw Object.assign(new Error("Maximum weight must be greater than or equal to minimum weight."), { status: 400 });
  }
  if (!serviceTypes.length) throw Object.assign(new Error("Select at least one shipment type."), { status: 400 });
  if (!paymentModes.length) throw Object.assign(new Error("Select at least one payment mode."), { status: 400 });
  if (!allIndia && !pincodes.length) throw Object.assign(new Error("Select at least one Indian pincode or enable all-India coverage."), { status: 400 });
  if (pricing.baseWeightKg <= 0 || pricing.additionalWeightKg <= 0) throw Object.assign(new Error("Pricing weight slabs must be greater than zero."), { status: 400 });
  if ([pricing.baseRate, pricing.additionalRate, pricing.codFee, pricing.minimumCodFee, pricing.gstPercent, pricing.rtoRate].some((value) => value < 0)) {
    throw Object.assign(new Error("Pricing values cannot be negative."), { status: 400 });
  }
  const now = nowIso();
  return {
    id: existing?.id || `manual-courier-${crypto.randomUUID()}`,
    name,
    internalCode,
    country: "India",
    minWeightKg,
    maxWeightKg,
    serviceTypes,
    paymentModes,
    allIndia,
    pincodes,
    excludedPincodes,
    pricing,
    isActive: Boolean(payload.isActive ?? existing?.isActive ?? true),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

function calculateManualCourierRate(courier, order) {
  const pricingData = ensureB2cPricingSeed(readData());
  const seller = allSellers(pricingData).find((item) => item.id === order.userId);
  const sellerPlan = String(seller?.plan || "basic").toLowerCase();
  const courierPricingRows = (pricingData.b2cPricing || []).filter((item) => normalizeCourierId(item.courier?.id) === courier.id);
  const slabPricing = courierPricingRows.find((item) => String(item.plan || "basic").toLowerCase() === sellerPlan)
    || courierPricingRows.find((item) => String(item.plan || "basic").toLowerCase() === "basic")
    || courierPricingRows[0];
  if (slabPricing) {
    const pickup = (pricingData.pickupAddresses || []).find((item) => item.id === order.pickupAddressId);
    const origin = order.origin || pickup?.pincode || "";
    const destination = order.destination || order.deliveryAddress?.pincode || "";
    const zoneCode = b2cZoneCodeForRoute(origin, destination);
    const zoneRate = (slabPricing.zoneRates || []).find((item) => item.zone?.code === zoneCode)
      || (slabPricing.zoneRates || []).find((item) => item.zone?.code === "D")
      || (slabPricing.zoneRates || [])[0];
    const rawWeight = toNumber(order.chargeableWeight || order.weight);
    const weightKg = rawWeight > 100 ? rawWeight / 1000 : rawWeight;
    const weightGrams = Math.ceil(weightKg * 1000);
    const slabIndex = slabIndexForWeight(slabPricing.weightSlabs, weightGrams);
    const slab = zoneRate?.slabRates?.[slabIndex] || zoneRate?.slabRates?.[zoneRate.slabRates.length - 1];
    if (slab) {
      const baseCharge = round(toNumber(slab.forward));
      const codCharge = String(order.paymentType).toLowerCase() === "cod"
        ? round(Math.max(toNumber(slab.codCharges), toNumber(order.orderAmount) * toNumber(slab.codPercent) / 100))
        : 0;
      const otherCharges = round(toNumber(slabPricing.otherCharges));
      return {
        source: "b2c_pricing_slabs",
        plan: slabPricing.plan,
        zoneCode: zoneRate?.zone?.code || zoneCode,
        slabIndex,
        weightKg: round(weightKg, 3),
        baseCharge,
        additionalCharge: 0,
        codCharge,
        gst: otherCharges,
        rtoRate: round(toNumber(slab.rto)),
        total: round(baseCharge + codCharge + otherCharges),
      };
    }
  }
  throw Object.assign(
    new Error(`Configure ${courier.name} pricing in Configuration > B2C Pricing before booking.`),
    { status: 400 },
  );
}

function manualCourierCoverageCount(courier, data) {
  return courier.allIndia
    ? (data.serviceabilityLocations || []).filter((item) => item.isActive !== false && !(courier.excludedPincodes || []).includes(item.pincode)).length
    : courier.pincodes.length;
}

function manualCourierResponse(query = {}) {
  const data = ensureServiceabilityLocationsSeed(ensureManualCourierStore(readData()));
  const search = String(query.search || "").trim().toLowerCase();
  const status = String(query.status || "").toLowerCase();
  let couriers = data.manualCouriers || [];
  if (search) couriers = couriers.filter((item) => [item.name, item.internalCode, item.id].some((value) => String(value).toLowerCase().includes(search)));
  if (status === "active") couriers = couriers.filter((item) => item.isActive);
  if (status === "inactive") couriers = couriers.filter((item) => !item.isActive);
  const shipments = data.manualShipments || [];
  const rows = couriers.map((item) => ({
    ...item,
    pincodeCount: manualCourierCoverageCount(item, data),
    shipmentCount: shipments.filter((shipment) => shipment.courierId === item.id).length,
  }));
  return {
    couriers: rows,
    stats: {
      total: data.manualCouriers.length,
      active: data.manualCouriers.filter((item) => item.isActive).length,
      pincodeCoverage: new Set(data.manualCouriers.flatMap((item) => item.allIndia
        ? (data.serviceabilityLocations || []).filter((location) => location.isActive !== false && !(item.excludedPincodes || []).includes(location.pincode)).map((location) => location.pincode)
        : item.pincodes)).size,
      shipments: shipments.length,
    },
  };
}

function domesticOrder(order) {
  const country = String(order.deliveryAddress?.country || order.country || "India").trim().toLowerCase();
  return !country || ["india", "in", "ind"].includes(country);
}

function manualShipmentRow(order, data) {
  const shipment = (data.manualShipments || []).find((item) => item.orderId === order.id) || {};
  const courier = (data.manualCouriers || []).find((item) => item.id === shipment.courierId) || null;
  const merchant = allSellers(data).find((item) => item.id === order.userId) || order.user || null;
  return {
    ...shipment,
    id: shipment.id || `manual-shipment-${order.id}`,
    orderId: order.id,
    displayOrderId: order.orderId || order.id,
    localAwb: shipment.localAwb || "",
    providerAwb: shipment.providerAwb || "",
    courierId: courier?.id || null,
    courierName: courier?.name || "Unassigned",
    merchant: merchant ? { id: merchant.id, name: merchant.name || merchant.businessName || merchant.email, email: merchant.email } : null,
    customer: order.deliveryAddress || {},
    paymentType: order.paymentType || "prepaid",
    orderType: String(order.orderType || "B2C").toLowerCase(),
    orderAmount: toNumber(order.orderAmount),
    freight: toNumber(shipment.freight ?? order.rate?.totalCharge ?? order.rate?.freightCharge),
    walletDebit: toNumber(shipment.walletDebit ?? shipment.freight ?? order.rate?.totalCharge ?? order.rate?.freightCharge),
    rateBreakdown: shipment.rateBreakdown || null,
    fulfilmentMode: shipment.fulfilmentMode || "unassigned",
    status: order.status || "created",
    bookedAt: shipment.bookedAt || order.createdAt,
    createdAt: order.createdAt,
  };
}

function manualShipmentsResponse(query = {}) {
  const data = ensureManualCourierStore(readData());
  const search = String(query.search || "").trim().toLowerCase();
  const mode = String(query.mode || "").toLowerCase();
  const status = String(query.status || "").toLowerCase();
  let shipments = (data.orders || []).filter(domesticOrder).map((order) => manualShipmentRow(order, data));
  if (search) shipments = shipments.filter((item) => [item.localAwb, item.providerAwb, item.displayOrderId, item.courierName, item.merchant?.name, item.merchant?.email, item.customer?.contactName]
    .some((value) => String(value || "").toLowerCase().includes(search)));
  if (mode) shipments = shipments.filter((item) => item.fulfilmentMode === mode);
  if (status) shipments = shipments.filter((item) => item.status === status);
  const all = (data.orders || []).filter(domesticOrder).map((order) => manualShipmentRow(order, data));
  return {
    shipments,
    stats: {
      total: all.length,
      unassigned: all.filter((item) => item.fulfilmentMode === "unassigned").length,
      manual: all.filter((item) => item.fulfilmentMode === "manual").length,
      providerMapped: all.filter((item) => item.fulfilmentMode === "provider_mapped").length,
      actionRequired: all.filter((item) => ["ndr", "lost"].includes(item.status)).length,
    },
  };
}

function findManualOrder(data, id) {
  return (data.orders || []).find((item) => item.id === id || item.orderId === id || item.awb === id);
}

function upsertManualShipment(data, order, patch = {}) {
  const current = (data.manualShipments || []).find((item) => item.orderId === order.id);
  const next = {
    id: current?.id || `manual-shipment-${crypto.randomUUID()}`,
    orderId: order.id,
    ...current,
    ...patch,
    createdAt: current?.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
  data.manualShipments = [next, ...(data.manualShipments || []).filter((item) => item.orderId !== order.id)];
  return next;
}

app.get("/health", (_req, res) => res.json({ ok: true }));

function localTrackingResult(order, data) {
  const events = (data.trackingEvents || [])
    .filter((event) => String(event.orderId) === String(order.id) || (order.awb && String(event.awb) === String(order.awb)))
    .map((event) => ({
      statusText: event.statusText || null,
      statusCode: event.statusCode || null,
      location: event.location || null,
      remarks: event.remarks || null,
      timestamp: event.eventTimestamp || event.createdAt || null,
    }));
  if (!events.length) {
    events.push({
      statusText: order.status || "Booked",
      statusCode: order.status || "booked",
      location: null,
      remarks: null,
      timestamp: order.updatedAt || order.createdAt || null,
    });
  }
  return {
    found: true,
    awb: order.awb || null,
    orderId: order.orderId || order.id || null,
    status: order.status || null,
    courierStatus: events[0]?.statusText || null,
    courier: order.courierName || order.serviceProvider || null,
    origin: null,
    destination: order.deliveryAddress?.city || null,
    weightKg: toNumber(order.chargeableWeight || order.weight) > 100
      ? toNumber(order.chargeableWeight || order.weight) / 1000
      : toNumber(order.chargeableWeight || order.weight) || null,
    events,
  };
}

async function liveTrackCourierEvents(order) {
  const courier = resolveTrackCourier(order?.courierName) || resolveTrackCourier(order?.serviceProvider);
  const trackingNumber = String(order?.awb || "").trim();
  if (!TRACKCOURIER_API_KEY || !courier || !trackingNumber) return null;
  try {
    const upstream = await axios.get(`${TRACKCOURIER_BASE_URL}/track`, {
      params: { courier, tracking_number: trackingNumber },
      headers: { "X-API-Key": TRACKCOURIER_API_KEY, Accept: "application/json" },
      timeout: 60_000,
    });
    const courierDetails = TRACKCOURIER_COURIERS.find((item) => item.slug === courier);
    const normalized = normalizeTrackCourierResponse(upstream.data, {
      trackingNumber,
      orderId: order.id,
      courier,
      courierName: courierDetails?.name,
      destination: order.deliveryAddress?.city || null,
    });
    const events = toInternalTrackingEvents(normalized, { trackingNumber, orderId: order.id });
    return events.length ? events : null;
  } catch {
    // Keep saved/provider tracking available during an upstream outage or quota issue.
    return null;
  }
}

app.get("/api/track/couriers", (_req, res) => {
  res.json({ couriers: TRACKCOURIER_COURIERS });
});

app.get("/api/track", async (req, res, next) => {
  try {
    const query = String(req.query.q || "").trim();
    if (!query) return res.status(400).json({ found: false, message: "Enter an AWB number or Order ID." });
    if (query.length > 128) return res.status(400).json({ found: false, message: "Tracking number is too long." });

    const data = readData();
    const order = (data.orders || []).find((item) => (
      [item.id, item.orderId, item.providerOrderId, item.awb].some((value) => value && String(value).toLowerCase() === query.toLowerCase())
    ));
    const requestedCourier = resolveTrackCourier(req.query.courier);
    if (req.query.courier && !requestedCourier) {
      return res.status(400).json({ found: false, message: "Select a supported courier." });
    }
    const courier = requestedCourier || resolveTrackCourier(order?.courierName) || resolveTrackCourier(order?.serviceProvider);
    const trackingNumber = String(order?.awb || query).trim();

    if (!courier || !trackingNumber || !TRACKCOURIER_API_KEY) {
      if (order) return res.json(localTrackingResult(order, data));
      if (!courier) return res.status(400).json({ found: false, message: "Select the courier for this AWB number." });
      return res.status(503).json({ found: false, message: "Live courier tracking is not configured yet." });
    }

    const upstream = await axios.get(`${TRACKCOURIER_BASE_URL}/track`, {
      params: { courier, tracking_number: trackingNumber },
      headers: { "X-API-Key": TRACKCOURIER_API_KEY, Accept: "application/json" },
      timeout: 60_000,
    });
    const courierDetails = TRACKCOURIER_COURIERS.find((item) => item.slug === courier);
    return res.json(normalizeTrackCourierResponse(upstream.data, {
      trackingNumber,
      orderId: order?.orderId || order?.id || null,
      courier,
      courierName: courierDetails?.name,
      destination: order?.deliveryAddress?.city || null,
      weightKg: order
        ? (toNumber(order.chargeableWeight || order.weight) > 100
          ? toNumber(order.chargeableWeight || order.weight) / 1000
          : toNumber(order.chargeableWeight || order.weight) || null)
        : null,
    }));
  } catch (err) {
    if (axios.isAxiosError(err)) {
      const status = Number(err.response?.status || 502);
      const upstreamMessage = err.response?.data?.error?.message || err.response?.data?.message || err.response?.data?.error;
      if (status === 401) return res.status(503).json({ found: false, message: "Live courier tracking credentials are invalid." });
      if (status === 402) return res.status(503).json({ found: false, message: "Live courier tracking quota is exhausted." });
      if (status === 404) return res.status(404).json({ found: false, message: "Courier or shipment not found." });
      return res.status(status >= 400 && status < 500 ? status : 502).json({
        found: false,
        message: typeof upstreamMessage === "string" ? upstreamMessage : "The courier tracking service is temporarily unavailable.",
      });
    }
    return next(err);
  }
});

app.get("/api/health/config", (_req, res) => {
  res.json({ ok: true, config: providerConfigStatus() });
});

app.get("/api/storage/config", (_req, res) => {
  res.json({
    ok: true,
    storage: {
      provider: "cloudflare-r2",
      configured: r2Configured(),
      bucket: R2_BUCKET || null,
      prefix: R2_PREFIX || null,
    },
  });
});

app.get("/api/files/:id", sendStoredFile);

app.post("/api/storage/upload", upload.single("file"), async (req, res, next) => {
  try {
    const data = ensureFileStore(readData());
    const category = req.body?.category || "general";
    const file = await storeUploadedFile(data, req.file, {
      category,
      extra: {
        ownerType: req.body?.ownerType || "logicorp",
        ownerId: req.body?.ownerId || null,
        purpose: req.body?.purpose || category,
      },
    });
    writeData(data);
    res.json({ success: true, file });
  } catch (err) {
    next(err);
  }
});

app.get("/api/health/provider", async (_req, res) => {
  try {
    const stats = await providerRequest("get", "/api/statistics");
    res.json({
      ok: true,
      provider: "teampafex",
      status: stats.status ?? true,
      wallet: stats.user_wallet,
      counts: {
        processing: stats.processing,
        manifested: stats.manifested,
        inTransit: stats.in_transit,
        pending: stats.pending,
        outForDelivery: stats.out_for_delivery,
        delivered: stats.delivered,
        completed: stats.completed,
        cancelled: stats.cancelled,
        rtoInTransit: stats.rto_in_transit,
        rtoDelivered: stats.rto_delivered,
      },
      message: stats.msg,
    });
  } catch (err) {
    res.status(err.status || 502).json({
      ok: false,
      provider: "teampafex",
      error: err.message || "Courier provider health check failed",
    });
  }
});

app.get("/api/health/provider/orders", async (_req, res) => {
  try {
    const { endpoint, raw, orders, attempts } = await providerOrdersRequest();
    const arrays = providerOrderArrays(raw).sort((a, b) => b.length - a.length);
    res.json({
      ok: true,
      endpoint,
      attempts,
      topLevelKeys: raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw) : [],
      arrayLengths: arrays.map((items) => items.length).slice(0, 5),
      parsedCount: orders.length,
      firstOrder: orders[0] ? redactedProviderDebug(orders[0]) : null,
      message: messageFromProviderData(raw),
    });
  } catch (err) {
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "Courier provider orders check failed",
      attempts: err.providerOrderAttempts || [],
    });
  }
});

app.get("/api/health/shadowfax", (_req, res) => {
  const data = ensureProviderCredentialsSeed(readData());
  const credentials = effectiveShadowfaxCredentialValues(data, "b2c");
  res.json({
    ok: true,
    provider: "shadowfax",
    configured: Boolean(credentials.apiToken || credentials.token),
    baseUrl: normalizeBaseUrl(credentials.baseUrl),
    webhookConfigured: Boolean(credentials.webhookSecret),
  });
});

app.post("/api/auth/send-otp", async (req, res, next) => {
  try {
    const identifier = normalizeIdentifier(req.body?.identifier);
    if (!isEmail(identifier)) {
      return res.status(400).json({ error: "Enter a valid email address to receive OTP." });
    }
    const data = readData();
    const code = generateOtp();
    const existingUsers = Array.isArray(data.authUsers) ? data.authUsers : [];
    const isNewUser = !existingUsers.some((user) => normalizeIdentifier(user.email) === identifier);
    data.authOtps = [
      {
        identifier,
        code,
        expiresAt: Date.now() + OTP_TTL_MS,
        createdAt: nowIso(),
      },
      ...(data.authOtps || []).filter((otp) => normalizeIdentifier(otp.identifier) !== identifier && Number(otp.expiresAt) > Date.now()),
    ].slice(0, 100);
    writeData(data);
    await sendAppMail({
      to: identifier,
      subject: "Your Logicorp OTP",
      text: `Your Logicorp OTP is ${code}. It expires in 10 minutes.`,
      html: otpEmailHtml(code),
    });
    return res.json({ isNewUser });
  } catch (err) {
    return next(err);
  }
});

app.post("/api/auth/verify-otp", (req, res) => {
  const identifier = normalizeIdentifier(req.body?.identifier);
  const code = String(req.body?.code || "").trim();
  if (!isEmail(identifier) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: "Valid email and 6-digit OTP are required." });
  }
  const data = readData();
  const now = Date.now();
  const otp = (data.authOtps || []).find((item) => (
    normalizeIdentifier(item.identifier) === identifier &&
    String(item.code) === code &&
    Number(item.expiresAt) > now
  ));
  if (!otp) return res.status(400).json({ error: "Invalid or expired OTP." });

  const users = Array.isArray(data.authUsers) ? data.authUsers : [];
  const existing = users.find((user) => normalizeIdentifier(user.email) === identifier);
  const isNewUser = !existing;
  const user = existing || defaultAuthUser(identifier);
  const updatedUser = { ...user, email: identifier, isVerified: true, updatedAt: nowIso() };
  data.authUsers = [updatedUser, ...users.filter((item) => item.id !== updatedUser.id)];
  data.authOtps = (data.authOtps || []).filter((item) => normalizeIdentifier(item.identifier) !== identifier);
  writeData(data);
  return res.json({ user: updatedUser, isNewUser });
});

app.post("/api/auth/onboarding", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const users = authUsers(data);
  const firstName = typeof req.body?.firstName === "string" ? req.body.firstName.trim() : user.firstName;
  const lastName = typeof req.body?.lastName === "string" ? req.body.lastName.trim() : user.lastName;
  const email = normalizeIdentifier(req.body?.email || user.email);
  const phone = typeof req.body?.phone === "string" && req.body.phone.trim() ? req.body.phone.trim() : user.phone;
  const businessName = typeof req.body?.businessName === "string" ? req.body.businessName.trim() : user.businessName;
  const name = [firstName, lastName].filter(Boolean).join(" ").trim() || user.name || (email ? email.split("@")[0] : null);
  const updatedUser = {
    ...user,
    firstName,
    lastName,
    name,
    email: email || user.email,
    phone: phone || null,
    businessName: businessName || user.businessName,
    pincode: typeof req.body?.pincode === "string" ? req.body.pincode.trim() : user.pincode,
    sellsOn: Array.isArray(req.body?.sellsOn) ? req.body.sellsOn : user.sellsOn,
    monthlyShipmentVolume: typeof req.body?.monthlyShipmentVolume === "string" ? req.body.monthlyShipmentVolume : user.monthlyShipmentVolume,
    integrationsOfInterest: Array.isArray(req.body?.integrationsOfInterest) ? req.body.integrationsOfInterest : user.integrationsOfInterest,
    isVerified: true,
    onboardingComplete: true,
    updatedAt: nowIso(),
  };
  data.authUsers = [updatedUser, ...users.filter((item) => item.id !== updatedUser.id)];
  writeData(data);
  return res.json({ user: updatedUser });
});

app.get("/api/kyc", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  res.json({ success: true, kyc: kycForUser(data, user) });
});

app.post("/api/kyc", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const current = kycForUser(data, user);
  const kyc = setKycForUser(data, user, {
    ...current,
    ...req.body,
    status: "pending",
  });
  writeData(data);
  res.json({ success: true, kyc });
});

app.post("/api/kyc/upload", upload.single("document"), async (req, res, next) => {
  try {
    const documentKeys = [
      "selfie",
      "panCard",
      "aadhaar",
      "cancelledCheque",
      "boardResolution",
      "partnershipDeed",
      "llpAgreement",
      "companyAddressProof",
      "businessPan",
      "gstCertificate",
    ];
    const documentKey = String(req.body?.documentKey || "");
    if (!documentKeys.includes(documentKey)) {
      return res.status(400).json({ success: false, error: "Invalid KYC document type." });
    }

    const data = readData();
    const user = userFromRequest(req, data);
    const current = kycForUser(data, user);
    const file = await storeUploadedFile(data, req.file, {
      category: `kyc/${documentKey}`,
      extra: {
        ownerType: "kyc",
        ownerId: current.id,
        documentKey,
      },
    });
    const kyc = setKycForUser(data, user, {
      ...current,
      [documentKey]: {
        url: file.url,
        status: "pending",
        mime: file.mime,
        fileId: file.id,
        fileName: file.originalName,
        uploadedAt: file.createdAt,
      },
    });
    writeData(data);
    res.json({ success: true, kyc, file });
  } catch (err) {
    next(err);
  }
});

app.get("/api/kyc/document/:documentKey/:fileName", async (req, res, next) => {
  try {
    const data = ensureFileStore(readData());
    const user = userFromRequest(req, data);
    const kyc = kycForUser(data, user);
    const fileId = kyc?.[req.params.documentKey]?.fileId;
    if (!fileId) return res.status(404).json({ error: "Document not found" });
    req.params.id = fileId;
    return sendStoredFile(req, res, next);
  } catch (err) {
    return next(err);
  }
});

app.get("/api/pickup-addresses", (req, res) => {
  const data = ensurePickupSeed(readData());
  const requestUser = userFromRequest(req, data);
  res.json({ addresses: data.pickupAddresses.filter((item) => item.userId === requestUser.id) });
});

app.post("/api/pickup-addresses", async (req, res, next) => {
  try {
    const data = ensurePickupSeed(readData());
    const requestUser = userFromRequest(req, data);
    const address = {
      ...req.body,
      id: `pickup-${Date.now()}`,
      userId: requestUser.id,
      isPrimary: !data.pickupAddresses.some((item) => item.userId === requestUser.id),
      addressType: "pickup",
      isActive: true,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    const result = await providerRequest("post", "/api/register_pickup_address", pickupRegistrationPayload(address), "b2c");
    address.providerPickupAddressId = String(result.pickup_address_id || address.id);
    data.pickupAddresses = [address, ...data.pickupAddresses];
    writeData(data);
    res.json({ message: "Pickup address created successfully", address });
  } catch (err) {
    next(err);
  }
});

app.post("/api/rates/available", async (req, res) => {
  const requestData = readData();
  const requestUser = userFromRequest(req, requestData);
  const rateParams = { ...req.body, plan: requestUser.plan || req.body?.plan || "basic" };
  const adminRates = b2cRatesFromAdminPricing(rateParams);
  try {
    const providerRates = await shippingRates(rateParams, "B2C");
    res.json({ success: true, data: bookableB2cRates(providerRates, adminRates, rateParams) });
  } catch {
    res.json({ success: true, data: adminRates.length ? adminRates : fallbackB2cRates(rateParams) });
  }
});

app.post("/api/rates/b2b/available", async (req, res) => {
  try {
    const data = await shippingRates(req.body, "B2B");
    const mapped = data.map((item) => ({
      ...item,
      zone: { originCode: req.body.origin, originName: req.body.origin, destinationCode: req.body.destination, destinationName: req.body.destination },
      billableWeight: item.chargeableWeight / 1000,
      packages: req.body.packages || [],
      rate: {
        baseFreight: item.rate.freightCharge,
        overheads: [{ code: "GST", name: "GST", type: "fixed", amount: item.rate.otherCharges }],
        rtoRate: item.rate.rto,
        total: item.rate.totalCharge,
        billableWeight: item.chargeableWeight / 1000,
        packages: req.body.packages || [],
      },
    }));
    res.json({ success: true, data: mapped.length ? mapped : fallbackB2bRates(req.body) });
  } catch {
    res.json({ success: true, data: fallbackB2bRates(req.body) });
  }
});

async function createOrderForUser(rawPayload, requestUser, requestData = readData(), orderMeta = {}) {
    const orderPayload = normalizeOrderCreatePayload(rawPayload);
    const selectedCourierId = normalizeCourierId(orderPayload.courierId);
    if (selectedCourierId.startsWith("manual-courier-")) {
      const data = ensureManualCourierStore(requestData);
      const courier = data.manualCouriers.find((item) => item.id === selectedCourierId);
      const rawWeight = toNumber(orderPayload.chargeableWeight || orderPayload.weight);
      const weightKg = rawWeight > 100 ? rawWeight / 1000 : rawWeight;
      const unavailableReason = manualCourierUnavailableReason(courier, {
        orderType: orderPayload.orderType,
        paymentType: orderPayload.paymentType,
        pincode: orderPayload.pincode,
        weightKg,
      });
      if (unavailableReason) throw Object.assign(new Error(unavailableReason), { status: 400 });

      const localAwb = `LC${Date.now().toString().slice(-10)}${Math.floor(Math.random() * 90 + 10)}`;
      const rateBreakdown = calculateManualCourierRate(courier, {
        ...orderPayload,
        userId: requestUser.id,
        deliveryAddress: { country: "India", pincode: orderPayload.pincode },
      });
      const rate = {
        ...(orderPayload.rate || {}),
        forward: rateBreakdown.baseCharge + rateBreakdown.additionalCharge,
        freightCharge: rateBreakdown.baseCharge + rateBreakdown.additionalCharge,
        codCharges: rateBreakdown.codCharge,
        otherCharges: rateBreakdown.gst,
        rto: rateBreakdown.rtoRate,
        totalCharge: rateBreakdown.total,
      };
      const order = {
        ...orderFromPayload({ ...orderPayload, courierId: courier.id, courierName: courier.name, rate }, {}, orderPayload.pickupAddressId, {
          serviceProvider: "manual",
          courierName: courier.name,
          awb: localAwb,
        }),
        userId: requestUser.id,
        ...orderMeta,
      };
      upsertManualShipment(data, order, {
        courierId: courier.id,
        localAwb,
        fulfilmentMode: "manual",
        bookedAt: order.createdAt,
        rateBreakdown,
        freight: rateBreakdown.total,
        walletDebit: rateBreakdown.total,
      });
      data.trackingEvents = [{
        id: `manual-event-${crypto.randomUUID()}`,
        orderId: order.id,
        awb: localAwb,
        statusCode: "booked",
        statusText: "Shipment booked",
        location: "",
        remarks: `Booked with ${courier.name}`,
        source: "manual_courier",
        eventTimestamp: order.createdAt,
        createdAt: order.createdAt,
      }, ...(data.trackingEvents || [])].slice(0, 2000);
      data.orders = [order, ...(data.orders || []).filter((item) => item.id !== order.id)];
      writeData(data);
      return { order };
    }
    if (isShadowfaxCourierSelection(orderPayload)) {
      const { result, pickupAddressId } = await createShadowfaxOrder(orderPayload);
      const order = { ...orderFromPayload(orderPayload, result, pickupAddressId, {
        serviceProvider: "shadowfax",
        courierName: "Shadowfax",
      }), userId: requestUser.id, ...orderMeta };
      const data = readData();
      data.orders = [order, ...data.orders.filter((item) => item.id !== order.id)];
      writeData(data);
      return { order };
    }

    const providerAddressIds = await resolveProviderAddressIds(orderPayload.pickupAddressId, orderPayload.orderType);
    const deliveryPartnerId = await resolveDeliveryPartnerId(orderPayload.courierId, orderPayload.courierName, orderPayload.orderType);
    await assertBookableB2cCourier(orderPayload, deliveryPartnerId);
    const providerPayload = providerCreatePayload(orderPayload, providerAddressIds, deliveryPartnerId);
    const providerResult = await createProviderOrder(providerPayload, orderPayload.orderType);
    if (!providerSucceeded(providerResult)) {
      const reconciled = await findProviderOrderByInvoice(providerPayload.invoice_number, orderPayload.orderType).catch(() => null);
      if (!reconciled) {
        const message = messageFromProviderData(providerResult) || "Teampafex order creation failed";
        throw Object.assign(new Error(message), { status: 400, providerData: providerResult });
      }
      const order = { ...orderFromPayload(orderPayload, reconciled, providerAddressIds.pickupAddressId), userId: requestUser.id, ...orderMeta };
      const data = readData();
      data.orders = [order, ...data.orders.filter((item) => item.id !== order.id)];
      writeData(data);
      return { order, warning: "Teampafex returned a failed response, but the order was found and saved locally." };
    }
    const order = { ...orderFromPayload(orderPayload, providerResult, providerAddressIds.pickupAddressId), userId: requestUser.id, ...orderMeta };
    const data = readData();
    data.orders = [order, ...data.orders.filter((item) => item.id !== order.id)];
    writeData(data);
    return { order };
}

app.post("/api/orders", async (req, res, next) => {
  try {
    const requestData = readData();
    const requestUser = userFromRequest(req, requestData);
    res.json(await createOrderForUser(req.body, requestUser, requestData));
  } catch (err) {
    next(err);
  }
});

app.get("/api/dashboard/home", async (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const orders = ordersForUser(await currentOrders(), user);
  res.json(buildHomeDashboard(orders, user, data));
});

app.get("/api/dashboard/summary", async (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const orders = ordersForUser(await currentOrders(), user);
  res.json(buildSellerDashboard(orders, req.query, { user, kyc: kycForUser(data, user) }));
});

app.get("/api/orders", async (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const orders = ordersForUser(await currentOrders(), user);
  res.json(listResponse(orders, req.query));
});

app.get("/api/orders/courier-options", async (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const orders = ordersForUser(await currentOrders(), user);
  const filtered = req.query.orderType ? orders.filter((order) => order.orderType === req.query.orderType) : orders;
  const couriers = Object.values(filtered.reduce((acc, order) => {
    const id = String(order.courierId || order.serviceProvider || "");
    if (!id) return acc;
    acc[id] = { id, name: order.courierName || order.serviceProvider || id };
    return acc;
  }, {}));
  res.json({ couriers });
});

app.get("/api/orders/:id/label", (req, res) => {
  const data = readData();
  const order = findOrderForRequest(req, data);
  if (!order) return res.status(404).json({ error: "Order not found" });
  const documentOrder = orderWithDocumentContext(order, data);
  return sendPdfBuffer(
    res,
    `label-${order.awb || order.orderId || order.id}.pdf`,
    makePdf([labelPageOps(documentOrder)]),
  );
});

app.get("/api/orders/:id/invoice", (req, res) => {
  const data = readData();
  const order = findOrderForRequest(req, data);
  if (!order) return res.status(404).json({ error: "Order not found" });
  const documentOrder = orderWithDocumentContext(order, data);
  return sendPdfBuffer(
    res,
    `invoice-${order.orderId || order.id}.pdf`,
    makePdf([invoicePageOps(documentOrder)]),
  );
});

app.post("/api/orders/bulk-labels", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const ids = Array.isArray(req.body?.orderIds) ? req.body.orderIds.map(String) : [];
  const orders = ordersForUser(data.orders || [], user).filter((order) => (
    ids.includes(String(order.id)) || ids.includes(String(order.orderId)) || ids.includes(String(order.providerOrderId))
  ));
  if (!orders.length) return res.status(404).json({ error: "No matching orders found" });
  return sendPdfBuffer(
    res,
    `labels-${orders.length}.pdf`,
    makePdf(orders.map((order, index) => labelPageOps(orderWithDocumentContext(order, data), `Label ${index + 1} of ${orders.length}`))),
  );
});

app.post("/api/orders/manifest", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const ids = Array.isArray(req.body?.orderIds) ? req.body.orderIds.map(String) : [];
  const orders = ordersForUser(data.orders || [], user).filter((order) => (
    ids.includes(String(order.id)) || ids.includes(String(order.orderId)) || ids.includes(String(order.providerOrderId))
  ));
  if (!orders.length) return res.status(404).json({ error: "No matching orders found" });
  return sendPdfBuffer(
    res,
    `manifest-${orders.length}.pdf`,
    makePdf([manifestPageOps(orders)]),
  );
});

app.post("/api/orders/manifest-orders", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const ids = Array.isArray(req.body?.orderIds) ? req.body.orderIds.map(String) : [];
  const now = nowIso();
  let processed = 0;
  data.orders = (data.orders || []).map((order) => {
    const belongsToUser = ordersForUser([order], user).length > 0;
    const selected = ids.includes(String(order.id)) || ids.includes(String(order.orderId)) || ids.includes(String(order.providerOrderId));
    if (!belongsToUser || !selected) return order;
    processed += 1;
    return {
      ...order,
      status: order.status === "created" ? "pickup_initiated" : order.status,
      manifestUrl: order.manifestUrl || `/api/orders/manifest?orderId=${encodeURIComponent(order.id)}`,
      shippedAt: order.shippedAt || now,
      updatedAt: now,
    };
  });
  writeData(data);
  return res.json({ ordersProcessed: processed, errors: [], warnings: [] });
});

app.post("/api/orders/:id/cancel", async (req, res, next) => {
  try {
    const data = readData();
    const order = (data.orders || []).find((item) => item.id === req.params.id || item.orderId === req.params.id || item.providerOrderId === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.status !== "cancelled") {
      await cancelProviderOrder(order, req.body?.reason);
    }
    const updated = { ...order, status: "cancelled", cancelledAt: order.cancelledAt || nowIso(), updatedAt: nowIso() };
    data.orders = [updated, ...(data.orders || []).filter((item) => item.id !== order.id)];
    writeData(data);
    return res.json({ order: updated });
  } catch (err) {
    return next(err);
  }
});

app.get("/api/orders/:id/tracking", async (req, res, next) => {
  try {
    const data = readData();
    const order = (data.orders || []).find((item) => item.id === req.params.id || item.orderId === req.params.id || item.providerOrderId === req.params.id || item.awb === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.serviceProvider === "shadowfax") {
      const tracking = await shadowfaxTracking(order);
      const updated = mergeShadowfaxTracking(order, tracking);
      data.orders = [updated, ...(data.orders || []).filter((item) => item.id !== order.id)];
      data.trackingEvents = [
        ...(tracking.events || []),
        ...(data.trackingEvents || []).filter((event) => String(event.orderId) !== String(order.id) && String(event.awb) !== String(order.awb)),
      ];
      writeData(data);
      return res.json(tracking.events);
    }
    const liveEvents = await liveTrackCourierEvents(order);
    if (liveEvents) return res.json(liveEvents);
    const savedEvents = (data.trackingEvents || []).filter((event) => (
      String(event.orderId) === String(order.id) || String(event.awb) === String(order.awb)
    ));
    if (savedEvents.length) return res.json(savedEvents);
    return res.json([{
      id: `${order.id}-created`,
      orderId: order.id,
      awb: order.awb || "",
      statusCode: order.status,
      statusText: order.status,
      source: order.serviceProvider || "logicorp",
      createdAt: order.updatedAt || order.createdAt || nowIso(),
    }]);
  } catch (err) {
    return next(err);
  }
});

app.get("/api/orders/:id", (req, res) => {
  const order = (readData().orders || []).find((item) => item.id === req.params.id || item.orderId === req.params.id || item.providerOrderId === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });
  return res.json({ order });
});

app.get("/api/wallet/balance", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  const wallet = walletForUser(user.id, data);
  res.json({ balance: wallet.balance, currency: wallet.currency });
});

app.get("/api/wallet/transactions", (req, res) => {
  const data = readData();
  const user = userFromRequest(req, data);
  res.json(walletTransactionsResponse(user.id, req.query));
});

app.post("/api/wallet/recharge/create-order", (req, res) => {
  const amount = round(toNumber(req.body?.amount));
  if (amount <= 0) return res.status(400).json({ error: "Recharge amount must be greater than zero" });
  return res.json({
    orderId: `demo_order_${Date.now()}`,
    amount,
    currency: "INR",
    keyId: "",
  });
});

app.post("/api/wallet/recharge/verify", (req, res, next) => {
  try {
    const amount = round(toNumber(req.body?.amount || req.body?.razorpaySignature));
    const data = readData();
    const user = userFromRequest(req, data);
    const result = amount > 0
      ? adjustWallet(user.id, { type: "credit", amount, reason: "wallet_recharge", notes: "Wallet recharge verified" })
      : { wallet: walletForUser(user.id, data) };
    return res.json({
      message: amount > 0 ? "Wallet recharged" : "Wallet balance unchanged",
      balance: result.wallet.balance,
      creditedAmount: amount > 0 ? amount : 0,
    });
  } catch (err) {
    return next(err);
  }
});

app.get("/api/rates/rate-card", (_req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const plan = defaultSeller().plan || "basic";
  res.json({
    plan,
    pricing: (data.b2cPricing || []).filter((item) => item.plan === plan),
  });
});

app.get("/api/admin/plans", (req, res) => {
  res.json(plansResponse(req.query));
});

app.post("/api/admin/plans", (req, res) => {
  const data = ensurePlansSeed(readData());
  const name = String(req.body?.name || "").trim();
  const slug = cleanPlanSlug(req.body?.slug || name);
  if (!name) return res.status(400).json({ error: "Plan name is required" });
  if (!slug) return res.status(400).json({ error: "Enter a valid plan slug" });
  if ((data.plans || []).some((plan) => plan.slug === slug)) return res.status(409).json({ error: "A plan with this slug already exists" });
  const now = nowIso();
  const plan = {
    id: `plan-${slug}-${Date.now()}`,
    name,
    slug,
    description: String(req.body?.description || "").trim(),
    sortOrder: Math.max(0, Number(req.body?.sortOrder ?? data.plans.length + 1) || 0),
    isDefault: false,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  data.plans.push(plan);
  writeData(data);
  return res.status(201).json({ message: "Plan created", plan });
});

app.put("/api/admin/plans/:id", (req, res) => {
  const data = ensurePlansSeed(readData());
  const current = (data.plans || []).find((plan) => plan.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Plan not found" });
  const name = req.body?.name === undefined ? current.name : String(req.body.name).trim();
  if (!name) return res.status(400).json({ error: "Plan name is required" });
  const updated = {
    ...current,
    name,
    description: req.body?.description === undefined ? current.description : String(req.body.description).trim(),
    sortOrder: req.body?.sortOrder === undefined ? current.sortOrder : Math.max(0, Number(req.body.sortOrder) || 0),
    isDefault: req.body?.isDefault === undefined ? current.isDefault : Boolean(req.body.isDefault),
    updatedAt: nowIso(),
  };
  data.plans = data.plans.map((plan) => {
    if (plan.id === current.id) return updated;
    return updated.isDefault ? { ...plan, isDefault: false, updatedAt: nowIso() } : plan;
  });
  writeData(data);
  return res.json({ message: "Plan updated", plan: updated });
});

app.patch("/api/admin/plans/:id/toggle", (req, res) => {
  const data = ensurePlansSeed(readData());
  const current = (data.plans || []).find((plan) => plan.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Plan not found" });
  if (current.isDefault && current.isActive) return res.status(400).json({ error: "Default plan cannot be deactivated" });
  const plan = { ...current, isActive: !current.isActive, updatedAt: nowIso() };
  data.plans = data.plans.map((item) => item.id === plan.id ? plan : item);
  writeData(data);
  return res.json({ message: "Plan updated", plan });
});

app.delete("/api/admin/plans/:id", (req, res) => {
  const data = ensurePlansSeed(readData());
  const current = (data.plans || []).find((plan) => plan.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Plan not found" });
  if (current.isDefault) return res.status(400).json({ error: "Default plan cannot be deleted" });
  const assigned = allSellers(data).some((seller) => seller.plan === current.slug);
  if (assigned) return res.status(409).json({ error: "This plan is assigned to a seller and cannot be deleted" });
  data.plans = data.plans.filter((plan) => plan.id !== current.id);
  data.b2cPricing = (data.b2cPricing || []).filter((pricing) => pricing.plan !== current.slug);
  writeData(data);
  return res.status(204).end();
});

app.get("/api/admin/b2c-zones", (req, res) => {
  res.json(listB2cZonesResponse(req.query));
});

app.post("/api/admin/b2c-zones", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const now = nowIso();
  const zone = {
    id: `b2c-zone-${String(req.body?.code || req.body?.name || Date.now()).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    code: String(req.body?.code || "").trim().toUpperCase(),
    name: String(req.body?.name || "").trim(),
    description: String(req.body?.description || ""),
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  data.b2cZones = [zone, ...(data.b2cZones || [])];
  writeData(data);
  res.json({ zone });
});

app.put("/api/admin/b2c-zones/:id", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const zones = data.b2cZones || [];
  const current = zones.find((zone) => zone.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Zone not found" });
  const updated = {
    ...current,
    ...req.body,
    code: req.body?.code ? String(req.body.code).trim().toUpperCase() : current.code,
    updatedAt: nowIso(),
  };
  data.b2cZones = zones.map((zone) => (zone.id === current.id ? updated : zone));
  data.b2cPricing = (data.b2cPricing || []).map((pricing) => ({
    ...pricing,
    zoneRates: (pricing.zoneRates || []).map((zoneRate) => (
      zoneRate.zone?.id === current.id ? { ...zoneRate, zone: { id: updated.id, name: updated.name, code: updated.code } } : zoneRate
    )),
  }));
  writeData(data);
  return res.json({ zone: updated });
});

app.delete("/api/admin/b2c-zones/:id", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  data.b2cZones = (data.b2cZones || []).filter((zone) => zone.id !== req.params.id);
  data.b2cPricing = (data.b2cPricing || []).map((pricing) => ({
    ...pricing,
    zoneRates: (pricing.zoneRates || []).filter((zoneRate) => zoneRate.zone?.id !== req.params.id),
  }));
  writeData(data);
  res.status(204).end();
});

app.patch("/api/admin/b2c-zones/:id/toggle", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const zones = data.b2cZones || [];
  const current = zones.find((zone) => zone.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Zone not found" });
  const updated = { ...current, isActive: !current.isActive, updatedAt: nowIso() };
  data.b2cZones = zones.map((zone) => (zone.id === current.id ? updated : zone));
  writeData(data);
  res.json({ message: "Zone updated", zone: updated });
});

app.get("/api/admin/b2c-pricing", (req, res) => {
  res.json(listB2cPricingResponse(req.query));
});

app.get("/api/admin/b2c-pricing/courier/:courierId", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const courier = normalizeCourierId(req.params.courierId);
  const matches = (data.b2cPricing || []).filter((item) => (
    normalizeCourierId(item.courier?.id) === courier && (!req.query.plan || item.plan === req.query.plan)
  ));
  res.json({ pricing: req.query.all === "true" ? matches : (matches[0] || null) });
});

app.post("/api/admin/b2c-pricing", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const courier = normalizeCourierId(req.body?.courierId);
  const plan = req.body?.plan || "basic";
  const existing = (data.b2cPricing || []).find((item) => (
    normalizeCourierId(item.courier?.id) === courier && item.plan === plan
  ));
  const next = normalizeB2cPricingPayload(req.body || {}, existing);
  data.b2cPricing = [next, ...(data.b2cPricing || []).filter((item) => item.id !== next.id)];
  writeData(data);
  res.json({ message: "Pricing saved", pricing: next });
});

app.post("/api/admin/b2c-pricing/batch", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  const planRates = req.body?.planRates || {};
  let saved = 0;
  Object.entries(planRates).forEach(([plan, zoneRates]) => {
    const payload = {
      courierId: req.body?.courierId,
      mode: req.body?.mode || "surface",
      otherCharges: req.body?.otherCharges || 0,
      weightSlabs: req.body?.weightSlabs || DEFAULT_B2C_WEIGHT_SLABS,
      plan,
      zoneRates,
    };
    const courier = normalizeCourierId(payload.courierId);
    const existing = (data.b2cPricing || []).find((item) => (
      normalizeCourierId(item.courier?.id) === courier && item.plan === plan
    ));
    const next = normalizeB2cPricingPayload(payload, existing);
    data.b2cPricing = [next, ...(data.b2cPricing || []).filter((item) => item.id !== next.id)];
    saved += 1;
  });
  writeData(data);
  res.json({ message: "Pricing saved", saved });
});

app.delete("/api/admin/b2c-pricing/:id", (req, res) => {
  const data = ensureB2cPricingSeed(readData());
  data.b2cPricing = (data.b2cPricing || []).filter((item) => item.id !== req.params.id);
  writeData(data);
  res.status(204).end();
});

app.get("/api/admin/manual-couriers", (req, res) => {
  res.json(manualCourierResponse(req.query));
});

app.post("/api/admin/manual-couriers", (req, res, next) => {
  try {
    const data = ensureB2cPricingSeed(ensureManualCourierStore(readData()));
    const courier = cleanManualCourierPayload(req.body || {});
    if (data.manualCouriers.some((item) => item.internalCode === courier.internalCode)) {
      return res.status(409).json({ error: "A manual courier with this internal code already exists." });
    }
    data.manualCouriers = [courier, ...data.manualCouriers];
    ensureManualCourierPricingRows(data, courier);
    writeData(data);
    return res.status(201).json({ message: "Manual courier created", courier });
  } catch (err) {
    return next(err);
  }
});

app.patch("/api/admin/manual-couriers/:id", (req, res, next) => {
  try {
    const data = ensureB2cPricingSeed(ensureManualCourierStore(readData()));
    const current = data.manualCouriers.find((item) => item.id === req.params.id);
    if (!current) return res.status(404).json({ error: "Manual courier not found" });
    const courier = cleanManualCourierPayload(req.body || {}, current);
    if (data.manualCouriers.some((item) => item.id !== current.id && item.internalCode === courier.internalCode)) {
      return res.status(409).json({ error: "A manual courier with this internal code already exists." });
    }
    data.manualCouriers = data.manualCouriers.map((item) => item.id === current.id ? courier : item);
    ensureManualCourierPricingRows(data, courier);
    data.b2cPricing = (data.b2cPricing || []).map((pricing) => (
      normalizeCourierId(pricing.courier?.id) === courier.id
        ? { ...pricing, courier: { ...pricing.courier, name: courier.name, serviceProvider: "manual" }, updatedAt: nowIso() }
        : pricing
    ));
    writeData(data);
    return res.json({ message: "Manual courier updated", courier });
  } catch (err) {
    return next(err);
  }
});

app.patch("/api/admin/manual-couriers/:id/toggle", (req, res) => {
  const data = ensureManualCourierStore(readData());
  const current = data.manualCouriers.find((item) => item.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Manual courier not found" });
  const courier = { ...current, isActive: !current.isActive, updatedAt: nowIso() };
  data.manualCouriers = data.manualCouriers.map((item) => item.id === current.id ? courier : item);
  writeData(data);
  return res.json({ message: "Manual courier status updated", courier });
});

app.delete("/api/admin/manual-couriers/:id", (req, res) => {
  const data = ensureManualCourierStore(readData());
  if (!data.manualCouriers.some((item) => item.id === req.params.id)) return res.status(404).json({ error: "Manual courier not found" });
  if (data.manualShipments.some((item) => item.courierId === req.params.id)) {
    return res.status(409).json({ error: "This courier has shipments. Deactivate it instead of deleting it." });
  }
  data.manualCouriers = data.manualCouriers.filter((item) => item.id !== req.params.id);
  data.b2cPricing = (data.b2cPricing || []).filter((item) => normalizeCourierId(item.courier?.id) !== req.params.id);
  writeData(data);
  return res.status(204).end();
});

app.get("/api/admin/manual-shipments", (req, res) => {
  res.json(manualShipmentsResponse(req.query));
});

app.get("/api/admin/manual-shipments/:id", (req, res) => {
  const data = ensureManualCourierStore(readData());
  const order = findManualOrder(data, req.params.id);
  if (!order || !domesticOrder(order)) return res.status(404).json({ error: "Domestic shipment not found" });
  const row = manualShipmentRow(order, data);
  const tracking = (data.trackingEvents || []).filter((item) => String(item.orderId) === String(order.id) || (row.localAwb && String(item.awb) === row.localAwb));
  return res.json({ shipment: row, order, tracking });
});

app.post("/api/admin/manual-shipments/:id/assign", (req, res, next) => {
  try {
    const data = ensureManualCourierStore(readData());
    const order = findManualOrder(data, req.params.id);
    if (!order || !domesticOrder(order)) return res.status(404).json({ error: "Domestic shipment not found" });
    const courier = data.manualCouriers.find((item) => item.id === req.body?.courierId && item.isActive);
    if (!courier) return res.status(400).json({ error: "Select an active manual courier." });
    const pincode = cleanPincode(order.deliveryAddress?.pincode);
    if (!manualCourierCoversPincode(courier, pincode)) return res.status(400).json({ error: `Courier does not cover destination pincode ${pincode || "(missing)"}.` });
    const orderType = String(order.orderType || "B2C").toLowerCase();
    const payment = String(order.paymentType || "prepaid").toLowerCase();
    const weightKg = toNumber(order.chargeableWeight || order.weight) > 100
      ? toNumber(order.chargeableWeight || order.weight) / 1000
      : toNumber(order.chargeableWeight || order.weight);
    if (!courier.serviceTypes.includes(orderType)) return res.status(400).json({ error: `Courier does not support ${orderType.toUpperCase()} shipments.` });
    if (!courier.paymentModes.includes(payment)) return res.status(400).json({ error: `Courier does not support ${payment.toUpperCase()} payments.` });
    if (weightKg && (weightKg < courier.minWeightKg || weightKg > courier.maxWeightKg)) return res.status(400).json({ error: `Shipment weight ${weightKg} kg is outside this courier's limits.` });
    const localAwb = String(req.body?.localAwb || "").trim() || `LC${Date.now().toString().slice(-10)}${Math.floor(Math.random() * 90 + 10)}`;
    const rateBreakdown = calculateManualCourierRate(courier, order);
    const shipment = upsertManualShipment(data, order, {
      courierId: courier.id,
      localAwb,
      fulfilmentMode: "manual",
      bookedAt: nowIso(),
      rateBreakdown,
      freight: rateBreakdown.total,
      walletDebit: rateBreakdown.total,
    });
    const updatedOrder = {
      ...order,
      awb: order.awb || localAwb,
      status: order.status === "created" ? "booked" : order.status,
      rate: { ...(order.rate || {}), freightCharge: rateBreakdown.baseCharge + rateBreakdown.additionalCharge, codCharges: rateBreakdown.codCharge, otherCharges: rateBreakdown.gst, totalCharge: rateBreakdown.total },
      updatedAt: nowIso(),
    };
    data.orders = data.orders.map((item) => item.id === order.id ? updatedOrder : item);
    writeData(data);
    return res.json({ message: "Shipment assigned to manual courier", shipment: manualShipmentRow(updatedOrder, data) });
  } catch (err) {
    return next(err);
  }
});

app.post("/api/admin/manual-shipments/:id/unassign", (req, res) => {
  const data = ensureManualCourierStore(readData());
  const order = findManualOrder(data, req.params.id);
  if (!order || !domesticOrder(order)) return res.status(404).json({ error: "Domestic shipment not found" });
  upsertManualShipment(data, order, { courierId: null, fulfilmentMode: "unassigned" });
  writeData(data);
  return res.json({ message: "Shipment unassigned", shipment: manualShipmentRow(order, data) });
});

app.post("/api/admin/manual-shipments/:id/tracking", (req, res, next) => {
  try {
    const data = ensureManualCourierStore(readData());
    const order = findManualOrder(data, req.params.id);
    if (!order || !domesticOrder(order)) return res.status(404).json({ error: "Domestic shipment not found" });
    const allowed = ["booked", "pickup_initiated", "shipped", "in_transit", "out_for_delivery", "delivered", "ndr", "rto_initiated", "rto_in_transit", "rto_delivered", "cancelled", "lost"];
    const status = String(req.body?.status || "").toLowerCase();
    if (!allowed.includes(status)) return res.status(400).json({ error: "Select a valid tracking status." });
    const shipment = upsertManualShipment(data, order, {});
    const timestamp = req.body?.eventTimestamp ? new Date(req.body.eventTimestamp).toISOString() : nowIso();
    const event = {
      id: `manual-event-${crypto.randomUUID()}`,
      orderId: order.id,
      awb: shipment.localAwb || order.awb || "",
      statusCode: status,
      statusText: String(req.body?.customerMessage || status.replace(/_/g, " ")).trim(),
      location: String(req.body?.location || "").trim(),
      remarks: String(req.body?.remarks || "").trim(),
      source: "admin",
      eventTimestamp: timestamp,
      createdAt: nowIso(),
    };
    data.trackingEvents = [event, ...(data.trackingEvents || [])].slice(0, 2000);
    const updatedOrder = {
      ...order,
      status,
      deliveredAt: status === "delivered" ? order.deliveredAt || timestamp : order.deliveredAt,
      cancelledAt: status === "cancelled" ? order.cancelledAt || timestamp : order.cancelledAt,
      updatedAt: nowIso(),
    };
    data.orders = data.orders.map((item) => item.id === order.id ? updatedOrder : item);
    writeData(data);
    return res.json({ message: "Tracking update published", event, shipment: manualShipmentRow(updatedOrder, data) });
  } catch (err) {
    return next(err);
  }
});

app.post("/api/admin/manual-shipments/:id/provider-booking", (req, res) => {
  const data = ensureManualCourierStore(readData());
  const order = findManualOrder(data, req.params.id);
  if (!order || !domesticOrder(order)) return res.status(404).json({ error: "Domestic shipment not found" });
  const providerName = String(req.body?.providerName || "").trim();
  const providerAwb = String(req.body?.providerAwb || "").trim();
  if (!providerName || !providerAwb) return res.status(400).json({ error: "Provider name and provider AWB are required." });
  upsertManualShipment(data, order, { providerName, providerAwb, fulfilmentMode: "provider_mapped", providerMappedAt: nowIso() });
  writeData(data);
  return res.json({ message: "Integrated provider booking mapped", shipment: manualShipmentRow(order, data) });
});

app.post("/api/admin/manual-shipments/:id/reconcile", (req, res) => {
  const data = ensureManualCourierStore(readData());
  const order = findManualOrder(data, req.params.id);
  if (!order || !domesticOrder(order)) return res.status(404).json({ error: "Domestic shipment not found" });
  const current = (data.manualShipments || []).find((item) => item.orderId === order.id);
  if (!current) return res.status(400).json({ error: "Assign this shipment before reconciling AWBs." });
  const localAwb = String(req.body?.localAwb || current.localAwb || "").trim();
  const providerAwb = String(req.body?.providerAwb || current.providerAwb || "").trim();
  if (!localAwb) return res.status(400).json({ error: "Local AWB is required." });
  upsertManualShipment(data, order, { localAwb, providerAwb, reconciledAt: nowIso(), reconcileNotes: String(req.body?.notes || "").trim() });
  writeData(data);
  return res.json({ message: "AWB reconciliation saved", shipment: manualShipmentRow(order, data) });
});

function approvedAssistedSeller(data, sellerId) {
  const seller = allSellers(data).find((item) => item.id === String(sellerId || ""));
  if (!seller) throw Object.assign(new Error("Seller not found."), { status: 404 });
  if (!seller.isActive || seller.kycStatus !== "approved") {
    throw Object.assign(new Error("Only active, KYC-approved sellers can use assisted booking."), { status: 400 });
  }
  return seller;
}

function warehousesForSeller(data, sellerId) {
  return (ensurePickupSeed(data).pickupAddresses || []).filter((item) => (
    item.userId === sellerId && item.isActive !== false
  ));
}

async function assistedRatesForSeller(seller, payload) {
  const rateParams = { ...payload, orderType: "B2C", plan: seller.plan || "basic" };
  const adminRates = b2cRatesFromAdminPricing(rateParams);
  try {
    const providerRates = await shippingRates(rateParams, "B2C");
    return bookableB2cRates(providerRates, adminRates, rateParams);
  } catch {
    return adminRates.length ? adminRates : fallbackB2cRates(rateParams);
  }
}

app.get("/api/admin/assisted-booking", (req, res) => {
  const data = ensureWalletSeed(ensurePickupSeed(readData()));
  const search = String(req.query.search || "").trim().toLowerCase();
  let sellers = allSellers(data).filter((item) => item.isActive && item.kycStatus === "approved");
  if (search) {
    sellers = sellers.filter((item) => [item.name, item.businessName, item.email, item.phone]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(search)));
  }
  const assistedOrders = (data.orders || []).filter((item) => item.assistedBooking === true);
  const recentCutoff = Date.now() - (7 * 24 * 60 * 60 * 1000);
  return res.json({
    sellers: sellers.map((seller) => ({ ...seller, wallet: walletForUser(seller.id, data) })),
    stats: {
      total: assistedOrders.length,
      recent: assistedOrders.filter((order) => new Date(order.createdAt).getTime() >= recentCutoff).length,
      delivered: assistedOrders.filter((order) => order.status === "delivered").length,
    },
    orders: assistedOrders
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 10),
  });
});

app.get("/api/admin/assisted-booking/sellers/:sellerId/warehouses", (req, res, next) => {
  try {
    const data = ensurePickupSeed(readData());
    const seller = approvedAssistedSeller(data, req.params.sellerId);
    return res.json({ seller, wallet: walletForUser(seller.id, data), addresses: warehousesForSeller(data, seller.id) });
  } catch (err) {
    return next(err);
  }
});

app.post("/api/admin/assisted-booking/rates", async (req, res, next) => {
  try {
    const data = ensurePickupSeed(readData());
    const seller = approvedAssistedSeller(data, req.body?.sellerId);
    const warehouse = warehousesForSeller(data, seller.id).find((item) => item.id === req.body?.pickupAddressId);
    if (!warehouse) throw Object.assign(new Error("Select one of this seller's active warehouses."), { status: 400 });
    const rates = await assistedRatesForSeller(seller, {
      ...req.body,
      origin: warehouse.pincode,
      destination: req.body?.destination,
    });
    return res.json({ success: true, data: rates, sellerPlan: seller.plan, wallet: walletForUser(seller.id, data) });
  } catch (err) {
    return next(err);
  }
});

app.post("/api/admin/assisted-booking/orders", async (req, res, next) => {
  try {
    const data = ensureWalletSeed(ensurePickupSeed(readData()));
    const seller = approvedAssistedSeller(data, req.body?.sellerId);
    const warehouse = warehousesForSeller(data, seller.id).find((item) => item.id === req.body?.pickupAddressId);
    if (!warehouse) throw Object.assign(new Error("Select one of this seller's active warehouses."), { status: 400 });

    const orderPayload = normalizeOrderCreatePayload({
      ...req.body,
      orderId: String(req.body?.orderId || `LGC-${Date.now()}`),
      orderType: "B2C",
      origin: warehouse.pincode,
    });
    const rates = await assistedRatesForSeller(seller, {
      origin: warehouse.pincode,
      destination: orderPayload.pincode,
      weight: orderPayload.weight,
      length: orderPayload.length,
      breadth: orderPayload.breadth,
      height: orderPayload.height,
      paymentType: orderPayload.paymentType,
      orderAmount: orderPayload.orderAmount,
    });
    const selectedRate = rates.find((item) => String(item.courierId) === String(orderPayload.courierId));
    if (!selectedRate) throw Object.assign(new Error("Selected courier is no longer available. Check rates again."), { status: 400 });
    const shippingCharge = round(toNumber(selectedRate.rate?.totalCharge));
    const wallet = walletForUser(seller.id, data);
    if (wallet.balance < shippingCharge) {
      throw Object.assign(new Error(`Insufficient seller wallet balance. Required INR ${shippingCharge.toFixed(2)}, available INR ${wallet.balance.toFixed(2)}.`), { status: 400 });
    }

    const result = await createOrderForUser({
      ...orderPayload,
      courierName: selectedRate.name,
      serviceProvider: selectedRate.serviceProvider,
      rate: selectedRate.rate,
    }, seller, data, {
      assistedBooking: true,
      bookedBy: "admin",
      assistedSellerId: seller.id,
    });
    const debit = shippingCharge > 0
      ? adjustWallet(seller.id, {
        type: "debit",
        amount: shippingCharge,
        reason: "assisted_booking",
        notes: `Shipping charge for ${result.order.orderId}`,
        source: "assisted_booking",
      })
      : { wallet: walletForUser(seller.id), transaction: null };
    return res.json({ ...result, wallet: debit.wallet, walletTransaction: debit.transaction });
  } catch (err) {
    return next(err);
  }
});

app.get("/api/admin/dashboard", async (req, res) => {
  const orders = await currentOrders();
  res.json(buildAdminDashboard(orders, req.query));
});

app.get("/api/admin/orders", async (req, res) => {
  const orders = await currentOrders();
  res.json(listResponse(orders, req.query));
});

app.post("/api/admin/orders/:id/cancel", async (req, res, next) => {
  try {
    const data = readData();
    const order = (data.orders || []).find((item) => item.id === req.params.id || item.orderId === req.params.id || item.providerOrderId === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.status !== "cancelled") {
      await cancelProviderOrder(order, req.body?.reason);
    }
    const updated = { ...order, status: "cancelled", cancelledAt: order.cancelledAt || nowIso(), updatedAt: nowIso() };
    data.orders = [updated, ...(data.orders || []).filter((item) => item.id !== order.id)];
    writeData(data);
    return res.json({ order: updated });
  } catch (err) {
    return next(err);
  }
});

app.get("/api/admin/orders/:id", (req, res) => {
  const order = (readData().orders || []).find((item) => item.id === req.params.id || item.orderId === req.params.id || item.providerOrderId === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });
  return res.json({ order });
});

app.get("/api/admin/orders/:id/tracking", async (req, res, next) => {
  try {
    const data = readData();
    const order = (data.orders || []).find((item) => item.id === req.params.id || item.orderId === req.params.id || item.providerOrderId === req.params.id || item.awb === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.serviceProvider === "shadowfax") {
      const tracking = await shadowfaxTracking(order);
      return res.json(tracking.events);
    }
    const liveEvents = await liveTrackCourierEvents(order);
    if (liveEvents) return res.json(liveEvents);
    return res.json((data.trackingEvents || []).filter((event) => String(event.orderId) === String(order.id) || String(event.awb) === String(order.awb)));
  } catch (err) {
    return next(err);
  }
});

app.post("/api/webhooks/shadowfax", (req, res) => {
  const data = ensureProviderCredentialsSeed(readData());
  const secret = effectiveShadowfaxCredentialValues(data, "b2c").webhookSecret;
  if (secret) {
    const supplied = String(req.get("authorization") || req.get("x-webhook-secret") || "").replace(/^Token\s+/i, "").trim();
    if (supplied !== secret) return res.status(401).json({ ok: false, error: "Invalid webhook secret" });
  }

  const payload = req.body || {};
  const awb = String(payload.awb_number || payload.awb || "");
  const clientOrderId = String(payload.order_id || payload.client_order_id || "");
  const order = (data.orders || []).find((item) =>
    (awb && String(item.awb || "") === awb) ||
    (clientOrderId && String(item.orderId || "") === clientOrderId) ||
    (clientOrderId && String(item.providerOrderId || "") === clientOrderId)
  );
  const event = {
    id: `shadowfax-${awb || clientOrderId || Date.now()}-${payload.event || payload.status || Date.now()}`,
    orderId: order?.id || clientOrderId,
    awb,
    statusCode: mapProviderStatus(payload.event || payload.status) || "processing",
    statusText: String(payload.status || payload.event || ""),
    location: payload.current_location || "",
    remarks: payload.comments || "",
    source: "shadowfax",
    eventTimestamp: payload.event_timestamp || undefined,
    createdAt: payload.event_timestamp || nowIso(),
    riderName: payload.rider_name || undefined,
    riderContact: payload.rider_contact || undefined,
    raw: payload,
  };

  data.trackingEvents = [
    event,
    ...(data.trackingEvents || []).filter((item) => item.id !== event.id),
  ].slice(0, 1000);

  if (order) {
    const nextStatus = mapProviderStatus(payload.event || payload.status) || order.status;
    const updated = {
      ...order,
      awb: awb || order.awb,
      status: nextStatus,
      deliveredAt: nextStatus === "delivered" ? order.deliveredAt || nowIso() : order.deliveredAt,
      cancelledAt: nextStatus === "cancelled" ? order.cancelledAt || nowIso() : order.cancelledAt,
      updatedAt: nowIso(),
    };
    data.orders = [updated, ...(data.orders || []).filter((item) => item.id !== order.id)];
  }

  writeData(data);
  return res.json({ ok: true });
});

app.get("/api/admin/wallets", (req, res) => {
  const data = readData();
  const allWallets = allSellers(data).map((seller) => walletForUser(seller.id, data));
  const wallets = req.query.search
    ? allWallets.filter((item) =>
        [item.userName, item.userEmail, item.userPhone, item.businessName]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(String(req.query.search).toLowerCase())),
      )
    : allWallets;
  res.json({
    wallets,
    pagination: { page: 1, limit: Number(req.query.limit || 20), total: wallets.length, totalPages: 1 },
    stats: {
      totalWallets: wallets.length,
      totalBalance: wallets.reduce((sum, item) => sum + toNumber(item.balance), 0),
      walletsWithBalance: wallets.filter((item) => item.balance !== 0).length,
      walletsEmpty: wallets.filter((item) => item.balance === 0).length,
    },
  });
});

app.get("/api/admin/wallets/:userId", (req, res) => {
  const data = readData();
  if (!allSellers(data).some((seller) => seller.id === req.params.userId)) return res.status(404).json({ error: "Wallet not found" });
  return res.json({ wallet: walletForUser(req.params.userId, data) });
});

app.get("/api/admin/wallets/:userId/transactions", (req, res) => {
  if (!allSellers(readData()).some((seller) => seller.id === req.params.userId)) return res.status(404).json({ error: "Wallet not found" });
  return res.json(walletTransactionsResponse(req.params.userId, req.query));
});

app.post("/api/admin/wallets/:userId/adjust", (req, res, next) => {
  try {
    if (!allSellers(readData()).some((seller) => seller.id === req.params.userId)) return res.status(404).json({ error: "Wallet not found" });
    const result = adjustWallet(req.params.userId, req.body || {});
    return res.json({ message: "Wallet adjusted", wallet: result.wallet, transaction: result.transaction });
  } catch (err) {
    return next(err);
  }
});

app.get("/api/admin/users", (req, res) => {
  let users = allSellers(readData());
  if (req.query.search) {
    const search = String(req.query.search).toLowerCase();
    users = users.filter((user) => [user.name, user.email, user.phone, user.businessName].filter(Boolean).some((value) => String(value).toLowerCase().includes(search)));
  }
  if (req.query.status) {
    const status = String(req.query.status).toLowerCase();
    users = users.filter((user) => {
      if (status === "verified") return user.kycStatus === "approved";
      if (status === "pending") return user.kycStatus === "pending";
      if (status === "not_started" || status === "not_submitted") return user.kycStatus === "not_submitted";
      if (status === "inactive") return !user.isActive;
      if (status === "active") return user.isActive;
      return true;
    });
  }
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.max(1, Number(req.query.limit || 20));
  const kycVerified = users.filter((user) => user.kycStatus === "approved").length;
  const kycPending = users.filter((user) => user.kycStatus === "pending").length;
  const kycNotStarted = users.filter((user) => user.kycStatus === "not_submitted").length;
  const onboarded = users.filter((user) => user.onboardingComplete).length;
  const active = users.filter((user) => user.isActive).length;
  res.json({
    users: users.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: users.length, totalPages: Math.max(1, Math.ceil(users.length / limit)) },
    stats: {
      total: users.length,
      verified: kycVerified,
      onboarded,
      active,
      kycPending,
      kycVerified,
      inactive: users.length - active,
      notOnboarded: users.length - onboarded,
      kycNotStarted,
    },
  });
});

app.get("/api/admin/users/:userId", (req, res) => {
  const user = allSellers(readData()).find((seller) => seller.id === req.params.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user });
});

app.get("/api/admin/users/:userId/kyc", (req, res) => {
  const data = readData();
  const user = allSellers(data).find((seller) => seller.id === req.params.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  const kyc = kycForUser(data, user);
  if (req.params.userId !== kyc.userId) return res.status(404).json({ error: "KYC not found" });
  res.json({ success: true, kyc });
});

app.post("/api/admin/kyc/:id/approve", (req, res) => {
  const data = readData();
  const user = allSellers(data).find((seller) => kycForUser(data, seller).id === req.params.id);
  if (!user) return res.status(404).json({ error: "KYC not found" });
  const kyc = setKycForUser(data, user, { ...kycForUser(data, user), status: "approved" });
  writeData(data);
  res.json({ success: true, kyc });
});

app.post("/api/admin/kyc/:id/document/:key/approve", (req, res) => {
  const data = readData();
  const user = allSellers(data).find((seller) => kycForUser(data, seller).id === req.params.id);
  if (!user) return res.status(404).json({ error: "KYC not found" });
  const current = kycForUser(data, user);
  const document = current[req.params.key];
  if (!document) return res.status(404).json({ error: "Document not found" });
  const kyc = setKycForUser(data, user, {
    ...current,
    [req.params.key]: { ...document, status: "approved" },
  });
  writeData(data);
  res.json({ success: true, kyc });
});

app.get("/api/admin/users/:userId/pickup-addresses", (req, res) => {
  const data = ensurePickupSeed(readData());
  res.json({ addresses: warehousesForSeller(data, req.params.userId) });
});

app.get("/api/admin/locations", async (req, res) => {
  await hydrateServiceabilityLocations();
  res.json(serviceabilityLocationsResponse(req.query));
});

app.post("/api/admin/locations", (req, res, next) => {
  try {
    const data = ensureServiceabilityLocationsSeed(readData());
    const existing = (data.serviceabilityLocations || []).find((location) => location.pincode === cleanPincode(req.body?.pincode));
    const location = serviceabilityLocationFromPayload(req.body || {}, existing);
    data.serviceabilityLocations = [
      location,
      ...(data.serviceabilityLocations || []).filter((item) => item.pincode !== location.pincode),
    ];
    writeData(data);
    return res.json({ message: "Location saved", location });
  } catch (err) {
    return next(err);
  }
});

app.post("/api/admin/locations/import", (req, res, next) => {
  try {
    const incoming = Array.isArray(req.body?.locations) ? req.body.locations : [];
    const data = ensureServiceabilityLocationsSeed(readData());
    const existingByPincode = new Map((data.serviceabilityLocations || []).map((location) => [location.pincode, location]));
    const additions = [];

    incoming.forEach((payload) => {
      const pincode = cleanPincode(payload?.pincode);
      if (existingByPincode.has(pincode)) return;
      const location = serviceabilityLocationFromPayload(payload || {});
      existingByPincode.set(location.pincode, location);
      additions.push(location);
    });

    if (additions.length > 0) {
      data.serviceabilityLocations = [...additions, ...(data.serviceabilityLocations || [])];
      writeData(data);
    }

    return res.json({
      message: "Locations imported",
      inserted: additions.length,
      duplicates: incoming.length - additions.length,
    });
  } catch (err) {
    return next(err);
  }
});

app.delete("/api/admin/locations/:id", (req, res) => {
  const data = ensureServiceabilityLocationsSeed(readData());
  data.serviceabilityLocations = (data.serviceabilityLocations || []).filter((location) => location.id !== req.params.id);
  writeData(data);
  res.status(204).end();
});

app.post("/api/admin/locations/bulk-delete", (req, res) => {
  const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids.map(String) : []);
  const data = ensureServiceabilityLocationsSeed(readData());
  const before = data.serviceabilityLocations || [];
  data.serviceabilityLocations = before.filter((location) => !ids.has(location.id));
  writeData(data);
  res.json({ deletedCount: before.length - data.serviceabilityLocations.length });
});

app.patch("/api/admin/locations/:id/toggle", (req, res) => {
  const data = ensureServiceabilityLocationsSeed(readData());
  const locations = data.serviceabilityLocations || [];
  const current = locations.find((location) => location.id === req.params.id);
  if (!current) return res.status(404).json({ error: "Location not found" });
  const updated = { ...current, isActive: !current.isActive, updatedAt: nowIso() };
  data.serviceabilityLocations = locations.map((location) => (location.id === updated.id ? updated : location));
  writeData(data);
  return res.json({ message: "Location updated", location: updated });
});

app.get("/api/admin/locations/pincode-lookup/:pincode", async (req, res, next) => {
  try {
    const location = await lookupServiceabilityPincode(req.params.pincode);
    return res.json(location);
  } catch (err) {
    return next(err);
  }
});

app.get("/api/admin/couriers", async (req, res) => {
  try {
    const response = await Promise.race([
      adminCouriersResponse(req.query),
      wait(ADMIN_PROVIDER_WAIT_MS).then(() => {
        throw Object.assign(new Error("Courier provider lookup timed out."), { status: 504 });
      }),
    ]);
    const hasShadowfax = response.couriers.some((courier) => courier.serviceProvider === "shadowfax");
    const shadowfaxCourier = { id: SHADOWFAX_FORWARD_COURIER_ID, name: "Shadowfax", serviceProvider: "shadowfax", serviceProviderDisplayName: "Shadowfax", courierType: "delivery", businessType: ["b2c"], isEnabled: true, logo: null, createdAt: "", updatedAt: "" };
    const canIncludeShadowfax =
      !hasShadowfax &&
      (!req.query.businessType || String(req.query.businessType).toLowerCase() === "b2c") &&
      (!req.query.serviceProvider || req.query.serviceProvider === "shadowfax");
    const couriers = canIncludeShadowfax ? [...response.couriers, shadowfaxCourier] : response.couriers;
    return res.json({
      ...response,
      couriers,
      pagination: { ...response.pagination, total: couriers.length, totalPages: Math.max(1, Math.ceil(couriers.length / Number(req.query.limit || 50))) },
      stats: { ...response.stats, total: couriers.length, enabled: couriers.length, delivery: couriers.length },
    });
  } catch {
    const manualCouriers = ensureManualCourierStore(readData()).manualCouriers
      .filter((courier) => courier.isActive && courier.serviceTypes.includes("b2c"))
      .map((courier) => ({ id: courier.id, name: courier.name, serviceProvider: "manual", serviceProviderDisplayName: "Manual Courier", courierType: "delivery", businessType: courier.serviceTypes, isEnabled: true, logo: null, createdAt: courier.createdAt, updatedAt: courier.updatedAt }));
    const couriers = [
      { id: "teampafex:80", name: "DLVY Standard", serviceProvider: "teampafex", serviceProviderDisplayName: "Teampafex", courierType: "delivery", businessType: ["b2c"], isEnabled: true, logo: null, createdAt: "", updatedAt: "" },
      { id: "teampafex:152", name: "Delhivery B2B", serviceProvider: "teampafex", serviceProviderDisplayName: "Teampafex", courierType: "delivery", businessType: ["b2b"], isEnabled: true, logo: null, createdAt: "", updatedAt: "" },
      { id: SHADOWFAX_FORWARD_COURIER_ID, name: "Shadowfax", serviceProvider: "shadowfax", serviceProviderDisplayName: "Shadowfax", courierType: "delivery", businessType: ["b2c"], isEnabled: true, logo: null, createdAt: "", updatedAt: "" },
      ...manualCouriers,
    ];
    res.json({
      couriers,
      pagination: { page: 1, limit: Number(req.query.limit || 50), total: couriers.length, totalPages: 1 },
      stats: { total: couriers.length, enabled: couriers.length, disabled: 0, delivery: couriers.length },
    });
  }
});

app.get("/api/admin/service-providers", (_req, res) => {
  const data = ensureProviderCredentialsSeed(readData());
  const provider = serviceProviderPayload(data.providerCredentials[TEAMPAFEX_PROVIDER_ID]);
  const shadowfaxProvider = shadowfaxServiceProviderPayload(data.providerCredentials[SHADOWFAX_PROVIDER_ID]);
  const providers = [provider, shadowfaxProvider];
  res.json({
    providers,
    stats: {
      total: providers.length,
      active: providers.filter((item) => item.status === "active").length,
      b2cConfigured: providers.filter((item) => item.b2c.configured).length,
    },
    pagination: { page: 1, limit: 50, total: providers.length, totalPages: 1 },
  });
});

app.get("/api/admin/service-providers/:id", (req, res) => {
  const data = ensureProviderCredentialsSeed(readData());
  if (req.params.id === TEAMPAFEX_PROVIDER_ID) {
    return res.json({ provider: serviceProviderPayload(data.providerCredentials[TEAMPAFEX_PROVIDER_ID]) });
  }
  if (req.params.id === SHADOWFAX_PROVIDER_ID) {
    return res.json({ provider: shadowfaxServiceProviderPayload(data.providerCredentials[SHADOWFAX_PROVIDER_ID]) });
  }
  return res.status(404).json({ error: "Service provider not found" });
});

app.get("/api/admin/service-providers/:id/credentials", (req, res) => {
  const data = ensureProviderCredentialsSeed(readData());
  writeData(data);
  if (req.params.id === TEAMPAFEX_PROVIDER_ID) return res.json(redactedCredentials(data.providerCredentials[TEAMPAFEX_PROVIDER_ID]));
  if (req.params.id === SHADOWFAX_PROVIDER_ID) return res.json(redactedCredentials(data.providerCredentials[SHADOWFAX_PROVIDER_ID]));
  return res.status(404).json({ error: "Service provider not found" });
});

app.put("/api/admin/service-providers/:id", (req, res) => {
  const data = ensureProviderCredentialsSeed(readData());
  const providerId = req.params.id;
  const current = data.providerCredentials[providerId];
  if (!current) return res.status(404).json({ error: "Service provider not found" });
  if (typeof req.body?.b2bSameAsB2c === "boolean") {
    current.b2b = {
      ...current.b2b,
      values: req.body.b2bSameAsB2c ? current.b2c.values : current.b2b.values,
      sameAsB2c: req.body.b2bSameAsB2c,
    };
  }
  writeData(data);
  res.json({ message: "Service provider updated" });
});

app.patch("/api/admin/service-providers/:id/credentials", async (req, res, next) => {
  try {
    const type = req.body?.type === "b2b" ? "b2b" : "b2c";
    if (req.params.id === SHADOWFAX_PROVIDER_ID) {
      const credentials = await updateStoredShadowfaxCredentials(type, req.body?.credentials || {});
      return res.json({
        message: "Shadowfax credentials saved",
        credentials: redactedCredentials(credentials),
      });
    }
    if (req.params.id !== TEAMPAFEX_PROVIDER_ID) return res.status(404).json({ error: "Service provider not found" });
    const credentials = await updateStoredProviderCredentials(type, req.body?.credentials || {});
    return res.json({
      message: "Courier credentials verified and JWT token saved",
      credentials: redactedCredentials(credentials),
    });
  } catch (err) {
    next(err);
  }
});

if (fs.existsSync(CLIENT_DIST_DIR)) {
  app.use(express.static(CLIENT_DIST_DIR));
  app.get("*", (req, res, next) => {
    if (req.path === "/health" || req.path.startsWith("/api/")) return next();
    return res.sendFile(path.join(CLIENT_DIST_DIR, "index.html"));
  });
}

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  const body = { error: err.message || "Something went wrong" };
  if (err.providerData && status >= 400 && status < 500) {
    body.providerData = redactedProviderDebug(err.providerData);
  }
  res.status(status).json(body);
});

app.listen(PORT, () => {
  console.log(`Logicorp API listening on ${PORT}`);
});
