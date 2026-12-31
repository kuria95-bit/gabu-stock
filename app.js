// ============================================================
// GABU MTUMBA COLLECTION — STOCK SYSTEM
// Core app logic. Firestore = data. Cloudinary = shoe photos.
// ============================================================

import { firebaseConfig, cloudinaryConfig, shopConfig } from "./config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, addDoc, deleteDoc,
  collection, query, where, orderBy, limit, onSnapshot, getDocs,
  increment, serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

// ---------- On-screen error reporting (so problems are visible on phone) ----------
function showFatalError(message) {
  const el = document.getElementById("content");
  if (el) {
    el.innerHTML = `
      <div style="background:#F3DAD8; border:1px solid #B23A34; color:#B23A34; padding:14px; border-radius:10px; font-family:monospace; font-size:0.8rem; white-space:pre-wrap; word-break:break-word;">
        <strong>Something went wrong:</strong><br/>${message}
      </div>`;
  }
}
window.addEventListener("error", (e) => showFatalError(e.message || String(e.error)));
window.addEventListener("unhandledrejection", (e) => showFatalError(e.reason?.message || String(e.reason)));

let app, auth, db;
try {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
} catch (err) {
  showFatalError("Firebase failed to start: " + err.message);
  throw err;
}

// ---------- Constants ----------

const CAPE_TYPES = [
  { key: "normal", label: "Normal capes", price: 300 },
  { key: "expensive", label: "Expensive normal", price: 350 },
  { key: "standing", label: "Standing capes", price: 350 },
  { key: "round", label: "Round standing", price: 400 }
];
const HANDBAG_TYPES = [{ key: "total", label: "Handbags", price: null }];
const DEFAULT_DAILY_WAGE = 300;
const WAGE_WINDOW_DAYS = 14; // how many recent daily records show in the wages list
const WAGE_START_DATE = "2026-08-17"; // wages only start accruing from this date
const CASH_TRACK_START = "2026-11-10"; // "Cash to send" only counts from this date (sales marked Cash/Paybill)

function paymentLabel(p) { return p === "cash" ? "Cash" : p === "paybill" ? "Paybill" : ""; }

// ---------- Global state ----------

let currentUser = null;
let profile = null;
let activeTab = "overview";
let shoesCache = [];
let capesStock = { normal: 0, expensive: 0, standing: 0, round: 0 };
let handbagsStock = { total: 0 };
let stockDate = ""; // date used for capes/handbags sales; "" = today
let stockPayment = ""; // "cash" | "paybill" for capes/handbags sales; "" = not chosen yet

const contentEl = document.getElementById("content");
const tabbarEl = document.getElementById("tabbar");
const whoNameEl = document.getElementById("who-name");
const whoRoleEl = document.getElementById("who-role");

// ---------- Auth guard ----------

onAuthStateChanged(auth, async (user) => {
  try {
    if (!user) {
      window.location.href = "index.html";
      return;
    }
    currentUser = user;
    const snap = await getDoc(doc(db, "users", user.uid));
    if (!snap.exists()) {
      showFatalError("Logged in, but no profile document found at /users/" + user.uid + ". Check Firestore.");
      return;
    }
    profile = snap.data();
    whoNameEl.textContent = profile.name || "Staff";
    whoRoleEl.textContent = (profile.role || "").toUpperCase();
    attachLiveListeners();
    render();
  } catch (err) {
    showFatalError("Auth/profile load failed: " + err.message);
  }
});

function normalizedRole() { return String(profile?.role || "").trim().toLowerCase(); }
function isOwner() { return normalizedRole() === "owner"; }
function canEdit() { return ["owner", "editor"].includes(normalizedRole()); }
// Wage records are the owner's personal wage ledger; staff/editor accounts are read-only.
function canManageWages() { return isOwner(); }

// ---------- Live Firestore listeners ----------

function attachLiveListeners() {
  onSnapshot(query(collection(db, "shoes"), orderBy("dateAdded", "desc")), (snap) => {
    shoesCache = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    if (activeTab === "shoes" || activeTab === "overview") render();
  });

  onSnapshot(doc(db, "stock", "capes"), (snap) => {
    capesStock = snap.exists() ? snap.data() : { normal: 0, expensive: 0, standing: 0, round: 0 };
    if (activeTab === "stock" || activeTab === "overview" || activeTab === "variance") render();
  });

  onSnapshot(doc(db, "stock", "handbags"), (snap) => {
    handbagsStock = snap.exists() ? snap.data() : { total: 0 };
    if (activeTab === "stock" || activeTab === "overview" || activeTab === "variance") render();
  });
}

// ---------- Tab nav ----------

tabbarEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-tab]");
  if (!btn) return;
  if (btn.dataset.tab !== activeTab) { stockDate = ""; stockPayment = ""; } // always start a tab visit fresh
  activeTab = btn.dataset.tab;
  [...tabbarEl.children].forEach(b => b.classList.toggle("active", b === btn));
  render();
});

function render() {
  if (!profile) return;
  if (activeTab === "overview") renderOverview();
  else if (activeTab === "shoes") renderShoes();
  else if (activeTab === "stock") renderStock();
  else if (activeTab === "variance") renderVariance();
  else if (activeTab === "money") renderMoney();
  else if (activeTab === "more") renderMore();
  else if (activeTab === "variance") renderVariance();
  else if (activeTab === "settings") renderSettings();
}

// ---------- Toast ----------

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}

// ---------- Modal ----------

function openModal(innerHtml) {
  closeModal();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "modal-overlay";
  overlay.innerHTML = `<div class="modal-sheet">${innerHtml}</div>`;
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeModal(); });
  document.body.appendChild(overlay);
}
function closeModal() {
  document.getElementById("modal-overlay")?.remove();
}

// ---------- Transaction log ----------

async function logTransaction(entry) {
  const { timestamp, ...rest } = entry;
  await addDoc(collection(db, "transactions"), {
    ...rest,
    by: currentUser.uid,
    byName: profile.name,
    timestamp: timestamp || serverTimestamp()
  });
}

// ---------- Backdating helpers ----------

function todayKey() { return toDateKey(new Date()); }

// Turns a "YYYY-MM-DD" date into the timestamp to save.
// Today (or empty / future) -> real server time. Past day -> midday of that day.
function entryTimestamp(dateKey) {
  if (!dateKey || dateKey >= todayKey()) return serverTimestamp();
  const [y, m, d] = dateKey.split("-").map(Number);
  return Timestamp.fromDate(new Date(y, m - 1, d, 12, 0, 0));
}

function isPastDateKey(dateKey) { return !!dateKey && dateKey < todayKey(); }

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ============================================================
// OVERVIEW
// ============================================================

function renderOverview() {
  const inStockShoes = shoesCache.filter(s => s.status === "in_stock").length;
  const soldShoes = shoesCache.filter(s => s.status === "sold").length;
  const totalCapes = capesStock.normal + capesStock.expensive + capesStock.standing + capesStock.round;
  const totalBags = Number(handbagsStock.total || 0);

  contentEl.innerHTML = `
    <div class="home-heading">
      <div>
        <div class="eyebrow">GABU MTUMBA COLLECTION</div>
        <h1>Good ${new Date().getHours() < 12 ? "morning" : new Date().getHours() < 17 ? "afternoon" : "evening"}</h1>
        <p class="muted">${new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })} · Shop overview</p>
      </div>
      <div class="home-live"><span></span> LIVE</div>
    </div>

    <div class="home-section-heading"><h2>Stock overview</h2><span>Current quantity</span></div>
    <div class="home-stock-grid">
      <button class="home-stock-card" data-home-tab="shoes">
        <span class="home-stock-icon shoe-icon">👟</span>
        <strong>${inStockShoes}</strong><small>Shoes in stock</small><span class="home-stock-link">View stock ›</span>
      </button>
      <button class="home-stock-card" data-home-tab="stock">
        <span class="home-stock-icon cape-icon">▦</span>
        <strong>${totalCapes}</strong><small>Capes</small><span class="home-stock-link">View stock ›</span>
      </button>
      <button class="home-stock-card" data-home-tab="stock">
        <span class="home-stock-icon bag-icon">▣</span>
        <strong>${totalBags}</strong><small>Handbags</small><span class="home-stock-link">View stock ›</span>
      </button>
    </div>

    <div class="home-section-heading"><h2>Quick actions</h2><span>Common tasks</span></div>
    <div class="home-actions">
      ${canEdit() ? `
        <button class="home-action" id="home-add-shoe"><span class="action-symbol teal-symbol">＋</span><span><strong>Add a shoe</strong><small>Register new item</small></span></button>
        <button class="home-action" data-home-tab="stock"><span class="action-symbol navy-symbol">↕</span><span><strong>Update stock</strong><small>Capes and handbags</small></span></button>
      ` : ""}
      <button class="home-action" data-home-tab="shoes"><span class="action-symbol blue-symbol">◉</span><span><strong>Browse shoes</strong><small>View available pairs</small></span></button>
      <button class="home-action" id="home-eod"><span class="action-symbol amber-symbol">▤</span><span><strong>Daily report</strong><small>Review today's activity</small></span></button>
    </div>

    <div class="home-sales-panel">
      <div class="home-sales-head">
        <div><div class="eyebrow">TODAY'S PERFORMANCE</div><h2>Sales activity</h2></div>
        <span class="home-today-tag">Today</span>
      </div>
      <div id="today-sales-box"><div class="loading-dots">Loading today's sales…</div></div>
    </div>

    <div class="home-footer-note">Gabu Stock <span>·</span> Retail operations</div>
  `;

  contentEl.querySelectorAll("[data-home-tab]").forEach(btn => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.homeTab;
      render();
    });
  });
  document.getElementById("home-add-shoe")?.addEventListener("click", openAddShoeModal);
  document.getElementById("home-eod").addEventListener("click", showEndOfDay);
  loadTodaySales();
}

async function loadTodaySales() {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const q = query(
    collection(db, "transactions"),
    where("type", "==", "sale"),
    where("timestamp", ">=", Timestamp.fromDate(startOfDay)),
    orderBy("timestamp", "desc")
  );
  const snap = await getDocs(q);
  const box = document.getElementById("today-sales-box");
  if (!box) return;

  if (snap.empty) {
    box.innerHTML = `<p class="muted">No sales recorded yet today.</p>`;
    return;
  }

  let total = 0;
  let rows = "";
  snap.forEach(d => {
    const t = d.data();
    total += t.price || 0;
    rows += `
      <div class="ledger-row">
        <div>
          <div class="label">${categoryLabel(t.category, t.subtype)}</div>
          <div class="muted mono">Ksh ${t.price || 0}${t.payment ? " · " + paymentLabel(t.payment) : ""} · ${t.byName || "—"}</div>
        </div>
        <div style="display:flex; align-items:center; gap:10px;">
          <div class="mono">${t.qty || 1}x</div>
          ${canEdit() ? `<button class="btn btn-outline btn-sm" data-undo-id="${d.id}">Undo</button>` : ""}
        </div>
      </div>`;
  });

  box.innerHTML = `
    <div class="alert alert-good">Ksh ${total.toLocaleString()} sold so far today</div>
    ${rows}
  `;

  box.querySelectorAll("[data-undo-id]").forEach(btn => {
    btn.addEventListener("click", () => undoSale(btn.dataset.undoId));
  });
}

async function deleteTransaction(txId, { confirmMsg = "Delete this entry? This can't be undone.", onDone } = {}) {
  const ok = window.confirm(confirmMsg);
  if (!ok) return;

  const txSnap = await getDoc(doc(db, "transactions", txId));
  if (!txSnap.exists()) { toast("Already removed"); return; }
  const t = txSnap.data();

  try {
    if (t.type === "sale") {
      if (t.category === "shoe" && t.shoeId) {
        await updateDoc(doc(db, "shoes", t.shoeId), { status: "in_stock" });
      } else if (t.category === "capes" || t.category === "handbags") {
        await updateDoc(doc(db, "stock", t.category), { [t.subtype]: increment(t.qty || 1) });
      }
    }
    await deleteDoc(doc(db, "transactions", txId));
    toast("Entry deleted");
    if (onDone) onDone();
  } catch (err) {
    toast("Couldn't delete: " + err.message);
  }
}

async function undoSale(txId) {
  await deleteTransaction(txId, {
    confirmMsg: "Undo this sale? This puts the item back in stock and removes it from today's sales.",
    onDone: loadTodaySales
  });
}

function categoryLabel(category, subtype) {
  if (category === "shoe") return "Shoes";
  if (category === "capes") return CAPE_TYPES.find(c => c.key === subtype)?.label || "Capes";
  if (category === "handbags") return "Handbags";
  return category;
}

async function showEndOfDay() {
  await showSalesForDate(new Date());
}

async function showSalesForDate(dateObj) {
  const startOfDay = new Date(dateObj);
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(dateObj);
  endOfDay.setHours(23, 59, 59, 999);

  const q = query(
    collection(db, "transactions"),
    where("timestamp", ">=", Timestamp.fromDate(startOfDay)),
    where("timestamp", "<=", Timestamp.fromDate(endOfDay)),
    orderBy("timestamp", "desc")
  );
  const snap = await getDocs(q);

  let sales = 0, revenue = 0, restocks = 0;
  const byCategory = {};
  const lineItems = [];
  snap.forEach(d => {
    const t = d.data();
    if (t.type === "sale") {
      sales += t.qty || 1;
      revenue += t.price || 0;
      const key = categoryLabel(t.category, t.subtype);
      byCategory[key] = (byCategory[key] || 0) + (t.qty || 1);
      lineItems.push({ id: d.id, label: t.category === "backfill" ? "Backfilled total" : key, price: t.price || 0, note: [paymentLabel(t.payment), t.note || ""].filter(Boolean).join(" · ") });
    } else if (t.type === "restock") {
      restocks += t.qty || 1;
    }
  });

  const breakdownHtml = Object.entries(byCategory).map(([k, v]) =>
    `<div class="ledger-row"><div class="label">${k}</div><div class="mono">${v} sold</div></div>`
  ).join("") || `<p class="muted">No sales that day.</p>`;

  const lineItemsHtml = lineItems.map(item => `
    <div class="ledger-row">
      <div>
        <div class="label">${item.label}</div>
        <div class="muted mono">Ksh ${item.price}${item.note ? " · " + item.note : ""}</div>
      </div>
      ${canEdit() ? `<button class="btn btn-outline btn-sm" data-del-tx="${item.id}">Delete</button>` : ""}
    </div>
  `).join("");

  openModal(`
    <div class="modal-head"><h2>${startOfDay.toLocaleDateString()}</h2>
      <button class="modal-close" onclick="document.getElementById('modal-overlay').remove()">✕</button></div>
    <div class="alert alert-good mono">Ksh ${revenue.toLocaleString()} total revenue · ${sales} items sold</div>
    ${breakdownHtml}
    <p class="muted" style="margin-top:10px;">${restocks} item(s) restocked that day.</p>
    ${lineItems.length ? `<h3 style="margin-top:14px;">Entries</h3>${lineItemsHtml}` : ""}
  `);

  document.getElementById("modal-overlay")?.querySelectorAll("[data-del-tx]").forEach(btn => {
    btn.addEventListener("click", () => {
      deleteTransaction(btn.dataset.delTx, {
        confirmMsg: "Delete this entry? This can't be undone.",
        onDone: () => { showSalesForDate(dateObj); loadWeeklySummary(); }
      });
    });
  });
}

// ============================================================
// SHOES
// ============================================================

function renderShoes() {
  const inStock = shoesCache.filter(s => s.status === "in_stock");
  const sold = shoesCache.filter(s => s.status === "sold");

  contentEl.innerHTML = `
    <div class="eyebrow">Major stock</div>
    <h1>Shoes</h1>
    <p class="muted">${inStock.length} in stock · ${sold.length} sold</p>
    ${canEdit() ? `<button class="btn btn-primary" id="add-shoe-btn" style="margin-bottom:12px;">+ Add shoe to stock</button>` : ""}
    <div class="tag-grid" id="shoe-grid"></div>
  `;

  const grid = document.getElementById("shoe-grid");
  if (inStock.length === 0) {
    grid.innerHTML = `<p class="muted">No shoes in stock. ${canEdit() ? "Add your first pair above." : ""}</p>`;
  } else {
    grid.innerHTML = inStock.map(shoeTagHtml).join("");
  }

  document.getElementById("add-shoe-btn")?.addEventListener("click", openAddShoeModal);
  grid.querySelectorAll(".shoe-tag").forEach(el => {
    el.addEventListener("click", () => openSellShoeModal(el.dataset.id));
  });
}

function shoeTagHtml(shoe) {
  return `
    <div class="shoe-tag" data-id="${shoe.id}" style="cursor:pointer;">
      <span class="status-badge in-stock">In stock</span>
      <img class="photo" src="${shoe.imageUrl}" alt="Shoe size ${shoe.size}" loading="lazy" />
      <div class="info">
        <div class="size">Size ${shoe.size}</div>
        <div class="price-range">Ksh ${shoe.priceMin}–${shoe.priceMax}</div>
      </div>
    </div>
  `;
}

function openAddShoeModal() {
  openModal(`
    <div class="modal-head"><h2>Add shoe</h2>
      <button class="modal-close" id="close-modal">✕</button></div>
    <form id="add-shoe-form">
      <label for="shoe-photo">Photo</label>
      <input type="file" id="shoe-photo" accept="image/*" capture="environment" required />

      <label for="shoe-size">Size</label>
      <input type="text" id="shoe-size" placeholder="e.g. 42" required />

      <div class="row">
        <div>
          <label for="price-min">Price from (Ksh)</label>
          <input type="number" id="price-min" placeholder="1500" required />
        </div>
        <div>
          <label for="price-max">Price to (Ksh)</label>
          <input type="number" id="price-max" placeholder="1800" required />
        </div>
      </div>

      <div class="spacer"></div>
      <button type="submit" class="btn btn-primary" id="save-shoe-btn">Save to stock</button>
      <div class="error-msg" id="add-shoe-error"></div>
    </form>
  `);

  document.getElementById("close-modal").addEventListener("click", closeModal);
  document.getElementById("add-shoe-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fileInput = document.getElementById("shoe-photo");
    const size = document.getElementById("shoe-size").value.trim();
    const priceMin = Number(document.getElementById("price-min").value);
    const priceMax = Number(document.getElementById("price-max").value);
    const errorEl = document.getElementById("add-shoe-error");
    const saveBtn = document.getElementById("save-shoe-btn");

    if (!fileInput.files[0]) { errorEl.textContent = "Please choose a photo."; return; }

    saveBtn.disabled = true;
    saveBtn.textContent = "Uploading photo...";
    errorEl.textContent = "";

    try {
      const imageUrl = await uploadToCloudinary(fileInput.files[0]);
      saveBtn.textContent = "Saving...";
      await addDoc(collection(db, "shoes"), {
        imageUrl, size, priceMin, priceMax,
        status: "in_stock",
        dateAdded: serverTimestamp(),
        addedBy: currentUser.uid
      });
      toast("Shoe added to stock");
      closeModal();
    } catch (err) {
      errorEl.textContent = "Something went wrong. Check your connection and try again.";
      saveBtn.disabled = false;
      saveBtn.textContent = "Save to stock";
    }
  });
}

function openSellShoeModal(shoeId) {
  const shoe = shoesCache.find(s => s.id === shoeId);
  if (!shoe) return;

  if (!canEdit()) {
    openModal(`
      <div class="modal-head"><h2>Size ${shoe.size}</h2>
        <button class="modal-close" id="close-modal">✕</button></div>
      <img class="photo" src="${shoe.imageUrl}" style="width:100%; border-radius:8px;" />
      <p class="muted">Asking range: Ksh ${shoe.priceMin}–${shoe.priceMax}</p>
    `);
    document.getElementById("close-modal").addEventListener("click", closeModal);
    return;
  }

  openModal(`
    <div class="modal-head"><h2>Sell — Size ${shoe.size}</h2>
      <button class="modal-close" id="close-modal">✕</button></div>
    <img class="photo" src="${shoe.imageUrl}" style="width:100%; border-radius:8px;" />
    <p class="muted">Asking range: Ksh ${shoe.priceMin}–${shoe.priceMax}</p>
    <form id="sell-shoe-form">
      <label for="sold-price">Price you sold it for (Ksh)</label>
      <input type="number" id="sold-price" placeholder="e.g. 1600" required />
      <label for="sold-payment" style="margin-top:8px;">How was it paid?</label>
      <select id="sold-payment" required>
        <option value="">Choose…</option>
        <option value="cash">Cash (given to me)</option>
        <option value="paybill">Paybill (paid direct)</option>
      </select>
      <label for="sold-date" style="margin-top:8px;">Date of sale</label>
      <input type="date" id="sold-date" value="${todayKey()}" max="${todayKey()}" required />
      <div class="spacer"></div>
      <button type="submit" class="btn btn-primary">Mark as sold</button>
    </form>
    <div class="spacer"></div>
    <button class="btn btn-outline" id="remove-shoe-btn" style="border-color:var(--red); color:var(--red);">Remove listing (duplicate / mistake)</button>
  `);

  document.getElementById("close-modal").addEventListener("click", closeModal);
  document.getElementById("remove-shoe-btn").addEventListener("click", async () => {
    const ok = window.confirm("Remove this shoe listing? Use this only for duplicates or mistakes — not for sales.");
    if (!ok) return;
    await deleteDoc(doc(db, "shoes", shoeId));
    toast("Listing removed");
    closeModal();
  });
  document.getElementById("sell-shoe-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const soldPrice = Number(document.getElementById("sold-price").value);
    const soldDateKey = document.getElementById("sold-date").value || todayKey();
    const payment = document.getElementById("sold-payment").value;
    if (!payment) { toast("Choose cash or paybill"); return; }
    const ts = entryTimestamp(soldDateKey);
    await updateDoc(doc(db, "shoes", shoeId), {
      status: "sold",
      soldPrice,
      dateSold: ts,
      paymentMethod: payment,
      soldBy: currentUser.uid
    });
    await logTransaction({ type: "sale", category: "shoe", subtype: shoe.size, qty: 1, price: soldPrice, shoeId, payment, timestamp: ts });
    toast(isPastDateKey(soldDateKey) ? `Sold for Ksh ${soldPrice} — saved on ${dateKeyToLabel(soldDateKey)}` : `Sold for Ksh ${soldPrice}`);
    closeModal();
  });
}

async function uploadToCloudinary(file) {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("upload_preset", cloudinaryConfig.uploadPreset);
  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudinaryConfig.cloudName}/image/upload`, {
    method: "POST",
    body: formData
  });
  if (!res.ok) throw new Error("Cloudinary upload failed");
  const data = await res.json();
  return data.secure_url;
}

// ============================================================
// CAPES & HANDBAGS (bulk count stock)
// ============================================================

function renderStock() {
  contentEl.innerHTML = `
    <div class="eyebrow">Bulk-count stock</div>
    <h1>Capes &amp; Handbags</h1>
    <p class="muted">Tap + or − to sell or restock. Every change is logged.</p>

    <div class="card" style="margin-top:12px;">
      <label for="stock-date">Date for these sales / restocks</label>
      <input type="date" id="stock-date" value="${stockDate || todayKey()}" max="${todayKey()}" />
      <div id="stock-date-warn"></div>
      <label for="stock-payment" style="margin-top:8px;">Paid by (for sales)</label>
      <select id="stock-payment">
        <option value="">Choose…</option>
        <option value="cash" ${stockPayment === "cash" ? "selected" : ""}>Cash (given to me)</option>
        <option value="paybill" ${stockPayment === "paybill" ? "selected" : ""}>Paybill (paid direct)</option>
      </select>
    </div>

    <h3 style="margin-top:16px;">Capes</h3>
    <div id="capes-rows"></div>

    <h3 style="margin-top:16px;">Handbags</h3>
    <div id="handbags-rows"></div>
  `;

  const capesBox = document.getElementById("capes-rows");
  capesBox.innerHTML = CAPE_TYPES.map(t => stockRowHtml("capes", t.key, t.label, capesStock[t.key] || 0)).join("");

  const bagsBox = document.getElementById("handbags-rows");
  bagsBox.innerHTML = HANDBAG_TYPES.map(t => stockRowHtml("handbags", t.key, t.label, handbagsStock[t.key] || 0)).join("");

  contentEl.querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", () => handleStockAdjust(btn.dataset.category, btn.dataset.subtype, btn.dataset.action));
  });

  const stockDateEl = document.getElementById("stock-date");
  const updateStockDateWarn = () => {
    const warn = document.getElementById("stock-date-warn");
    if (!warn) return;
    warn.innerHTML = isPastDateKey(stockDate)
      ? `<div class="alert alert-danger mono" style="margin-top:8px;">Recording for ${dateKeyToLabel(stockDate)} — change back to today when done.</div>`
      : "";
  };
  stockDateEl.addEventListener("change", () => {
    stockDate = stockDateEl.value >= todayKey() ? "" : stockDateEl.value;
    updateStockDateWarn();
  });
  updateStockDateWarn();
  document.getElementById("stock-payment").addEventListener("change", (e) => { stockPayment = e.target.value; });
}

function stockRowHtml(category, subtype, label, count) {
  return `
    <div class="ledger-row">
      <div class="label">${label}</div>
      <div class="count-controls">
        ${canEdit() ? `<button data-action="dec" data-category="${category}" data-subtype="${subtype}">−</button>` : ""}
        <div class="count">${count}</div>
        ${canEdit() ? `<button data-action="inc" data-category="${category}" data-subtype="${subtype}">+</button>` : ""}
      </div>
    </div>
  `;
}

async function handleStockAdjust(category, subtype, action) {
  const currentVal = category === "capes" ? capesStock[subtype] : handbagsStock[subtype];

  if (action === "dec") {
    if ((currentVal || 0) <= 0) { toast("Already at zero"); return; }
    const typeList = category === "capes" ? CAPE_TYPES : HANDBAG_TYPES;
    const known = typeList.find(t => t.key === subtype)?.price;
    if (!stockPayment) { toast("Choose Cash or Paybill first (Paid by)"); return; }
    const dateKey = stockDate || todayKey();
    const past = isPastDateKey(dateKey);
    let price = window.prompt(
      past ? `Price sold for (Ksh) — recording for ${dateKeyToLabel(dateKey)}:` : `Price sold for (Ksh):`,
      known != null ? String(known) : ""
    );
    if (price === null) return;
    price = price ? Number(price) : 0;
    await updateDoc(doc(db, "stock", category), { [subtype]: increment(-1) });
    await logTransaction({ type: "sale", category, subtype, qty: 1, price, payment: stockPayment, timestamp: entryTimestamp(dateKey) });
    toast(past ? `Recorded as sold on ${dateKeyToLabel(dateKey)}` : "Recorded as sold");
  } else {
    const qtyStr = window.prompt("How many are you restocking?", "1");
    const qty = Number(qtyStr);
    if (!qty || qty <= 0) return;
    await updateDoc(doc(db, "stock", category), { [subtype]: increment(qty) });
    const dateKey = stockDate || todayKey();
    await logTransaction({ type: "restock", category, subtype, qty, timestamp: entryTimestamp(dateKey) });
    toast(isPastDateKey(dateKey) ? `Restocked +${qty} on ${dateKeyToLabel(dateKey)}` : `Restocked +${qty}`);
  }
}

function renderMore() {
  contentEl.innerHTML = `
    <div class="eyebrow">Workspace</div>
    <h1>More tools</h1>
    <p class="muted">Reports, checks and account controls.</p>

    <button class="menu-tile" id="open-variance">
      <span class="menu-icon menu-icon-amber">✓</span>
      <span class="menu-copy"><strong>Stock check</strong><small>Compare shelf count with the system</small></span>
      <span class="menu-arrow">›</span>
    </button>

    <button class="menu-tile" id="open-settings">
      <span class="menu-icon menu-icon-slate">⚙</span>
      <span class="menu-copy"><strong>History &amp; settings</strong><small>Sales history, staff access and account</small></span>
      <span class="menu-arrow">›</span>
    </button>

    <div class="more-account">
      <div class="muted">Signed in as</div>
      <strong>${escapeHtml(profile.name || "Staff")}</strong>
      <span>${escapeHtml((profile.role || "viewer").toUpperCase())}</span>
    </div>
  `;

  document.getElementById("open-variance").addEventListener("click", () => {
    activeTab = "variance";
    render();
  });
  document.getElementById("open-settings").addEventListener("click", () => {
    activeTab = "settings";
    render();
  });
}

// ============================================================
// VARIANCE CHECK
// ============================================================

function renderVariance() {
  const inStockShoes = shoesCache.filter(s => s.status === "in_stock").length;

  contentEl.innerHTML = `
    <div class="eyebrow">Physical count vs system</div>
    <h1>Variance check</h1>
    <p class="muted">Count what's actually on the shelf, enter it below, and I'll flag any mismatch.</p>
    <div id="variance-list"></div>
  `;

  const items = [
    { category: "shoe", subtype: "all", label: "Shoes (all sizes)", expected: inStockShoes },
    ...CAPE_TYPES.map(t => ({ category: "capes", subtype: t.key, label: t.label, expected: capesStock[t.key] || 0 })),
    ...HANDBAG_TYPES.map(t => ({ category: "handbags", subtype: t.key, label: t.label, expected: handbagsStock[t.key] || 0 }))
  ];

  const list = document.getElementById("variance-list");
  list.innerHTML = items.map(item => `
    <div class="card">
      <div class="label">${item.label}</div>
      <div class="muted mono">System says: ${item.expected}</div>
      <div class="row" style="margin-top:8px;">
        <input type="number" placeholder="Actual count" id="count-${item.category}-${item.subtype}" />
        <button class="btn btn-outline btn-sm" data-check="${item.category}|${item.subtype}|${item.expected}|${item.label}">Check</button>
      </div>
      <div id="result-${item.category}-${item.subtype}"></div>
    </div>
  `).join("");

  list.querySelectorAll("[data-check]").forEach(btn => {
    btn.addEventListener("click", () => {
      const [category, subtype, expected, label] = btn.dataset.check.split("|");
      runVarianceCheck(category, subtype, Number(expected), label);
    });
  });
}

async function runVarianceCheck(category, subtype, expected, label) {
  const input = document.getElementById(`count-${category}-${subtype}`);
  const actual = Number(input.value);
  const resultBox = document.getElementById(`result-${category}-${subtype}`);
  if (input.value === "") { toast("Enter the actual count first"); return; }

  const diff = actual - expected;

  await addDoc(collection(db, "variance_checks"), {
    category, subtype, expected, actual, diff,
    checkedBy: currentUser.uid, checkedByName: profile.name,
    timestamp: serverTimestamp()
  });

  if (diff === 0) {
    resultBox.innerHTML = `<div class="alert alert-good">Matches — no variance.</div>`;
  } else {
    const direction = diff > 0 ? "more than expected" : "missing";
    resultBox.innerHTML = `
      <div class="alert alert-danger">
        ${Math.abs(diff)} ${label} ${direction}. Flagged for review.
        ${isOwner() && category !== "shoe" ? `<button class="btn btn-danger btn-sm" style="margin-top:8px;" id="reconcile-${category}-${subtype}">Update system to match count</button>` : ""}
      </div>`;
    document.getElementById(`reconcile-${category}-${subtype}`)?.addEventListener("click", async () => {
      await updateDoc(doc(db, "stock", category), { [subtype]: actual });
      await logTransaction({ type: "variance_adjustment", category, subtype, qty: diff, note: `Adjusted ${expected} -> ${actual}` });
      toast("Stock count updated");
      resultBox.innerHTML = `<div class="alert alert-good">Updated to ${actual}.</div>`;
    });
  }
}

// ============================================================
// MONEY — expenses, wages owed, and a 7-day sales chart
// ============================================================

let revenueChartInstance = null;

async function renderMoney() {
  contentEl.innerHTML = `
    <div class="eyebrow">Business tools</div>
    <h1>Money</h1>
    <p class="muted">Open only the records you need.</p>

    <details class="panel-toggle" open>
      <summary><span class="panel-number">01</span><span><strong>Business performance</strong><small>Sales trend and weekly report</small></span><b class="panel-chevron">⌄</b></summary>
      <div class="panel-body">
        <h3>Last 7 days — sales revenue</h3>
        <div class="card"><canvas id="revenue-chart" height="180"></canvas></div>
        <h3 style="margin-top:16px;">Weekly summary</h3>
        <p class="muted" style="margin-top:-6px;">Revenue, wages, and expenses since ${dateKeyToLabel(WAGE_START_DATE)}. Tap a week to see each day.</p>
        <div id="weekly-summary-list"><div class="loading-dots">Loading…</div></div>
      </div>
    </details>

    <details class="panel-toggle">
      <summary><span class="panel-number">02</span><span><strong>My wages</strong><small>Daily records and payments received</small></span><b class="panel-chevron">⌄</b></summary>
      <div class="panel-body">
        <div class="card" id="wages-card"><div class="loading-dots">Loading…</div></div>
      </div>
    </details>

    <details class="panel-toggle">
      <summary><span class="panel-number">03</span><span><strong>Cash &amp; transfers</strong><small>Cash to send and money sent to owner</small></span><b class="panel-chevron">⌄</b></summary>
      <div class="panel-body">
        <h3>Cash to send</h3>
        <div class="card" id="cash-card"><div class="loading-dots">Loading…</div></div>
        <h3 style="margin-top:16px;">Money sent to owner</h3>
        <div class="card">
          ${canEdit() ? `
            <label for="send-amount">Amount sent (Ksh)</label>
            <input type="number" id="send-amount" placeholder="e.g. 2000" />
            <label for="send-date" style="margin-top:8px;">Date sent</label>
            <input type="date" id="send-date" value="${todayKey()}" max="${todayKey()}" />
            <label for="send-method" style="margin-top:8px;">How it was sent</label>
            <select id="send-method">
              <option value="Paybill">Paybill</option>
              <option value="M-Pesa (direct)">M-Pesa (direct)</option>
              <option value="Other">Other</option>
            </select>
            <label for="send-note" style="margin-top:8px;">Note</label>
            <input type="text" id="send-note" placeholder="e.g. Cash sales for the day, wage 300 taken" />
            <div class="spacer"></div>
            <button class="btn btn-primary" id="add-send-btn">Save money sent</button>
          ` : ""}
        </div>
        <div id="sent-list"><div class="loading-dots">Loading…</div></div>
      </div>
    </details>

    <details class="panel-toggle">
      <summary><span class="panel-number">04</span><span><strong>Expenses</strong><small>Record and review shop expenses</small></span><b class="panel-chevron">⌄</b></summary>
      <div class="panel-body">
        <div class="card">
          ${canEdit() ? `
            <label for="exp-desc">What was it for?</label>
            <input type="text" id="exp-desc" placeholder="e.g. Soap, transport" />
            <label for="exp-amount">Amount (Ksh)</label>
            <input type="number" id="exp-amount" placeholder="e.g. 100" />
            <div class="spacer"></div>
            <button class="btn btn-primary" id="add-expense-btn">Add expense</button>
          ` : ""}
        </div>
        <div id="expenses-list"><div class="loading-dots">Loading…</div></div>
      </div>
    </details>
  `;

  document.getElementById("add-expense-btn")?.addEventListener("click", addExpense);
  document.getElementById("add-send-btn")?.addEventListener("click", addSentMoney);
  loadSentMoney();
  loadRevenueChart();
  loadWeeklySummary();
  loadWages();
  loadExpenses();
}

async function loadRevenueChart() {
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    days.push(d);
  }
  const start = days[0];
  const end = new Date();
  end.setHours(23, 59, 59, 999);

  const q = query(
    collection(db, "transactions"),
    where("type", "==", "sale"),
    where("timestamp", ">=", Timestamp.fromDate(start)),
    where("timestamp", "<=", Timestamp.fromDate(end)),
    orderBy("timestamp", "asc")
  );
  const snap = await getDocs(q);

  const totals = days.map(() => 0);
  snap.forEach(docSnap => {
    const t = docSnap.data();
    if (!t.timestamp) return;
    const ts = t.timestamp.toDate();
    for (let i = 0; i < days.length; i++) {
      const dayEnd = new Date(days[i]);
      dayEnd.setHours(23, 59, 59, 999);
      if (ts >= days[i] && ts <= dayEnd) {
        totals[i] += t.price || 0;
        break;
      }
    }
  });

  const labels = days.map(d => d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" }));
  const canvas = document.getElementById("revenue-chart");
  if (!canvas || typeof Chart === "undefined") return;

  if (revenueChartInstance) revenueChartInstance.destroy();
  revenueChartInstance = new Chart(canvas, {
    type: "bar",
    data: {
      labels,
      datasets: [{
        label: "Revenue (Ksh)",
        data: totals,
        backgroundColor: "#2F5233",
        borderRadius: 4
      }]
    },
    options: {
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true } }
    }
  });
}

// ---------- Weekly summary (revenue, wages paid, expenses — since 17/08/2026) ----------

function startOfWeekMonday(d) {
  const date = new Date(d);
  date.setHours(0, 0, 0, 0);
  const day = date.getDay(); // 0 = Sun, 1 = Mon, ...
  const diff = day === 0 ? -6 : 1 - day;
  date.setDate(date.getDate() + diff);
  return date;
}

async function loadWeeklySummary() {
  const box = document.getElementById("weekly-summary-list");
  if (!box) return;
  box.innerHTML = `<div class="loading-dots">Loading…</div>`;

  const businessStart = new Date(WAGE_START_DATE + "T00:00:00");

  const [salesSnap, expSnap, wageSnap, wagePaymentsSnap] = await Promise.all([
    getDocs(query(collection(db, "transactions"), where("type", "==", "sale"), where("timestamp", ">=", Timestamp.fromDate(businessStart)), orderBy("timestamp", "asc"))),
    getDocs(query(collection(db, "expenses"), where("timestamp", ">=", Timestamp.fromDate(businessStart)), orderBy("timestamp", "asc"))),
    getDocs(query(collection(db, "wage_entries"), where("date", ">=", WAGE_START_DATE), orderBy("date", "asc"))),
    getDocs(query(collection(db, "wage_payments"), where("date", ">=", WAGE_START_DATE), orderBy("date", "asc")))
  ]);

  const weeks = new Map(); // weekKey (Monday, YYYY-MM-DD) -> { start, end, revenue, wages, expenses, days }

  function weekBucket(dateObj) {
    const monday = startOfWeekMonday(dateObj);
    const key = toDateKey(monday);
    if (!weeks.has(key)) {
      const sunday = new Date(monday);
      sunday.setDate(sunday.getDate() + 6);
      weeks.set(key, { start: monday, end: sunday, revenue: 0, wages: 0, expenses: 0, days: {} });
    }
    return weeks.get(key);
  }

  function dayBucket(wk, dateObj) {
    const key = toDateKey(dateObj);
    if (!wk.days[key]) wk.days[key] = { revenue: 0, wages: 0, expenses: 0 };
    return wk.days[key];
  }

  salesSnap.forEach(d => {
    const t = d.data();
    if (!t.timestamp) return;
    const dt = t.timestamp.toDate();
    const wk = weekBucket(dt);
    wk.revenue += t.price || 0;
    dayBucket(wk, dt).revenue += t.price || 0;
  });

  expSnap.forEach(d => {
    const e = d.data();
    if (!e.timestamp) return;
    const dt = e.timestamp.toDate();
    const wk = weekBucket(dt);
    wk.expenses += e.amount || 0;
    dayBucket(wk, dt).expenses += e.amount || 0;
  });

  wageSnap.forEach(d => {
    const w = d.data();
    if (!w.date) return;
    const [y, m, dd] = w.date.split("-").map(Number);
    const dt = new Date(y, m - 1, dd);
    const wk = weekBucket(dt);
    wk.wages += w.paidAmount || 0; // legacy payments from the previous wage tracker
    dayBucket(wk, dt).wages += w.paidAmount || 0;
  });

  wagePaymentsSnap.forEach(d => {
    const payment = d.data();
    if (!payment.date) return;
    const [y, m, dd] = payment.date.split("-").map(Number);
    const dt = new Date(y, m - 1, dd);
    const wk = weekBucket(dt);
    wk.wages += payment.amount || 0;
    dayBucket(wk, dt).wages += payment.amount || 0;
  });

  // Make sure every week from the start date to this week shows up, even with all zeros
  let cursor = startOfWeekMonday(businessStart);
  const todayMonday = startOfWeekMonday(new Date());
  while (cursor <= todayMonday) {
    weekBucket(new Date(cursor));
    cursor.setDate(cursor.getDate() + 7);
  }

  const sortedKeys = [...weeks.keys()].sort().reverse(); // most recent week first

  const visibleCount = 3;
  const makeWeekRow = key => {
    const wk = weeks.get(key);
    const label = `${wk.start.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${wk.end.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
    return `
      <div class="ledger-row weekly-row" data-week-key="${key}" style="cursor:pointer; flex-direction:column; align-items:stretch; gap:5px;">
        <div class="label">${label}</div>
        <div class="mono muted weekly-metrics">
          <span>Revenue <b>Ksh ${wk.revenue.toLocaleString()}</b></span>
          <span>Wages <b>Ksh ${wk.wages.toLocaleString()}</b></span>
          <span>Expenses <b>Ksh ${wk.expenses.toLocaleString()}</b></span>
        </div>
      </div>`;
  };
  const renderWeekList = expanded => {
    const shown = expanded ? sortedKeys : sortedKeys.slice(0, visibleCount);
    box.innerHTML = shown.map(makeWeekRow).join("") || `<p class="muted">No records yet.</p>`;
    if (sortedKeys.length > visibleCount) {
      box.insertAdjacentHTML("beforeend", `
        <button class="weekly-more-btn" id="weekly-more-btn">${expanded ? "Show fewer weeks" : `View more weeks · ${sortedKeys.length - visibleCount} older`} <span>${expanded ? "⌃" : "⌄"}</span></button>
      `);
      document.getElementById("weekly-more-btn").addEventListener("click", () => renderWeekList(!expanded));
    }
    box.querySelectorAll("[data-week-key]").forEach(row => {
      row.addEventListener("click", () => openWeekDetailModal(weeks.get(row.dataset.weekKey)));
    });
  };
  renderWeekList(false);

}

function openWeekDetailModal(wk) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dayRows = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(wk.start);
    d.setDate(d.getDate() + i);
    if (d > today) break;
    const key = toDateKey(d);
    const day = wk.days[key] || { revenue: 0, wages: 0, expenses: 0 };
    dayRows.push(`
      <div class="ledger-row">
        <div class="label">${d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</div>
        <div class="mono muted" style="text-align:right;">R: ${day.revenue} · W: ${day.wages} · E: ${day.expenses}</div>
      </div>`);
  }

  openModal(`
    <div class="modal-head"><h2>Week of ${wk.start.toLocaleDateString(undefined, { month: "short", day: "numeric" })}</h2>
      <button class="modal-close" onclick="document.getElementById('modal-overlay').remove()">✕</button></div>
    <div class="alert alert-good mono">
      Revenue: Ksh ${wk.revenue.toLocaleString()} · Wages: Ksh ${wk.wages.toLocaleString()} · Expenses: Ksh ${wk.expenses.toLocaleString()}
    </div>
    <div style="margin-top:10px;">${dayRows.join("")}</div>
  `);
}


// Daily wage records live in "wage_entries" (one doc per date).
// Actual money received is recorded separately in "wage_payments" so a
// payment never changes an old day's Not paid status.

function toDateKey(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function dateKeyToLabel(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function recentDateKeys(days, oldestFirst = false) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const keys = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const key = toDateKey(d);
    if (key >= WAGE_START_DATE) keys.push(key);
  }
  return oldestFirst ? keys.reverse() : keys;
}

async function loadWages() {
  const box = document.getElementById("wages-card");
  if (!box) return;
  box.innerHTML = `<div class="loading-dots">Loading…</div>`;

  try {
    const [wageSnap, paymentsSnap] = await Promise.all([
      getDocs(query(collection(db, "wage_entries"), where("date", ">=", WAGE_START_DATE), orderBy("date", "asc"))),
      getDocs(query(collection(db, "wage_payments"), where("date", ">=", WAGE_START_DATE), orderBy("date", "asc")))
    ]);

    const wageByDate = new Map();
    let legacyPaid = 0;
    wageSnap.forEach(d => {
      const w = d.data();
      wageByDate.set(w.date || d.id, w);
      legacyPaid += Number(w.paidAmount || 0);
    });

    const paymentRows = [];
    let paymentsReceived = 0;
    paymentsSnap.forEach(d => {
      const p = d.data();
      const amount = Number(p.amount || 0);
      paymentsReceived += amount;
      paymentRows.push({ id: d.id, date: p.date || "", amount, note: p.note || "" });
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startDate = new Date(WAGE_START_DATE + "T00:00:00");
    const statusByDate = new Map();
    let paymentPool = paymentsReceived;

    // Daily amounts explicitly corrected by the owner are fixed allocations.
    // Lump-sum payments are distributed only to days without a manual override,
    // so an edited 0/300 day cannot immediately become paid again.
    for (let d = new Date(startDate); d <= today; d.setDate(d.getDate() + 1)) {
      const key = toDateKey(d);
      const w = wageByDate.get(key) || {};
      const due = Math.max(0, Number(w.amountDue ?? DEFAULT_DAILY_WAGE));
      if (w.dayOff) {
        statusByDate.set(key, { dayOff: true, due, paid: 0, pooledPaid: 0, manual: false });
        continue;
      }
      const dailyPaid = Math.min(due, Math.max(0, Number(w.paidAmount || 0)));
      statusByDate.set(key, {
        dayOff: false, due, paid: dailyPaid, pooledPaid: 0,
        manual: Boolean(w.paidAmountManual)
      });
    }

    // Apply the recorded lump-sum payments once, oldest eligible day first.
    for (let d = new Date(startDate); d <= today && paymentPool > 0; d.setDate(d.getDate() + 1)) {
      const key = toDateKey(d);
      const status = statusByDate.get(key);
      if (!status || status.dayOff || status.manual) continue;
      const remainingDue = Math.max(0, status.due - status.paid);
      const applied = Math.min(remainingDue, paymentPool);
      status.paid += applied;
      status.pooledPaid = applied;
      paymentPool -= applied;
    }

    // The remaining pool is still owed only if it could not cover all eligible days.
    // Manual day amounts are treated as allocations of the same payment history,
    // not as extra money to subtract a second time.
    let owed = 0;
    for (const status of statusByDate.values()) {
      if (!status.dayOff) owed += Math.max(0, status.due - status.paid);
    }

    const recentKeys = recentDateKeys(WAGE_WINDOW_DAYS);
    const rows = recentKeys.map(key => {
      const status = statusByDate.get(key) || { dayOff: false, due: DEFAULT_DAILY_WAGE, paid: 0 };
      let statusClass, statusText;
      if (status.dayOff) {
        statusClass = "wage-status-off";
        statusText = "Day off";
      } else if (status.due > 0 && status.paid >= status.due) {
        statusClass = "wage-status-paid";
        statusText = "✓ Fully paid";
      } else if (status.paid > 0) {
        statusClass = "wage-status-partial";
        statusText = `◐ Partly paid · Ksh ${status.paid} / ${status.due}`;
      } else {
        statusClass = "wage-status-unpaid";
        statusText = `○ Not paid · Ksh ${status.due}`;
      }
      const statusHtml = `<span class="wage-status ${statusClass}">${statusText}</span>`;
      return `
        <div class="ledger-row wage-record-row" data-wage-date="${key}" data-wage-due="${status.due}" data-wage-paid="${status.paid}" data-wage-pooled="${status.pooledPaid || 0}" style="cursor:pointer;">
          <div class="label">${dateKeyToLabel(key)}</div>
          ${statusHtml}
        </div>`;
    }).join("");

    const recentPayments = paymentRows.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
    const paymentHistory = recentPayments.length
      ? recentPayments.map(p => `<div class="ledger-row" data-wage-payment-id="${p.id}" style="cursor:pointer;"><div class="label">${dateKeyToLabel(p.date)}${p.note ? ` · ${escapeHtml(p.note)}` : ""}</div><div class="mono">+ Ksh ${p.amount.toLocaleString()}</div></div>`).join("")
      : `<p class="muted">No wage payments recorded yet.</p>`;

    box.innerHTML = `
      <div class="alert alert-info mono" style="margin-bottom:14px; padding:14px 16px;">
        <div style="font-size:12px; opacity:.8; margin-bottom:4px;">Still owed to me</div>
        <div style="font-size:24px; font-weight:800;">Ksh ${owed.toLocaleString()}</div>
      </div>
      <div class="wage-section-head">
        <div>
          <div class="label">Daily wage records</div>
          <div class="muted">Ksh ${DEFAULT_DAILY_WAGE} per working day</div>
        </div>
        ${canManageWages() ? `<button class="btn btn-primary btn-sm" id="record-payment-btn">+ Record payment</button>` : ""}
      </div>
      <div class="wage-daily-list">${rows}</div>
      <h4 style="margin:18px 0 6px;">Payments received</h4>
      <div>${paymentHistory}</div>
    `;

    box.querySelectorAll("[data-wage-date]").forEach(row => {
      row.addEventListener("click", () => openWageDayModal(row.dataset.wageDate, Number(row.dataset.wageDue), Number(row.dataset.wagePaid), Number(row.dataset.wagePooled || 0)));
    });
    box.querySelectorAll("[data-wage-payment-id]").forEach(row => {
      if (canManageWages()) row.addEventListener("click", () => editWagePayment(row.dataset.wagePaymentId));
    });
    document.getElementById("record-payment-btn")?.addEventListener("click", recordPayment);
    loadCashPosition();
  } catch (err) {
    console.error("loadWages failed:", err);
    box.innerHTML = `<p class="muted">Couldn't load daily wage records: ${escapeHtml(err.message || "Unknown error")}</p>`;
  }
}

async function openWageDayModal(dateKey, displayedDue, displayedPaid, pooledPaid = 0) {
  const snap = await getDoc(doc(db, "wage_entries", dateKey));
  const w = snap.exists() ? snap.data() : { amountDue: DEFAULT_DAILY_WAGE, paidAmount: 0, dayOff: false };
  const due = Number(w.amountDue ?? displayedDue ?? DEFAULT_DAILY_WAGE);
  const paid = Math.min(due, Math.max(0, Number(displayedPaid ?? w.paidAmount ?? 0)));

  openModal(`
    <div class="modal-head"><h2>${dateKeyToLabel(dateKey)}</h2>
      <button class="modal-close" onclick="document.getElementById('modal-overlay').remove()">✕</button></div>
    <div class="alert alert-info mono">
      ${w.dayOff ? "Marked as day off" : `Ksh ${paid} received · Ksh ${due} wage earned`}
    </div>
    ${canManageWages() ? `
      <form id="edit-wage-day-form" style="margin-top:12px;">
        <label for="edit-wage-due">Daily wage earned (Ksh)</label>
        <input type="number" id="edit-wage-due" min="0" step="1" value="${due}" required />
        <label for="edit-wage-paid" style="display:block;margin-top:10px;">Amount actually received (Ksh)</label>
        <input type="number" id="edit-wage-paid" min="0" step="1" max="${due}" value="${paid}" required />
        <small class="muted">Enter 0 if nothing was received, or a partial amount such as 80 or 200.</small>
        <button type="submit" class="btn btn-primary" style="margin-top:10px;">Save wage and amount received</button>
      </form>
      <button class="btn btn-outline btn-sm" id="wage-toggle-off-btn" style="margin-top:10px;">${w.dayOff ? "Unmark day off" : "Mark as day off"}</button>
    ` : ""}
  `);

  const dueInput = document.getElementById("edit-wage-due");
  const paidInput = document.getElementById("edit-wage-paid");
  dueInput?.addEventListener("input", () => {
    paidInput.max = dueInput.value;
    if (Number(paidInput.value) > Number(dueInput.value)) paidInput.value = dueInput.value;
  });

  document.getElementById("edit-wage-day-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const newDue = Number(dueInput.value);
    const newPaid = Number(paidInput.value);
    if (!Number.isFinite(newDue) || newDue < 0 || !Number.isFinite(newPaid) || newPaid < 0 || newPaid > newDue) {
      toast("Amount received must be between Ksh 0 and the daily wage");
      return;
    }
    try {
      await setDoc(doc(db, "wage_entries", dateKey), {
        date: dateKey, amountDue: newDue, paidAmount: newPaid, paidAmountManual: true,
        dayOff: w.dayOff || false, updatedAt: serverTimestamp(), loggedBy: currentUser.uid
      }, { merge: true });
      closeModal();
      toast("Daily wage payment updated");
      loadWages();
    } catch (err) { toast("Couldn't update wage: " + err.message); }
  });

  document.getElementById("wage-toggle-off-btn")?.addEventListener("click", async () => {
    await setDoc(doc(db, "wage_entries", dateKey), {
      date: dateKey, amountDue: due, paidAmount: w.paidAmount || 0,
      paidAmountManual: Boolean(w.paidAmountManual), dayOff: !w.dayOff,
      updatedAt: serverTimestamp(), loggedBy: currentUser.uid
    }, { merge: true });
    closeModal();
    loadWages();
  });
}

async function editWagePayment(paymentId) {
  const snap = await getDoc(doc(db, "wage_payments", paymentId));
  if (!snap.exists()) { toast("Payment not found"); loadWages(); return; }
  const p = snap.data();
  openModal(`
    <div class="modal-head">
      <h2>Edit payment received</h2>
      <button class="modal-close" id="close-edit-payment-modal">✕</button>
    </div>
    <form id="edit-wage-payment-form">
      <label for="edit-wage-payment-amount">Amount received (Ksh)</label>
      <input type="number" id="edit-wage-payment-amount" min="1" step="1" value="${Number(p.amount || 0)}" required />
      <label for="edit-wage-payment-date">Date received</label>
      <input type="date" id="edit-wage-payment-date" value="${escapeHtml(p.date || todayKey())}" max="${todayKey()}" required />
      <label for="edit-wage-payment-note">Note (optional)</label>
      <input type="text" id="edit-wage-payment-note" value="${escapeHtml(p.note || "")}" />
      <div class="spacer"></div>
      <button type="submit" class="btn btn-primary">Save changes</button>
      <button type="button" class="btn btn-outline" id="delete-wage-payment-btn" style="margin-top:8px;">Delete payment</button>
    </form>
  `);
  document.getElementById("close-edit-payment-modal")?.addEventListener("click", closeModal);
  document.getElementById("edit-wage-payment-form")?.addEventListener("submit", async e => {
    e.preventDefault();
    const amount = Number(document.getElementById("edit-wage-payment-amount").value);
    const date = document.getElementById("edit-wage-payment-date").value;
    const note = document.getElementById("edit-wage-payment-note").value.trim();
    if (!Number.isFinite(amount) || amount <= 0 || !date) { toast("Enter a valid amount and date"); return; }
    try {
      await updateDoc(doc(db, "wage_payments", paymentId), {
        amount, date, note, updatedAt: serverTimestamp(), updatedBy: currentUser.uid
      });
      closeModal();
      toast("Payment updated");
      loadWages();
    } catch (err) { toast("Couldn't update payment: " + err.message); }
  });
  document.getElementById("delete-wage-payment-btn")?.addEventListener("click", async () => {
    if (!window.confirm("Delete this wage payment? This will change the outstanding balance.")) return;
    try {
      await deleteDoc(doc(db, "wage_payments", paymentId));
      closeModal();
      toast("Payment deleted");
      loadWages();
    } catch (err) { toast("Couldn't delete payment: " + err.message); }
  });
}

async function recordPayment() {
  openModal(`
    <div class="modal-head">
      <h2>Record payment received</h2>
      <button class="modal-close" id="close-payment-modal">✕</button>
    </div>
    <p class="muted">Enter the amount your boss has paid. Your daily wage records will stay unchanged.</p>
    <form id="wage-payment-form">
      <label for="wage-payment-amount">Amount received (Ksh)</label>
      <input type="number" id="wage-payment-amount" min="1" step="1" placeholder="e.g. 500" required />
      <label for="wage-payment-date">Date received</label>
      <input type="date" id="wage-payment-date" value="${todayKey()}" max="${todayKey()}" required />
      <label for="wage-payment-note">Note (optional)</label>
      <input type="text" id="wage-payment-note" placeholder="e.g. Part payment" />
      <div class="spacer"></div>
      <button type="submit" class="btn btn-primary" id="save-wage-payment">Save payment</button>
    </form>
  `);

  document.getElementById("close-payment-modal")?.addEventListener("click", closeModal);
  document.getElementById("wage-payment-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const amount = Number(document.getElementById("wage-payment-amount").value);
    const date = document.getElementById("wage-payment-date").value;
    const note = document.getElementById("wage-payment-note").value.trim();
    if (!Number.isFinite(amount) || amount <= 0 || !date) {
      toast("Enter a valid amount and date");
      return;
    }

    const saveBtn = document.getElementById("save-wage-payment");
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    try {
      await addDoc(collection(db, "wage_payments"), {
        date, amount, note, createdAt: serverTimestamp(), loggedBy: currentUser.uid
      });
      closeModal();
      toast("Payment recorded");
      loadWages();
    } catch (err) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save payment";
      toast("Couldn't save payment: " + err.message);
    }
  });
}

// ---------- Cash to send: cash sales - wages taken - expenses - already sent ----------

async function loadCashPosition() {
  const box = document.getElementById("cash-card");
  if (!box) return;
  const start = new Date(CASH_TRACK_START + "T00:00:00");
  try {
    const [salesSnap, expSnap, wageSnap, wagePaymentsSnap, sentSnap] = await Promise.all([
      getDocs(query(collection(db, "transactions"), where("type", "==", "sale"), where("timestamp", ">=", Timestamp.fromDate(start)), orderBy("timestamp", "asc"))),
      getDocs(query(collection(db, "expenses"), where("timestamp", ">=", Timestamp.fromDate(start)), orderBy("timestamp", "asc"))),
      getDocs(query(collection(db, "wage_entries"), where("date", ">=", CASH_TRACK_START), orderBy("date", "asc"))),
      getDocs(query(collection(db, "wage_payments"), where("date", ">=", CASH_TRACK_START), orderBy("date", "asc"))),
      getDocs(query(collection(db, "sent_money"), where("timestamp", ">=", Timestamp.fromDate(start)), orderBy("timestamp", "asc")))
    ]);

    let cashSales = 0, paybillSales = 0, expenses = 0, wages = 0, sent = 0;
    salesSnap.forEach(d => {
      const t = d.data();
      if (t.payment === "cash") cashSales += t.price || 0;
      else if (t.payment === "paybill") paybillSales += t.price || 0;
    });
    expSnap.forEach(d => { expenses += d.data().amount || 0; });
    wageSnap.forEach(d => { wages += d.data().paidAmount || 0; });
    wagePaymentsSnap.forEach(d => { wages += d.data().amount || 0; });
    sentSnap.forEach(d => { sent += d.data().amount || 0; });

    const toSend = cashSales - wages - expenses - sent;
    const row = (label, val, sign = "") => `<div class="ledger-row"><div class="label">${label}</div><div class="mono">${sign}Ksh ${val.toLocaleString()}</div></div>`;

    box.innerHTML = `
      <div class="alert ${toSend > 0 ? "alert-danger" : "alert-good"} mono">
        ${toSend > 0 ? `Ksh ${toSend.toLocaleString()} still to send to owner` : toSend === 0 ? "All cash sent — nothing pending" : `Sent Ksh ${Math.abs(toSend).toLocaleString()} more than the cash recorded`}
      </div>
      ${row("Cash sales", cashSales)}
      ${row("Wages taken", wages, "− ")}
      ${row("Expenses", expenses, "− ")}
      ${row("Already sent", sent, "− ")}
      <p class="muted" style="margin-top:8px;">Paybill sales (paid direct, nothing to send): Ksh ${paybillSales.toLocaleString()}. Counting from ${dateKeyToLabel(CASH_TRACK_START)}; only sales marked Cash or Paybill are included.</p>
    `;
  } catch (err) {
    box.innerHTML = `<div class="alert alert-danger mono">Couldn't work out the cash total: ${escapeHtml(err.message)}</div>`;
  }
}

// ---------- Money sent to owner (paybill / M-Pesa) ----------

async function loadSentMoney() {
  const box = document.getElementById("sent-list");
  if (!box) return;
  let snap;
  try {
    snap = await getDocs(query(collection(db, "sent_money"), orderBy("timestamp", "desc"), limit(20)));
  } catch (err) {
    box.innerHTML = `<div class="alert alert-danger mono">Couldn't load this section: ${escapeHtml(err.message)}. Add a Firestore rule for "sent_money".</div>`;
    return;
  }
  let total = 0;
  let rows = "";
  snap.forEach(d => {
    const s = d.data();
    total += s.amount || 0;
    const dateStr = s.timestamp ? s.timestamp.toDate().toLocaleDateString() : "";
    rows += `
      <div class="ledger-row">
        <div>
          <div class="label">${escapeHtml(s.method || "Sent")}</div>
          <div class="muted mono">${dateStr} · ${escapeHtml(s.byName || "—")}</div>
          ${s.note ? `<div class="muted" style="margin-top:2px;">${escapeHtml(s.note)}</div>` : ""}
        </div>
        <div style="display:flex; align-items:center; gap:10px;">
          <div class="mono">Ksh ${(s.amount || 0).toLocaleString()}</div>
          ${canEdit() ? `<button class="btn btn-outline btn-sm" data-del-sent="${d.id}">Delete</button>` : ""}
        </div>
      </div>`;
  });

  box.innerHTML = `
    <div class="alert alert-info mono">Ksh ${total.toLocaleString()} sent (last 20 entries)</div>
    ${rows || `<p class="muted">Nothing recorded as sent yet.</p>`}
  `;

  box.querySelectorAll("[data-del-sent]").forEach(btn => {
    btn.addEventListener("click", async () => {
      if (!window.confirm("Delete this entry? This can't be undone.")) return;
      await deleteDoc(doc(db, "sent_money", btn.dataset.delSent));
      toast("Entry deleted");
      loadSentMoney();
      loadCashPosition();
    });
  });
}

async function addSentMoney() {
  const amount = Number(document.getElementById("send-amount").value);
  const dateKey = document.getElementById("send-date").value || todayKey();
  const method = document.getElementById("send-method").value;
  const note = document.getElementById("send-note").value.trim();
  if (!amount || amount <= 0) { toast("Enter the amount sent"); return; }

  try {
    await addDoc(collection(db, "sent_money"), {
      amount, method, note,
      timestamp: entryTimestamp(dateKey),
      by: currentUser.uid,
      byName: profile.name
    });
  } catch (err) {
    toast("Couldn't save: " + err.message);
    return;
  }
  document.getElementById("send-amount").value = "";
  document.getElementById("send-note").value = "";
  toast(isPastDateKey(dateKey) ? `Saved for ${dateKeyToLabel(dateKey)}` : "Saved");
  loadSentMoney();
  loadCashPosition();
}

async function loadExpenses() {
  const box = document.getElementById("expenses-list");
  const snap = await getDocs(query(collection(db, "expenses"), orderBy("timestamp", "desc"), limit(20)));
  let total = 0;
  let rows = "";
  snap.forEach(d => {
    const e = d.data();
    total += e.amount || 0;
    const dateStr = e.timestamp ? e.timestamp.toDate().toLocaleDateString() : "";
    rows += `
      <div class="ledger-row">
        <div>
          <div class="label">${e.description || "Expense"}</div>
          <div class="muted mono">${dateStr} · ${e.byName || "—"}</div>
        </div>
        <div class="mono">Ksh ${e.amount || 0}</div>
      </div>`;
  });

  box.innerHTML = `
    <div class="alert alert-info mono">Ksh ${total.toLocaleString()} spent (last 20 entries)</div>
    ${rows || `<p class="muted">No expenses logged yet.</p>`}
  `;
}

async function addExpense() {
  const descEl = document.getElementById("exp-desc");
  const amtEl = document.getElementById("exp-amount");
  const description = descEl.value.trim();
  const amount = Number(amtEl.value);
  if (!description || !amount) { toast("Enter what it was for and the amount"); return; }

  await addDoc(collection(db, "expenses"), {
    description,
    amount,
    timestamp: serverTimestamp(),
    by: currentUser.uid,
    byName: profile.name
  });
  descEl.value = "";
  amtEl.value = "";
  toast("Expense added");
  loadExpenses();
  loadCashPosition();
}

// ============================================================
// SETTINGS / MORE
// ============================================================

function renderSettings() {
  contentEl.innerHTML = `
    <div class="eyebrow">Account</div>
    <h1>More</h1>
    <div class="card">
      <div class="label">${profile.name}</div>
      <div class="muted mono">${profile.role.toUpperCase()}</div>
    </div>

    <h2 style="margin-top:16px;">Sales history</h2>
    <div class="card">
      <label for="history-date">Pick a date</label>
      <input type="date" id="history-date" />
      <div class="spacer"></div>
      <button class="btn btn-outline" id="history-view-btn">View sales for this day</button>
    </div>

    <h2 style="margin-top:16px;">Records</h2>
    <div class="card" id="first-tx-card"><div class="loading-dots">Loading…</div></div>

    ${isOwner() ? `
      <h2 style="margin-top:16px;">Backfill a day's records</h2>
      <p class="muted" style="margin-top:-6px;">For days that were sold outside the app (e.g. WhatsApp orders) and never logged. Adds a backdated revenue total, expense, and/or wage-paid mark for the date you pick.</p>
      <div class="card">
        <label for="bf-date">Date</label>
        <input type="date" id="bf-date" />

        <label for="bf-revenue" style="margin-top:8px;">Revenue for that day (Ksh, optional)</label>
        <input type="number" id="bf-revenue" placeholder="e.g. 2200" />

        <label for="bf-exp-desc" style="margin-top:8px;">Expense for that day (optional — add one at a time)</label>
        <input type="text" id="bf-exp-desc" placeholder="e.g. Electricity" />
        <input type="number" id="bf-exp-amount" placeholder="Amount (Ksh)" style="margin-top:6px;" />

        <label style="margin-top:10px; display:flex; align-items:center; gap:8px;">
          <input type="checkbox" id="bf-wage-cleared" /> Mark wage fully paid for this date
        </label>

        <div class="spacer"></div>
        <button class="btn btn-primary" id="bf-save-btn">Save for this date</button>
        <div class="muted mono" id="bf-status" style="margin-top:8px;"></div>
      </div>
    ` : ""}

    ${isOwner() ? `<h2 style="margin-top:16px;">Staff permissions</h2><div id="staff-list"><div class="loading-dots">Loading…</div></div>` : ""}
    <button class="btn btn-outline" id="logout-btn" style="margin-top:20px;">Log out</button>
  `;

  document.getElementById("history-view-btn").addEventListener("click", () => {
    const val = document.getElementById("history-date").value;
    if (!val) { toast("Pick a date first"); return; }
    const [y, m, d] = val.split("-").map(Number);
    showSalesForDate(new Date(y, m - 1, d));
  });

  document.getElementById("bf-save-btn")?.addEventListener("click", saveBackfillEntry);

  document.getElementById("logout-btn").addEventListener("click", async () => {
    await signOut(auth);
    window.location.href = "index.html";
  });

  loadFirstTransactionDate();
  if (isOwner()) loadStaffList();
}

async function loadFirstTransactionDate() {
  const box = document.getElementById("first-tx-card");
  if (!box) return;
  const snap = await getDocs(query(collection(db, "transactions"), orderBy("timestamp", "asc"), limit(1)));
  if (snap.empty) {
    box.innerHTML = `<p class="muted">No transactions logged yet.</p>`;
    return;
  }
  const t = snap.docs[0].data();
  const dt = t.timestamp ? t.timestamp.toDate() : null;
  box.innerHTML = `
    <div class="label">First transaction</div>
    <div class="mono">${dt ? dt.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "short", day: "numeric" }) : "Unknown date"}</div>
    <div class="muted mono" style="margin-top:4px;">${categoryLabel(t.category, t.subtype)} · ${t.type}</div>
  `;
}

async function saveBackfillEntry() {
  const dateVal = document.getElementById("bf-date").value;
  if (!dateVal) { toast("Pick a date first"); return; }
  const [y, m, d] = dateVal.split("-").map(Number);
  const dayDate = new Date(y, m - 1, d, 12, 0, 0); // midday, avoids timezone edge cases
  const dateKey = toDateKey(dayDate);

  const revenueStr = document.getElementById("bf-revenue").value;
  const expDesc = document.getElementById("bf-exp-desc").value.trim();
  const expAmountStr = document.getElementById("bf-exp-amount").value;
  const markWagePaid = document.getElementById("bf-wage-cleared").checked;

  const actions = [];

  if (revenueStr && Number(revenueStr) > 0) {
    await addDoc(collection(db, "transactions"), {
      type: "sale", category: "backfill", subtype: "lump_sum",
      qty: 1, price: Number(revenueStr),
      note: "Backfilled total for the day",
      by: currentUser.uid, byName: profile.name,
      timestamp: Timestamp.fromDate(dayDate)
    });
    actions.push(`Ksh ${revenueStr} revenue`);
  }

  if (expDesc && expAmountStr && Number(expAmountStr) > 0) {
    await addDoc(collection(db, "expenses"), {
      description: expDesc, amount: Number(expAmountStr),
      timestamp: Timestamp.fromDate(dayDate),
      by: currentUser.uid, byName: profile.name
    });
    actions.push(`Ksh ${expAmountStr} expense (${expDesc})`);
  }

  if (markWagePaid) {
    await setDoc(doc(db, "wage_entries", dateKey), {
      date: dateKey, amountDue: DEFAULT_DAILY_WAGE, paidAmount: DEFAULT_DAILY_WAGE,
      dayOff: false, updatedAt: serverTimestamp(), loggedBy: currentUser.uid
    }, { merge: true });
    actions.push("wage marked paid");
  }

  const statusEl = document.getElementById("bf-status");
  if (!actions.length) { toast("Nothing entered"); return; }

  statusEl.textContent = `Saved for ${dateKeyToLabel(dateKey)}: ${actions.join(" · ")}`;
  document.getElementById("bf-revenue").value = "";
  document.getElementById("bf-exp-desc").value = "";
  document.getElementById("bf-exp-amount").value = "";
  document.getElementById("bf-wage-cleared").checked = false;
  toast(`Saved ${dateKeyToLabel(dateKey)}`);
  loadFirstTransactionDate();
}

async function loadStaffList() {
  const snap = await getDocs(collection(db, "users"));
  const box = document.getElementById("staff-list");
  let rows = "";
  snap.forEach(d => {
    const u = d.data();
    if (!u.role || u.role === "owner") return;
    const isEditor = u.role === "editor";
    rows += `
      <div class="ledger-row">
        <div class="label">${u.name}</div>
        <button class="btn btn-sm ${isEditor ? "btn-primary" : "btn-outline"}" data-uid="${d.id}" data-role="${u.role}">
          ${isEditor ? "Editor (tap to make viewer)" : "Viewer (tap to allow edits)"}
        </button>
      </div>`;
  });
  box.innerHTML = rows || `<p class="muted">No other staff accounts yet.</p>`;

  box.querySelectorAll("[data-uid]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const newRole = btn.dataset.role === "editor" ? "viewer" : "editor";
      await updateDoc(doc(db, "users", btn.dataset.uid), { role: newRole });
      toast(`Access updated to ${newRole}`);
      loadStaffList();
    });
  });
}
