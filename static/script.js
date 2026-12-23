const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const CURRENT_USER = window.CURRENT_USER || {
  display_name: null, is_superuser: false, is_manager: false, staff_name: null,
};
const IS_SUPERUSER = !!CURRENT_USER.is_superuser;
// Superuser or Clare - the only roles that get Payroll and Employees.
const IS_MANAGER = !!CURRENT_USER.is_manager;
// A machine operator opens Cup Printing to look, not to change it (unless the
// superuser lets them); the server refuses the writes, this tidies the screen.
if (CURRENT_USER.cup_printing_read_only) {
  document.body.classList.add("cup-readonly");
  document.addEventListener("dragstart", (e) => {
    if (e.target.closest && e.target.closest("[draggable]")) e.preventDefault();
  }, true);
}
// A co-owner opens Employees and Time Off to look, never to change
const HR_VIEW_ONLY = !IS_MANAGER && !CURRENT_USER.staff_name && !!CURRENT_USER.can_view_payroll;

const userMenuBtn = document.getElementById("userMenuBtn");
const userMenu = document.getElementById("userMenu");
if (userMenuBtn && userMenu) {
  userMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    userMenu.classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!userMenu.classList.contains("hidden") && !userMenu.contains(e.target)) {
      userMenu.classList.add("hidden");
    }
  });
}

// Staff without the Employees tab still need to be able to change their
// own PIN - same self-service endpoint their Employees card used to hit.
// There are two of these: the desktop account dropdown and the phone's
// hamburger menu.
document.querySelectorAll(".change-pin-btn").forEach((changePinBtn) => {
  changePinBtn.addEventListener("click", async () => {
    const pin = window.prompt("Enter your new PIN (at least 4 characters):");
    if (!pin) return;
    if (pin.length < 4) {
      alert("PIN must be at least 4 characters.");
      return;
    }
    if (window.prompt("Type the new PIN again to confirm:") !== pin) {
      alert("The PINs didn't match. Nothing was changed.");
      return;
    }
    const res = await fetch(`/api/staff/${encodeURIComponent(CURRENT_USER.staff_name)}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json().catch(() => ({}));
    alert(res.ok ? "PIN changed. Use it the next time you log in." : data.message || "Could not change your PIN.");
  });
});

// Mobile nav: the tab strip collapses behind a hamburger below `sm`.
// Tailwind's `sm:flex` wins over the `hidden` class at desktop widths, so
// toggling `hidden` here only ever affects the phone layout.
const navToggle = document.getElementById("navToggle");
const navTabs = document.getElementById("navTabs");
if (navToggle && navTabs) {
  const setNavOpen = (open) => {
    navTabs.classList.toggle("hidden", !open);
    document.getElementById("navIconOpen").classList.toggle("hidden", open);
    document.getElementById("navIconClose").classList.toggle("hidden", !open);
    navToggle.setAttribute("aria-expanded", String(open));
  };
  navToggle.addEventListener("click", () => setNavOpen(navTabs.classList.contains("hidden")));
  // picking a destination closes the menu, the way a phone nav should
  navTabs.addEventListener("click", (e) => {
    if (e.target.closest(".tab-btn")) setNavOpen(false);
  });
}

const monthSelect = document.getElementById("monthSelect");
const yearSelect = document.getElementById("yearSelect");
const generateBtn = document.getElementById("generateBtn");
const downloadPdfBtn = document.getElementById("downloadPdfBtn");
const snapshotSelect = document.getElementById("snapshotSelect");
const createSnapshotBtn = document.getElementById("createSnapshotBtn");
const restoreSnapshotBtn = document.getElementById("restoreSnapshotBtn");
const summaryEl = document.getElementById("summary");
const tableHeadRow = document.getElementById("tableHeadRow");
const tableBody = document.getElementById("tableBody");
const emptyState = document.getElementById("emptyState");
const scheduleTable = document.getElementById("scheduleTable");

function initSelectors() {
  MONTH_NAMES.forEach((name, i) => {
    const opt = document.createElement("option");
    opt.value = i + 1;
    opt.textContent = name;
    monthSelect.appendChild(opt);
  });

  const now = new Date();
  monthSelect.value = now.getMonth() + 1;

  const currentYear = now.getFullYear();
  for (let y = currentYear - 1; y <= currentYear + 2; y++) {
    const opt = document.createElement("option");
    opt.value = y;
    opt.textContent = y;
    if (y === currentYear) opt.selected = true;
    yearSelect.appendChild(opt);
  }
}

// Tailwind utility classes per shift label - chip background/text/border
// Sales shifts use soft/light badges; machine-op days use bold solid
// badges so Printer/Checker read as clearly distinct from Half Day/Closing
// and from each other.
const CHIP_CLASSES = {
  Opening: "bg-blue-50 text-brand-blue border-l-2 border-brand-blue",
  Closing: "bg-gray-100 text-black border-l-2 border-black",
  "Half Day": "bg-[#F4EBDF] text-brand-tan border-l-2 border-brand-tan",
  Inventory: "bg-green-50 text-brand-green border-l-2 border-brand-green",
  Printer: "bg-[#e3d1ba] text-[#8a6a3e] border-l-2 border-[#8a6a3e]",
  Checker: "bg-gray-300 text-black border-l-2 border-black",
  "Paid Time Off": "bg-purple-50 text-purple-700 border-l-2 border-purple-700",
};

function chipClasses(label) {
  return CHIP_CLASSES[label] || "bg-gray-50 text-black border-l-2 border-gray-300";
}

// Shifts a person can be manually reassigned to, keyed by staff category.
// Mirrors EDITABLE_OPTIONS in app.py.
const EDITABLE_OPTIONS = {
  manager: ["Opening", "Closing", "Half Day", "Inventory", "Paid Time Off", "Off"],
  sales: ["Opening", "Closing", "Half Day", "Inventory", "Paid Time Off", "Off"],
  sales_pt: ["Opening", "Closing", "Half Day", "Inventory", "Paid Time Off", "Off"],
  machine: ["Printer", "Checker", "Half Day", "Inventory", "Paid Time Off", "Off"],
};

function cellDisplayHtml(label, timeRange) {
  if (!label || label === "Off") {
    return `<span class="inline-block bg-gray-50 border border-gray-200 text-gray-400 text-xs rounded-md px-2 py-1">Off</span>`;
  }
  return `<span class="inline-flex flex-col items-start gap-0.5 rounded-md px-2.5 py-1.5 text-xs leading-tight ${chipClasses(label)}">
             <span class="font-semibold">${label}</span>
             <span class="text-[10px] opacity-70">${timeRange}</span>
           </span>`;
}

async function updateEntry(name, date, label) {
  const res = await fetch("/api/schedule/entry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, date, label }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Update failed");
  }
  return res.json();
}

function openCellEditor(td) {
  const options = EDITABLE_OPTIONS[td.dataset.category] || ["Off"];
  const current = td.dataset.label;

  const select = document.createElement("select");
  select.className =
    "text-xs border border-gray-300 rounded-md px-1.5 py-1 font-mono bg-white focus:outline-none focus:ring-2 focus:ring-brand-blue";
  options.forEach((opt) => {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    if (opt === current) o.selected = true;
    select.appendChild(o);
  });

  td.innerHTML = "";
  td.appendChild(select);
  select.focus();

  let saving = false;

  select.addEventListener("blur", () => {
    if (saving) return;
    td.innerHTML = cellDisplayHtml(td.dataset.label, td.dataset.timeRange);
  });

  select.addEventListener("change", async () => {
    saving = true;
    select.disabled = true;
    try {
      const result = await updateEntry(td.dataset.name, td.dataset.date, select.value);
      td.dataset.label = result.label;
      td.dataset.timeRange = result.time_range || "";
      await loadSchedule();
    } catch (err) {
      alert("Could not update the schedule. Please try again.");
      td.innerHTML = cellDisplayHtml(td.dataset.label, td.dataset.timeRange);
    }
  });
}

async function loadSchedule() {
  const year = yearSelect.value;
  const month = monthSelect.value;
  const res = await fetch(`/api/schedule?year=${year}&month=${month}`);
  const data = await res.json();
  loadSnapshots();
  renderLastEdited(data.last_edited);

  if (!data.days || data.days.length === 0 || Object.values(data.staff_counts).every((c) => c === 0)) {
    scheduleTable.style.display = "none";
    emptyState.style.display = "block";
    if (summaryEl) summaryEl.innerHTML = "";
    downloadPdfBtn.disabled = true;
    return;
  }

  scheduleTable.style.display = "table";
  emptyState.style.display = "none";
  downloadPdfBtn.disabled = false;

  renderSummary(data.staff, data.staff_counts);
  renderTable(data.days, data.staff);
}

function renderLastEdited(lastEdited) {
  const el = document.getElementById("lastEditedLabel");
  if (!el) return;
  if (!lastEdited) {
    el.textContent = "";
    return;
  }
  const when = new Date(lastEdited.at).toLocaleString(undefined, {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
  el.textContent = `Last edited by ${lastEdited.by} · ${when} · ${lastEdited.action}`;
}

async function loadSnapshots() {
  // the snapshot controls only exist for the superuser
  if (!snapshotSelect || !restoreSnapshotBtn) return;
  const year = yearSelect.value;
  const month = monthSelect.value;
  const res = await fetch(`/api/schedule/snapshots?year=${year}&month=${month}`);
  const data = await res.json();

  if (!data.snapshots.length) {
    snapshotSelect.innerHTML = `<option value="">No snapshots</option>`;
    restoreSnapshotBtn.disabled = true;
    return;
  }
  snapshotSelect.innerHTML = data.snapshots.map((s) => `<option value="${s.id}">${s.label}</option>`).join("");
  restoreSnapshotBtn.disabled = !IS_SUPERUSER;
}

async function createSnapshot() {
  if (!IS_SUPERUSER) return;
  createSnapshotBtn.disabled = true;
  const original = createSnapshotBtn.textContent;
  createSnapshotBtn.textContent = "Saving…";
  try {
    const res = await fetch("/api/schedule/snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ year: yearSelect.value, month: monthSelect.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.message || "Could not create a snapshot.");
      return;
    }
    await loadSnapshots();
    snapshotSelect.value = data.id;
  } finally {
    createSnapshotBtn.disabled = !IS_SUPERUSER;
    createSnapshotBtn.textContent = original;
  }
}

async function restoreSnapshot() {
  if (!IS_SUPERUSER) return;
  const snapshotId = snapshotSelect.value;
  if (!snapshotId) return;
  const label = snapshotSelect.options[snapshotSelect.selectedIndex].textContent;
  const monthName = MONTH_NAMES[parseInt(monthSelect.value, 10) - 1];
  const confirmed = window.confirm(
    `Restore "${label}"?\n\n` +
      `This replaces the entire current schedule for ${monthName} ${yearSelect.value} with what was saved in that snapshot - any changes made since won't be recoverable unless you snapshot first.`
  );
  if (!confirmed) return;

  restoreSnapshotBtn.disabled = true;
  const original = restoreSnapshotBtn.textContent;
  restoreSnapshotBtn.textContent = "Restoring…";
  try {
    const res = await fetch(`/api/schedule/snapshot/${snapshotId}/restore`, { method: "POST" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.message || "Could not restore that snapshot.");
      return;
    }
    await loadSchedule();
  } finally {
    restoreSnapshotBtn.disabled = !IS_SUPERUSER;
    restoreSnapshotBtn.textContent = original;
  }
}

function renderSummary(staff, counts) {
  if (!summaryEl) return; // day-count cards are branch-only
  summaryEl.innerHTML = "";
  staff.forEach((s) => {
    const card = document.createElement("div");
    card.className = "bg-white border border-gray-200 rounded-xl px-4 py-3.5 shadow-sm";
    const targetLabel = s.target ? `/ ${s.target} target` : "";
    card.innerHTML = `
      <p class="font-display font-semibold text-base leading-tight mb-0.5">${s.name}</p>
      <p class="text-[11px] text-gray-500 mb-2.5">${s.role} · ${s.employment}</p>
      <span class="text-xl text-brand-blue font-medium">${counts[s.name] ?? 0}</span>
      <span class="text-[11px] text-gray-500 ml-1">days ${targetLabel}</span>
    `;
    summaryEl.appendChild(card);
  });
}

const SCHEDULE_GROUP_LABELS = { sales: "Sales", printing: "Printing" };

function renderTable(days, staff) {
  // the first column of each group after the first gets a divider, so the
  // two sides of the shop read as two blocks
  const startsGroup = (i) => i > 0 && staff[i].group !== staff[i - 1].group;
  const groupRow = document.getElementById("tableGroupRow");
  if (groupRow) {
    const runs = [];
    staff.forEach((s) => {
      if (runs.length && runs[runs.length - 1].group === s.group) runs[runs.length - 1].count += 1;
      else runs.push({ group: s.group, count: 1 });
    });
    groupRow.innerHTML =
      `<th></th>` +
      runs
        .map(
          (r, i) =>
            `<th colspan="${r.count}" class="text-center text-xs font-mono uppercase tracking-widest font-semibold px-3.5 py-1.5 bg-white/10${i ? " border-l border-white/30" : ""}">${SCHEDULE_GROUP_LABELS[r.group] || ""}</th>`
        )
        .join("") +
      `<th></th>`;
  }
  tableHeadRow.innerHTML =
    `<th class="text-left text-sm font-mono uppercase tracking-wide font-medium px-3.5 py-2.5 min-w-[70px]">Date</th>` +
    staff
      .map(
        (s, i) =>
          `<th class="text-left text-sm font-mono uppercase tracking-wide font-medium px-3.5 py-2.5${startsGroup(i) ? " border-l border-white/30" : ""}">${s.name}</th>`
      )
      .join("") +
    `<th class="text-left text-sm font-mono uppercase tracking-wide font-medium px-3.5 py-2.5">Off Today</th>`;

  tableBody.innerHTML = "";
  days.forEach((day) => {
    const tr = document.createElement("tr");
    const wd = day.weekday;
    // a holiday row is light purple whatever day of the week it falls on
    if (day.holiday) tr.className = "bg-purple-100/70 holiday-row";
    else if (wd === "Sunday") tr.className = "bg-green-50/40";
    else if (wd === "Saturday") tr.className = "bg-gray-50";

    const dateTd = document.createElement("td");
    dateTd.className = "px-3.5 py-2.5 align-top whitespace-nowrap";
    dateTd.innerHTML = `<span class="font-medium text-[15px]">${day.day_num}</span><span class="block text-[10px] uppercase tracking-wide text-gray-500 mt-0.5">${day.weekday_short}</span>` +
      (day.holiday
        ? `<span class="block text-[9px] font-semibold leading-tight mt-0.5 max-w-[5.5rem] whitespace-normal text-purple-700" title="${escapeHtml(day.holiday.name)} - ${day.holiday.type === "regular" ? "regular holiday" : "special non-working day"}">${escapeHtml(day.holiday.name)}</span>`
        : "");
    tr.appendChild(dateTd);

    staff.forEach((s, i) => {
      const td = document.createElement("td");
      // only managers can reassign shifts, so only they get the clickable
      // affordance - everyone else sees a plain read-only cell
      td.className =
        (IS_MANAGER
          ? "px-3.5 py-2.5 align-top cursor-pointer hover:bg-blue-50/40 transition schedule-cell"
          : "px-3.5 py-2.5 align-top") + (startsGroup(i) ? " border-l border-gray-200" : "");
      td.dataset.name = s.name;
      td.dataset.date = day.date;
      // a machine operator gets Printer / Checker even if filed under another category
      td.dataset.category = s.group === "printing" ? "machine" : s.category;
      const entry = day.entries.find((e) => e.name === s.name) || null;
      td.dataset.label = entry ? entry.shift_label : "Off";
      td.dataset.timeRange = entry ? entry.time_range : "";
      td.innerHTML = cellDisplayHtml(td.dataset.label, td.dataset.timeRange);
      tr.appendChild(td);
    });

    const offTd = document.createElement("td");
    offTd.className = "px-3.5 py-2.5 align-top";
    offTd.innerHTML = day.off.length
      ? day.off
          .map((n) => `<span class="inline-block bg-gray-50 border border-gray-200 rounded-md px-2 py-0.5 mr-1 mb-1 text-[11px] text-gray-500">${n}</span>`)
          .join("")
      : `<span class="text-gray-300">—</span>`;
    tr.appendChild(offTd);

    tableBody.appendChild(tr);
  });
}

async function generateSchedule() {
  if (!IS_SUPERUSER) return;
  const monthName = MONTH_NAMES[parseInt(monthSelect.value, 10) - 1];
  // A month that has already ended is history: payroll and the 13th month read
  // it. Generating it again throws the saved days away, so say so plainly (this
  // is how a January 2026 generation replaced the year-end one by mistake).
  const now = new Date();
  const picked = Number(yearSelect.value) * 12 + (Number(monthSelect.value) - 1);
  if (picked < now.getFullYear() * 12 + now.getMonth()) {
    const sure = window.confirm(
      `${monthName} ${yearSelect.value} is already over.\n\n` +
        "Generating it again deletes the saved days for that month - payroll and the 13th month use them. " +
        "Did you mean a later month or year? Press OK only if you really want to replace this past month."
    );
    if (!sure) return;
  }
  const confirmed = window.confirm(
    `Regenerate the schedule for ${monthName} ${yearSelect.value}?\n\n` +
      "This replaces the entire saved schedule for that month, including any manual reassignments (Paid Time Off, edited shifts, etc.) - they'll be lost."
  );
  if (!confirmed) return;

  generateBtn.disabled = true;
  generateBtn.textContent = "Generating…";
  try {
    await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ year: yearSelect.value, month: monthSelect.value }),
    });
    await loadSchedule();
  } finally {
    generateBtn.disabled = !IS_SUPERUSER;
    generateBtn.textContent = "Generate schedule";
  }
}

async function downloadPdf() {
  downloadPdfBtn.disabled = true;
  const original = downloadPdfBtn.innerHTML;
  downloadPdfBtn.textContent = "Preparing…";
  try {
    const year = yearSelect.value;
    const month = monthSelect.value;
    const res = await fetch(`/api/schedule/pdf?year=${year}&month=${month}`);
    if (!res.ok) throw new Error("PDF generation failed");
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `duty-roster-${year}-${String(month).padStart(2, "0")}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  } catch (err) {
    alert("Could not generate the PDF. Try generating the schedule first.");
  } finally {
    downloadPdfBtn.innerHTML = original;
    downloadPdfBtn.disabled = false;
  }
}

// Generate/snapshot/restore aren't rendered for anyone but the superuser,
// so these are all conditional now.
if (generateBtn) generateBtn.addEventListener("click", generateSchedule);
if (createSnapshotBtn) createSnapshotBtn.addEventListener("click", createSnapshot);
if (restoreSnapshotBtn) restoreSnapshotBtn.addEventListener("click", restoreSnapshot);
downloadPdfBtn.addEventListener("click", downloadPdf);
monthSelect.addEventListener("change", loadSchedule);
yearSelect.addEventListener("change", loadSchedule);
tableBody.addEventListener("click", (e) => {
  if (!IS_MANAGER) return;
  const td = e.target.closest(".schedule-cell");
  if (!td || td.querySelector("select")) return;
  openCellEditor(td);
});

initSelectors();
loadSchedule();

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------
const tabDashboardBtn = document.getElementById("tabDashboardBtn");
const dashboardView = document.getElementById("dashboardView");
const tabScheduleBtn = document.getElementById("tabScheduleBtn");
const tabLeaveBtn = document.getElementById("tabLeaveBtn");
const leaveView = document.getElementById("leaveView");
const tabPayrollBtn = document.getElementById("tabPayrollBtn");
const tabCupBonusBtn = document.getElementById("tabCupBonusBtn");
const tabHolidaysBtn = document.getElementById("tabHolidaysBtn");
const holidaysView = document.getElementById("holidaysView");
const cupBonusView = document.getElementById("cupBonusView");
const tabEmployeesBtn = document.getElementById("tabEmployeesBtn");
const tabActivityBtn = document.getElementById("tabActivityBtn");
const activityView = document.getElementById("activityView");
const tabStatusBtn = document.getElementById("tabStatusBtn");
const tabCupDashBtn = document.getElementById("tabCupDashBtn");
const cupDashView = document.getElementById("cupDashView");
const statusView = document.getElementById("statusView");
const tabPrintBtn = document.getElementById("tabPrintBtn");
const printView = document.getElementById("printView");
const tabCupPrintsBtn = document.getElementById("tabCupPrintsBtn");
const cupPrintsView = document.getElementById("cupPrintsView");
const tabPrintClientsBtn = document.getElementById("tabPrintClientsBtn");
const tabClientsDashBtn = document.getElementById("tabClientsDashBtn");
const clientsDashView = document.getElementById("clientsDashView");
const printClientsView = document.getElementById("printClientsView");
const tabPricingBtn = document.getElementById("tabPricingBtn");
const pricingView = document.getElementById("pricingView");
const tabAdminBtn = document.getElementById("tabAdminBtn");
const adminView = document.getElementById("adminView");
const tabMyPayBtn = document.getElementById("tabMyPayBtn");
const myPayView = document.getElementById("myPayView");
const tabMyInfoBtn = document.getElementById("tabMyInfoBtn");
const myInfoView = document.getElementById("myInfoView");
const tabCollectionsBtn = document.getElementById("tabCollectionsBtn");
const collectionsView = document.getElementById("collectionsView");
const tabExpensesBtn = document.getElementById("tabExpensesBtn");
const expensesView = document.getElementById("expensesView");
const tabInventoryBtn = document.getElementById("tabInventoryBtn");
const inventoryView = document.getElementById("inventoryView");
const tabDiscountsBtn = document.getElementById("tabDiscountsBtn");
const discountsView = document.getElementById("discountsView");
const tabProductsBtn = document.getElementById("tabProductsBtn");
const productsView = document.getElementById("productsView");
const tabNotesBtn = document.getElementById("tabNotesBtn");
const notesView = document.getElementById("notesView");
const OPS_TAB_DEFS = [
  ["masterSales", "tabMasterSalesBtn", "masterSalesView"],
  ["monthlyOpex", "tabMonthlyOpexBtn", "monthlyOpexView"],
  ["suppliers", "tabSuppliersBtn", "suppliersView"],
  ["purchaseOrders", "tabPurchaseOrdersBtn", "purchaseOrdersView"],
  ["operatingExpense", "tabOperatingExpenseBtn", "operatingExpenseView"],
  ["capitalExpense", "tabCapitalExpenseBtn", "capitalExpenseView"],
  ["monthlySales", "tabMonthlySalesBtn", "monthlySalesView"],
];
const payrollControls = document.getElementById("payrollControls");
const scheduleView = document.getElementById("scheduleView");
const payrollView = document.getElementById("payrollView");
const employeesView = document.getElementById("employeesView");

// Payroll/Employees buttons only exist in the DOM for managers, so their
// tabs are only registered when they do.
const TABS = {
  dashboard: { btn: tabDashboardBtn, view: dashboardView, controls: null },
  schedule: { btn: tabScheduleBtn, view: scheduleView, controls: null },
};
// Time Off only exists for people who take leave or approve it.
if (tabLeaveBtn) TABS.leave = { btn: tabLeaveBtn, view: leaveView, controls: null };
if (tabPayrollBtn) TABS.payroll = { btn: tabPayrollBtn, view: payrollView, controls: payrollControls };
// shares the Payroll tab's month / year / 10th-25th selectors
if (tabHolidaysBtn) TABS.holidays = { btn: tabHolidaysBtn, view: holidaysView, controls: null };
if (tabCupBonusBtn) TABS.cupbonus = { btn: tabCupBonusBtn, view: cupBonusView, controls: payrollControls };
if (tabEmployeesBtn) TABS.employees = { btn: tabEmployeesBtn, view: employeesView, controls: null };
if (tabActivityBtn) TABS.activity = { btn: tabActivityBtn, view: activityView, controls: null };
if (tabCupDashBtn) TABS.cupdash = { btn: tabCupDashBtn, view: cupDashView, controls: null };
if (tabStatusBtn) TABS.status = { btn: tabStatusBtn, view: statusView, controls: null };
if (tabPrintBtn) TABS.print = { btn: tabPrintBtn, view: printView, controls: null };
if (tabCupPrintsBtn) TABS.cupprints = { btn: tabCupPrintsBtn, view: cupPrintsView, controls: null };
if (tabClientsDashBtn) TABS.clientsdash = { btn: tabClientsDashBtn, view: clientsDashView, controls: null };
if (tabPrintClientsBtn) TABS.printclients = { btn: tabPrintClientsBtn, view: printClientsView, controls: null };
if (tabPricingBtn) TABS.pricing = { btn: tabPricingBtn, view: pricingView, controls: null };
if (tabAdminBtn) TABS.admin = { btn: tabAdminBtn, view: adminView, controls: null };
if (tabMyPayBtn) TABS.mypay = { btn: tabMyPayBtn, view: myPayView, controls: null };
if (tabMyInfoBtn) TABS.myinfo = { btn: tabMyInfoBtn, view: myInfoView, controls: null };
if (tabCollectionsBtn) TABS.collections = { btn: tabCollectionsBtn, view: collectionsView, controls: null };
if (tabExpensesBtn) TABS.expenses = { btn: tabExpensesBtn, view: expensesView, controls: null };
if (tabInventoryBtn) TABS.inventory = { btn: tabInventoryBtn, view: inventoryView, controls: null };
if (tabDiscountsBtn) TABS.discounts = { btn: tabDiscountsBtn, view: discountsView, controls: null };
if (tabNotesBtn) TABS.notes = { btn: tabNotesBtn, view: notesView, controls: null };
if (tabProductsBtn) TABS.products = { btn: tabProductsBtn, view: productsView, controls: null };
// Operations only exists for the superuser and co-owners.
OPS_TAB_DEFS.forEach(([name, btnId, viewId]) => {
  const btn = document.getElementById(btnId);
  if (btn) TABS[name] = { btn, view: document.getElementById(viewId), controls: null };
});
const loadedOnce = { payroll: false, employees: false, leave: false, activity: false };

function showTab(tab) {
  Object.entries(TABS).forEach(([name, t]) => {
    const active = name === tab;
    t.btn.classList.toggle("active-tab", active);
    t.view.style.display = active ? "block" : "none";
    if (t.controls) t.controls.style.display = active ? "flex" : "none";
  });
  // two tabs share the payroll controls, so whichever of them is open keeps them
  if ((tab === "payroll" || tab === "cupbonus") && payrollControls) payrollControls.style.display = "flex";
  if (tab === "cupbonus") loadPayroll();
  if (tab === "holidays") loadHolidays();
  if (tab === "payroll" && !loadedOnce.payroll) {
    loadedOnce.payroll = true;
    loadPayroll();
    loadThirteenthMonth();
  }
  if (tab === "employees" && !loadedOnce.employees) {
    loadedOnce.employees = true;
    loadEmployees();
  }
  if (tab === "leave" && !loadedOnce.leave) {
    loadedOnce.leave = true;
    initLeaveTab();
  }
  if (tab === "dashboard") {
    loadDashboard(); // always fresh - it's a "right now" view
  }
  if (tab === "admin") {
    loadAdminUsers();
  }
  if (tab === "status") {
    loadStatusBoard();
  }
  if (tab === "cupdash") {
    loadCupDashboard(); // always fresh - it's a "right now" view
  }
  if (tab === "print") {
    loadPrintQueue();
  }
  if (tab === "cupprints") {
    loadCupPrints();
  }
  if (tab === "printclients") {
    loadPrintClientsPage();
  }
  if (tab === "clientsdash") {
    loadClientsDashboard(); // always fresh - it's a "right now" view
  }
  if (tab === "pricing") {
    loadPricing();
  }
  if (tab === "collections") {
    loadCollections();
  }
  if (tab === "expenses") {
    loadExpenses();
  }
  if (tab === "inventory") {
    loadInventory();
  }
  if (tab === "discounts") {
    loadDiscounts();
  }
  if (tab === "notes") {
    loadNotes();
  }
  if (tab === "products") loadProducts(); // static/products.js
  if (tab === "masterSales") loadMasterSales();
  if (tab === "monthlySales") loadMonthlySales();
  if (tab === "monthlyOpex") loadMonthlyOpex();
  if (tab === "suppliers") loadSuppliers();
  if (tab === "purchaseOrders") loadPurchaseOrders();
  if (tab === "operatingExpense") loadOperatingExpense();
  if (tab === "capitalExpense") loadCapitalExpense();
  if (tab === "mypay") {
    loadMyPay();
  }
  if (tab === "myinfo") {
    // leaving and coming back discards a half-finished edit rather than
    // resuming one the person has probably forgotten about
    if (myInfoEditing) setMyInfoEditing(false);
    loadMyDetails();
  }
  if (tab === "activity") {
    // always refresh - the point of the log is to show what just happened
    loadedOnce.activity = true;
    loadActivity();
  }
}

tabDashboardBtn.addEventListener("click", () => showTab("dashboard"));
tabScheduleBtn.addEventListener("click", () => showTab("schedule"));
if (tabLeaveBtn) tabLeaveBtn.addEventListener("click", () => showTab("leave"));
if (tabPayrollBtn) tabPayrollBtn.addEventListener("click", () => showTab("payroll"));
if (tabCupBonusBtn) tabCupBonusBtn.addEventListener("click", () => showTab("cupbonus"));
if (tabHolidaysBtn) tabHolidaysBtn.addEventListener("click", () => showTab("holidays"));
if (tabEmployeesBtn) tabEmployeesBtn.addEventListener("click", () => showTab("employees"));
if (tabActivityBtn) tabActivityBtn.addEventListener("click", () => showTab("activity"));
if (tabCupDashBtn) tabCupDashBtn.addEventListener("click", () => showTab("cupdash"));
if (tabStatusBtn) tabStatusBtn.addEventListener("click", () => showTab("status"));
if (tabPrintBtn) tabPrintBtn.addEventListener("click", () => showTab("print"));
if (tabCupPrintsBtn) tabCupPrintsBtn.addEventListener("click", () => showTab("cupprints"));
if (tabClientsDashBtn) tabClientsDashBtn.addEventListener("click", () => showTab("clientsdash"));
if (tabPrintClientsBtn) tabPrintClientsBtn.addEventListener("click", () => showTab("printclients"));
if (tabPricingBtn) tabPricingBtn.addEventListener("click", () => showTab("pricing"));
if (tabAdminBtn) tabAdminBtn.addEventListener("click", () => showTab("admin"));
if (tabMyPayBtn) tabMyPayBtn.addEventListener("click", () => showTab("mypay"));
if (tabMyInfoBtn) tabMyInfoBtn.addEventListener("click", () => showTab("myinfo"));
if (tabCollectionsBtn) tabCollectionsBtn.addEventListener("click", () => showTab("collections"));
if (tabExpensesBtn) tabExpensesBtn.addEventListener("click", () => showTab("expenses"));
if (tabInventoryBtn) tabInventoryBtn.addEventListener("click", () => showTab("inventory"));
if (tabDiscountsBtn) tabDiscountsBtn.addEventListener("click", () => showTab("discounts"));
if (tabNotesBtn) tabNotesBtn.addEventListener("click", () => showTab("notes"));
if (tabProductsBtn) tabProductsBtn.addEventListener("click", () => showTab("products"));
OPS_TAB_DEFS.forEach(([name, btnId]) => {
  const btn = document.getElementById(btnId);
  if (btn) btn.addEventListener("click", () => showTab(name));
});

// Staff land on the dashboard - "when am I next in" is why they opened the
// app. Managers land on the schedule, which is what they came to work on.
showTab(IS_MANAGER ? "schedule" : "dashboard");

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
const ATTENTION_ICON = {
  warn: '<span class="text-amber-500 mt-0.5">▲</span>',
  money: '<span class="text-brand-blue mt-0.5">₱</span>',
  info: '<span class="text-gray-400 mt-0.5">◷</span>',
};

// A compact chip using the same colours as the schedule table, so a
// shift means the same thing everywhere in the app.
function miniChip(label, timeRange) {
  if (!label || label === "Off") {
    return `<span class="text-[11px] text-gray-400 bg-gray-50 border border-gray-200 rounded px-1.5 py-0.5">Off</span>`;
  }
  const short = (timeRange || "")
    .replace(/:00/g, "")
    .replace(/\s?(AM|PM)/g, "")
    .replace(" - ", "–");
  return `<span class="text-[11px] rounded px-1.5 py-0.5 ${chipClasses(label)}">${escapeHtml(label)}${short ? ` · ${escapeHtml(short)}` : ""}</span>`;
}

function renderManagerDashboard(d) {
  const onDuty = document.getElementById("dashOnDuty");
  onDuty.innerHTML = d.on_duty.length
    ? d.on_duty
        .map(
          (e) => `
      <div class="flex items-center gap-2.5 border border-gray-200 rounded-lg pl-2.5 pr-3.5 py-2">
        <span class="w-8 h-8 rounded-full bg-gray-100 border border-gray-200 flex items-center justify-center text-xs font-semibold text-gray-500">${escapeHtml(e.name.charAt(0))}</span>
        <div>
          <p class="text-sm font-medium leading-tight">${escapeHtml(e.name)}</p>
          ${miniChip(e.label, e.time_range)}
        </div>
      </div>`
        )
        .join("")
    : `<p class="text-sm text-gray-400 italic">Nobody is scheduled today.</p>`;

  document.getElementById("dashOffToday").textContent = d.off_today.length
    ? `Off today: ${d.off_today.join(", ")}`
    : "Nobody off today.";

  const pendingCount = document.getElementById("dashPendingCount");
  const pendingList = document.getElementById("dashPendingList");
  pendingCount.textContent = d.pending_leave.length ? `${d.pending_leave.length} pending` : "all clear";
  pendingCount.classList.toggle("bg-amber-50", d.pending_leave.length > 0);
  pendingCount.classList.toggle("text-amber-700", d.pending_leave.length > 0);
  pendingCount.classList.toggle("border-amber-200", d.pending_leave.length > 0);
  pendingCount.classList.toggle("bg-green-50", d.pending_leave.length === 0);
  pendingCount.classList.toggle("text-brand-green", d.pending_leave.length === 0);
  pendingCount.classList.toggle("border-green-200", d.pending_leave.length === 0);

  pendingList.innerHTML = d.pending_leave.length
    ? d.pending_leave
        .map((r, i) => {
          const dt = new Date(`${r.date}T00:00:00`);
          const when = dt.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
          return `
        <li class="flex items-center justify-between gap-2 ${i ? "border-t border-gray-100 pt-2.5" : ""}">
          <div class="min-w-0">
            <p class="text-sm font-medium truncate">${escapeHtml(r.name)} · ${escapeHtml(r.leave_type)}</p>
            <p class="text-xs text-gray-500 truncate">${when}${r.reason ? ` · “${escapeHtml(r.reason)}”` : ""}</p>
          </div>
          <div class="shrink-0">${
            d.can_decide
              ? `<button class="dash-approve text-[11px] font-semibold bg-brand-green text-white rounded-md px-2.5 py-1" data-id="${r.id}">Approve</button>
                 <button class="dash-deny text-[11px] font-semibold bg-white text-red-600 border border-red-200 rounded-md px-2.5 py-1 ml-1" data-id="${r.id}">Deny</button>`
              : `<span class="text-[11px] text-gray-400">awaiting a manager</span>`
          }</div>
        </li>`;
        })
        .join("")
    : `<li class="text-sm text-gray-400 italic">No requests waiting.</li>`;

  pendingList.querySelectorAll(".dash-approve").forEach((b) =>
    b.addEventListener("click", async () => {
      await decideLeave(b.dataset.id, "approved");
      loadDashboard();
    })
  );
  pendingList.querySelectorAll(".dash-deny").forEach((b) =>
    b.addEventListener("click", async () => {
      await decideLeave(b.dataset.id, "denied");
      loadDashboard();
    })
  );

  // no cutoff figures in the payload at all for a viewer without payroll
  // access - hide the whole card rather than render an empty one
  const cutoffCard = document.getElementById("dashCutoffCard");
  cutoffCard.style.display = d.cutoff ? "block" : "none";
  if (!d.cutoff) {
    renderAttentionAndSummary(d);
    return;
  }

  const c = d.cutoff;
  const fmt = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  document.getElementById("dashCutoffPeriod").textContent =
    `${fmt(c.start)} – ${fmt(c.end)} · pay date ${fmt(c.pay_date)}`;
  document.getElementById("dashCutoffNet").textContent = formatMoney(c.net_total);
  document.getElementById("dashCutoffDot").className =
    `w-2 h-2 rounded-full ${c.saved ? "bg-brand-green" : "bg-amber-400"}`;
  document.getElementById("dashCutoffStatus").textContent =
    `${c.saved ? "Saved" : "Not saved yet"} · ${c.days_left} day${c.days_left === 1 ? "" : "s"} left in cutoff`;

  renderAttentionAndSummary(d);
}

function renderAttentionAndSummary(d) {
  const attention = document.getElementById("dashAttention");
  attention.innerHTML = d.attention.length
    ? d.attention
        .map((a) => `<li class="flex items-start gap-2">${ATTENTION_ICON[a.tone] || ""}<span>${escapeHtml(a.text)}</span></li>`)
        .join("")
    : `<li class="text-gray-400 italic">Nothing to flag.</li>`;

  document.getElementById("dashSummary").innerHTML = d.roster
    .map((s) => {
      const count = d.days_by_name[s.name] ?? 0;
      const over = s.target && count > s.target + 1;
      return `
      <div class="bg-white border border-gray-200 rounded-xl px-4 py-3.5 shadow-sm">
        <p class="font-display font-semibold text-base leading-tight mb-0.5">${escapeHtml(s.name)}</p>
        <p class="text-[11px] text-gray-500 mb-2.5">${escapeHtml(s.role)}</p>
        <span class="text-xl font-medium ${over ? "text-amber-600" : "text-brand-blue"}">${count}</span>
        <span class="text-[11px] text-gray-500 ml-1">days${s.target ? ` / ${s.target} target` : ""}</span>
      </div>`;
    })
    .join("");
}

function renderStaffDashboard(s) {
  const next = document.getElementById("dashNextShift");
  next.innerHTML = s.next_shift
    ? `<p class="text-[10px] uppercase tracking-wide text-white/60 font-mono mb-1">Your next shift</p>
       <p class="font-display font-semibold text-xl leading-tight">${escapeHtml(s.next_shift.when)} · ${escapeHtml(s.next_shift.label)}</p>
       <p class="text-sm text-white/80 mt-0.5">${escapeHtml(s.next_shift.time_range || "")}</p>`
    : `<p class="text-[10px] uppercase tracking-wide text-white/60 font-mono mb-1">Your next shift</p>
       <p class="font-display font-semibold text-lg leading-tight">Nothing in the next 7 days</p>`;

  document.getElementById("dashMyDays").textContent = s.days_worked;
  document.getElementById("dashMyTarget").textContent = s.target ? `days / ${s.target} target` : "days";
  document.getElementById("dashMyPto").textContent = s.pto_available;
  document.getElementById("dashMyPtoTotal").textContent = `of ${s.pto_entitlement} left`;

  document.getElementById("dashUpcoming").innerHTML = s.upcoming
    .map(
      (u) => `
      <li class="flex items-center gap-4 py-2">
        <span class="text-xs text-gray-400 w-24 shrink-0">${u.weekday_short} ${u.day_num} ${u.month_short}</span>
        ${miniChip(u.label, u.time_range)}
      </li>`
    )
    .join("");
}

async function loadDashboard() {
  const res = await fetch("/api/dashboard");
  if (!res.ok) return;
  const data = await res.json();

  // Greeting uses the viewer's own clock, not the server's - Fly runs UTC
  // and "good evening" in Manila would land eight hours out.
  const hour = new Date().getHours();
  const partOfDay = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
  const firstName = (CURRENT_USER.display_name || "").split(" ")[0];
  document.getElementById("dashGreeting").textContent =
    firstName ? `Good ${partOfDay}, ${firstName}` : `Good ${partOfDay}`;
  document.getElementById("dashboardDate").textContent = data.today_label;
  const managerBlock = document.getElementById("dashManager");
  const staffBlock = document.getElementById("dashStaff");

  managerBlock.style.display = data.manager ? "block" : "none";
  staffBlock.style.display = data.staff ? "block" : "none";
  if (data.manager) renderManagerDashboard(data.manager);
  if (data.staff) renderStaffDashboard(data.staff);
}

const dashOpenSchedule = document.getElementById("dashOpenSchedule");
if (dashOpenSchedule) dashOpenSchedule.addEventListener("click", () => showTab("schedule"));
const dashRequestLeave = document.getElementById("dashRequestLeave");
if (dashRequestLeave) dashRequestLeave.addEventListener("click", () => showTab("leave"));
const dashTeamSchedule = document.getElementById("dashTeamSchedule");
if (dashTeamSchedule) dashTeamSchedule.addEventListener("click", () => showTab("schedule"));
const dashMyPay = document.getElementById("dashMyPay");
if (dashMyPay) dashMyPay.addEventListener("click", () => showTab("mypay"));

// ---------------------------------------------------------------------------
// My Details (a staff member's own record; contact, IDs and bank are
// theirs to correct, the rest is read-only)
// ---------------------------------------------------------------------------
const myInfoPtoYear = document.getElementById("myInfoPtoYear");
const myInfoEditBtn = document.getElementById("myInfoEditBtn");
const myInfoSaveBtn = document.getElementById("myInfoSaveBtn");
const myInfoCancelBtn = document.getElementById("myInfoCancelBtn");
const myInfoStatus = document.getElementById("myInfoStatus");

let myInfoEditing = false;
let myInfoData = null; // last loaded record, so Cancel can put it back

// definition list rows; blank values read "—" rather than vanishing, so a
// missing bank account is visibly missing rather than silently absent
function infoRows(pairs) {
  return pairs
    .map(
      ([label, value]) => `
      <div class="flex items-baseline justify-between gap-4 py-1.5">
        <dt class="text-gray-500 shrink-0">${escapeHtml(label)}</dt>
        <dd class="text-right ${value ? "" : "text-gray-300"}">${value ? escapeHtml(String(value)) : "—"}</dd>
      </div>`
    )
    .join("");
}

// same shape as infoRows, but the fields the employee owns become inputs.
// Rows that aren't theirs to change stay plain text in edit mode, so the
// card doesn't reshuffle when you click Edit.
function editRows(rows) {
  return rows
    .map(([label, field, value, type]) => {
      const cell = field
        ? `<input data-myinfo-field="${field}" type="${type || "text"}"
                  value="${escapeHtml(value == null ? "" : String(value))}"
                  class="w-full sm:w-56 text-sm text-right border border-gray-300 rounded-md px-2 py-1
                         focus:outline-none focus:ring-1 focus:ring-brand-blue" />`
        : `<span class="${value ? "" : "text-gray-300"}">${value ? escapeHtml(String(value)) : "—"}</span>`;
      return `
      <div class="flex items-center justify-between gap-4 py-1.5">
        <dt class="text-gray-500 shrink-0">${escapeHtml(label)}</dt>
        <dd class="text-right">${cell}</dd>
      </div>`;
    })
    .join("");
}

function renderMyDetails(d, pto) {
  const initial = (d.full_name || d.name || "?").trim().charAt(0).toUpperCase();
  document.getElementById("myInfoPhoto").innerHTML = d.photo_filename
    ? `<img class="w-full h-full object-cover" src="/static/uploads/${escapeHtml(d.photo_filename)}" alt="" />`
    : `<span class="text-xl font-semibold text-gray-400">${escapeHtml(initial)}</span>`;
  document.getElementById("myInfoName").textContent = d.full_name || d.name;
  document.getElementById("myInfoRole").textContent = [d.role, d.employment].filter(Boolean).join(" · ");

  const rate = d.monthly_salary
    ? `${formatMoney(d.monthly_salary)} / month`
    : d.daily_rate
    ? `${formatMoney(d.daily_rate)} / day`
    : "";
  const basic = [
    ["Employment", null, d.employment],
    ["Pay rate", null, rate],
    ["Birthday", "birthday", d.birthday, "date"],
    ["Phone", "phone", d.phone, "tel"],
    ["Email", "email", d.email, "email"],
    ["Address", "address", d.address],
  ];
  const gov = [
    ["SSS no.", "sss_id", d.sss_id],
    ["SSS amount", null, d.default_sss ? formatMoney(d.default_sss) : ""],
    ["Pag-IBIG no.", "pagibig_id", d.pagibig_id],
    ["Pag-IBIG amount", null, d.default_pagibig ? formatMoney(d.default_pagibig) : ""],
    ["PhilHealth no.", "philhealth_id", d.philhealth_id],
    ["PhilHealth amount", null, d.default_philhealth ? formatMoney(d.default_philhealth) : ""],
    ["HMO no.", "hmo_id", d.hmo_id],
    ["HMO amount", null, d.default_hmo ? formatMoney(d.default_hmo) : ""],
  ];
  const bank = [
    ["Bank", "bank_name", d.bank_name],
    ["Account name", "bank_account_name", d.bank_account_name],
    ["Account number", "bank_account_number", d.bank_account_number],
  ];

  const render = myInfoEditing
    ? (rows) => editRows(rows)
    : (rows) => infoRows(rows.map(([label, , value]) => [label, value]));
  document.getElementById("myInfoBasic").innerHTML = render(basic);
  document.getElementById("myInfoGov").innerHTML = render(gov);
  document.getElementById("myInfoBank").innerHTML = render(bank);

  const availableClass = pto.available <= 0 ? "text-red-600" : "text-brand-blue";
  document.getElementById("myInfoPtoSummary").innerHTML =
    `<span class="${availableClass} font-semibold">${pto.available}</span> of ${pto.entitlement} available ` +
    `<span class="text-gray-400">(${pto.used_count} used in ${pto.year})</span>`;

  const datesEl = document.getElementById("myInfoPtoDates");
  datesEl.innerHTML = pto.used_dates.length
    ? `<ul class="text-xs divide-y divide-gray-100 border border-gray-200 rounded-md">${pto.used_dates
        .map((iso) => {
          const dt = new Date(`${iso}T00:00:00`);
          return `<li class="px-2 py-1.5 flex justify-between">
                    <span>${dt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span>
                    <span class="text-gray-500">${dt.toLocaleDateString(undefined, { weekday: "short" })}</span>
                  </li>`;
        })
        .join("")}</ul>`
    : `<p class="text-xs text-gray-400 italic">No Paid Time Off used in ${pto.year}.</p>`;
}

async function loadMyDetails() {
  const res = await fetch(`/api/staff/me?year=${myInfoPtoYear.value || new Date().getFullYear()}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    document.getElementById("myInfoName").textContent = err.message || "Could not load your details.";
    return;
  }
  const data = await res.json();
  myInfoData = data;
  renderMyDetails(data.details, data.pto);
}

function setMyInfoEditing(on) {
  myInfoEditing = on;
  myInfoEditBtn.classList.toggle("hidden", on);
  myInfoSaveBtn.classList.toggle("hidden", !on);
  myInfoCancelBtn.classList.toggle("hidden", !on);
  myInfoStatus.textContent = "";
  if (myInfoData) renderMyDetails(myInfoData.details, myInfoData.pto);
}

async function saveMyDetails() {
  const payload = {};
  document.querySelectorAll("[data-myinfo-field]").forEach((el) => {
    payload[el.dataset.myinfoField] = el.value.trim();
  });

  myInfoSaveBtn.disabled = true;
  myInfoStatus.textContent = "Saving…";
  const res = await fetch("/api/staff/me", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  myInfoSaveBtn.disabled = false;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    myInfoStatus.textContent = "";
    alert(data.message || "Could not save your details.");
    return;
  }
  // reload rather than trusting the payload: the server is what decides
  // which fields it actually accepted
  await loadMyDetails();
  setMyInfoEditing(false);
  myInfoStatus.textContent = data.changed && data.changed.length ? "Saved." : "No changes.";
  setTimeout(() => (myInfoStatus.textContent = ""), 3000);
}

if (myInfoEditBtn) {
  myInfoEditBtn.addEventListener("click", () => setMyInfoEditing(true));
  myInfoCancelBtn.addEventListener("click", () => setMyInfoEditing(false));
  myInfoSaveBtn.addEventListener("click", saveMyDetails);
}

if (myInfoPtoYear) {
  const thisYear = new Date().getFullYear();
  for (let y = thisYear; y >= thisYear - 2; y--) {
    const opt = document.createElement("option");
    opt.value = y;
    opt.textContent = y;
    myInfoPtoYear.appendChild(opt);
  }
  myInfoPtoYear.addEventListener("change", loadMyDetails);
}

// ---------------------------------------------------------------------------
// My Pay (a staff member's own payslip)
// ---------------------------------------------------------------------------
const myPayMonth = document.getElementById("myPayMonth");
const myPayYear = document.getElementById("myPayYear");
let myPayPayday = 10;

function initMyPay() {
  MONTH_NAMES.forEach((name, i) => {
    const opt = document.createElement("option");
    opt.value = i + 1;
    opt.textContent = name;
    myPayMonth.appendChild(opt);
  });
  const currentYear = new Date().getFullYear();
  for (let y = currentYear; y >= currentYear - 2; y--) {
    const opt = document.createElement("option");
    opt.value = y;
    opt.textContent = y;
    myPayYear.appendChild(opt);
  }

  // default to the cutoff we're currently inside, same rule as Payroll
  const def = defaultPayrollPeriod();
  myPayMonth.value = def.month;
  myPayYear.value = def.year;
  myPayPayday = def.payday;

  myPayMonth.addEventListener("change", loadMyPay);
  myPayYear.addEventListener("change", loadMyPay);
  document.getElementById("myPay10Btn").addEventListener("click", () => {
    myPayPayday = 10;
    loadMyPay();
  });
  document.getElementById("myPay25Btn").addEventListener("click", () => {
    myPayPayday = 25;
    loadMyPay();
  });
}

function renderMyPaydayButtons() {
  [["myPay10Btn", 10], ["myPay25Btn", 25]].forEach(([id, value]) => {
    const btn = document.getElementById(id);
    const active = myPayPayday === value;
    btn.classList.toggle("bg-brand-blue", active);
    btn.classList.toggle("text-white", active);
    btn.classList.toggle("text-gray-600", !active);
  });
}

async function loadMyPay() {
  renderMyPaydayButtons();
  const res = await fetch(
    `/api/payroll/mine?year=${myPayYear.value}&month=${myPayMonth.value}&payday=${myPayPayday}`
  );
  const linesEl = document.getElementById("myPayLines");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    linesEl.innerHTML = `<li class="py-2 text-gray-500">${escapeHtml(err.message || "Could not load your payslip.")}</li>`;
    document.getElementById("myPayNet").textContent = "—";
    return;
  }
  const data = await res.json();
  const p = data.row;

  const fmt = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  document.getElementById("myPayName").textContent = p.full_name;
  document.getElementById("myPayPeriod").textContent =
    `${fmt(data.period_start)} – ${fmt(data.period_end)} · paid ${fmt(data.pay_date)}`;

  const statusEl = document.getElementById("myPayStatus");
  statusEl.innerHTML = data.final
    ? `<span class="text-brand-green font-medium">● Final</span> <span class="text-gray-500">— this cutoff has been closed.</span>`
    : `<span class="text-amber-600 font-medium">● Running total</span> <span class="text-gray-500">— this cutoff isn't closed yet, so figures can still change.</span>`;

  // earnings first, then deductions, matching the printed payslip
  const lines = [];
  if (p.monthly_salary) {
    lines.push(["Monthly salary", formatMoney(p.monthly_salary), false]);
    lines.push(["Base pay (half-month)", formatMoney(p.base_pay), false]);
  } else {
    lines.push([`Days worked (× ${formatMoney(p.daily_rate)})`, String(p.days_worked), false]);
    lines.push(["Base pay", formatMoney(p.base_pay), false]);
  }
  if (p.holiday_pay) lines.push(["Holiday pay", formatMoney(p.holiday_pay), false]);
  if (p.has_bonus) lines.push(["Cup bonus", formatMoney(p.bonus), false]);
  if (p.manual_bonus) lines.push(["Bonus", formatMoney(p.manual_bonus), false]);
  if (p.christmas_bonus) lines.push(["Christmas bonus", formatMoney(p.christmas_bonus), false]);
  if (p.thirteenth_month) lines.push(["13th month pay", formatMoney(p.thirteenth_month), false]);
  if (p.ot_hours) lines.push([`Overtime (${p.ot_hours} h × ${formatMoney(data.ot_rate)})`, formatMoney(p.ot_pay), false]);
  (p.ot_entries || []).forEach((e) =>
    lines.push([`   ${e.date ? formatDateLabel(e.date) : "date not recorded"} · ${e.hours} h`, "", true])
  );

  // undertime keeps its own line rather than being netted off the overtime
  // above - Art. 88 forbids offsetting one against the other
  if (p.undertime_hours) {
    lines.push([
      `Undertime (${p.undertime_hours} h × ${formatMoney(p.undertime_rate)})`,
      `−${formatMoney(p.undertime_deduction)}`,
      true,
    ]);
  }

  [["SSS", p.sss], ["Pag-IBIG", p.pagibig], ["PhilHealth", p.philhealth], ["HMO", p.hmo],
   ["Printing errors", p.error_deduction], ["Absence deduction", p.absence_deduction]].forEach(
    ([label, value]) => {
      if (value) lines.push([label, `−${formatMoney(value)}`, true]);
    }
  );
  if (p.cash_advance) {
    const left = p.advance_outstanding_after;
    lines.push([
      `Cash advance${left ? ` (${formatMoney(left)} left after this)` : " (cleared)"}`,
      `−${formatMoney(p.cash_advance)}`,
      true,
    ]);
  }

  linesEl.innerHTML = lines
    .map(
      ([label, value, isDeduction]) => `
      <li class="flex items-baseline justify-between gap-4 py-1.5">
        <span class="${isDeduction ? "text-gray-500" : "text-black"}">${escapeHtml(label)}</span>
        <span class="whitespace-nowrap ${isDeduction ? "text-red-600" : "text-black"}">${escapeHtml(value)}</span>
      </li>`
    )
    .join("");
  document.getElementById("myPayNet").textContent = formatMoney(p.net_pay);
}

if (myPayMonth) initMyPay();

// ---------------------------------------------------------------------------
// Admin (outside accounts)
// ---------------------------------------------------------------------------
const adminUserList = document.getElementById("adminUserList");
const addAdminUserBtn = document.getElementById("addAdminUserBtn");
const addAdminUserForm = document.getElementById("addAdminUserForm");
const newAdminStatus = document.getElementById("newAdminStatus");

async function loadAdminUsers() {
  const res = await fetch("/api/admin/users");
  if (!res.ok) return;
  const { users } = await res.json();

  if (!users.length) {
    adminUserList.innerHTML = `<p class="text-sm text-gray-400 italic bg-white border border-gray-200 rounded-xl p-5">Nobody added yet.</p>`;
    return;
  }

  adminUserList.innerHTML = users
    .map(
      (u) => `
      <div class="bg-white border border-gray-200 rounded-xl p-5 shadow-sm mb-3" data-id="${u.id}">
        <div class="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <p class="font-display font-semibold text-base leading-tight">${escapeHtml(u.display_name)}</p>
            <p class="text-xs text-gray-500 mt-0.5">
              ${escapeHtml(u.note || "Outside viewer")}
              ${u.locked ? '<span class="ml-1 text-red-600">· locked out</span>' : ""}
              ${u.has_pin ? "" : '<span class="ml-1 text-amber-600">· no PIN set</span>'}
            </p>
          </div>
          <div class="flex items-center gap-4 flex-wrap text-sm">
            <label class="inline-flex items-center gap-2">
              <input type="checkbox" class="admin-enabled rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${u.login_enabled ? "checked" : ""} />
              Can log in
            </label>
            <label class="inline-flex items-center gap-2">
              <input type="checkbox" class="admin-payroll rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${u.can_view_payroll || u.full_access ? "checked" : ""} ${u.full_access ? "disabled" : ""} />
              Can view everything (read-only)
            </label>
            <label class="inline-flex items-center gap-2" title="Same powers as the owner: add, edit and delete everything, and manage these accounts.">
              <input type="checkbox" class="admin-full rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${u.full_access ? "checked" : ""} />
              Full access (superuser)
            </label>
          </div>
        </div>
        <div class="flex items-center gap-2 mt-4 flex-wrap">
          <input type="password" class="admin-pin w-40 border border-gray-300 rounded-md px-2 py-1.5 text-sm font-mono" placeholder="Reset PIN" />
          <button class="admin-save text-xs bg-brand-blue text-white font-semibold rounded-md px-3 py-1.5 hover:brightness-110 transition">Save</button>
          <button class="admin-delete text-xs text-red-600 border border-red-200 rounded-md px-3 py-1.5 hover:bg-red-50 transition">Remove</button>
          <span class="admin-status text-xs text-gray-500"></span>
        </div>
      </div>`
    )
    .join("");

  adminUserList.querySelectorAll("[data-id]").forEach((card) => {
    const id = card.dataset.id;
    const statusEl = card.querySelector(".admin-status");

    card.querySelector(".admin-save").addEventListener("click", async () => {
      statusEl.textContent = "Saving…";
      const pin = card.querySelector(".admin-pin").value;
      const res = await fetch(`/api/admin/users/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          login_enabled: card.querySelector(".admin-enabled").checked,
          can_view_payroll: card.querySelector(".admin-payroll").checked,
          full_access: card.querySelector(".admin-full").checked,
          ...(pin ? { pin } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        statusEl.textContent = data.message || "Could not save.";
        return;
      }
      await loadAdminUsers();
    });

    // switching full access on is a big step - make it a deliberate one
    const fullBox = card.querySelector(".admin-full");
    fullBox.addEventListener("change", async () => {
      const name = card.querySelector(".font-display").textContent.trim();
      if (fullBox.checked) {
        const ok = await confirmDialog(
          `${name} will be able to add, edit and delete everything in the app, including payroll, and manage these accounts. Press Save to apply it.`,
          { title: "Give full access?", confirmLabel: "Give full access" }
        );
        if (!ok) fullBox.checked = false;
      }
      card.querySelector(".admin-payroll").disabled = fullBox.checked;
      if (fullBox.checked) card.querySelector(".admin-payroll").checked = true;
    });

    card.querySelector(".admin-delete").addEventListener("click", async () => {
      const name = card.querySelector(".font-display").textContent.trim();
      if (!window.confirm(`Remove ${name}'s access?\n\nTheir login is deleted. Anything they did stays in the Activity log.`)) return;
      const res = await fetch(`/api/admin/users/${id}`, { method: "DELETE" });
      if (!res.ok) {
        alert("Could not remove that account.");
        return;
      }
      await loadAdminUsers();
    });
  });
}

if (addAdminUserBtn) {
  addAdminUserBtn.addEventListener("click", () => {
    const opening = addAdminUserForm.style.display === "none";
    addAdminUserForm.style.display = opening ? "block" : "none";
    if (opening) document.getElementById("newAdminName").focus();
  });

  document.getElementById("cancelNewAdminBtn").addEventListener("click", () => {
    addAdminUserForm.style.display = "none";
    newAdminStatus.textContent = "";
  });

  document.getElementById("saveNewAdminBtn").addEventListener("click", async () => {
    const btn = document.getElementById("saveNewAdminBtn");
    btn.disabled = true;
    newAdminStatus.textContent = "Adding…";
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          display_name: document.getElementById("newAdminName").value,
          pin: document.getElementById("newAdminPin").value,
          note: document.getElementById("newAdminNote").value,
          can_view_payroll: document.getElementById("newAdminPayroll").checked,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        newAdminStatus.textContent = data.message || "Could not add that person.";
        return;
      }
      ["newAdminName", "newAdminPin", "newAdminNote"].forEach((id) => (document.getElementById(id).value = ""));
      document.getElementById("newAdminPayroll").checked = false;
      addAdminUserForm.style.display = "none";
      newAdminStatus.textContent = "";
      await loadAdminUsers();
    } finally {
      btn.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// Activity (audit log)
// ---------------------------------------------------------------------------
const activityList = document.getElementById("activityList");
const activitySearch = document.getElementById("activitySearch");
const activityActor = document.getElementById("activityActor");

// Actions that move money or access get a stronger colour - those are the
// ones you scan for when something looks wrong.
const ACTION_TONE = {
  "Saved payroll": "bg-blue-50 text-brand-blue border-blue-200",
  "Updated employee": "bg-blue-50 text-brand-blue border-blue-200",
  "Updated own details": "bg-blue-50 text-brand-blue border-blue-200",
  "Created print order": "bg-blue-50 text-brand-blue border-blue-200",
  "Updated print order": "bg-blue-50 text-brand-blue border-blue-200",
  "Updated print line": "bg-blue-50 text-brand-blue border-blue-200",
  "Updated print client": "bg-blue-50 text-brand-blue border-blue-200",
  "Deleted print order": "bg-red-50 text-red-600 border-red-200",
  "Recorded cash advance": "bg-blue-50 text-brand-blue border-blue-200",
  "Deleted cash advance": "bg-red-50 text-red-600 border-red-200",
  "Archived employee": "bg-red-50 text-red-600 border-red-200",
  "Changed login access": "bg-amber-50 text-amber-700 border-amber-200",
  "Changed own PIN": "bg-amber-50 text-amber-700 border-amber-200",
};

function formatAuditValue(v) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(2);
  if (Array.isArray(v)) return v.join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function auditDetailsHtml(details) {
  if (!details || typeof details !== "object") return "";

  // {field: {from, to}} renders as a change list; anything else as plain pairs
  const rows = Object.entries(details).map(([key, value]) => {
    if (value && typeof value === "object" && "from" in value && "to" in value) {
      return `<li><span class="text-gray-500">${escapeHtml(key)}</span>
                <span class="text-gray-400 line-through">${escapeHtml(formatAuditValue(value.from))}</span>
                <span class="text-gray-400">→</span>
                <span class="text-black">${escapeHtml(formatAuditValue(value.to))}</span></li>`;
    }
    if (value && typeof value === "object") {
      const inner = Object.entries(value)
        .map(([k2, v2]) => {
          if (v2 && typeof v2 === "object" && "from" in v2 && "to" in v2) {
            return `${escapeHtml(k2)}: <span class="text-gray-400 line-through">${escapeHtml(formatAuditValue(v2.from))}</span> → <span class="text-black">${escapeHtml(formatAuditValue(v2.to))}</span>`;
          }
          return `${escapeHtml(k2)}: <span>${escapeHtml(formatAuditValue(v2))}</span>`;
        })
        .join("; ");
      return `<li><span class="text-gray-500">${escapeHtml(key)}</span> — ${inner}</li>`;
    }
    return `<li><span class="text-gray-500">${escapeHtml(key)}</span> <span class="text-black">${escapeHtml(formatAuditValue(value))}</span></li>`;
  });

  return rows.length ? `<ul class="mt-1.5 space-y-0.5 text-xs">${rows.join("")}</ul>` : "";
}

async function loadActivity() {
  const params = new URLSearchParams();
  if (activitySearch.value.trim()) params.set("q", activitySearch.value.trim());
  if (activityActor.value) params.set("actor", activityActor.value);

  const res = await fetch(`/api/audit-log?${params}`);
  if (!res.ok) return;
  const data = await res.json();

  const selected = activityActor.value;
  activityActor.innerHTML =
    `<option value="">Everyone</option>` +
    data.actors.map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join("");
  activityActor.value = selected;

  if (!data.entries.length) {
    activityList.innerHTML = `<p class="text-sm text-gray-400 italic p-5">Nothing recorded yet.</p>`;
    return;
  }

  activityList.innerHTML = data.entries
    .map((e) => {
      const when = new Date(e.at).toLocaleString(undefined, {
        month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
      });
      const tone = ACTION_TONE[e.action] || "bg-gray-50 text-gray-600 border-gray-200";
      return `
        <div class="p-4">
          <div class="flex items-baseline gap-2 flex-wrap">
            <span class="text-[11px] rounded-full border px-2 py-0.5 ${tone}">${escapeHtml(e.action)}</span>
            ${e.target ? `<span class="text-sm font-medium">${escapeHtml(e.target)}</span>` : ""}
            <span class="text-xs text-gray-400 ml-auto whitespace-nowrap">${escapeHtml(e.actor)} · ${when}</span>
          </div>
          ${auditDetailsHtml(e.details)}
        </div>`;
    })
    .join("");
}

if (activitySearch) {
  let searchTimer;
  activitySearch.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadActivity, 250);
  });
  activityActor.addEventListener("change", loadActivity);
}

// ---------------------------------------------------------------------------
// Time off (leave requests)
// ---------------------------------------------------------------------------
const leaveStaffPickerWrap = document.getElementById("leaveStaffPickerWrap");
const leaveStaffSelect = document.getElementById("leaveStaffSelect");
const leaveStartInput = document.getElementById("leaveStartInput");
const leaveEndInput = document.getElementById("leaveEndInput");
const leaveTypeSelect = document.getElementById("leaveTypeSelect");
const leaveReasonInput = document.getElementById("leaveReasonInput");
const submitLeaveBtn = document.getElementById("submitLeaveBtn");
const leaveSubmitStatus = document.getElementById("leaveSubmitStatus");
const leaveBalanceLine = document.getElementById("leaveBalanceLine");
const leaveListTitle = document.getElementById("leaveListTitle");
const leaveStatusFilter = document.getElementById("leaveStatusFilter");
const leaveRequestsWrap = document.getElementById("leaveRequestsWrap");
const pendingLeaveBadge = document.getElementById("pendingLeaveBadge");

const STATUS_BADGE = {
  pending: "bg-amber-50 text-amber-700 border border-amber-200",
  approved: "bg-green-50 text-brand-green border border-green-200",
  denied: "bg-red-50 text-red-600 border border-red-200",
};

// Who the request form is currently filing for: the logged-in staff
// member, or whoever a manager picked from the dropdown.
function leaveSubjectName() {
  return leaveStaffSelect && leaveStaffSelect.value ? leaveStaffSelect.value : CURRENT_USER.staff_name;
}

async function initLeaveTab() {
  const today = isoDate(new Date());
  leaveStartInput.min = today;
  leaveEndInput.min = today;
  leaveStartInput.value = today;
  leaveEndInput.value = today;

  if (HR_VIEW_ONLY) {
    // no one to file for and nothing to decide: just the list of everyone's requests
    leaveView.querySelector("section").style.display = "none";
    leaveView.firstElementChild.style.gridTemplateColumns = "1fr";
    leaveListTitle.textContent = "All requests";
    leaveStatusFilter.addEventListener("change", loadLeaveRequests);
    loadLeaveRequests();
    return;
  }

  // The superuser isn't a staff member, so he can only file on someone's
  // behalf - the picker is the only way for him to use this form at all.
  if (IS_MANAGER) {
    leaveStaffPickerWrap.style.display = "block";
    const res = await fetch("/api/staff");
    if (res.ok) {
      const data = await res.json();
      leaveStaffSelect.innerHTML = data.staff
        .map((s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.full_name || s.name)}</option>`)
        .join("");
      if (CURRENT_USER.staff_name) leaveStaffSelect.value = CURRENT_USER.staff_name;
    }
    leaveStaffSelect.addEventListener("change", loadLeaveBalance);
    leaveListTitle.textContent = "All requests";
  }

  leaveStartInput.addEventListener("change", () => {
    if (leaveEndInput.value < leaveStartInput.value) leaveEndInput.value = leaveStartInput.value;
    leaveEndInput.min = leaveStartInput.value;
  });
  leaveTypeSelect.addEventListener("change", loadLeaveBalance);
  leaveStatusFilter.addEventListener("change", loadLeaveRequests);
  submitLeaveBtn.addEventListener("click", submitLeaveRequest);

  loadLeaveBalance();
  loadLeaveRequests();
}

async function loadLeaveBalance() {
  const name = leaveSubjectName();
  if (!name) {
    leaveBalanceLine.textContent = "Pick a staff member to file for.";
    return;
  }
  // read the year off the ISO string rather than via Date, which would
  // parse "2026-01-01" as UTC midnight and can land in the prior year
  const year = (leaveStartInput.value || isoDate(new Date())).slice(0, 4);
  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/pto?year=${year}`);
  if (!res.ok) {
    leaveBalanceLine.textContent = "";
    return;
  }
  const data = await res.json();
  leaveBalanceLine.innerHTML =
    `<span class="${data.available <= 0 ? "text-red-600" : "text-brand-blue"} font-semibold">${data.available}</span> ` +
    `of ${data.entitlement} Paid Time Off day(s) left for ${data.year}.`;
}

function isoDate(d) {
  // local calendar date, not toISOString() - that converts to UTC and in
  // UTC+8 would report the previous day for anything before 8am
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function eachDateBetween(startIso, endIso) {
  const dates = [];
  const end = new Date(`${endIso}T00:00:00`);
  for (let d = new Date(`${startIso}T00:00:00`); d <= end; d.setDate(d.getDate() + 1)) {
    dates.push(isoDate(d));
  }
  return dates;
}

async function submitLeaveRequest() {
  const name = leaveSubjectName();
  if (!name) {
    leaveSubmitStatus.textContent = "Pick a staff member first.";
    return;
  }
  const start = leaveStartInput.value;
  const end = leaveEndInput.value || start;
  if (!start) {
    leaveSubmitStatus.textContent = "Pick a start date.";
    return;
  }
  if (end < start) {
    leaveSubmitStatus.textContent = "The end date is before the start date.";
    return;
  }

  const dates = eachDateBetween(start, end);
  submitLeaveBtn.disabled = true;
  leaveSubmitStatus.textContent = "Submitting…";
  try {
    const res = await fetch("/api/leave/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, dates, leave_type: leaveTypeSelect.value, reason: leaveReasonInput.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      leaveSubmitStatus.textContent = data.message || "Could not submit.";
      return;
    }
    leaveReasonInput.value = "";
    leaveSubmitStatus.textContent = `Submitted ${data.created} day(s).`;
    setTimeout(() => (leaveSubmitStatus.textContent = ""), 4000);
    await Promise.all([loadLeaveRequests(), loadLeaveBalance()]);
  } finally {
    submitLeaveBtn.disabled = false;
  }
}

function leaveRowHtml(r, canDecide) {
  const dt = new Date(`${r.date}T00:00:00`);
  const dateLabel = dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const badge = `<span class="text-[11px] rounded-full px-2 py-0.5 ${STATUS_BADGE[r.status] || ""}">${r.status}</span>`;

  let actions = "";
  if (r.status === "pending" && canDecide) {
    actions = `
      <button type="button" class="leave-approve-btn text-[11px] font-semibold bg-brand-green text-white rounded-md px-2.5 py-1 hover:brightness-95" data-id="${r.id}">Approve</button>
      <button type="button" class="leave-deny-btn text-[11px] font-semibold bg-white text-red-600 border border-red-200 rounded-md px-2.5 py-1 hover:bg-red-50 ml-1" data-id="${r.id}">Deny</button>`;
  } else if (r.status === "pending" && !HR_VIEW_ONLY) {
    actions = `<button type="button" class="leave-cancel-btn text-[11px] text-gray-500 underline" data-id="${r.id}">Withdraw</button>`;
  } else if (r.decided_by) {
    actions = `<span class="text-[11px] text-gray-400">by ${escapeHtml(r.decided_by)}</span>`;
  }

  return `
    <tr class="border-t border-gray-100">
      <td class="px-2 py-2 whitespace-nowrap text-xs">${dateLabel}</td>
      <td class="px-2 py-2 whitespace-nowrap">${escapeHtml(r.full_name || r.name)}</td>
      <td class="px-2 py-2 whitespace-nowrap text-gray-600">${escapeHtml(r.leave_type)}</td>
      <td class="px-2 py-2 text-gray-500 max-w-[220px]">${escapeHtml(r.reason || "—")}</td>
      <td class="px-2 py-2 whitespace-nowrap">${badge}</td>
      <td class="px-2 py-2 whitespace-nowrap text-right">${actions}</td>
    </tr>`;
}

async function loadLeaveRequests() {
  const status = leaveStatusFilter.value;
  const res = await fetch(`/api/leave/requests${status ? `?status=${status}` : ""}`);
  if (!res.ok) return;
  const data = await res.json();

  if (!data.requests.length) {
    leaveRequestsWrap.innerHTML = `<p class="text-sm text-gray-400 italic">No requests${status ? ` with status "${status}"` : ""} yet.</p>`;
  } else {
    leaveRequestsWrap.innerHTML = `
      <table class="w-full text-sm border-collapse min-w-[640px]">
        <thead>
          <tr class="text-left text-[11px] uppercase tracking-wide text-gray-400 font-mono">
            <th class="px-2 py-1.5">Date</th><th class="px-2 py-1.5">Who</th><th class="px-2 py-1.5">Type</th>
            <th class="px-2 py-1.5">Reason</th><th class="px-2 py-1.5">Status</th><th class="px-2 py-1.5"></th>
          </tr>
        </thead>
        <tbody>${data.requests.map((r) => leaveRowHtml(r, data.can_decide)).join("")}</tbody>
      </table>`;
  }

  leaveRequestsWrap.querySelectorAll(".leave-approve-btn").forEach((btn) =>
    btn.addEventListener("click", () => decideLeave(btn.dataset.id, "approved"))
  );
  leaveRequestsWrap.querySelectorAll(".leave-deny-btn").forEach((btn) =>
    btn.addEventListener("click", () => decideLeave(btn.dataset.id, "denied"))
  );
  leaveRequestsWrap.querySelectorAll(".leave-cancel-btn").forEach((btn) =>
    btn.addEventListener("click", () => cancelLeave(btn.dataset.id))
  );

  updatePendingBadge();
}

async function decideLeave(id, decision) {
  const note = decision === "denied" ? window.prompt("Reason for denying (optional):") ?? "" : "";
  const res = await fetch(`/api/leave/request/${id}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: decision, note }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    alert(data.message || "Could not record that decision.");
    return;
  }
  await Promise.all([loadLeaveRequests(), loadLeaveBalance(), loadSchedule()]);
}

async function cancelLeave(id) {
  if (!window.confirm("Withdraw this request?")) return;
  const res = await fetch(`/api/leave/request/${id}`, { method: "DELETE" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    alert(data.message || "Could not withdraw that request.");
    return;
  }
  await Promise.all([loadLeaveRequests(), loadLeaveBalance()]);
}

async function updatePendingBadge() {
  if (!pendingLeaveBadge) return; // no Time Off tab for outside viewers
  const res = await fetch("/api/leave/requests?status=pending");
  if (!res.ok) return;
  const data = await res.json();
  const count = data.requests.length;
  pendingLeaveBadge.textContent = count;
  pendingLeaveBadge.classList.toggle("hidden", count === 0);
}

updatePendingBadge();

// ---------------------------------------------------------------------------
// Payroll
// ---------------------------------------------------------------------------
const payrollMonthSelect = document.getElementById("payrollMonthSelect");
const payrollYearSelect = document.getElementById("payrollYearSelect");
const payday10Btn = document.getElementById("payday10Btn");
const payday25Btn = document.getElementById("payday25Btn");
const payrollPeriodLabel = document.getElementById("payrollPeriodLabel");
const cupCountsContainer = document.getElementById("cupCountsContainer");
const cupCountsHint = document.getElementById("cupCountsHint");
const noCupDays = document.getElementById("noCupDays");
const payrollHeadRow = document.getElementById("payrollHeadRow");
const payrollBody = document.getElementById("payrollBody");
const payrollFoot = document.getElementById("payrollFoot");
const payrollTotalNet = document.getElementById("payrollTotalNet");
const downloadPayslipsBtn = document.getElementById("downloadPayslipsBtn");
const payrollSaveStatus = document.getElementById("payrollSaveStatus");
const payrollCreditedBtn = document.getElementById("payrollCreditedBtn");

let currentPayday = 10;
let payrollPayDate = null; // the pay date of the cutoff on screen
let currentOtRate = 50;

function defaultPayrollPeriod() {
  const now = new Date();
  const day = now.getDate();
  let year = now.getFullYear();
  let month = now.getMonth() + 1;
  let payday;
  if (day <= 9) {
    payday = 10;
  } else if (day <= 24) {
    payday = 25;
  } else {
    payday = 10;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return { year, month, payday };
}

function initPayrollSelectors() {
  MONTH_NAMES.forEach((name, i) => {
    const opt = document.createElement("option");
    opt.value = i + 1;
    opt.textContent = name;
    payrollMonthSelect.appendChild(opt);
  });

  const currentYear = new Date().getFullYear();
  for (let y = currentYear - 1; y <= currentYear + 2; y++) {
    const opt = document.createElement("option");
    opt.value = y;
    opt.textContent = y;
    payrollYearSelect.appendChild(opt);
  }

  const def = defaultPayrollPeriod();
  payrollMonthSelect.value = def.month;
  payrollYearSelect.value = def.year;
  currentPayday = def.payday;
  updatePaydayButtons();
}

function updatePaydayButtons() {
  payday10Btn.classList.toggle("active-payday", currentPayday === 10);
  payday25Btn.classList.toggle("active-payday", currentPayday === 25);
}

function formatMoney(n) {
  const num = Number(n) || 0;
  return `₱${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDateLabel(iso) {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString(undefined, { month: "short", day: "2-digit" });
}

async function loadPayroll() {
  const year = payrollYearSelect.value;
  const month = payrollMonthSelect.value;
  const res = await fetch(`/api/payroll?year=${year}&month=${month}&payday=${currentPayday}`);
  const data = await res.json();
  currentOtRate = data.ot_rate || 50;
  payrollPayDate = data.pay_date;
  payrollStaffData = data.staff;
  payrollPeriod = { start: data.period_start, end: data.period_end };

  const startLabel = new Date(data.period_start + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "2-digit", year: "numeric" });
  const endLabel = new Date(data.period_end + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "2-digit", year: "numeric" });
  const payLabel = new Date(data.pay_date + "T00:00:00").toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
  payrollPeriodLabel.textContent = `Cutoff: ${startLabel} – ${endLabel}  ·  Pay date: ${payLabel}`;
  const holidayNote = document.getElementById("payrollHolidayNote");
  if (holidayNote) {
    const hs = data.holidays || [];
    holidayNote.classList.toggle("hidden", !hs.length);
    holidayNote.innerHTML = hs.length
      ? "Holidays in this cutoff: " +
        hs
          .map(
            (h) => `<b class="${h.type === "regular" ? "text-red-600" : "text-amber-600"}">${formatDateLabel(h.date)} ${escapeHtml(h.name)}</b> ` +
              `<span class="text-gray-500">(${h.type === "regular" ? "regular" : "special"}${h.applies ? "" : data.holiday_settings.enabled ? " - before the start date, not paid" : " - holiday pay is off"})</span>`
          )
          .join(" · ")
      : "";
  }

  cupCountsHint.textContent =
    "Store-wide printed-cup total for every day in this cutoff, including weekends. " +
    "Cups above the daily quota earn the Printer and the Checker their rate, based on whoever held each role that day.";

  cupSettingsData = data;
  cupRates = data.cup_rates || {};
  renderCupSettingsSummary(data);
  renderCupCounts(data.cup_counts, data.cup_operators, data.cup_daily_quota);
  // The Christmas bonus column shows when it is ticked (remembered per payroll
  // date) or when anyone already has one saved - it is never hidden over money.
  const xmasSaved = data.staff.some((p) => Number(p.christmas_bonus) > 0);
  const xmasKey = `payroll.xmas.${data.pay_date}`;
  const xmasOn = xmasSaved || localStorage.getItem(xmasKey) === "1";
  const xmasToggle = document.getElementById("payrollXmasToggle");
  const xmasInput = document.getElementById("payrollXmasInput");
  if (xmasToggle) {
    xmasToggle.classList.toggle("hidden", !IS_SUPERUSER);
    xmasToggle.classList.toggle("inline-flex", IS_SUPERUSER);
    xmasInput.checked = xmasOn;
    xmasInput.disabled = xmasSaved;   // clear the amounts first to hide it
    xmasToggle.title = xmasSaved
      ? "Some Christmas bonuses are saved on this payroll - set them to 0 to hide the column"
      : "Adds a Christmas bonus column to this payroll";
    xmasInput.dataset.key = xmasKey;
  }
  renderPayrollTable(data.staff, !!data.thirteenth_month_applies, xmasOn);
  renderCupBonus(data);
  refreshCreditedState();
}

// "Payroll Credited" pushes the cutoff's total into Monthly OpEx's Salary
function payrollCutoffBody(extra = {}) {
  return { year: payrollYearSelect.value, month: payrollMonthSelect.value, payday: currentPayday, ...extra };
}

async function refreshCreditedState() {
  const q = new URLSearchParams(payrollCutoffBody()).toString();
  try {
    const res = await fetch(`/api/payroll/credited?${q}`);
    if (!res.ok) return;
    const s = await res.json();
    payrollCreditedBtn.textContent = s.credited ? "Payroll Credited \u2713" : "Payroll Credited";
    payrollCreditedBtn.title = s.credited
      ? `Credited ${printMoney(s.total)} - press again to refresh it after a correction`
      : "Adds this cutoff's total to Salary in Monthly OpEx";
  } catch (err) {
    // the label just stays as it was
  }
}

async function markPayrollCredited() {
  if (!IS_SUPERUSER) return;
  payrollCreditedBtn.disabled = true;
  payrollSaveStatus.textContent = "";
  try {
    const post = (extra) =>
      fetch("/api/payroll/credited", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payrollCutoffBody(extra)),
      }).then(async (r) => ({ ok: r.ok, data: await r.json().catch(() => ({})) }));

    const preview = await post({ dry_run: true });
    if (!preview.ok) {
      payrollSaveStatus.textContent = preview.data.message || "Could not check the payroll.";
      return;
    }
    const monthName = payrollMonthSelect.options[payrollMonthSelect.selectedIndex].textContent;
    const p = preview.data;
    const ok = await confirmDialog(
      `This cutoff's total is ${printMoney(p.total)}. Salary in Monthly OpEx for ${monthName} ${payrollYearSelect.value} will become ${printMoney(p.month_salary)}` +
        (p.current_salary !== null ? ` (it is ${printMoney(p.current_salary)} now).` : ".") +
        ` A month's salary is the total of its credited cutoffs, so mark both the 10th and the 25th.`,
      { title: "Push payroll to Monthly OpEx?", confirmLabel: "Push" }
    );
    if (!ok) return;
    const done = await post({});
    if (!done.ok) {
      payrollSaveStatus.textContent = done.data.message || "Could not push it.";
      return;
    }
    payrollSaveStatus.textContent = `Monthly OpEx salary for ${monthName} is now ${printMoney(done.data.month_salary)}.`;
    setTimeout(() => (payrollSaveStatus.textContent = ""), 6000);
    refreshCreditedState();
  } finally {
    payrollCreditedBtn.disabled = !IS_SUPERUSER;
  }
}
payrollCreditedBtn.addEventListener("click", markPayrollCredited);

// ---------------------------------------------------------------------------
// Cup bonus settings - the daily quota and each operator's Printer / Checker
// bonus per cup, edited in one popup and saved with one button. A change starts
// on the date picked; days before it keep what they had, so a bonus already
// paid never moves (see /api/payroll/cup-settings).
// ---------------------------------------------------------------------------
let cupSettingsData = null;

// Each operator's own Printer and Checker bonus per cup, from a date onward.
let cupRates = {};

// 0.15, 0.10, 0.125 - two decimals, a third only when it is needed
function cupRateText(rate) {
  return Number(rate).toFixed(3).replace(/0$/, "");
}

function cupRateOn(name, role, dateIso) {
  const r = cupRates[name];
  let rate = role === "Printer" ? 0.15 : 0.1;
  (r?.changes || []).forEach((c) => {
    if (c.effective_from <= dateIso) rate = role === "Printer" ? c.printer : c.checker;
  });
  return rate;
}

const cupDateLabel = (iso) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

// the one line under "Printed cup counts": what is in force, without opening anything
function renderCupSettingsSummary(data) {
  const el = document.getElementById("cupSettingsSummary");
  const btn = document.getElementById("cupSettingsBtn");
  if (!el || !btn) return;
  const quota = Number(data.cup_daily_quota ?? 1000).toLocaleString();
  const rates = Object.keys(data.cup_rates || {})
    .map((n) => `${escapeHtml(n)} ₱${cupRateText(data.cup_rates[n].printer)} / ₱${cupRateText(data.cup_rates[n].checker)}`)
    .join(" · ");
  el.innerHTML = `Quota <b>${quota}</b> cups a day` + (rates ? ` · Printer / Checker per cup: ${rates}` : "");
  btn.classList.toggle("hidden", !IS_SUPERUSER);
  btn.classList.toggle("inline-flex", IS_SUPERUSER);
}

function renderCupSettingsModal() {
  const d = cupSettingsData;
  const names = Object.keys(d.cup_rates || {});
  const quotaEl = document.getElementById("cupSetQuota");
  quotaEl.value = d.cup_daily_quota;
  quotaEl.dataset.was = String(d.cup_daily_quota);

  const input = (cls, value) =>
    `<span class="inline-flex items-center gap-1 text-gray-400">₱<input type="number" step="0.01" min="0" class="${cls} w-20 border border-gray-300 rounded-md px-2 py-1 text-gray-900" value="${cupRateText(value)}" data-was="${cupRateText(value)}" /></span>`;
  document.getElementById("cupSetRates").innerHTML = names.length
    ? names
        .map((n) => {
          const r = d.cup_rates[n];
          return `<tr data-person="${escapeHtml(n)}"><td class="px-3 py-2 font-medium">${escapeHtml(n)}</td>
            <td class="px-3 py-2">${input("cup-set-printer", r.printer)}</td>
            <td class="px-3 py-2">${input("cup-set-checker", r.checker)}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="3" class="px-3 py-3 text-gray-400 italic">No machine operators in this cutoff.</td></tr>`;

  // earlier changes, each one removable
  const q = d.cup_quota || { baseline: d.cup_daily_quota, changes: [] };
  const lines = [];
  lines.push(
    `<p>Quota: <b>${Number(q.baseline).toLocaleString()}</b> from the start` +
      q.changes
        .map(
          (c) =>
            ` &rarr; <b>${Number(c.quota).toLocaleString()}</b> from ${cupDateLabel(c.effective_from)} ` +
            `<button type="button" class="cup-quota-remove text-gray-400 hover:text-red-600" data-from="${c.effective_from}" title="Remove this change" aria-label="Remove this change">&times;</button>`
        )
        .join("") +
      `</p>`
  );
  names
    .filter((n) => d.cup_rates[n].changes.length)
    .forEach((n) => {
      lines.push(
        `<p><b>${escapeHtml(n)}</b>: ` +
          d.cup_rates[n].changes
            .map(
              (c) =>
                `₱${cupRateText(c.printer)} / ₱${cupRateText(c.checker)} from ${cupDateLabel(c.effective_from)} ` +
                `<button type="button" class="cup-rate-remove text-gray-400 hover:text-red-600" data-name="${escapeHtml(n)}" data-from="${c.effective_from}" title="Remove this change" aria-label="Remove this change">&times;</button>`
            )
            .join(" &rarr; ") +
          `</p>`
      );
    });
  lines.push(`<p class="text-[11px] text-gray-400">Anyone without a change earns ₱0.15 as Printer and ₱0.10 as Checker.</p>`);
  const hist = document.getElementById("cupSetHistory");
  hist.innerHTML = lines.join("");

  const reopen = async (url, title, message) => {
    if (!(await confirmDialog(message, { title, confirmLabel: "Remove" }))) return;
    const res = await fetch(url, { method: "DELETE" });
    if (!res.ok) {
      const err = document.getElementById("cupSetError");
      err.textContent = (await res.json().catch(() => ({}))).message || "Could not remove it.";
      err.classList.remove("hidden");
      return;
    }
    await loadPayroll();
    renderCupSettingsModal();
  };
  hist.querySelectorAll(".cup-quota-remove").forEach((btn) =>
    btn.addEventListener("click", () =>
      reopen(`/api/payroll/cup-quota/${btn.dataset.from}`, "Remove this quota change?",
        "Those days go back to the quota before it, and the bonus on any cutoff they fall in is worked out again.")
    )
  );
  hist.querySelectorAll(".cup-rate-remove").forEach((btn) =>
    btn.addEventListener("click", () =>
      reopen(`/api/payroll/cup-rate/${encodeURIComponent(btn.dataset.name)}/${btn.dataset.from}`, "Remove this rate change?",
        "Those days go back to the rates before it, and the bonus on any cutoff they fall in is worked out again.")
    )
  );
}

function openCupSettings() {
  if (!cupSettingsData || !IS_SUPERUSER) return;
  document.getElementById("cupSetFrom").value = isoDate(new Date());
  document.getElementById("cupSetError").classList.add("hidden");
  renderCupSettingsModal();
  const modal = document.getElementById("cupSettingsModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
}

function closeCupSettings() {
  const modal = document.getElementById("cupSettingsModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function saveCupSettings() {
  const err = document.getElementById("cupSetError");
  const fail = (msg) => {
    err.textContent = msg;
    err.classList.remove("hidden");
  };
  err.classList.add("hidden");
  const from = document.getElementById("cupSetFrom").value;
  if (!from) return fail("Pick the date these changes start.");

  const body = { effective_from: from };
  const changes = [];
  const quotaEl = document.getElementById("cupSetQuota");
  if (quotaEl.value !== quotaEl.dataset.was) {
    const quota = Number(quotaEl.value);
    if (quotaEl.value === "" || !Number.isInteger(quota) || quota < 0) return fail("Enter the quota as a whole number of cups.");
    body.quota = quota;
    changes.push(`the daily quota is ${quota.toLocaleString()} cups`);
  }
  const rates = [];
  document.querySelectorAll("#cupSetRates tr[data-person]").forEach((tr) => {
    const printer = tr.querySelector(".cup-set-printer");
    const checker = tr.querySelector(".cup-set-checker");
    if (printer.value === printer.dataset.was && checker.value === checker.dataset.was) return;
    rates.push({ name: tr.dataset.person, printer: printer.value, checker: checker.value });
    changes.push(`${tr.dataset.person} earns ₱${printer.value} as Printer and ₱${checker.value} as Checker`);
  });
  if (rates.length) body.rates = rates;
  if (!changes.length) return fail("Nothing has changed.");

  const ok = await confirmDialog(
    `From ${cupDateLabel(from)}: ${changes.join("; ")}. Days before that keep their old settings.`,
    { title: "Save these cup bonus settings?", confirmLabel: "Save" }
  );
  if (!ok) return;
  const btn = document.getElementById("cupSetSave");
  btn.disabled = true;
  try {
    const res = await fetch("/api/payroll/cup-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return fail(out.message || "Could not save the settings.");
    closeCupSettings();
    loadPayroll();
  } finally {
    btn.disabled = false;
  }
}

if (document.getElementById("cupSettingsModal")) {
  document.getElementById("cupSettingsBtn").addEventListener("click", openCupSettings);
  document.getElementById("cupSetCancel").addEventListener("click", closeCupSettings);
  document.getElementById("cupSetSave").addEventListener("click", saveCupSettings);
  document.getElementById("cupSettingsModal").addEventListener("click", (e) => {
    if (e.target.id === "cupSettingsModal") closeCupSettings();
  });
  document.addEventListener("keydown", (e) => {
    const m = document.getElementById("cupSettingsModal");
    if (e.key === "Escape" && !m.classList.contains("hidden")) closeCupSettings();
  });
}

// ---------------------------------------------------------------------------
// Holidays - the list holiday pay is worked out from. Regular holidays pay
// 200% worked / 100% not worked; special non-working days pay 130% worked and
// nothing if not worked (see the rules in app.py above holiday_pay_lines). Only
// the superuser edits; managers can read.
// ---------------------------------------------------------------------------

let holidaysYear = new Date().getFullYear();

async function loadHolidays() {
  const host = document.getElementById("holidaysBody");
  let data;
  try {
    const res = await fetch(`/api/payroll/holidays?year=${holidaysYear}`);
    if (!res.ok) throw new Error("Could not load the holidays.");
    data = await res.json();
  } catch (err) {
    host.innerHTML = `<p class="text-sm text-gray-500 py-8 text-center">${escapeHtml(err.message)}</p>`;
    return;
  }
  renderHolidays(data);
}

function renderHolidays(d) {
  const host = document.getElementById("holidaysBody");
  const today = isoDate(new Date());
  const long = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const years = [holidaysYear - 1, holidaysYear, holidaysYear + 1];

  const rows = d.holidays.length
    ? d.holidays
        .map((h) => {
          const past = h.date < today;
          const stopped = !d.enabled || h.date < d.pay_from;
          return `<tr class="${past ? "text-gray-400" : ""}">
            <td class="px-3 py-2 whitespace-nowrap">${long(h.date)}</td>
            <td class="px-3 py-2 text-gray-500">${h.weekday}</td>
            <td class="px-3 py-2 font-medium ${past ? "" : "text-gray-900"}">${escapeHtml(h.name)}</td>
            <td class="px-3 py-2"><span class="text-[10px] rounded px-1.5 py-px ${h.type === "regular" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}">${h.type === "regular" ? "Regular holiday" : "Special non-working"}</span></td>
            <td class="px-3 py-2 text-[11px] text-gray-500">${stopped ? "not paid (" + (d.enabled ? "before the start date" : "holiday pay is off") + ")" : h.type === "regular" ? (d.pay_unworked ? "worked 200% · not worked 100%" : "worked 200% · not worked no pay") : "worked 130% · not worked no pay"}</td>
            <td class="px-3 py-2 text-right">${IS_SUPERUSER ? `<button type="button" class="holiday-del text-gray-300 hover:text-red-600" data-date="${h.date}" data-name="${escapeHtml(h.name)}" aria-label="Remove">&#10005;</button>` : ""}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="px-3 py-6 text-center text-gray-400 italic">No holidays listed for ${d.year}.</td></tr>`;

  const settings = IS_SUPERUSER
    ? `<div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm mb-4">
         <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
           <label class="flex items-center gap-2 font-medium"><input type="checkbox" id="holidayEnabled" ${d.enabled ? "checked" : ""} /> Pay holiday premiums</label>
           <label class="flex items-center gap-2" title="Off: a regular holiday you did not work is no work, no pay, like a special day"><input type="checkbox" id="holidayPayUnworked" ${d.pay_unworked ? "checked" : ""} /> Also pay regular holidays not worked</label>
           <label class="flex items-center gap-2">Applies from
             <input type="date" id="holidayFrom" value="${d.pay_from}" class="border border-gray-300 rounded-md px-2 py-1" /></label>
           <button type="button" id="holidaySettingsSave" class="bg-brand-green text-white text-xs font-semibold rounded-md px-3 py-1.5 hover:opacity-90 transition">Save</button>
           <span id="holidaySettingsStatus" class="text-xs text-gray-500"></span>
         </div>
         <p class="text-[11px] text-gray-500 mt-2">Payroll is worked out live from the schedule, so a start date keeps every cutoff before it exactly as it was paid. Holiday pay shows as its own line on the payslip.</p>
       </div>`
    : `<p class="text-xs text-gray-500 mb-3">Holiday pay ${d.enabled ? "applies from " + long(d.pay_from) : "is switched off"}.</p>`;

  const add = IS_SUPERUSER
    ? `<div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm mt-4">
         <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">Add a holiday</p>
         <div class="flex flex-wrap items-end gap-2 text-sm">
           <input type="date" id="holidayNewDate" class="border border-gray-300 rounded-md px-2 py-1.5" />
           <input type="text" id="holidayNewName" placeholder="Name, e.g. Eid'l Fitr" class="border border-gray-300 rounded-md px-2 py-1.5 w-56" />
           <select id="holidayNewType" class="border border-gray-300 rounded-md px-2 py-1.5">
             <option value="regular">Regular holiday</option><option value="special">Special non-working day</option></select>
           <button type="button" id="holidayAddBtn" class="bg-brand-green text-white text-sm font-semibold rounded-md px-3 py-1.5 hover:opacity-90 transition">Add</button>
           ${d.seeded ? "" : `<button type="button" id="holidaySeedBtn" class="border border-gray-300 text-sm rounded-md px-3 py-1.5 hover:border-brand-blue hover:text-brand-blue transition">Add the standard ${d.year} holidays</button>`}
           <span id="holidayStatus" class="text-xs text-gray-500"></span>
         </div>
         <p class="text-[11px] text-gray-500 mt-2">The standard list covers the days fixed by law and Holy Week. <b>Check it against the year's proclamation</b> and add what it announces: Eid'l Fitr and Eid'l Adha, Chinese New Year, 24 and 31 December, and any one-off. A special <i>working</i> day pays normally, so leave it out.</p>
       </div>`
    : "";

  const crew = `<div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm mb-4">
      <div class="flex flex-wrap items-center gap-3">
        <div class="flex-1 min-w-[16rem]">
          <p class="text-sm font-medium">Holiday crew</p>
          <p class="text-xs text-gray-500">On a holiday from Monday to Saturday the store runs two people: the manager and <b>one</b> sales person, and nobody from the machines. The schedule generator follows this. A holiday on a Sunday keeps the Sunday rule.</p>
        </div>
        ${IS_MANAGER ? `<button type="button" id="holidayCrewCheck" class="border border-gray-300 text-sm rounded-md px-3 py-1.5 hover:border-brand-blue hover:text-brand-blue transition">Check the current schedule</button>` : ""}
      </div>
      <div id="holidayCrewResult" class="mt-3"></div>
    </div>`;

  host.innerHTML = `
    ${settings}
    ${crew}
    <div class="flex items-center gap-1.5 mb-3">${years
      .map((y) => `<button type="button" data-holiday-year="${y}" class="text-xs rounded-full border px-3 py-1 transition ${y === d.year ? "bg-brand-blue border-brand-blue text-white" : "bg-white border-gray-300 text-gray-600 hover:border-brand-blue"}">${y}</button>`)
      .join("")}</div>
    <div class="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
      <div class="overflow-auto"><table class="w-full text-sm">
        <thead><tr class="text-[10px] uppercase tracking-wide font-mono text-gray-400 bg-gray-50 border-b border-gray-200">
          <th class="text-left px-3 py-2">Date</th><th class="text-left px-3 py-2">Day</th><th class="text-left px-3 py-2">Holiday</th>
          <th class="text-left px-3 py-2">Type</th><th class="text-left px-3 py-2">Pay</th><th></th></tr></thead>
        <tbody class="divide-y divide-gray-100">${rows}</tbody></table></div>
    </div>
    ${add}
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm mt-4 text-xs text-gray-600">
      <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-1">How it is worked out</p>
      <ul class="list-disc pl-5 flex flex-col gap-0.5">
        <li><b>Daily-rate staff</b>, regular holiday: worked, one extra day on top of the day in base pay (200%). Not worked, ${d.pay_unworked ? "one day of holiday pay (100%) if they worked in the 7 days before it" : "no work, no pay"}. A day of Paid Time Off is already paid.</li>
        <li><b>Daily-rate staff</b>, special non-working day: worked, 30% more on top of the day. Not worked, no work, no pay.</li>
        <li><b>The salaried manager</b>: the salary already pays every day, so a holiday not worked adds nothing and is never counted as an absence; a holiday worked adds the premium on top.</li>
        <li>Not included: a holiday that is also a rest day (a higher rate), and overtime on a holiday.</li>
      </ul>
    </div>`;

  const crewBtn = document.getElementById("holidayCrewCheck");
  if (crewBtn) crewBtn.addEventListener("click", checkHolidayCrew);
  host.querySelectorAll("[data-holiday-year]").forEach((b) =>
    b.addEventListener("click", () => {
      holidaysYear = Number(b.dataset.holidayYear);
      loadHolidays();
    })
  );
  if (!IS_SUPERUSER) return;
  const post = async (url, body, statusId) => {
    const status = document.getElementById(statusId);
    status.textContent = "";
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      status.textContent = out.message || "That didn't work.";
      return null;
    }
    return out;
  };
  document.getElementById("holidaySettingsSave").addEventListener("click", async () => {
    const out = await post("/api/payroll/holidays/settings", {
      enabled: document.getElementById("holidayEnabled").checked,
      pay_unworked: document.getElementById("holidayPayUnworked").checked,
      pay_from: document.getElementById("holidayFrom").value,
    }, "holidaySettingsStatus");
    if (out) loadHolidays();
  });
  document.getElementById("holidayAddBtn").addEventListener("click", async () => {
    const out = await post("/api/payroll/holidays", {
      date: document.getElementById("holidayNewDate").value,
      name: document.getElementById("holidayNewName").value,
      type: document.getElementById("holidayNewType").value,
    }, "holidayStatus");
    if (out) loadHolidays();
  });
  const seed = document.getElementById("holidaySeedBtn");
  if (seed) {
    seed.addEventListener("click", async () => {
      const out = await post("/api/payroll/holidays/seed", { year: d.year }, "holidayStatus");
      if (out) loadHolidays();
    });
  }
  host.querySelectorAll(".holiday-del").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!(await confirmDialog(`${b.dataset.name} comes off the list, and payroll for that day is worked out again.`, { title: "Remove this holiday?", confirmLabel: "Remove" }))) return;
      const res = await fetch(`/api/payroll/holidays/${b.dataset.date}`, { method: "DELETE" });
      if (res.ok) loadHolidays();
    })
  );
}

// What putting the upcoming holidays on the skeleton crew would change in the
// schedules that already exist. Nothing is changed until Apply is pressed, and a
// snapshot of each month is saved first.
async function checkHolidayCrew() {
  const out = document.getElementById("holidayCrewResult");
  out.innerHTML = `<p class="text-xs text-gray-400">Checking the schedule…</p>`;
  const res = await fetch("/api/schedule/holiday-staffing");
  if (!res.ok) {
    out.innerHTML = `<p class="text-xs text-red-600">Could not check the schedule.</p>`;
    return;
  }
  const { plans } = await res.json();
  if (!plans.length) {
    out.innerHTML = `<p class="text-sm text-green-700">Every upcoming holiday in a scheduled month is already on the holiday crew. Months not scheduled yet will follow the rule when they are generated.</p>`;
    return;
  }
  const names = (list, fn) => (list.length ? list.map(fn).join(", ") : "—");
  const rows = plans
    .map((p) => {
      const d = new Date(`${p.date}T00:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
      const works = [...p.keep.map((k) => `${k.name} (${k.label})`), ...p.change.map((c) => `${c.name} (${c.from} → ${c.to})`), ...p.add.map((a) => `${a.name} (${a.label}, added)`)];
      return `<div class="border border-gray-200 rounded-lg px-3 py-2 text-sm">
        <p class="font-medium">${d} · ${escapeHtml(p.name)} <span class="text-[10px] rounded px-1.5 py-px ${p.type === "regular" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}">${p.type === "regular" ? "Regular holiday" : "Special non-working"}</span></p>
        <p class="text-xs mt-0.5"><span class="text-gray-500">Works:</span> <b>${works.map(escapeHtml).join(", ") || "—"}</b></p>
        <p class="text-xs"><span class="text-gray-500">Taken off:</span> ${names(p.remove, (r) => `${escapeHtml(r.name)} (${escapeHtml(r.label)})`)}</p>
        ${p.note ? `<p class="text-xs text-amber-600">${escapeHtml(p.note)}</p>` : ""}
        <p class="text-[11px] text-gray-400 mt-0.5">${p.type === "regular" && document.getElementById("holidayPayUnworked")?.checked ? "Anyone taken off still gets holiday pay if they worked in the week before." : "No work, no pay: anyone taken off is not paid for it."}</p>
      </div>`;
    })
    .join("");
  out.innerHTML = `<p class="text-xs text-gray-500 mb-2">${plans.length} holiday${plans.length === 1 ? "" : "s"} in schedules that already exist would change:</p>
    <div class="flex flex-col gap-2">${rows}</div>
    <div class="flex items-center gap-3 mt-3">
      <button type="button" id="holidayCrewApply" class="bg-brand-green text-white text-sm font-semibold rounded-md px-4 py-1.5 hover:opacity-90 transition">Apply to the schedule</button>
      <span id="holidayCrewStatus" class="text-xs text-gray-500">A snapshot of each month is saved first, so it can be restored.</span>
    </div>`;
  document.getElementById("holidayCrewApply").addEventListener("click", async () => {
    if (!(await confirmDialog("This changes the shifts on those days in the live schedule. A snapshot of each month is saved first.", { title: "Put the holidays on the holiday crew?", confirmLabel: "Apply" }))) return;
    const status = document.getElementById("holidayCrewStatus");
    const r = await fetch("/api/schedule/holiday-staffing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dates: plans.map((p) => p.date) }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      status.textContent = body.message || "That didn't work.";
      return;
    }
    out.innerHTML = `<p class="text-sm text-green-700">Done - ${body.applied} holiday${body.applied === 1 ? "" : "s"} updated. The previous schedule is saved as a snapshot.</p>`;
  });
}

// ---------------------------------------------------------------------------
// Cup Bonus page - every peso of the cutoff's cup bonus, line by line. The
// lines come from the same function the payroll adds up (cup_bonus_lines), so
// what is shown here is exactly what is paid. Flags call out anything out of
// the ordinary - a rate far above the standard, a changed quota - since a
// total alone can't tell you why it is large.
// ---------------------------------------------------------------------------

let cupBonusFilter = "all";
let cupBonusData = null;

function renderCupBonus(data) {
  cupBonusData = data;
  const host = document.getElementById("cupBonusBody");
  if (!host) return;
  const std = data.cup_bonus_rate || { Printer: 0.15, Checker: 0.1 };
  const people = data.staff.filter((p) => p.has_bonus);
  document.getElementById("cupBonusPeriod").textContent = payrollPeriodLabel.textContent;

  const rate = (r) => `₱${cupRateText(r)}`;
  const first = (name) => name.split(" ")[0];
  const fmt = (n) => Number(n).toLocaleString("en-PH");
  const dateLabel = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", weekday: "short" });

  // ---- per person
  const stats = people.map((p) => {
    const lines = p.bonus_lines || [];
    const by = (role) => {
      const ls = lines.filter((l) => l.role === role);
      return { n: ls.length, cups: ls.reduce((n, l) => n + l.qualifying, 0), amount: ls.reduce((n, l) => n + l.amount, 0) };
    };
    return { p, lines, printer: by("Printer"), checker: by("Checker"), paid: lines.filter((l) => l.amount > 0).length };
  });
  const grand = stats.reduce((n, x) => n + x.p.bonus, 0);

  // ---- flags: why a figure might be bigger than expected
  const flags = [];
  stats.forEach(({ p, lines }) => {
    ["Printer", "Checker"].forEach((role) => {
      const hot = lines.filter((l) => l.role === role && l.amount > 0 && l.rate > std[role] * 2);
      if (!hot.length) return;
      const amount = hot.reduce((n, l) => n + l.amount, 0);
      const rates = [...new Set(hot.map((l) => l.rate))].map(rate).join(" / ");
      const times = Math.round((Math.max(...hot.map((l) => l.rate)) / std[role]) * 10) / 10;
      flags.push(
        `<b>${escapeHtml(first(p.name))}'s ${role} rate is ${rates} per cup</b> — ${times}× the standard ${rate(std[role])}. ` +
          `It makes up ${formatMoney(amount)} of ${formatMoney(p.bonus)} (${Math.round((amount / (p.bonus || 1)) * 100)}%). Rates are set under Payroll → Printed cup counts.`
      );
    });
  });
  const quotas = [...new Set(stats.flatMap((x) => x.lines.map((l) => l.quota)))];
  const baseline = data.cup_quota?.baseline;
  if (quotas.length && baseline && quotas.some((q) => q !== baseline)) {
    flags.push(
      `The daily quota in force is <b>${quotas.map(fmt).join(" then ")}</b> cups (it started at ${fmt(baseline)}). Only cups above it earn a bonus.`
    );
  }
  const sorted = [...stats].sort((a, b) => b.p.bonus - a.p.bonus);
  if (sorted.length > 1 && sorted[0].p.bonus > 0 && sorted[0].p.bonus > sorted[1].p.bonus * 2) {
    flags.push(
      `<b>${escapeHtml(first(sorted[0].p.name))}</b> has the highest bonus, ${(sorted[0].p.bonus / (sorted[1].p.bonus || 1)).toFixed(1)}× the next (${escapeHtml(first(sorted[1].p.name))}).`
    );
  }

  // ---- cards
  const cards = stats
    .map(({ p, lines, printer, checker, paid }) => {
      const rates = data.cup_rates?.[p.name];
      // out of the ordinary only if a rate that was actually paid this cutoff is
      const odd = lines.some((l) => l.amount > 0 && l.rate > std[l.role] * 2);
      const ratesOdd = rates && (rates.printer > std.Printer * 2 || rates.checker > std.Checker * 2);
      return `
      <div class="bg-white border ${odd ? "border-amber-300" : "border-gray-200"} rounded-xl px-4 py-3 shadow-sm min-w-0">
        <div class="flex items-baseline justify-between gap-2">
          <p class="font-semibold text-gray-900 truncate">${escapeHtml(first(p.name))}</p>
          <p class="text-[10px] uppercase tracking-wide font-mono text-gray-400">${paid} paid day${paid === 1 ? "" : "s"}</p>
        </div>
        <p class="text-2xl font-semibold mt-0.5">${formatMoney(p.bonus)}</p>
        <p class="text-[11px] text-gray-500 mt-1">As Printer <b>${formatMoney(printer.amount)}</b> · ${fmt(printer.cups)} cups</p>
        <p class="text-[11px] text-gray-500">As Checker <b>${formatMoney(checker.amount)}</b> · ${fmt(checker.cups)} cups</p>
        <p class="text-[11px] mt-1.5 ${odd ? "text-amber-600 font-medium" : "text-gray-400"}" ${ratesOdd && !odd ? `title="Set higher than standard, but it starts after the days in this cutoff"` : ""}>Rates at the end of the cutoff: ${rates ? `${rate(rates.printer)} Printer · ${rate(rates.checker)} Checker` : "—"}${odd ? " ⚠" : ""}</p>
      </div>`;
    })
    .join("");

  // ---- the lines
  const all = stats
    .flatMap(({ p, lines }) => lines.map((l) => ({ ...l, name: p.name })))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.shift || 0) - (b.shift || 0) || a.name.localeCompare(b.name));
  const shown = cupBonusFilter === "all" ? all : all.filter((l) => l.name === cupBonusFilter);
  const total = shown.reduce((n, l) => n + l.amount, 0);

  const chips = ["all", ...stats.map((x) => x.p.name)]
    .map(
      (n) => `<button type="button" data-bonus-filter="${escapeHtml(n)}" class="text-xs rounded-full border px-3 py-1 transition ${
        cupBonusFilter === n ? "bg-brand-blue border-brand-blue text-white" : "bg-white border-gray-300 text-gray-600 hover:border-brand-blue"
      }">${n === "all" ? "Everyone" : escapeHtml(first(n))}</button>`
    )
    .join("");

  const rows = shown.length
    ? shown
        .map((l) => {
          const hot = l.rate > std[l.role] * 2;
          return `<tr class="${l.amount > 0 ? "" : "text-gray-400"}">
          <td class="px-3 py-1.5 whitespace-nowrap">${dateLabel(l.date)}</td>
          <td class="px-3 py-1.5">${escapeHtml(first(l.name))}</td>
          <td class="px-3 py-1.5 text-gray-500">${l.shift ? "Shift " + l.shift : "—"}</td>
          <td class="px-3 py-1.5"><span class="text-[10px] rounded px-1.5 py-px ${l.role === "Printer" ? "bg-[#f1e7d8] text-[#8a6a3e]" : "bg-gray-100 text-gray-700"}">${l.role}</span></td>
          <td class="px-3 py-1.5 text-right">${fmt(l.cups)}</td>
          <td class="px-3 py-1.5 text-right text-gray-500">${fmt(l.quota)}</td>
          <td class="px-3 py-1.5 text-right">${fmt(l.qualifying)}</td>
          <td class="px-3 py-1.5 text-right ${hot ? "text-amber-600 font-semibold" : ""}" ${hot ? `title="More than twice the standard ${rate(std[l.role])}"` : ""}>${rate(l.rate)}</td>
          <td class="px-3 py-1.5 text-right font-medium">${l.amount > 0 ? formatMoney(l.amount) : "—"}</td>
          <td class="px-3 py-1.5 text-[11px] text-gray-400">${l.source === "assigned" ? "named" : "schedule"}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="10" class="px-3 py-6 text-center text-gray-400 italic">No bonus days in this cutoff.</td></tr>`;

  host.innerHTML = `
    ${
      flags.length
        ? `<div class="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-4 text-sm text-amber-900">
             <p class="text-[11px] uppercase tracking-wide font-mono text-amber-700 mb-1">Worth a look</p>
             <ul class="list-disc pl-5 flex flex-col gap-1">${flags.map((f) => `<li>${f}</li>`).join("")}</ul>
           </div>`
        : ""
    }
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">${cards}</div>
    <div class="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
      <div class="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center gap-2">
        <h3 class="text-sm font-semibold text-gray-900 mr-2">Every bonus line <span class="font-normal text-gray-400">· (cups − quota) × rate, per shift · total ${formatMoney(grand)}</span></h3>
        <div class="flex flex-wrap gap-1.5 ml-auto">${chips}</div>
      </div>
      <div class="overflow-auto">
        <table class="w-full text-sm">
          <thead><tr class="text-[10px] uppercase tracking-wide font-mono text-gray-400 bg-gray-50 border-b border-gray-200">
            <th class="text-left px-3 py-2">Day</th><th class="text-left px-3 py-2">Who</th><th class="text-left px-3 py-2">Shift</th><th class="text-left px-3 py-2">Role</th>
            <th class="text-right px-3 py-2">Cups</th><th class="text-right px-3 py-2">Quota</th><th class="text-right px-3 py-2">Over quota</th>
            <th class="text-right px-3 py-2">Rate / cup</th><th class="text-right px-3 py-2">Bonus</th><th class="text-left px-3 py-2">Paid from</th>
          </tr></thead>
          <tbody class="divide-y divide-gray-100">${rows}</tbody>
          <tfoot><tr class="bg-gray-50 border-t border-gray-200 font-semibold">
            <td class="px-3 py-2" colspan="6">${cupBonusFilter === "all" ? "Total" : "Total for " + escapeHtml(first(cupBonusFilter))}</td>
            <td class="px-3 py-2 text-right">${fmt(shown.reduce((n, l) => n + l.qualifying, 0))}</td><td></td>
            <td class="px-3 py-2 text-right">${formatMoney(total)}</td><td></td></tr></tfoot>
        </table>
      </div>
    </div>
    <p class="text-[11px] text-gray-400 mt-2">"Named" days are paid from the shifts and people assigned on the Payroll tab; "schedule" days are shared by whoever the schedule made Printer and Checker. A bonus here is the one in the Payroll table and on the payslip.</p>`;

  host.querySelectorAll("[data-bonus-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      cupBonusFilter = b.dataset.bonusFilter;
      renderCupBonus(cupBonusData);
    })
  );
}

// Days given their own shifts and named operators this session but not saved
// yet: date -> [{quantity, printers, checkers}], or [] to go back to the
// schedule's roles. Sent with the rest of the payroll on Save.
const cupShiftDraft = new Map();
let cupRowsByDate = {};
let cupOperators = [];
let cupQuotaNow = 1000;
let cupShiftDate = null;

// the shifts a day currently has: what's been staged, else what's saved
function cupShiftsFor(date) {
  if (cupShiftDraft.has(date)) return cupShiftDraft.get(date);
  return (cupRowsByDate[date]?.shifts || []).map((sh) => ({
    quantity: sh.quantity, printers: [...sh.printers], checkers: [...sh.checkers],
  }));
}

function renderCupCounts(cupRows, operators, quota) {
  cupOperators = operators || [];
  cupQuotaNow = quota ?? cupQuotaNow;
  cupRowsByDate = Object.fromEntries((cupRows || []).map((r) => [r.date, r]));
  // anything staged for a cutoff that is no longer on screen is dropped
  [...cupShiftDraft.keys()].forEach((d) => {
    if (!cupRowsByDate[d]) cupShiftDraft.delete(d);
  });
  if (!cupRows || cupRows.length === 0) {
    cupCountsContainer.innerHTML = "";
    noCupDays.style.display = "block";
    return;
  }
  noCupDays.style.display = "none";

  const table = document.createElement("table");
  table.className = "border-collapse";
  const headRow = document.createElement("tr");
  const qtyRow = document.createElement("tr");
  const shiftRow = document.createElement("tr");

  cupRows.forEach((row) => {
    const weekendClass = row.is_weekend ? "bg-green-50" : "";
    const shifts = cupShiftsFor(row.date);
    const custom = shifts.length > 0;
    const staged = cupShiftDraft.has(row.date);

    const th = document.createElement("th");
    th.className = `text-[10px] font-mono uppercase tracking-wide text-gray-500 font-medium px-2 py-1 text-left whitespace-nowrap ${weekendClass}`;
    th.innerHTML = `${formatDateLabel(row.date)}<span class="block text-gray-400">${row.weekday_short}</span>`;
    headRow.appendChild(th);

    const td = document.createElement("td");
    td.className = `px-2 py-1 ${weekendClass}`;
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    // a day with its own shifts shows the total; the shifts hold the figures
    input.value = custom ? shifts.reduce((n, sh) => n + Number(sh.quantity || 0), 0) : row.quantity;
    input.dataset.date = row.date;
    input.disabled = !IS_SUPERUSER || custom;
    input.title = custom ? "This day's cups were entered per shift - use Edit to change them" : "";
    input.className =
      "cup-input w-20 text-sm border border-gray-300 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-brand-blue disabled:bg-gray-50 disabled:text-gray-500";
    td.appendChild(input);
    qtyRow.appendChild(td);

    // under each day: who it is paid to, and the way to change it
    const sd = document.createElement("td");
    sd.className = `px-2 pb-1 align-top ${weekendClass}`;
    const names = (list) => (list.length ? list.join(", ") : "—");
    const lines = custom
      ? shifts
          .map(
            (sh, i) => `<span class="block text-[10px] leading-tight text-gray-500 whitespace-nowrap" title="Printer: ${escapeHtml(names(sh.printers))} · Checker: ${escapeHtml(names(sh.checkers))}">` +
              `<b class="text-gray-700">S${i + 1}</b> ${Number(sh.quantity || 0).toLocaleString()} · ${escapeHtml(names(sh.printers))} / ${escapeHtml(names(sh.checkers))}</span>`
          )
          .join("")
      : "";
    // an ordinary day is just its total; only a day that already has shifts
    // saved against it keeps a way back in
    sd.innerHTML =
      lines +
      (IS_SUPERUSER && custom
        ? `<button type="button" class="cup-shift-btn text-[10px] ${staged ? "text-amber-600" : "text-brand-blue"} hover:underline" data-date="${row.date}">Edit${staged ? " · unsaved" : ""}</button>`
        : "");
    shiftRow.appendChild(sd);
  });

  table.appendChild(headRow);
  table.appendChild(qtyRow);
  table.appendChild(shiftRow);
  cupCountsContainer.innerHTML = "";
  cupCountsContainer.appendChild(table);
  cupCountsContainer.querySelectorAll(".cup-shift-btn").forEach((b) =>
    b.addEventListener("click", () => openCupShiftModal(b.dataset.date))
  );
}

// ---- the shift editor ------------------------------------------------------

let cupShiftEditing = []; // [{quantity, printers, checkers}] being edited

function cupShiftChips(role, shiftIndex, picked) {
  const everyone = [...new Set([...cupOperators, ...cupShiftEditing.flatMap((sh) => [...sh.printers, ...sh.checkers])])];
  return everyone
    .map(
      (name) => `<label class="inline-flex items-center gap-1.5 text-sm border rounded-full px-2.5 py-1 cursor-pointer ${picked.includes(name) ? "bg-blue-50 border-brand-blue text-brand-blue" : "border-gray-300 text-gray-600"}">
        <input type="checkbox" class="cup-shift-pick" data-shift="${shiftIndex}" data-role="${role}" value="${escapeHtml(name)}" ${picked.includes(name) ? "checked" : ""} />${escapeHtml(name)}${cupRates[name] ? `<span class="text-[10px] text-gray-400">₱${cupRateText(cupRateOn(name, role === "printers" ? "Printer" : "Checker", cupShiftDate))}</span>` : ""}</label>`
    )
    .join("");
}

function renderCupShiftEditor() {
  document.getElementById("cupShiftBody").innerHTML = cupShiftEditing
    .map(
      (sh, i) => `
    <div class="border border-gray-200 rounded-xl p-3">
      <div class="flex items-center gap-3 mb-2">
        <span class="font-semibold text-sm">Shift ${i + 1}</span>
        <label class="text-sm flex items-center gap-2 ml-auto">Cups printed
          <input type="number" min="0" class="cup-shift-qty w-24 border border-gray-300 rounded-md px-2 py-1 text-right" data-shift="${i}" value="${sh.quantity || 0}" /></label>
        ${cupShiftEditing.length > 1 ? `<button type="button" class="cup-shift-remove text-gray-400 hover:text-red-600" data-shift="${i}" aria-label="Remove this shift" title="Remove this shift">&#10005;</button>` : ""}
      </div>
      <p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-1">Printer · per cup above the quota</p>
      <div class="flex flex-wrap gap-1.5 mb-2">${cupShiftChips("printers", i, sh.printers)}</div>
      <p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-1">Checker · per cup above the quota</p>
      <div class="flex flex-wrap gap-1.5">${cupShiftChips("checkers", i, sh.checkers)}</div>
      <p class="text-[11px] mt-2 ${Number(sh.quantity) > cupQuotaNow ? "text-gray-500" : "text-gray-400"}">${
        Number(sh.quantity) > cupQuotaNow
          ? `${(Number(sh.quantity) - cupQuotaNow).toLocaleString()} cups above this shift's ${cupQuotaNow.toLocaleString()} quota earn the bonus.`
          : `Under this shift's ${cupQuotaNow.toLocaleString()} quota - no bonus.`
      }</p>
    </div>`
    )
    .join("");
  document.getElementById("cupShiftAdd").classList.toggle("hidden", cupShiftEditing.length >= 3);
}

// copy what is typed/ticked back into the editing state before it is redrawn
function syncCupShiftEditor() {
  document.querySelectorAll("#cupShiftBody .cup-shift-qty").forEach((el) => {
    cupShiftEditing[Number(el.dataset.shift)].quantity = Number(el.value) || 0;
  });
  cupShiftEditing.forEach((sh) => {
    sh.printers = [];
    sh.checkers = [];
  });
  document.querySelectorAll("#cupShiftBody .cup-shift-pick:checked").forEach((el) => {
    cupShiftEditing[Number(el.dataset.shift)][el.dataset.role].push(el.value);
  });
}

function openCupShiftModal(date) {
  const row = cupRowsByDate[date];
  if (!row) return;
  cupShiftDate = date;
  const existing = cupShiftsFor(date);
  const inputNow = Number(cupCountsContainer.querySelector(`.cup-input[data-date="${date}"]`)?.value) || 0;
  // a day that has none yet starts as one shift: the count typed so far, and
  // the people the schedule made Printer and Checker - so the usual case is a
  // tick or two away rather than a form to fill in
  cupShiftEditing = existing.length
    ? existing.map((sh) => ({ ...sh, printers: [...sh.printers], checkers: [...sh.checkers] }))
    : [{ quantity: inputNow, printers: [...row.scheduled.Printer], checkers: [...row.scheduled.Checker] }];
  const nice = new Date(`${date}T00:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  document.getElementById("cupShiftTitle").textContent = `Cup bonus · ${nice}`;
  const sched = row.scheduled;
  document.getElementById("cupShiftHint").textContent =
    `On the schedule: Printer ${sched.Printer.join(", ") || "—"}; Checker ${sched.Checker.join(", ") || "—"}. ` +
    `Add a second shift when two crews worked: enter each shift's cups and tick who printed and checked it. ` +
    `Only the people ticked earn from that shift's cups.`;
  document.getElementById("cupShiftError").classList.add("hidden");
  renderCupShiftEditor();
  const modal = document.getElementById("cupShiftModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
}

function closeCupShiftModal() {
  const modal = document.getElementById("cupShiftModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  cupShiftDate = null;
}

if (document.getElementById("cupShiftModal")) {
  const body = document.getElementById("cupShiftBody");
  // ticking or typing redraws the chips/notes so the hints stay true
  body.addEventListener("change", () => {
    syncCupShiftEditor();
    renderCupShiftEditor();
  });
  body.addEventListener("click", (e) => {
    const rm = e.target.closest(".cup-shift-remove");
    if (!rm) return;
    syncCupShiftEditor();
    cupShiftEditing.splice(Number(rm.dataset.shift), 1);
    renderCupShiftEditor();
  });
  document.getElementById("cupShiftAdd").addEventListener("click", () => {
    syncCupShiftEditor();
    cupShiftEditing.push({ quantity: 0, printers: [], checkers: [] });
    renderCupShiftEditor();
  });
  document.getElementById("cupShiftCancel").addEventListener("click", closeCupShiftModal);
  document.getElementById("cupShiftReset").addEventListener("click", () => {
    cupShiftDraft.set(cupShiftDate, []);
    closeCupShiftModal();
    renderCupCounts(Object.values(cupRowsByDate), cupOperators, cupQuotaNow);
  });
  document.getElementById("cupShiftApply").addEventListener("click", () => {
    syncCupShiftEditor();
    const err = document.getElementById("cupShiftError");
    const clash = cupShiftEditing.findIndex((sh) => sh.printers.some((n) => sh.checkers.includes(n)));
    if (clash >= 0) {
      err.textContent = `Shift ${clash + 1}: someone can't be both Printer and Checker.`;
      err.classList.remove("hidden");
      return;
    }
    const idle = cupShiftEditing.findIndex(
      (sh) => Number(sh.quantity) > cupQuotaNow && !sh.printers.length && !sh.checkers.length
    );
    if (idle >= 0) {
      err.textContent = `Shift ${idle + 1} is over the quota but nobody is ticked, so nobody would earn the bonus.`;
      err.classList.remove("hidden");
      return;
    }
    cupShiftDraft.set(cupShiftDate, cupShiftEditing.map((sh) => ({ ...sh })));
    closeCupShiftModal();
    renderCupCounts(Object.values(cupRowsByDate), cupOperators, cupQuotaNow);
  });
  document.getElementById("cupShiftModal").addEventListener("click", (e) => {
    if (e.target.id === "cupShiftModal") closeCupShiftModal();
  });
}

// repaint the read-only figures in a row from the values behind them
function refreshPayCells(row) {
  row.querySelectorAll("input[data-kind]").forEach((input) => {
    const span = input.nextElementSibling;
    if (!span) return;
    const n = parseFloat(input.value) || 0;
    span.textContent = n ? (input.dataset.kind === "hours" ? String(+n.toFixed(2)) : formatMoney(n)) : "—";
    span.className = "pay-val" + (n ? "" : " text-gray-300");
  });
}

function computeRowTotals(row) {
  refreshPayCells(row);
  const otHours = parseFloat(row.querySelector(".ot-hours-input").value) || 0;
  const manualBonus = parseFloat(row.querySelector(".manual-bonus-input").value) || 0;
  const christmas = parseFloat(row.querySelector(".christmas-input")?.value) || 0;
  const thirteenth = parseFloat(row.querySelector(".thirteenth-input")?.value) || 0;
  const sss = parseFloat(row.querySelector(".sss-input").value) || 0;
  const pagibig = parseFloat(row.querySelector(".pagibig-input").value) || 0;
  const philhealth = parseFloat(row.querySelector(".philhealth-input").value) || 0;
  const hmo = parseFloat(row.querySelector(".hmo-input").value) || 0;
  const errorDed = parseFloat(row.querySelector(".error-deduction-input").value) || 0;
  const cashAdvance = parseFloat(row.querySelector(".cash-advance-input").value) || 0;

  const otPay = otHours * currentOtRate;
  // undertime is docked at this person's own hourly rate, not the flat OT
  // rate, so it rides along on the row rather than a global constant
  const undertimeHours = parseFloat(row.querySelector(".undertime-hours-input").value) || 0;
  const undertimeDed = undertimeHours * (parseFloat(row.dataset.undertimeRate) || 0);
  const absenceDed = parseFloat(row.dataset.absenceDeduction) || 0;
  const totalDeductions =
    sss + pagibig + philhealth + hmo + errorDed + cashAdvance + absenceDed + undertimeDed;
  const basePay = parseFloat(row.dataset.basePay) || 0;
  const holidayPay = parseFloat(row.dataset.holidayPay) || 0;
  const bonus = parseFloat(row.dataset.bonus) || 0;
  const netPay = basePay + holidayPay + otPay + bonus + manualBonus + christmas + thirteenth - totalDeductions;

  row.querySelector(".ot-pay-cell").textContent = formatMoney(otPay);
  row.querySelector(".undertime-pay-cell").textContent = formatMoney(undertimeDed);
  row.querySelector(".total-deductions-cell").textContent = formatMoney(totalDeductions);
  row.querySelector(".net-pay-cell").textContent = formatMoney(netPay);

  const balanceHint = row.querySelector(".advance-balance");
  if (balanceHint) {
    const owed = parseFloat(row.dataset.advanceOutstanding) || 0;
    if (owed <= 0) {
      balanceHint.textContent = "";
    } else {
      const left = Math.max(0, owed - cashAdvance);
      balanceHint.textContent = `${formatMoney(owed)} owed → ${formatMoney(left)} left`;
      balanceHint.classList.toggle("text-brand-green", left === 0);
      balanceHint.classList.toggle("text-gray-400", left !== 0);
    }
  }
}

function computeGrandTotals() {
  const totals = {
    days: 0, base: 0, holiday: 0, bonus: 0, manualBonus: 0, christmas: 0, thirteenth: 0, otHours: 0, otPay: 0,
    undertimeHours: 0, undertimeDed: 0,
    sss: 0, pagibig: 0, philhealth: 0, hmo: 0, errorDed: 0, cashAdvance: 0, absenceDed: 0, ded: 0, net: 0,
  };

  Array.from(payrollBody.querySelectorAll("tr")).forEach((row) => {
    const base = parseFloat(row.dataset.basePay) || 0;
    const holiday = parseFloat(row.dataset.holidayPay) || 0;
    const bonus = parseFloat(row.dataset.bonus) || 0;
    const manualBonus = parseFloat(row.querySelector(".manual-bonus-input").value) || 0;
    const christmas = parseFloat(row.querySelector(".christmas-input")?.value) || 0;
    const thirteenth = parseFloat(row.querySelector(".thirteenth-input")?.value) || 0;
    const otHours = parseFloat(row.querySelector(".ot-hours-input").value) || 0;
    const sss = parseFloat(row.querySelector(".sss-input").value) || 0;
    const pagibig = parseFloat(row.querySelector(".pagibig-input").value) || 0;
    const philhealth = parseFloat(row.querySelector(".philhealth-input").value) || 0;
    const hmo = parseFloat(row.querySelector(".hmo-input").value) || 0;
    const errorDed = parseFloat(row.querySelector(".error-deduction-input").value) || 0;
    const cashAdvance = parseFloat(row.querySelector(".cash-advance-input").value) || 0;
    const absenceDed = parseFloat(row.dataset.absenceDeduction) || 0;
    const otPay = otHours * currentOtRate;
    const undertimeHours = parseFloat(row.querySelector(".undertime-hours-input").value) || 0;
    const undertimeDed = undertimeHours * (parseFloat(row.dataset.undertimeRate) || 0);
    const ded =
      sss + pagibig + philhealth + hmo + errorDed + cashAdvance + absenceDed + undertimeDed;
    const net = base + holiday + otPay + bonus + manualBonus + christmas + thirteenth - ded;

    totals.days += parseFloat(row.dataset.days) || 0;
    totals.base += base;
    totals.holiday += holiday;
    totals.bonus += bonus;
    totals.manualBonus += manualBonus;
    totals.christmas += christmas;
    totals.thirteenth += thirteenth;
    totals.otHours += otHours;
    totals.otPay += otPay;
    totals.undertimeHours += undertimeHours;
    totals.undertimeDed += undertimeDed;
    totals.sss += sss;
    totals.pagibig += pagibig;
    totals.philhealth += philhealth;
    totals.hmo += hmo;
    totals.errorDed += errorDed;
    totals.cashAdvance += cashAdvance;
    totals.absenceDed += absenceDed;
    totals.ded += ded;
    totals.net += net;
  });

  payrollTotalNet.textContent = formatMoney(totals.net);

  if (!payrollFoot.firstElementChild) return;
  const foot = payrollFoot.firstElementChild;
  foot.querySelector(".totals-days").textContent = totals.days;
  foot.querySelector(".totals-base").textContent = formatMoney(totals.base);
  foot.querySelector(".totals-holiday").textContent = formatMoney(totals.holiday);
  foot.querySelector(".totals-bonus").textContent = formatMoney(totals.bonus);
  foot.querySelector(".totals-manual-bonus").textContent = formatMoney(totals.manualBonus);
  const footXmas = foot.querySelector(".totals-christmas");
  if (footXmas) footXmas.textContent = formatMoney(totals.christmas);
  const foot13 = foot.querySelector(".totals-thirteenth");
  if (foot13) foot13.textContent = formatMoney(totals.thirteenth);
  foot.querySelector(".totals-ot-hours").textContent = totals.otHours;
  foot.querySelector(".totals-ot-pay").textContent = formatMoney(totals.otPay);
  foot.querySelector(".totals-undertime-hours").textContent = totals.undertimeHours;
  foot.querySelector(".totals-undertime-ded").textContent = formatMoney(totals.undertimeDed);
  foot.querySelector(".totals-sss").textContent = formatMoney(totals.sss);
  foot.querySelector(".totals-pagibig").textContent = formatMoney(totals.pagibig);
  foot.querySelector(".totals-philhealth").textContent = formatMoney(totals.philhealth);
  foot.querySelector(".totals-hmo").textContent = formatMoney(totals.hmo);
  foot.querySelector(".totals-error-ded").textContent = formatMoney(totals.errorDed);
  foot.querySelector(".totals-cash-advance").textContent = formatMoney(totals.cashAdvance);
  foot.querySelector(".totals-absence-ded").textContent = formatMoney(totals.absenceDed);
  foot.querySelector(".totals-ded").textContent = formatMoney(totals.ded);
  foot.querySelector(".totals-net").textContent = formatMoney(totals.net);
}

function renderPayrollFooter() {
  payrollFoot.innerHTML = `
    <tr class="bg-blue-50 font-semibold border-t-2 border-brand-blue">
      <td class="px-3 py-3">TOTAL</td>
      <td class="px-3 py-3 text-brand-blue totals-net whitespace-nowrap"></td>
      <td class="px-3 py-3"></td>
      <td class="px-3 py-3 totals-days"></td>
      <td class="px-3 py-3 totals-base whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-holiday whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-bonus whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-manual-bonus whitespace-nowrap"></td>
      ${payrollHasXmas ? `<td class="px-3 py-3 totals-christmas whitespace-nowrap"></td>` : ""}
      ${payrollHas13th ? `<td class="px-3 py-3 totals-thirteenth whitespace-nowrap"></td>` : ""}
      <td class="px-3 py-3 totals-ot-hours"></td>
      <td class="px-3 py-3 totals-ot-pay whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-undertime-hours"></td>
      <td class="px-3 py-3 totals-undertime-ded whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-sss whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-pagibig whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-philhealth whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-hmo whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-error-ded whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-cash-advance whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-absence-ded whitespace-nowrap"></td>
      <td class="px-3 py-3 totals-ded whitespace-nowrap"></td>
    </tr>
  `;
}

// The bank button beside a name: shows where to send that person's pay, with a
// copy button for each line.
const bankModal = document.getElementById("bankModal");

function closeBankModal() {
  bankModal.classList.add("hidden");
  bankModal.classList.remove("flex");
}

async function openBankModal(name) {
  const title = document.getElementById("bankModalTitle");
  const body = document.getElementById("bankModalBody");
  title.textContent = "Bank details";
  body.innerHTML = `<p class="text-gray-400">Loading&hellip;</p>`;
  bankModal.classList.remove("hidden");
  bankModal.classList.add("flex");
  const res = await fetch(`/api/payroll/bank/${encodeURIComponent(name)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    body.innerHTML = `<p class="text-red-600">${escapeHtml(data.message || "Could not load the bank details.")}</p>`;
    return;
  }
  title.textContent = `Bank details - ${data.full_name || data.name}`;
  const lines = [
    ["Bank", data.bank_name],
    ["Account name", data.bank_account_name],
    ["Account number", data.bank_account_number],
  ];
  if (!lines.some(([, v]) => v)) {
    body.innerHTML = `<p class="text-gray-500">No bank details on file. Add them on the Employees tab.</p>`;
    return;
  }
  body.innerHTML = lines
    .map(
      ([label, value]) => `
      <div class="flex items-center justify-between gap-3 py-2 border-b border-gray-100 last:border-0">
        <div class="min-w-0">
          <p class="text-[11px] uppercase tracking-wide text-gray-400 font-mono">${label}</p>
          <p class="${label === "Account number" ? "font-mono text-base" : ""} font-medium break-all">${value ? escapeHtml(value) : '<span class="text-gray-300 font-normal">Not set</span>'}</p>
        </div>
        ${value ? `<button type="button" class="bank-copy shrink-0 text-xs text-brand-blue border border-gray-200 hover:border-brand-blue rounded-md px-2 py-1 transition" data-value="${escapeHtml(value)}">Copy</button>` : ""}
      </div>`
    )
    .join("");
  body.querySelectorAll(".bank-copy").forEach((btn) =>
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.value);
        btn.textContent = "Copied";
      } catch (err) {
        btn.textContent = "Press Ctrl+C";
        const range = document.createRange();
        range.selectNodeContents(btn.closest("div.flex").querySelector("p.font-medium"));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      setTimeout(() => (btn.textContent = "Copy"), 1800);
    })
  );
}

document.getElementById("payrollBody").addEventListener("click", (e) => {
  const btn = e.target.closest(".bank-btn");
  if (btn) openBankModal(btn.dataset.name);
});
document.getElementById("bankModalClose").addEventListener("click", closeBankModal);
bankModal.addEventListener("click", (e) => {
  if (e.target === bankModal) closeBankModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !bankModal.classList.contains("hidden")) closeBankModal();
});

let payrollHas13th = false;
let payrollHasXmas = false;

function renderPayrollTable(staffList, has13th = false, hasXmas = false) {
  payrollHas13th = has13th;
  payrollHasXmas = hasXmas;
  const headers = [
    "Name", "Net Pay", "Role", "Days", "Base Pay", "Holiday Pay", "Cup Bonus", "Bonus",
    ...(hasXmas ? ["Christmas Bonus"] : []),
    ...(has13th ? ["13th Month"] : []),
    `OT Hrs`, `OT Pay (×₱${currentOtRate})`, "Undertime Hrs", "Undertime Ded.",
    "SSS", "Pag-IBIG", "PhilHealth", "HMO", "Printing Errors",
    "Cash Advance", "Absence Ded.", "Total Ded.",
  ];
  payrollHeadRow.innerHTML = headers
    .map((h) => `<th class="text-left text-sm font-mono uppercase tracking-wide font-medium px-3 py-2.5 whitespace-nowrap">${h}</th>`)
    .join("");

  payrollBody.innerHTML = "";
  staffList.forEach((p) => {
    const tr = document.createElement("tr");
    tr.dataset.name = p.name;
    tr.dataset.basePay = p.base_pay;
    tr.dataset.bonus = p.bonus;
    tr.dataset.holidayPay = p.holiday_pay || 0;
    tr.dataset.days = p.days_worked;
    tr.dataset.absenceDeduction = p.absence_deduction;

    const nameTd = document.createElement("td");
    nameTd.className = "px-3 py-2.5 align-top whitespace-nowrap";
    nameTd.innerHTML =
      `<div class="flex items-center justify-between gap-3">` +
      `<span class="font-medium">${p.full_name}</span>` +
      `<span class="flex items-center gap-1 shrink-0">` +
      (IS_SUPERUSER
        ? `<button type="button" class="edit-pay-btn shrink-0 text-gray-400 hover:text-brand-blue border border-gray-200 hover:border-brand-blue rounded px-1 py-0.5 transition" data-name="${escapeHtml(p.name)}" title="Edit payroll" aria-label="Edit payroll for ${escapeHtml(p.full_name)}">` +
          `<svg xmlns="http://www.w3.org/2000/svg" class="w-3.5 h-3.5 inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></button>`
        : "") +
      `<button type="button" class="bank-btn shrink-0 text-gray-400 hover:text-brand-blue border border-gray-200 hover:border-brand-blue rounded px-1 py-0.5 transition" data-name="${escapeHtml(p.name)}" title="Bank details" aria-label="Bank details for ${escapeHtml(p.full_name)}">` +
      `<svg xmlns="http://www.w3.org/2000/svg" class="w-3.5 h-3.5 inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V10"/><path d="M19 21V10"/><path d="M9 21V10"/><path d="M15 21V10"/><path d="M12 3 3 8h18z"/></svg></button></span></div>`;
    tr.appendChild(nameTd);

    // Net Pay lives right after the name - the one figure worth seeing
    // without scrolling the rest of the table into view - even though it's
    // computed from everything to its right.
    const netTd = document.createElement("td");
    netTd.className = "px-3 py-2.5 align-top font-semibold text-brand-blue net-pay-cell whitespace-nowrap";
    netTd.textContent = formatMoney(p.net_pay);
    tr.appendChild(netTd);

    const roleTd = document.createElement("td");
    roleTd.className = "px-3 py-2.5 align-top text-gray-500 whitespace-nowrap";
    roleTd.textContent = p.role;
    tr.appendChild(roleTd);

    const daysTd = document.createElement("td");
    daysTd.className = "px-3 py-2.5 align-top";
    daysTd.textContent = p.days_worked;
    tr.appendChild(daysTd);

    const baseTd = document.createElement("td");
    baseTd.className = "px-3 py-2.5 align-top whitespace-nowrap";
    baseTd.textContent = formatMoney(p.base_pay);
    tr.appendChild(baseTd);

    // holiday pay: only the part on top of the day already in base pay; the
    // tooltip says which holidays it is for and why
    const holidayTd = document.createElement("td");
    holidayTd.className = "px-3 py-2.5 align-top whitespace-nowrap";
    holidayTd.textContent = p.holiday_pay ? formatMoney(p.holiday_pay) : "—";
    if ((p.holiday_lines || []).length) {
      holidayTd.title = p.holiday_lines
        .map((l) => `${formatDateLabel(l.date)} ${l.name}: ${l.status}${l.amount ? " (" + formatMoney(l.amount) + ")" : ""}`)
        .join("\n");
    }
    tr.appendChild(holidayTd);

    const bonusTd = document.createElement("td");
    bonusTd.className = "px-3 py-2.5 align-top whitespace-nowrap";
    bonusTd.textContent = p.has_bonus ? formatMoney(p.bonus) : "—";
    tr.appendChild(bonusTd);

    // discretionary bonus - hand-entered, available to everyone (unlike
    // the cup bonus above, which only machine operators earn)
    tr.appendChild(inputCell("manual-bonus-input", p.manual_bonus));

    // Christmas bonus - only when ticked above the table (or already saved)
    if (hasXmas) tr.appendChild(inputCell("christmas-input", p.christmas_bonus));

    // 13th month pay (December 10th payroll): what the year's schedule works
    // out to, editable - set it to 0 for someone who doesn't get it
    if (has13th) {
      const td13 = inputCell("thirteenth-input", p.thirteenth_month);
      td13.title = p.gets_13th_month
        ? `Worked out from this year's schedule: ${formatMoney(p.thirteenth_month_default)}`
        : "Not included by default - type an amount to pay it";
      if (!p.gets_13th_month && !Number(p.thirteenth_month)) {
        const note = document.createElement("p");
        note.className = "text-[10px] text-gray-400 mt-0.5 whitespace-nowrap";
        note.textContent = "not included";
        td13.appendChild(note);
      }
      tr.appendChild(td13);
    }

    function inputCell(cls, value) {
      // the table is for reading: the figure is shown as text (pesos for
      // money) and kept in a hidden input the popups write to. The pencil
      // beside the name is where a row is edited.
      const td = document.createElement("td");
      td.className = "px-3 py-2.5 align-top whitespace-nowrap";
      const input = document.createElement("input");
      input.type = "hidden";
      input.value = value;
      input.className = cls;
      input.dataset.kind = /hours/.test(cls) ? "hours" : "money";
      const shown = document.createElement("span");
      shown.className = "pay-val";
      td.appendChild(input);
      td.appendChild(shown);
      return td;
    }

    tr.appendChild(inputCell("ot-hours-input", p.ot_hours));

    const otPayTd = document.createElement("td");
    otPayTd.className = "px-3 py-2.5 align-top ot-pay-cell whitespace-nowrap";
    otPayTd.textContent = formatMoney(p.ot_pay);
    tr.appendChild(otPayTd);

    // undertime sits next to OT but stays a separate deduction - the two
    // are never netted against each other (Art. 88)
    tr.dataset.undertimeRate = p.undertime_rate || 0;
    tr.appendChild(inputCell("undertime-hours-input", p.undertime_hours));

    const undertimeTd = document.createElement("td");
    undertimeTd.className = "px-3 py-2.5 align-top undertime-pay-cell whitespace-nowrap";
    undertimeTd.textContent = formatMoney(p.undertime_deduction);
    tr.appendChild(undertimeTd);

    tr.appendChild(inputCell("sss-input", p.sss));
    tr.appendChild(inputCell("pagibig-input", p.pagibig));
    tr.appendChild(inputCell("philhealth-input", p.philhealth));
    tr.appendChild(inputCell("hmo-input", p.hmo));

    tr.appendChild(inputCell("error-deduction-input", p.error_deduction));

    // cash advance: the deduction, with what's still owed underneath so
    // you can see the loan being paid down cutoff by cutoff
    const advanceTd = inputCell("cash-advance-input", p.cash_advance);
    tr.dataset.advanceOutstanding = p.advance_outstanding_before || 0;
    const balanceHint = document.createElement("p");
    balanceHint.className = "advance-balance text-[10px] text-gray-400 mt-0.5 whitespace-nowrap";
    advanceTd.appendChild(balanceHint);
    tr.appendChild(advanceTd);

    const absenceDedTd = document.createElement("td");
    absenceDedTd.className = "px-3 py-2.5 align-top whitespace-nowrap";
    absenceDedTd.textContent = p.monthly_salary ? formatMoney(p.absence_deduction) : "—";
    tr.appendChild(absenceDedTd);

    const totalDedTd = document.createElement("td");
    totalDedTd.className = "px-3 py-2.5 align-top total-deductions-cell whitespace-nowrap";
    totalDedTd.textContent = formatMoney(p.total_deductions);
    tr.appendChild(totalDedTd);

    payrollBody.appendChild(tr);
    computeRowTotals(tr); // fills the cash-advance balance hint on first paint
  });

  renderPayrollFooter();
  computeGrandTotals();
}

// ---------------------------------------------------------------------------
// Printed cup counts have their own Save: the table below is saved person by
// person (the pencil) and the cutoff is closed with Payroll Credited, so the
// counts - and any day given its own shifts - are the one thing left to save here.
// ---------------------------------------------------------------------------
async function saveCupCounts() {
  if (!IS_SUPERUSER) return;
  const btn = document.getElementById("saveCupCountsBtn");
  const status = document.getElementById("cupCountsStatus");
  btn.disabled = true;
  status.textContent = "";
  try {
    const cupCounts = Array.from(cupCountsContainer.querySelectorAll(".cup-input")).map((input) => ({
      date: input.dataset.date,
      quantity: input.value,
    }));
    // days whose shifts or named operators were changed (an empty list puts a
    // day back on the schedule's roles)
    const cupShifts = [...cupShiftDraft.entries()].map(([date, shifts]) => ({
      date,
      shifts: shifts.map((sh) => ({ quantity: Number(sh.quantity) || 0, printers: sh.printers, checkers: sh.checkers })),
    }));
    const res = await fetch("/api/payroll/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pay_date: payrollPayDate, cup_counts: cupCounts, cup_shifts: cupShifts, staff: [] }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Save failed");
    cupShiftDraft.clear();
    await loadPayroll(); // the cup bonus is worked out from these
    status.textContent = "Saved.";
    setTimeout(() => (status.textContent = ""), 3000);
  } catch (err) {
    status.textContent = err.message && err.message !== "Save failed" ? err.message : "Could not save. Please try again.";
  } finally {
    btn.disabled = !IS_SUPERUSER;
  }
}

// ---------------------------------------------------------------------------
// Overtime - one popup for the whole cutoff: every employee, a day and its
// hours at a time. Saved together; the payslip lists each day.
// ---------------------------------------------------------------------------
let payrollStaffData = [];
let payrollPeriod = { start: "", end: "" };
let otDraft = {}; // name -> [{date, hours}]
let otOriginal = "";

const otNormalise = (draft) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(draft).map(([n, rows]) => [
        n,
        rows.map((r) => ({ date: r.date || "", hours: Number(r.hours) || 0 })).filter((r) => r.hours > 0),
      ])
    )
  );

function otSyncDraft() {
  document.querySelectorAll("#otBody [data-person]").forEach((box) => {
    otDraft[box.dataset.person] = [...box.querySelectorAll("[data-row]")].map((r) => ({
      date: r.querySelector(".ot-date").value,
      hours: r.querySelector(".ot-hours").value,
    }));
  });
}

function otUpdateTotals() {
  let hours = 0;
  document.querySelectorAll("#otBody [data-person]").forEach((box) => {
    const h = (otDraft[box.dataset.person] || []).reduce((n, r) => n + (Number(r.hours) || 0), 0);
    hours += h;
    box.querySelector("[data-subtotal]").textContent = h ? `${+h.toFixed(2)} h · ${formatMoney(h * currentOtRate)}` : "no overtime";
  });
  document.getElementById("otTotal").textContent = `${+hours.toFixed(2)} h · ${formatMoney(hours * currentOtRate)}`;
}

function renderOtModal() {
  const body = document.getElementById("otBody");
  body.innerHTML = payrollStaffData
    .map((p) => {
      const rows = (otDraft[p.name] || [])
        .map(
          (r, i) => `<div class="flex items-center gap-2 mt-2" data-row="${i}">
            <input type="date" class="ot-date border border-gray-300 rounded-md px-2 py-1.5 text-sm" min="${payrollPeriod.start}" max="${payrollPeriod.end}" value="${escapeHtml(r.date || "")}" />
            <input type="number" min="0" max="24" step="0.25" class="ot-hours w-20 border border-gray-300 rounded-md px-2 py-1.5 text-sm text-right" value="${escapeHtml(String(r.hours ?? ""))}" placeholder="hrs" />
            <span class="text-sm text-gray-400">h</span>
            ${!r.date && Number(r.hours) ? `<span class="text-[11px] text-amber-600">no date yet</span>` : ""}
            <button type="button" class="ot-remove ml-auto text-gray-300 hover:text-red-600" aria-label="Remove this day" title="Remove this day">&#10005;</button>
          </div>`
        )
        .join("");
      return `<div class="border border-gray-200 rounded-xl px-3 py-2.5" data-person="${escapeHtml(p.name)}">
        <div class="flex items-baseline justify-between gap-3">
          <span class="font-semibold text-sm">${escapeHtml(p.full_name || p.name)}</span>
          <span class="text-xs text-gray-500" data-subtotal></span>
        </div>
        ${rows}
        <button type="button" class="ot-add text-sm text-brand-blue hover:underline mt-2">+ Add a day</button>
      </div>`;
    })
    .join("");
  otUpdateTotals();
}

function openOtModal() {
  if (!IS_SUPERUSER) return;
  otDraft = {};
  payrollStaffData.forEach((p) => {
    let rows = (p.ot_entries || []).map((e) => ({ date: e.date || "", hours: e.hours }));
    // hours entered before days were recorded show as one row with no date
    if (!rows.length && Number(p.ot_hours) > 0) rows = [{ date: "", hours: p.ot_hours }];
    otDraft[p.name] = rows;
  });
  otOriginal = otNormalise(otDraft);
  document.getElementById("otPeriod").textContent = payrollPeriodLabel.textContent;
  document.getElementById("otRate").textContent = `Paid at ${formatMoney(currentOtRate)} an hour.`;
  document.getElementById("otError").classList.add("hidden");
  renderOtModal();
  const modal = document.getElementById("otModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
}

function closeOtModal() {
  const modal = document.getElementById("otModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function saveOtModal() {
  const err = document.getElementById("otError");
  const fail = (msg) => {
    err.textContent = msg;
    err.classList.remove("hidden");
  };
  err.classList.add("hidden");
  otSyncDraft();
  const before = JSON.parse(otOriginal);
  const now = JSON.parse(otNormalise(otDraft));
  const people = Object.keys(now)
    .filter((n) => JSON.stringify(now[n]) !== JSON.stringify(before[n]))
    .map((n) => ({ name: n, entries: now[n].map((r) => ({ date: r.date, hours: r.hours })) }));
  if (!people.length) return fail("Nothing has changed.");

  const btn = document.getElementById("otSave");
  btn.disabled = true;
  try {
    const res = await fetch("/api/payroll/overtime", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pay_date: payrollPayDate, people }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return fail(out.message || "Could not save the overtime.");
    // update the table in place - nothing else on the page is reloaded
    out.people.forEach((saved) => {
      const p = payrollStaffData.find((x) => x.name === saved.name);
      if (p) {
        p.ot_hours = saved.ot_hours;
        p.ot_entries = saved.entries;
      }
      const tr = [...payrollBody.querySelectorAll("tr")].find((r) => r.dataset.name === saved.name);
      if (tr) {
        tr.querySelector(".ot-hours-input").value = saved.ot_hours;
        computeRowTotals(tr);
      }
    });
    computeGrandTotals();
    closeOtModal();
    payrollSaveStatus.textContent = "Overtime saved.";
    setTimeout(() => (payrollSaveStatus.textContent = ""), 3000);
  } finally {
    btn.disabled = false;
  }
}

if (document.getElementById("otModal")) {
  const modal = document.getElementById("otModal");
  document.getElementById("payrollOtBtn").addEventListener("click", openOtModal);
  document.getElementById("otCancel").addEventListener("click", closeOtModal);
  document.getElementById("otSave").addEventListener("click", saveOtModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeOtModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.classList.contains("hidden")) closeOtModal();
  });
  const body = document.getElementById("otBody");
  body.addEventListener("input", () => {
    otSyncDraft();
    otUpdateTotals();
  });
  body.addEventListener("click", (e) => {
    const add = e.target.closest(".ot-add");
    const rm = e.target.closest(".ot-remove");
    if (!add && !rm) return;
    otSyncDraft();
    const name = e.target.closest("[data-person]").dataset.person;
    if (add) otDraft[name].push({ date: "", hours: "" });
    else otDraft[name].splice(Number(rm.closest("[data-row]").dataset.row), 1);
    renderOtModal();
  });
}

// ---------------------------------------------------------------------------
// Edit one employee's payroll - the table itself is read-only (easier to read),
// and this popup is where a row's figures are typed. It edits the row live, so
// the net pay shown is the real one; Cancel puts the row back, Save writes this
// employee's figures straight away (the rest of the table is left alone).
// ---------------------------------------------------------------------------
let payEditRow = null;
let payEditOriginal = null;

const PAY_EDIT_FIELDS = [
  // [row input class, label, unit, group]
  ["manual-bonus-input", "Bonus", "₱", "Pay"],
  ["christmas-input", "Christmas bonus", "₱", "Pay"],
  ["thirteenth-input", "13th month pay", "₱", "Pay"],
  ["undertime-hours-input", "Undertime", "hrs", "Time"],
  ["sss-input", "SSS", "₱", "Deductions"],
  ["pagibig-input", "Pag-IBIG", "₱", "Deductions"],
  ["philhealth-input", "PhilHealth", "₱", "Deductions"],
  ["hmo-input", "HMO", "₱", "Deductions"],
  ["error-deduction-input", "Printing errors", "₱", "Deductions"],
  ["cash-advance-input", "Cash advance", "₱", "Deductions"],
];

// the figures a row sends to the server
function payrollRowPayload(tr) {
  return {
    name: tr.dataset.name,
    undertime_hours: tr.querySelector(".undertime-hours-input").value,
    sss: tr.querySelector(".sss-input").value,
    pagibig: tr.querySelector(".pagibig-input").value,
    philhealth: tr.querySelector(".philhealth-input").value,
    hmo: tr.querySelector(".hmo-input").value,
    error_deduction: tr.querySelector(".error-deduction-input").value,
    cash_advance: tr.querySelector(".cash-advance-input").value,
    manual_bonus: tr.querySelector(".manual-bonus-input").value,
    thirteenth_month: tr.querySelector(".thirteenth-input")?.value ?? "",
    // only sent when the column is showing, so a payroll without it never
    // touches a saved Christmas bonus
    ...(tr.querySelector(".christmas-input") ? { christmas_bonus: tr.querySelector(".christmas-input").value } : {}),
  };
}

function payEditRefresh() {
  // push what is typed into the row, so its totals (and the table's) are live
  document.querySelectorAll("#payEditBody [data-row-input]").forEach((el) => {
    payEditRow.querySelector("." + el.dataset.rowInput).value = el.value;
  });
  computeRowTotals(payEditRow);
  computeGrandTotals();
  document.getElementById("payEditNet").textContent = payEditRow.querySelector(".net-pay-cell").textContent;
  const hint = document.getElementById("payEditAdvance");
  if (hint) hint.textContent = payEditRow.querySelector(".advance-balance")?.textContent || "";
}

function openPayEdit(name) {
  if (!IS_SUPERUSER) return;
  const tr = [...payrollBody.querySelectorAll("tr")].find((r) => r.dataset.name === name);
  if (!tr) return;
  payEditRow = tr;
  payEditOriginal = Object.fromEntries(PAY_EDIT_FIELDS.map(([cls]) => [cls, tr.querySelector("." + cls)?.value ?? null]));

  document.getElementById("payEditTitle").textContent = tr.querySelector("td .font-medium").textContent;
  document.getElementById("payEditPeriod").textContent = payrollPeriodLabel.textContent;
  const money = (n) => formatMoney(parseFloat(n) || 0);
  document.getElementById("payEditFacts").innerHTML =
    `<span>Days <b>${escapeHtml(tr.dataset.days)}</b></span>` +
    `<span>Base pay <b>${money(tr.dataset.basePay)}</b></span>` +
    (parseFloat(tr.dataset.holidayPay) ? `<span>Holiday pay <b>${money(tr.dataset.holidayPay)}</b></span>` : "") +
    (parseFloat(tr.dataset.bonus) ? `<span>Cup bonus <b>${money(tr.dataset.bonus)}</b></span>` : "") +
    (parseFloat(tr.dataset.absenceDeduction) ? `<span>Absence ded. <b>${money(tr.dataset.absenceDeduction)}</b></span>` : "");

  const groups = {};
  PAY_EDIT_FIELDS.forEach(([cls, label, unit, group]) => {
    const src = tr.querySelector("." + cls);
    if (!src) return; // e.g. no 13th month column on this payroll
    (groups[group] ||= []).push(
      `<label class="flex items-center justify-between gap-3 text-sm">
         <span>${label}</span>
         <span class="inline-flex items-center gap-1 text-gray-400">${unit === "₱" ? "₱" : ""}<input type="number" min="0" step="0.01" data-row-input="${cls}" value="${escapeHtml(src.value)}"
           class="w-28 border border-gray-300 rounded-md px-2 py-1.5 text-right text-gray-900 focus:outline-none focus:ring-2 focus:ring-brand-blue" />${unit === "hrs" ? "hrs" : ""}</span>
       </label>` + (cls === "cash-advance-input" ? `<p id="payEditAdvance" class="text-[11px] text-gray-400 -mt-1 text-right"></p>` : "")
    );
  });
  document.getElementById("payEditBody").innerHTML = Object.entries(groups)
    .map(([g, items]) => `<div><p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-2">${g}</p><div class="flex flex-col gap-2.5">${items.join("")}</div></div>`)
    .join("");
  document.getElementById("payEditError").classList.add("hidden");
  payEditRefresh();
  const modal = document.getElementById("payEditModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  const first = modal.querySelector("[data-row-input]");
  if (first) first.focus();
}

function closePayEdit(restore) {
  if (restore && payEditRow && payEditOriginal) {
    Object.entries(payEditOriginal).forEach(([cls, v]) => {
      const el = payEditRow.querySelector("." + cls);
      if (el && v !== null) el.value = v;
    });
    computeRowTotals(payEditRow);
    computeGrandTotals();
  }
  payEditRow = null;
  payEditOriginal = null;
  const modal = document.getElementById("payEditModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function savePayEdit() {
  if (!payEditRow) return;
  const err = document.getElementById("payEditError");
  err.classList.add("hidden");
  const btn = document.getElementById("payEditSave");
  btn.disabled = true;
  try {
    const row = payEditRow;
    const res = await fetch("/api/payroll/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pay_date: payrollPayDate, cup_counts: [], cup_shifts: [], staff: [payrollRowPayload(row)] }),
    });
    if (!res.ok) {
      err.textContent = (await res.json().catch(() => ({}))).message || "Could not save. Please try again.";
      err.classList.remove("hidden");
      return;
    }
    const name = row.dataset.name;
    closePayEdit(false); // keep what was typed - it is saved now
    payrollSaveStatus.textContent = `Saved ${name}.`;
    setTimeout(() => (payrollSaveStatus.textContent = ""), 3000);
  } finally {
    btn.disabled = false;
  }
}

if (document.getElementById("payEditModal")) {
  const modal = document.getElementById("payEditModal");
  modal.addEventListener("input", (e) => {
    if (e.target.matches("[data-row-input]")) payEditRefresh();
  });
  modal.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches("[data-row-input]")) savePayEdit();
  });
  document.getElementById("payEditCancel").addEventListener("click", () => closePayEdit(true));
  document.getElementById("payEditSave").addEventListener("click", savePayEdit);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closePayEdit(true);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.classList.contains("hidden")) closePayEdit(true);
  });
  payrollBody.addEventListener("click", (e) => {
    const btn = e.target.closest(".edit-pay-btn");
    if (btn) openPayEdit(btn.dataset.name);
  });
}

async function downloadPayslips() {
  if (!IS_SUPERUSER) return;
  downloadPayslipsBtn.disabled = true;
  const original = downloadPayslipsBtn.innerHTML;
  downloadPayslipsBtn.textContent = "Preparing…";
  try {
    const year = payrollYearSelect.value;
    const month = payrollMonthSelect.value;
    const res = await fetch(`/api/payroll/pdf?year=${year}&month=${month}&payday=${currentPayday}`);
    if (!res.ok) throw new Error("PDF generation failed");
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `payslips-${year}-${String(month).padStart(2, "0")}-${currentPayday}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  } catch (err) {
    alert("Could not generate the payslips PDF.");
  } finally {
    downloadPayslipsBtn.innerHTML = original;
    downloadPayslipsBtn.disabled = !IS_SUPERUSER;
  }
}

payday10Btn.addEventListener("click", () => {
  currentPayday = 10;
  updatePaydayButtons();
  loadPayroll();
});
payday25Btn.addEventListener("click", () => {
  currentPayday = 25;
  updatePaydayButtons();
  loadPayroll();
});
payrollMonthSelect.addEventListener("change", loadPayroll);
payrollYearSelect.addEventListener("change", loadPayroll);
document.getElementById("saveCupCountsBtn").addEventListener("click", saveCupCounts);
downloadPayslipsBtn.addEventListener("click", downloadPayslips);

if (!IS_SUPERUSER) {
  payrollCreditedBtn.disabled = true;
  payrollCreditedBtn.title = "Superuser only";
  document.getElementById("saveCupCountsBtn").classList.add("hidden");
  document.getElementById("payrollOtBtn").classList.add("hidden");
  downloadPayslipsBtn.disabled = true;
  downloadPayslipsBtn.title = "Superuser only";
}

initPayrollSelectors();

// ---------------------------------------------------------------------------
// 13th month pay
// ---------------------------------------------------------------------------
const thirteenthYearSelect = document.getElementById("thirteenthYearSelect");
const thirteenthHeadRow = document.getElementById("thirteenthHeadRow");
const thirteenthBody = document.getElementById("thirteenthBody");
const thirteenthFoot = document.getElementById("thirteenthFoot");
const thirteenthNote = document.getElementById("thirteenthNote");

function initThirteenthSelector() {
  const currentYear = new Date().getFullYear();
  for (let y = currentYear; y >= currentYear - 3; y--) {
    const opt = document.createElement("option");
    opt.value = y;
    opt.textContent = y;
    thirteenthYearSelect.appendChild(opt);
  }
  thirteenthYearSelect.addEventListener("change", loadThirteenthMonth);
}

async function loadThirteenthMonth() {
  const res = await fetch(`/api/payroll/13th-month?year=${thirteenthYearSelect.value}`);
  if (!res.ok) return;
  const data = await res.json();

  thirteenthHeadRow.innerHTML = ["Name", "Role", "Basis", "Basic Salary Earned", "13th Month Pay"]
    .map((h) => `<th class="text-left text-sm font-mono uppercase tracking-wide font-medium px-3 py-2.5 whitespace-nowrap">${h}</th>`)
    .join("");

  let total = 0;
  thirteenthBody.innerHTML = data.staff
    .map((p) => {
      total += p.thirteenth_month;
      // salaried staff earn by the month, so their day count is context
      // rather than the multiplier - show the basis that actually applies
      const basis = p.pay_history
        ? `${p.days_worked} d worked · ${[
            p.daily_earned ? `${formatMoney(p.daily_earned)} by the day` : "",
            p.salary_earned ? `${formatMoney(p.salary_earned)} salary${p.absence_deduction ? ` − ${formatMoney(p.absence_deduction)} absences` : ""}` : "",
          ].filter(Boolean).join(" + ")} <span class="text-brand-blue">(pay history)</span>`
        : p.monthly_salary
        ? `${p.days_worked} d worked · ${formatMoney(p.monthly_salary)}/mo × ${p.months_counted}`
        : `${p.days_worked} d × ${formatMoney(p.daily_rate)}`;
      return `
        <tr>
          <td class="px-3 py-2.5 font-medium whitespace-nowrap">${escapeHtml(p.full_name)}</td>
          <td class="px-3 py-2.5 text-gray-500 whitespace-nowrap">${escapeHtml(p.role)}</td>
          <td class="px-3 py-2.5 text-gray-500 text-xs whitespace-nowrap">${basis}</td>
          <td class="px-3 py-2.5 whitespace-nowrap">${formatMoney(p.basic_earned)}</td>
          <td class="px-3 py-2.5 font-semibold text-brand-blue whitespace-nowrap">${formatMoney(p.thirteenth_month)}</td>
        </tr>`;
    })
    .join("");

  thirteenthFoot.innerHTML = `
    <tr class="bg-blue-50 font-semibold border-t-2 border-brand-blue">
      <td class="px-3 py-3" colspan="4">TOTAL</td>
      <td class="px-3 py-3 text-brand-blue whitespace-nowrap">${formatMoney(total)}</td>
    </tr>`;

  const monthNames = data.months_with_data.map((m) => MONTH_NAMES[m - 1]);
  thirteenthNote.textContent = monthNames.length
    ? `Based on ${monthNames.length} month(s) of schedule data in ${data.year}: ${monthNames.join(", ")}.`
    : `No schedule data for ${data.year} yet.`;
}

initThirteenthSelector();

// ---------------------------------------------------------------------------
// Employees
// ---------------------------------------------------------------------------
const employeesGrid = document.getElementById("employeesGrid");
const employeesTabs = document.getElementById("employeesTabs");

let employeesData = [];
let employeeCategories = {};
let selectedEmployeeName = null;

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

async function loadEmployees() {
  const res = await fetch("/api/staff");
  const data = await res.json();
  employeesData = data.staff;
  employeeCategories = data.categories || [];
  if (!selectedEmployeeName || !employeesData.some((s) => s.name === selectedEmployeeName)) {
    selectedEmployeeName = employeesData[0]?.name ?? null;
  }
  renderEmployees();
}

function contributionBlockHtml(label, idClass, idValue, amountClass, amountValue) {
  return `
    <div>
      <span class="text-gray-600 font-medium">${label}</span>
      <label class="block mt-1">
        <span class="block text-[10px] text-gray-400 uppercase tracking-wide">ID number</span>
        <input class="${idClass} w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(idValue)}" />
      </label>
      <label class="block mt-1.5">
        <span class="block text-[10px] text-gray-400 uppercase tracking-wide">Standing amount (₱)</span>
        <input type="number" step="0.01" min="0" class="${amountClass} w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${amountValue ?? 0}" />
      </label>
    </div>
  `;
}

function sectionHtml(title, innerHtml, headerExtraHtml) {
  return `
    <section class="border border-gray-200 rounded-lg p-4">
      <div class="flex items-center justify-between mb-3">
        <h3 class="text-[11px] text-gray-400 uppercase tracking-wide font-mono">${title}</h3>
        ${headerExtraHtml || ""}
      </div>
      ${innerHtml}
    </section>
  `;
}

// The sections of an employee's card, one tab each. All of them stay on the
// page (hidden when not shown) so a single Save still saves every field.
const EMPLOYEE_CARD_TABS = [
  ["basic", "Basic info"],
  ["gov", "Government"],
  ["bank", "Bank"],
  ["pto", "Paid time off"],
  ["advances", "Cash advances"],
  ["pay", "Pay history"],
  ["access", "Login & access"],
];
let employeeCardTab = "basic"; // stays on the same tab when switching between employees

function employeeCardHtml(s) {
  const photoSrc = s.photo_filename ? `/static/uploads/${s.photo_filename}` : "";
  const initial = (s.full_name || s.name || "?").trim().charAt(0).toUpperCase();
  const photoInner = photoSrc
    ? `<img class="employee-photo w-full h-full object-cover" src="${escapeHtml(photoSrc)}" />`
    : `<span class="employee-photo-placeholder text-xl font-semibold text-gray-400">${escapeHtml(initial)}</span>`;

  const basicInfoHtml = `
    <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
      <label class="block"><span class="text-gray-500">Employment</span>
        <select class="employment-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm">
          <option value="Permanent"${/part/i.test(s.employment || "") ? "" : " selected"}>Permanent</option>
          <option value="Part time"${/part/i.test(s.employment || "") ? " selected" : ""}>Part time</option>
        </select></label>
      <label class="block"><span class="text-gray-500">Daily rate (₱)</span>
        <input type="number" step="0.01" min="0" class="daily-rate-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${s.daily_rate ?? 0}" /></label>
      <label class="block"><span class="text-gray-500">Fixed monthly salary (₱)</span>
        <input type="number" step="0.01" min="0" class="monthly-salary-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${s.monthly_salary ?? ""}" placeholder="—" /></label>
      <label class="block"><span class="text-gray-500">Monthly target (days)</span>
        <input type="number" min="0" class="target-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${s.target ?? ""}" placeholder="—" /></label>
      <label class="block"><span class="text-gray-500">Start date</span>
        <input type="date" class="start-date-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.start_date)}" /></label>
      <label class="block"><span class="text-gray-500">Birthday</span>
        <input type="date" class="birthday-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.birthday)}" /></label>
      <label class="block"><span class="text-gray-500">Phone</span>
        <input class="phone-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.phone)}" /></label>
      <label class="block"><span class="text-gray-500">Email</span>
        <input type="email" class="email-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.email)}" /></label>
      <label class="flex items-center gap-2 col-span-2 md:col-span-4 text-sm text-gray-700">
        <input type="checkbox" class="gets-13th-input rounded border-gray-300 text-brand-blue focus:ring-brand-blue"${s.gets_13th_month === false ? "" : " checked"}${IS_SUPERUSER ? "" : " disabled"} />
        Gets 13th month pay <span class="text-xs text-gray-400">(filled in on the December 10 payroll)</span></label>
      <label class="block col-span-2 md:col-span-4"><span class="text-gray-500">Address</span>
        <textarea class="address-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" rows="2">${escapeHtml(s.address)}</textarea></label>
    </div>
  `;

  const governmentHtml = `
    <div class="grid grid-cols-2 gap-3 text-xs">
      ${contributionBlockHtml("SSS", "sss-id-input", s.sss_id, "sss-default-input", s.default_sss)}
      ${contributionBlockHtml("Pag-IBIG", "pagibig-id-input", s.pagibig_id, "pagibig-default-input", s.default_pagibig)}
      ${contributionBlockHtml("PhilHealth", "philhealth-id-input", s.philhealth_id, "philhealth-default-input", s.default_philhealth)}
      ${contributionBlockHtml("HMO", "hmo-id-input", s.hmo_id, "hmo-default-input", s.default_hmo)}
    </div>
  `;

  const bankHtml = `
    <div class="grid grid-cols-2 gap-3 text-xs">
      <label class="block col-span-2"><span class="text-gray-500">Bank name</span>
        <input class="bank-name-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.bank_name)}" /></label>
      <label class="block"><span class="text-gray-500">Account name</span>
        <input class="bank-account-name-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.bank_account_name)}" /></label>
      <label class="block"><span class="text-gray-500">Account number</span>
        <input class="bank-account-number-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${escapeHtml(s.bank_account_number)}" /></label>
    </div>
  `;

  const advancesHtml = `
    <p class="advance-summary text-sm text-gray-600 mb-2">Loading…</p>
    <div class="advance-list-wrap mb-3"></div>
    <div class="grid grid-cols-2 gap-2 text-xs">
      <label class="block"><span class="text-gray-500">Amount (₱)</span>
        <input type="number" min="0" step="0.01" class="advance-amount-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" /></label>
      <label class="block"><span class="text-gray-500">Date granted</span>
        <input type="date" class="advance-date-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" /></label>
      <label class="block"><span class="text-gray-500">Deduct per cutoff (₱)</span>
        <input type="number" min="0" step="0.01" class="advance-installment-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" placeholder="whole balance" /></label>
      <label class="block"><span class="text-gray-500">Note</span>
        <input class="advance-note-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" /></label>
    </div>
    <div class="flex items-center gap-3 mt-3 flex-wrap">
      <button type="button" class="add-advance-btn text-xs bg-brand-blue text-white font-semibold rounded-md px-3 py-1.5 hover:brightness-110 transition">Record advance</button>
      <span class="advance-status text-xs text-gray-500"></span>
    </div>
    <p class="text-[11px] text-gray-400 mt-2">
      Repayments aren't entered here — they're the Cash Advance deduction on
      each payroll cutoff, which is prefilled from the per-cutoff amount above.
    </p>
  `;

  const ptoHtml = `
    <label class="block text-xs mb-3 max-w-[200px]"><span class="text-gray-500">Entitlement (days/yr)</span>
      <input type="number" min="0" class="pto-entitlement-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" value="${s.pto_entitlement ?? ""}" placeholder="—" /></label>
    <p class="pto-summary text-sm text-gray-600 mb-2">Loading…</p>
    <div class="pto-table-wrap"></div>
  `;

  const isSelf = !IS_SUPERUSER && CURRENT_USER.staff_name === s.name;
  let loginHtml;
  if (IS_SUPERUSER) {
    loginHtml = `
      <label class="inline-flex items-center gap-2 text-sm">
        <input type="checkbox" class="login-enabled-input rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${s.login_enabled ? "checked" : ""} />
        Eligible to log in
      </label>
      <div class="flex items-center gap-2 mt-3 flex-wrap">
        <input type="password" class="login-pin-input w-40 border border-gray-300 rounded-md px-2 py-1.5 text-sm font-mono" placeholder="${s.has_pin ? "•••• (set)" : "Set a PIN"}" />
        <button type="button" class="save-login-btn text-xs bg-brand-blue text-white font-semibold rounded-md px-3 py-1.5 hover:brightness-110 transition">Save</button>
        <span class="login-save-status text-xs text-gray-500"></span>
      </div>
      <p class="text-[11px] text-gray-400 mt-2">Leave the PIN blank to keep it unchanged, or type a new one (4+ characters) to set/reset it.</p>
    `;
  } else if (isSelf && s.login_enabled) {
    loginHtml = `
      <label class="inline-flex items-center gap-2 text-sm text-gray-500">
        <input type="checkbox" class="rounded border-gray-300" checked disabled />
        Eligible to log in
      </label>
      <div class="flex items-center gap-2 mt-3 flex-wrap">
        <input type="password" class="login-pin-input w-40 border border-gray-300 rounded-md px-2 py-1.5 text-sm font-mono" placeholder="New PIN" />
        <button type="button" class="save-login-btn text-xs bg-brand-blue text-white font-semibold rounded-md px-3 py-1.5 hover:brightness-110 transition">Change my PIN</button>
        <span class="login-save-status text-xs text-gray-500"></span>
      </div>
    `;
  } else {
    loginHtml = `
      <label class="inline-flex items-center gap-2 text-sm text-gray-500">
        <input type="checkbox" class="rounded border-gray-300" ${s.login_enabled ? "checked" : ""} disabled />
        Eligible to log in
      </label>
      <p class="text-[11px] text-gray-400 mt-2">Only the superuser can change login access.</p>
    `;
  }

  // Which optional apps this account can open - superuser only, since a
  // manager bypasses these toggles entirely (see is_manager in app.py's
  // index()) and would just be editing a setting that doesn't apply to
  // them.
  const accessHtml = !IS_SUPERUSER
    ? null
    : s.category === "manager"
    ? `<p class="text-sm text-gray-500">A manager always has every app - there's nothing to switch off here.</p>`
    : `
    <label class="flex items-center gap-2 text-sm mb-2">
      <input type="checkbox" class="access-cup-printing-input rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${s.can_access_cup_printing_app ? "checked" : ""} />
      Cup Printing
    </label>
    <label class="flex items-center gap-2 text-sm mb-2">
      <input type="checkbox" class="access-admin-input rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${s.can_access_admin_app ? "checked" : ""} />
      Admin (Collections, Expenses, Inventory, Notes)
    </label>
    ${
      s.category === "machine" || /machine operator/i.test(s.role || "")
        ? `<label class="flex items-center gap-2 text-sm mb-2">
      <input type="checkbox" class="access-edit-cup-input rounded border-gray-300 text-brand-blue focus:ring-brand-blue" ${s.can_edit_cup_printing ? "checked" : ""} />
      Can edit Cup Printing <span class="text-xs text-gray-400">(machine operators can only view it unless this is on)</span>
    </label>`
        : ""
    }
    <span class="access-save-status text-xs text-gray-500"></span>
    <p class="text-[11px] text-gray-400 mt-2">Payroll &amp; HRMS always stays available.</p>
  `;

  const payHistoryHtml = `
    <div class="pay-history-wrap text-sm text-gray-600 mb-3">Loading…</div>
    ${
      IS_SUPERUSER
        ? `<div class="grid grid-cols-2 gap-2 text-xs">
      <label class="block"><span class="text-gray-500">Pay starts</span>
        <input type="date" class="ph-date-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" /></label>
      <label class="block"><span class="text-gray-500">Note</span>
        <input class="ph-note-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" placeholder="e.g. raise, promoted" /></label>
      <label class="block"><span class="text-gray-500">Daily rate (₱)</span>
        <input type="number" min="0" step="0.01" class="ph-daily-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" /></label>
      <label class="block"><span class="text-gray-500">or Monthly salary (₱)</span>
        <input type="number" min="0" step="0.01" class="ph-monthly-input w-full border border-gray-300 rounded-md px-2 py-1.5 mt-0.5 text-sm" /></label>
    </div>
    <div class="flex items-center gap-3 mt-3 flex-wrap">
      <button type="button" class="ph-add-btn text-xs bg-brand-blue text-white font-semibold rounded-md px-3 py-1.5 hover:brightness-110 transition">Add pay change</button>
      <span class="ph-status text-xs text-gray-500"></span>
    </div>`
        : ""
    }
    <p class="text-[11px] text-gray-400 mt-2">
      Used for the 13th month only: each day is priced at the pay that applied then. Changing the rate or salary
      on this card adds a line here dated today (add one with the right date if the raise started earlier).
      Payroll cutoffs use the rate on the card. With no entries, today's rate applies to the whole year.
    </p>
  `;

  // one box for how they sign in and what they can open
  const subHeading = (text) => `<p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">${text}</p>`;
  const loginAccessHtml = `
    <div class="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-5">
      <div>${subHeading("Login")}${loginHtml}</div>
      ${accessHtml ? `<div class="md:border-l md:border-gray-200 md:pl-8">${subHeading("Apps")}${accessHtml}</div>` : ""}
    </div>
  `;

  return `
    <div class="bg-white border border-gray-200 rounded-xl p-5 shadow-sm" data-name="${escapeHtml(s.name)}">
      <div class="flex items-start gap-4 mb-5">
        <div class="relative shrink-0">
          <div class="employee-photo-wrap w-16 h-16 rounded-full overflow-hidden bg-gray-100 border border-gray-200 flex items-center justify-center">
            ${photoInner}
          </div>
          <label class="absolute -bottom-1 -right-1 bg-brand-blue text-white rounded-full w-6 h-6 flex items-center justify-center cursor-pointer text-xs shadow hover:brightness-110" title="Upload photo">
            <input type="file" accept="image/png,image/jpeg,image/webp" class="photo-input hidden" />
            &#9998;
          </label>
        </div>
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2 flex-wrap mb-1">
            <label class="text-[11px] text-gray-400 font-mono uppercase tracking-wide">Nickname</label>
            <input type="text" maxlength="20" class="nickname-input text-sm font-semibold border border-gray-200 rounded-md px-2 py-0.5 w-36 focus:border-brand-blue focus:outline-none" value="${escapeHtml(s.name)}" title="The short name shown on the schedule, payroll and login" />
            <button type="button" class="rename-employee-btn hidden text-xs font-semibold text-white bg-brand-blue rounded-md px-2.5 py-1 hover:brightness-110 transition">Rename</button>
            <span class="text-[11px] text-gray-400 font-mono uppercase tracking-wide">&middot; ${escapeHtml(s.category)}</span>
            ${s.active === false ? '<span class="text-[11px] text-gray-500 bg-gray-100 border border-gray-200 rounded-full px-1.5 py-0.5">Archived</span>' : ""}
          </div>
          <input class="full-name-input font-display font-semibold text-lg w-full border-b border-transparent hover:border-gray-200 focus:border-brand-blue focus:outline-none bg-transparent" value="${escapeHtml(s.full_name)}" />
          <input class="role-input text-xs text-gray-500 w-full border-b border-transparent hover:border-gray-200 focus:border-brand-blue focus:outline-none bg-transparent mt-0.5" value="${escapeHtml(s.role)}" />
        </div>
      </div>

      <div class="flex flex-wrap gap-x-1 gap-y-1 border-b border-gray-200 mb-4">
        ${EMPLOYEE_CARD_TABS.map(
          ([id, label]) =>
            `<button type="button" class="emp-tab-btn text-sm font-semibold px-3.5 py-2 -mb-px border-b-2 transition ${
              id === employeeCardTab ? "border-brand-blue text-brand-blue" : "border-transparent text-gray-500 hover:text-black"
            }" data-tab="${id}">${label}</button>`
        ).join("")}
      </div>
      ${[
        ["basic", sectionHtml("Basic Information", basicInfoHtml)],
        ["gov", sectionHtml("Government (auto-filled each cutoff)", governmentHtml)],
        ["bank", sectionHtml("Bank", bankHtml)],
        [
          "pto",
          sectionHtml(
            "Paid Time Off",
            ptoHtml,
            '<select class="pto-year-select text-xs border border-gray-300 rounded-md px-2 py-1"></select>'
          ),
        ],
        ["advances", sectionHtml("Cash Advances", advancesHtml)],
        ["pay", sectionHtml("Pay rate history", payHistoryHtml)],
        ["access", sectionHtml("Login &amp; App Access", loginAccessHtml)],
      ]
        .map(([id, html]) => `<div class="emp-panel${id === employeeCardTab ? "" : " hidden"}" data-panel="${id}">${html}</div>`)
        .join("")}

      <div class="flex items-center gap-3 mt-5 flex-wrap">
        <button class="save-employee-btn bg-brand-green text-white font-semibold text-sm rounded-lg px-4 py-2 hover:brightness-95 active:brightness-90 transition">Save</button>
        ${
          s.active === false
            ? '<button class="restore-employee-btn text-sm font-semibold text-brand-blue border border-gray-200 rounded-lg px-4 py-2 hover:bg-gray-50 transition">Restore</button>'
            : '<button class="archive-employee-btn text-sm text-red-600 border border-red-200 rounded-lg px-4 py-2 hover:bg-red-50 transition">Archive</button>'
        }
        <span class="employee-save-status text-xs text-gray-500"></span>
      </div>
    </div>
  `;
}

async function loadEmployeePto(name, card, year) {
  const summaryEl = card.querySelector(".pto-summary");
  const tableWrap = card.querySelector(".pto-table-wrap");
  summaryEl.textContent = "Loading…";
  tableWrap.innerHTML = "";

  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/pto?year=${year}`);
  const data = await res.json();

  const availableClass = data.available < 0 ? "text-red-600 font-semibold" : "text-brand-blue font-semibold";
  summaryEl.innerHTML =
    `<span class="${availableClass}">${data.available}</span> of ${data.entitlement} available ` +
    `<span class="text-gray-400">(${data.used_count} used in ${data.year})</span>`;

  if (data.used_dates.length === 0) {
    tableWrap.innerHTML = `<p class="text-xs text-gray-400 italic">No Paid Time Off used in ${data.year}.</p>`;
    return;
  }

  const rows = data.used_dates
    .map((d) => {
      const dt = new Date(`${d}T00:00:00`);
      const weekday = dt.toLocaleDateString("en-US", { weekday: "short" });
      const label = dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
      return `<tr class="border-t border-gray-100"><td class="px-2 py-1.5">${label}</td><td class="px-2 py-1.5 text-gray-500">${weekday}</td></tr>`;
    })
    .join("");
  tableWrap.innerHTML = `
    <table class="w-full text-xs border border-gray-200 rounded-md overflow-hidden">
      <thead><tr class="bg-gray-50 text-gray-500 text-left"><th class="px-2 py-1.5">Date</th><th class="px-2 py-1.5">Day</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

async function loadEmployeeAdvances(name, card) {
  const summaryEl = card.querySelector(".advance-summary");
  const listWrap = card.querySelector(".advance-list-wrap");
  if (!summaryEl) return;

  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/advances`);
  if (!res.ok) {
    summaryEl.textContent = "Could not load advances.";
    return;
  }
  const data = await res.json();

  const tone = data.outstanding > 0 ? "text-red-600" : "text-brand-green";
  summaryEl.innerHTML =
    `<span class="${tone} font-semibold">${formatMoney(data.outstanding)}</span> outstanding ` +
    `<span class="text-gray-400">(${formatMoney(data.granted)} advanced, ${formatMoney(data.repaid)} repaid)</span>`;

  if (!data.advances.length) {
    listWrap.innerHTML = `<p class="text-xs text-gray-400 italic">No advances recorded.</p>`;
    return;
  }
  listWrap.innerHTML = `
    <table class="w-full text-xs border border-gray-200 rounded-md overflow-hidden">
      <thead><tr class="bg-gray-50 text-gray-500 text-left">
        <th class="px-2 py-1.5">Date</th><th class="px-2 py-1.5">Amount</th>
        <th class="px-2 py-1.5">Per cutoff</th><th class="px-2 py-1.5">Note</th><th class="px-2 py-1.5"></th>
      </tr></thead>
      <tbody>
        ${data.advances
          .map(
            (a) => `<tr class="border-t border-gray-100">
              <td class="px-2 py-1.5">${escapeHtml(a.date_granted)}</td>
              <td class="px-2 py-1.5">${formatMoney(a.amount)}</td>
              <td class="px-2 py-1.5">${a.installment ? formatMoney(a.installment) : "—"}</td>
              <td class="px-2 py-1.5 text-gray-500">${escapeHtml(a.note || "—")}</td>
              <td class="px-2 py-1.5 text-right">
                <button type="button" class="delete-advance-btn text-gray-400 hover:text-red-600" data-id="${a.id}" title="Delete this advance">&times;</button>
              </td>
            </tr>`
          )
          .join("")}
      </tbody>
    </table>`;

  listWrap.querySelectorAll(".delete-advance-btn").forEach((btn) =>
    btn.addEventListener("click", async () => {
      if (!window.confirm("Delete this advance?\n\nRepayments already withheld in payroll aren't touched.")) return;
      const del = await fetch(`/api/advances/${btn.dataset.id}`, { method: "DELETE" });
      if (!del.ok) {
        alert("Could not delete that advance.");
        return;
      }
      await loadEmployeeAdvances(name, card);
    })
  );
}

async function addEmployeeAdvance(name, card) {
  const statusEl = card.querySelector(".advance-status");
  const amount = card.querySelector(".advance-amount-input").value;
  if (!amount) {
    statusEl.textContent = "Enter an amount.";
    return;
  }
  statusEl.textContent = "Saving…";
  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/advances`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      amount,
      date_granted: card.querySelector(".advance-date-input").value,
      installment: card.querySelector(".advance-installment-input").value,
      note: card.querySelector(".advance-note-input").value,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    statusEl.textContent = data.message || "Could not record that advance.";
    return;
  }
  ["advance-amount-input", "advance-installment-input", "advance-note-input"].forEach(
    (cls) => (card.querySelector(`.${cls}`).value = "")
  );
  statusEl.textContent = "Recorded.";
  setTimeout(() => (statusEl.textContent = ""), 2500);
  await loadEmployeeAdvances(name, card);
}

function renderEmployees() {
  employeesTabs.innerHTML = employeesData
    .map((s) => {
      const selected = s.name === selectedEmployeeName;
      const archived = s.active === false;
      const classes = selected
        ? "bg-brand-blue text-white"
        : archived
        ? "bg-gray-50 text-gray-400 border border-dashed border-gray-300 hover:border-gray-400"
        : "bg-white text-gray-600 border border-gray-300 hover:border-gray-400";
      const suffix = archived ? ' <span class="opacity-70 font-normal">(archived)</span>' : "";
      return `<button type="button" class="employee-tab-btn font-semibold text-sm rounded-lg px-4 py-2 transition ${classes}" data-name="${escapeHtml(s.name)}">${escapeHtml(s.name)}${suffix}</button>`;
    })
    .join("");
  employeesTabs.querySelectorAll(".employee-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedEmployeeName = btn.dataset.name;
      renderEmployees();
    });
  });

  const selected = employeesData.find((s) => s.name === selectedEmployeeName);
  employeesGrid.innerHTML = selected ? employeeCardHtml(selected) : "";

  employeesGrid.querySelectorAll("[data-name]").forEach((card) => {
    const name = card.dataset.name;
    if (HR_VIEW_ONLY) card.classList.add("hr-view-only");
    card.querySelectorAll(".emp-tab-btn").forEach((btn) =>
      btn.addEventListener("click", () => {
        employeeCardTab = btn.dataset.tab;
        card.querySelectorAll(".emp-tab-btn").forEach((b) => {
          const on = b.dataset.tab === employeeCardTab;
          b.classList.toggle("border-brand-blue", on);
          b.classList.toggle("text-brand-blue", on);
          b.classList.toggle("border-transparent", !on);
          b.classList.toggle("text-gray-500", !on);
        });
        card.querySelectorAll(".emp-panel").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== employeeCardTab));
      })
    );
    card.querySelector(".save-employee-btn").addEventListener("click", () => saveEmployee(card, name));
    const photoInput = card.querySelector(".photo-input");
    photoInput.addEventListener("change", () => uploadEmployeePhoto(card, name, photoInput));

    const yearSelect = card.querySelector(".pto-year-select");
    const currentYear = new Date().getFullYear();
    for (let y = currentYear + 1; y >= currentYear - 2; y--) {
      const opt = document.createElement("option");
      opt.value = y;
      opt.textContent = y;
      if (y === currentYear) opt.selected = true;
      yearSelect.appendChild(opt);
    }
    yearSelect.addEventListener("change", () => loadEmployeePto(name, card, yearSelect.value));
    loadEmployeePto(name, card, currentYear);
    loadPayHistory(name, card);

    const saveLoginBtn = card.querySelector(".save-login-btn");
    if (saveLoginBtn) {
      saveLoginBtn.addEventListener("click", () => saveStaffLogin(card, name));
    }
    const accessCupPrinting = card.querySelector(".access-cup-printing-input");
    const accessAdmin = card.querySelector(".access-admin-input");
    const accessEditCup = card.querySelector(".access-edit-cup-input");
    if (accessEditCup) {
      accessEditCup.addEventListener("change", () => saveStaffAccess(card, name, "can_edit_cup_printing", accessEditCup.checked));
    }
    if (accessCupPrinting) {
      accessCupPrinting.addEventListener("change", () =>
        saveStaffAccess(card, name, "can_access_cup_printing_app", accessCupPrinting.checked)
      );
    }
    if (accessAdmin) {
      accessAdmin.addEventListener("change", () =>
        saveStaffAccess(card, name, "can_access_admin_app", accessAdmin.checked)
      );
    }
    const advanceDate = card.querySelector(".advance-date-input");
    if (advanceDate) {
      advanceDate.value = isoDate(new Date());
      card.querySelector(".add-advance-btn").addEventListener("click", () => addEmployeeAdvance(name, card));
      loadEmployeeAdvances(name, card);
    }

    const nicknameInput = card.querySelector(".nickname-input");
    const renameBtn = card.querySelector(".rename-employee-btn");
    if (nicknameInput && renameBtn) {
      // the button only appears once the nickname has actually been changed
      nicknameInput.addEventListener("input", () => renameBtn.classList.toggle("hidden", nicknameInput.value.trim() === name || !nicknameInput.value.trim()));
      nicknameInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !renameBtn.classList.contains("hidden")) renameBtn.click();
      });
      renameBtn.addEventListener("click", () => renameEmployee(card, name, nicknameInput.value.trim()));
    }
    const archiveBtn = card.querySelector(".archive-employee-btn");
    if (archiveBtn) archiveBtn.addEventListener("click", () => archiveEmployee(card, name));
    const restoreBtn = card.querySelector(".restore-employee-btn");
    if (restoreBtn) restoreBtn.addEventListener("click", () => restoreEmployee(card, name));

    if (HR_VIEW_ONLY) {
      // everything on the card is for reading; only the Paid Time Off year picker still works
      card.querySelectorAll("input, textarea, select").forEach((el) => {
        if (!el.classList.contains("pto-year-select")) el.disabled = true;
      });
    }
  });
}

function renderPayHistory(card, name, history) {
  const wrap = card.querySelector(".pay-history-wrap");
  if (!wrap) return;
  if (!history.length) {
    wrap.innerHTML = `<span class="text-gray-400">No pay changes recorded.</span>`;
  } else {
    const fmt = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    wrap.innerHTML = `<table class="w-full text-xs">
      <thead><tr class="text-gray-400 text-left"><th class="py-1 pr-2 font-normal">From</th><th class="py-1 pr-2 font-normal">Pay</th><th class="py-1 pr-2 font-normal">Note</th><th></th></tr></thead>
      <tbody>${history
        .map(
          (h) => `<tr class="border-t border-gray-100">
        <td class="py-1.5 pr-2 whitespace-nowrap">${fmt(h.effective_from)}</td>
        <td class="py-1.5 pr-2 whitespace-nowrap font-medium">${h.monthly_salary ? `${formatMoney(h.monthly_salary)} / month` : `${formatMoney(h.daily_rate)} / day`}</td>
        <td class="py-1.5 pr-2 text-gray-500">${escapeHtml(h.note)}</td>
        <td class="py-1.5 text-right">${IS_SUPERUSER ? `<button type="button" class="ph-del text-gray-300 hover:text-red-600" data-date="${h.effective_from}" aria-label="Remove">&#10005;</button>` : ""}</td></tr>`
        )
        .join("")}</tbody></table>`;
    wrap.querySelectorAll(".ph-del").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!window.confirm("Remove this pay change? The 13th month is worked out again without it.")) return;
        const res = await fetch(`/api/staff/${encodeURIComponent(name)}/pay-history/${b.dataset.date}`, { method: "DELETE" });
        const data = await res.json().catch(() => ({}));
        if (res.ok) renderPayHistory(card, name, data.history);
      })
    );
  }
}

async function loadPayHistory(name, card) {
  const wrap = card.querySelector(".pay-history-wrap");
  if (!wrap) return;
  try {
    const res = await fetch(`/api/staff/${encodeURIComponent(name)}/pay-history`);
    if (!res.ok) throw new Error();
    renderPayHistory(card, name, (await res.json()).history);
  } catch (err) {
    wrap.textContent = "Could not load the pay history.";
  }
  const add = card.querySelector(".ph-add-btn");
  if (add && !add.dataset.bound) {
    add.dataset.bound = "1";
    add.addEventListener("click", async () => {
      const status = card.querySelector(".ph-status");
      status.textContent = "";
      const res = await fetch(`/api/staff/${encodeURIComponent(name)}/pay-history`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          effective_from: card.querySelector(".ph-date-input").value,
          daily_rate: card.querySelector(".ph-daily-input").value,
          monthly_salary: card.querySelector(".ph-monthly-input").value,
          note: card.querySelector(".ph-note-input").value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        status.textContent = data.message || "Could not save.";
        return;
      }
      ["ph-date-input", "ph-daily-input", "ph-monthly-input", "ph-note-input"].forEach((c) => (card.querySelector("." + c).value = ""));
      renderPayHistory(card, name, data.history);
    });
  }
}

async function renameEmployee(card, name, newName) {
  const confirmed = window.confirm(
    `Change ${name}'s nickname to ${newName}?\n\n` +
      "It changes everywhere the short name shows: the schedule, payroll and the login picker. " +
      "Past schedules, pay and leave stay with the same person.\n\n" +
      "If they are signed in on another device they will need to sign in again."
  );
  if (!confirmed) {
    card.querySelector(".nickname-input").value = name;
    card.querySelector(".rename-employee-btn").classList.add("hidden");
    return;
  }
  const statusEl = card.querySelector(".employee-save-status");
  statusEl.textContent = "Renaming…";
  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: newName }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    statusEl.textContent = data.message || "Could not rename.";
    return;
  }
  selectedEmployeeName = data.name;
  await Promise.all([loadEmployees(), loadSchedule()]);
}

async function archiveEmployee(card, name) {
  const confirmed = window.confirm(
    `Archive ${name}?\n\n` +
      "They stop being scheduled and drop off the roster, and any shifts already " +
      "generated for future dates are cleared along with any leave request still " +
      "awaiting a decision.\n\n" +
      "Past schedules and payroll history are kept, so old cutoffs and 13th month " +
      "still add up. You can restore them later."
  );
  if (!confirmed) return;

  const statusEl = card.querySelector(".employee-save-status");
  statusEl.textContent = "Archiving…";
  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/archive`, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    statusEl.textContent = "";
    alert(data.message || "Could not archive that employee.");
    return;
  }
  alert(
    `${name} archived.\n\n` +
      `Future shifts cleared: ${data.cleared_shifts}\n` +
      `Pending leave requests cancelled: ${data.cleared_requests}`
  );
  await Promise.all([loadEmployees(), loadSchedule()]);
}

async function restoreEmployee(card, name) {
  if (!window.confirm(`Restore ${name} to the active roster?\n\nTheir login stays switched off until you re-enable it.`)) return;
  const statusEl = card.querySelector(".employee-save-status");
  statusEl.textContent = "Restoring…";
  const res = await fetch(`/api/staff/${encodeURIComponent(name)}/restore`, { method: "POST" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    statusEl.textContent = "";
    alert(data.message || "Could not restore that employee.");
    return;
  }
  await Promise.all([loadEmployees(), loadSchedule()]);
}

// --- Add employee ----------------------------------------------------------
const addEmployeeBtn = document.getElementById("addEmployeeBtn");
const addEmployeeForm = document.getElementById("addEmployeeForm");
const newStaffPosition = document.getElementById("newStaffPosition");
const newStaffStatus = document.getElementById("newStaffStatus");
const saveNewStaffBtn = document.getElementById("saveNewStaffBtn");

// One choice sets both the scheduling category and the job title, so the two
// can't disagree (a "Machine Operator" filed as sales staff never got Printer
// or Checker shifts).
const STAFF_POSITIONS = [
  { label: "Sales Staff", category: "sales", role: "Sales Staff" },
  { label: "Sales Staff (part-time)", category: "sales_pt", role: "Sales Staff" },
  { label: "Machine Operator", category: "machine", role: "Machine Operator" },
  { label: "Branch Manager", category: "manager", role: "Branch Manager" },
];

const NEW_STAFF_INPUTS = {
  name: "newStaffName",
  first_name: "newStaffFirstName",
  last_name: "newStaffLastName",
  employment: "newStaffEmployment",
  start_date: "newStaffStartDate",
  birthday: "newStaffBirthday",
  phone: "newStaffPhone",
  email: "newStaffEmail",
  address: "newStaffAddress",
};

if (addEmployeeBtn) {
  addEmployeeBtn.addEventListener("click", () => {
    const opening = addEmployeeForm.style.display === "none";
    addEmployeeForm.style.display = opening ? "block" : "none";
    if (!opening) return;
    newStaffPosition.innerHTML = STAFF_POSITIONS.map((p, i) => `<option value="${i}">${escapeHtml(p.label)}</option>`).join("");
    newStaffPosition.value = "0"; // the usual hire
    document.getElementById("newStaffName").focus();
  });

  document.getElementById("cancelNewStaffBtn").addEventListener("click", () => {
    addEmployeeForm.style.display = "none";
    newStaffStatus.textContent = "";
  });

  saveNewStaffBtn.addEventListener("click", async () => {
    const position = STAFF_POSITIONS[Number(newStaffPosition.value)];
    const payload = { category: position.category, role: position.role };
    Object.entries(NEW_STAFF_INPUTS).forEach(([field, id]) => {
      payload[field] = document.getElementById(id).value;
    });

    saveNewStaffBtn.disabled = true;
    newStaffStatus.textContent = "Adding…";
    try {
      const res = await fetch("/api/staff/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        newStaffStatus.textContent = data.message || "Could not add that employee.";
        return;
      }
      Object.values(NEW_STAFF_INPUTS).forEach((id) => (document.getElementById(id).value = ""));
      document.getElementById("newStaffEmployment").value = "Permanent";
      addEmployeeForm.style.display = "none";
      newStaffStatus.textContent = "";
      selectedEmployeeName = data.name;
      await Promise.all([loadEmployees(), loadSchedule()]);
      alert(
        `${data.name} added.\n\nRegenerate a month's schedule to have them ` +
          "included automatically, or assign their shifts by clicking cells in the table."
      );
    } finally {
      saveNewStaffBtn.disabled = false;
    }
  });
}

async function saveStaffLogin(card, name) {
  const statusEl = card.querySelector(".login-save-status");
  const btn = card.querySelector(".save-login-btn");
  const pinInput = card.querySelector(".login-pin-input");
  const enabledInput = card.querySelector(".login-enabled-input");

  const payload = {};
  if (enabledInput) payload.login_enabled = enabledInput.checked;
  if (pinInput && pinInput.value) payload.pin = pinInput.value;

  if (!("login_enabled" in payload) && !payload.pin) {
    statusEl.textContent = "Enter a PIN to change it.";
    return;
  }

  btn.disabled = true;
  statusEl.textContent = "";
  try {
    const res = await fetch(`/api/staff/${encodeURIComponent(name)}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      statusEl.textContent = data.message || "Could not save.";
      btn.disabled = false;
      return;
    }
    await loadEmployees();
  } catch (err) {
    statusEl.textContent = "Could not save. Please try again.";
    btn.disabled = false;
  }
}

async function saveStaffAccess(card, name, field, checked) {
  const statusEl = card.querySelector(".access-save-status");
  if (statusEl) statusEl.textContent = "Saving…";
  try {
    const res = await fetch(`/api/staff/${encodeURIComponent(name)}/access`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: checked }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (statusEl) statusEl.textContent = data.message || "Could not save.";
      return;
    }
    if (statusEl) {
      statusEl.textContent = "Saved";
      setTimeout(() => {
        if (statusEl.textContent === "Saved") statusEl.textContent = "";
      }, 1500);
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = "Could not save. Please try again.";
  }
}

async function saveEmployee(card, name) {
  const statusEl = card.querySelector(".employee-save-status");
  const btn = card.querySelector(".save-employee-btn");
  btn.disabled = true;
  statusEl.textContent = "";
  try {
    const payload = {
      full_name: card.querySelector(".full-name-input").value,
      role: card.querySelector(".role-input").value,
      employment: card.querySelector(".employment-input").value,
      daily_rate: card.querySelector(".daily-rate-input").value,
      monthly_salary: card.querySelector(".monthly-salary-input").value,
      target: card.querySelector(".target-input").value,
      pto_entitlement: card.querySelector(".pto-entitlement-input").value,
      phone: card.querySelector(".phone-input").value,
      email: card.querySelector(".email-input").value,
      start_date: card.querySelector(".start-date-input").value,
      birthday: card.querySelector(".birthday-input").value,
      address: card.querySelector(".address-input").value,
      gets_13th_month: card.querySelector(".gets-13th-input").checked,
      default_sss: card.querySelector(".sss-default-input").value,
      default_pagibig: card.querySelector(".pagibig-default-input").value,
      default_philhealth: card.querySelector(".philhealth-default-input").value,
      default_hmo: card.querySelector(".hmo-default-input").value,
      sss_id: card.querySelector(".sss-id-input").value,
      pagibig_id: card.querySelector(".pagibig-id-input").value,
      philhealth_id: card.querySelector(".philhealth-id-input").value,
      hmo_id: card.querySelector(".hmo-id-input").value,
      bank_name: card.querySelector(".bank-name-input").value,
      bank_account_name: card.querySelector(".bank-account-name-input").value,
      bank_account_number: card.querySelector(".bank-account-number-input").value,
    };
    const res = await fetch(`/api/staff/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error("Save failed");
    statusEl.textContent = "Saved.";
    loadPayHistory(name, card); // a changed rate adds a line to the pay history
    setTimeout(() => (statusEl.textContent = ""), 2500);
  } catch (err) {
    statusEl.textContent = "Could not save. Please try again.";
  } finally {
    btn.disabled = false;
  }
}

async function uploadEmployeePhoto(card, name, input) {
  const file = input.files[0];
  if (!file) return;
  const statusEl = card.querySelector(".employee-save-status");
  statusEl.textContent = "Uploading photo…";
  try {
    const formData = new FormData();
    formData.append("photo", file);
    const res = await fetch(`/api/staff/${encodeURIComponent(name)}/photo`, {
      method: "POST",
      body: formData,
    });
    if (!res.ok) throw new Error("Upload failed");
    const result = await res.json();
    const wrap = card.querySelector(".employee-photo-wrap");
    wrap.innerHTML = `<img class="employee-photo w-full h-full object-cover" src="/static/uploads/${result.photo_filename}?t=${Date.now()}" />`;
    statusEl.textContent = "Photo updated.";
    setTimeout(() => (statusEl.textContent = ""), 2500);
  } catch (err) {
    statusEl.textContent = "Could not upload photo.";
  } finally {
    input.value = "";
  }
}


// ---------------------------------------------------------------------------
// Print Queue (cup printing order book)
//
// The board is a card grid rather than a list: each card is one order, and
// its cup lines are a small table inside it. Ongoing sorts to the top -
// this is a "what is on the press now" screen, so work already started
// outranks work not yet begun.
// ---------------------------------------------------------------------------

// Ink names as they are written on the orders, mapped to something close
// enough to recognise at a glance. Anything unlisted falls back to grey.
const PRINT_INK = {
  white: "#f2f2ef", black: "#17181c", brown: "#6f4a2d", gold: "#b9922f",
  violet: "#6b3fa0", red: "#cc2b26", "dark red": "#8c1f1b", green: "#4caf50",
  "dark green": "#17603a", "lime green": "#a4cf3c", "yellow green": "#9acd32",
  yellow: "#e8b820", "lemon yellow": "#f0e442", "baby blue": "#a9cbe8",
  "navy blue": "#1b2a5e", "deep blue": "#1d3f8f", blue: "#2f5bd6",
  "teal blue": "#17787f", pink: "#f08cad", "baby pink": "#f2b8c6",
  orange: "#e8862a", silver: "#c0c4cc", grey: "#9aa0a6", gray: "#9aa0a6",
  "royal blue": "#2a4fc9", "sky blue": "#6fb4e8", "light blue": "#8fbfe8", purple: "#7b3fa0",
  maroon: "#6d1f2b", turquoise: "#2bb5b0", beige: "#d9c7a3", cream: "#f3ead2",
  peach: "#f4b48f", coral: "#ec6a5c", tan: "#c19a6b", magenta: "#c2257f",
};

// Shade words that lighten or darken whatever colour follows them.
const PRINT_INK_SHADE = { light: ["#ffffff", 0.38], pale: ["#ffffff", 0.5], neon: ["#ffffff", 0.12], dark: ["#000000", 0.35] };

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex(rgb) {
  return "#" + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}

const PRINT_STATUS_LABEL = {
  ongoing: "Ongoing", partial: "Partial", not_started: "Not started",
  done: "Done", cancelled: "Cancelled",
};
// same order the API sorts by, so the groups read top to bottom the way
// the cards do
const PRINT_STATUS_ORDER = ["ongoing", "partial", "not_started", "done", "cancelled"];
const PRINT_STATUS_TONE = {
  ongoing: "bg-blue-50 text-brand-blue border-blue-200",
  partial: "bg-amber-50 text-amber-700 border-amber-200",
  not_started: "bg-gray-50 text-gray-500 border-gray-200",
  done: "bg-green-50 text-green-700 border-green-200",
  cancelled: "bg-gray-100 text-gray-400 border-gray-200",
};
// Heading pills carry a solid fill: the divider rule runs behind them, and
// a transparent pill would let it strike through the label.
const PRINT_GROUP_TONE = {
  ongoing: "bg-blue-50 border-blue-200 text-brand-blue",
  partial: "bg-amber-50 border-amber-200 text-amber-800",
  not_started: "bg-white border-gray-200 text-gray-700",
  done: "bg-green-50 border-green-200 text-green-800",
  cancelled: "bg-gray-100 border-gray-200 text-gray-400",
};

const PRINT_STATUS_DOT = {
  ongoing: "#1c33bb", partial: "#c98a12", not_started: "#9ca3af",
  done: "#07c067", cancelled: "#d1d5db",
};

const PRINT_DEFAULTS = {
  view: "open", group: "status", sort: "age", cols: "2", showControls: false, mode: "board",
  fields: { logo: true, lid: true, unit: true, ink: true, amount: true, remark: true },
};

let printState = loadPrintPrefs();
let printOrders = [];
let printClients = [];
// Cups, lids, and which lids fit which cup - declared early because the
// app-switcher setup (near the bottom of this file) can synchronously
// chain into code that reads this on a cold load, before a declaration
// placed near where it's used would be done with its temporal dead zone.
let printCatalogue = null;

function loadPrintPrefs() {
  try {
    const raw = localStorage.getItem("mpd.print.prefs");
    if (raw) {
      const saved = JSON.parse(raw);
      return {
        view: saved.view || PRINT_DEFAULTS.view,
        group: saved.group || PRINT_DEFAULTS.group,
        sort: saved.sort || PRINT_DEFAULTS.sort,
        cols: saved.cols || PRINT_DEFAULTS.cols,
        showControls: !!saved.showControls,
        mode: saved.mode === "week" ? "week" : "board",
        fields: Object.assign({}, PRINT_DEFAULTS.fields, saved.fields || {}),
      };
    }
  } catch (e) {
    // private window or blocked storage - defaults are fine
  }
  return JSON.parse(JSON.stringify(PRINT_DEFAULTS));
}

function savePrintPrefs() {
  try {
    localStorage.setItem("mpd.print.prefs", JSON.stringify(printState));
  } catch (e) {
    // nothing to do - the board still works, it just won't be remembered
  }
}

// An ink is usually one of the named colours, but people write blends
// ("yellow orange", "red - orange", "light green"). Read the name as the
// colours it mentions and mix them evenly, so a blend looks like what it
// says rather than falling back to grey. A shade word (light, dark, ...)
// tints the colour right after it. Nothing recognised stays grey.
function inkColor(name) {
  const key = (name || "").trim().toLowerCase();
  if (PRINT_INK[key]) return PRINT_INK[key];
  const words = key.replace(/[-\/&+,]|\band\b/g, " ").split(/\s+/).filter(Boolean);
  const found = [];
  let shade = null;
  for (let i = 0; i < words.length; ) {
    let hit = null;
    for (let len = Math.min(3, words.length - i); len >= 1 && !hit; len--) {
      const phrase = words.slice(i, i + len).join(" ");
      if (PRINT_INK[phrase]) hit = [PRINT_INK[phrase], len];
    }
    if (hit) {
      let rgb = hexToRgb(hit[0]);
      if (shade) {
        const [to, amount] = PRINT_INK_SHADE[shade];
        const t = hexToRgb(to);
        rgb = rgb.map((v, k) => v + (t[k] - v) * amount);
        shade = null;
      }
      found.push(rgb);
      i += hit[1];
    } else {
      if (PRINT_INK_SHADE[words[i]]) shade = words[i];
      i += 1;
    }
  }
  if (!found.length) return "#9ca3af";
  const mix = [0, 1, 2].map((k) => found.reduce((sum, c) => sum + c[k], 0) / found.length);
  return rgbToHex(mix);
}

// Black or white lettering, whichever stays readable on the ink. Inks run
// from white to near-black, so a fixed text colour is unreadable on one
// end or the other.
function inkTextColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "#111827";
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.42 ? "#111827" : "#ffffff";
}

// the ink chip: filled with the colour it names, so a glance down the
// column tells you which screens the job needs
function inkChip(item) {
  const ink = item.ink_color || "";
  const bg = ink ? inkColor(ink) : "transparent";
  const fg = ink ? inkTextColor(bg) : "#9ca3af";
  return `<span class="print-edit print-ink-chip${ink ? "" : " is-empty"}" tabindex="0" role="button"
                data-item="${item.id}" data-field="ink" title="Click to change the ink"
                style="background:${bg};color:${fg}">${escapeHtml(ink || "—")}</span>`;
}

// stable colour per client so a logo circle always looks the same
function printClientHue(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function printLogo(name, big, logoFile) {
  const size = big ? "w-12 h-12 text-lg" : "w-9 h-9 text-sm";
  if (logoFile) {
    // the logo is the thing we print for them, so it names a client faster
    // than a monogram ever will
    return `<div class="${size} rounded-full overflow-hidden shrink-0 bg-white"
                 style="box-shadow:inset 0 0 0 1px rgba(17,24,39,.12)">
              <img src="/static/uploads/${escapeHtml(logoFile)}" alt="" class="w-full h-full object-contain" />
            </div>`;
  }
  const h = printClientHue(name || "?");
  const letter = escapeHtml((name || "?").replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase() || "?");
  return `<div class="${size} rounded-full grid place-items-center font-display font-bold shrink-0"
               style="background:hsl(${h},62%,93%);color:hsl(${h},55%,32%);box-shadow:inset 0 0 0 1px rgba(17,24,39,.1)">${letter}</div>`;
}

function printMoney(n) {
  return "₱" + Number(n || 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function printShortDate(iso) {
  if (!iso) return "";
  const d = new Date(`${iso}T00:00:00`);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function printChip(text, tone) {
  return `<span class="print-chip ${tone}">${escapeHtml(text)}</span>`;
}

function printCard(o) {
  const f = printState.fields;
  const cups = o.quantity || 0;

  // Only worth saying when the board is not already grouped by it - under
  // an "Ongoing" heading, an Ongoing badge on every card says nothing.
  const chips =
    printState.group === "status"
      ? []
      : [printChip(PRINT_STATUS_LABEL[o.status] || o.status, PRINT_STATUS_TONE[o.status] || "")];
  if (o.is_rush) {
    chips.push(printChip(o.due_date ? `Due ${printShortDate(o.due_date)}` : "Rush", "bg-red-50 text-red-600 border-red-200"));
  }
  // "needs a new frame" is a folded corner now, not a chip - see below


  // The cup lines, as a table. Cup, lid and quantity are editable in place
  // - they are ordinary text until you click into them. The last column
  // does double duty: it carries the status while the line is in progress,
  // and swaps to the unit price and amount the moment it is done, so money
  // appears as work completes rather than sitting there all along.
  // Once every line is done there is no status left to report, so the
  // column it occupied becomes the two money columns it was standing in
  // for - with headings, because by then the figures are the point.
  const allDone = o.status === "done";
  const head =
    `<tr><th>Cup</th>${f.lid ? "<th>Lid</th>" : ""}${f.ink ? "<th>Ink</th>" : ""}<th class="r">Qty</th>` +
    (allDone
      ? `${f.unit ? '<th class="r">Unit</th>' : ""}${f.amount ? '<th class="r">Amount</th>' : ""}`
      : `<th class="r"></th>`) +
    `</tr>`;

  const rows = o.items
    .map((i) => {
      const moneyCells =
        (f.unit ? `<td class="r text-gray-500">${Number(i.unit_price).toFixed(2)}</td>` : "") +
        (f.amount ? `<td class="r"><span class="pm-amount">${Number(i.amount).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></td>` : "");

      const pill =
        `<button type="button" class="print-line-status print-chip ${PRINT_STATUS_TONE[i.status] || ""}"
                 data-item="${i.id}" data-status="${i.status}" data-qty="${i.quantity}"
                 title="Change status">${escapeHtml(PRINT_STATUS_LABEL[i.status] || i.status)}</button>` +
        (i.status === "partial" && i.qty_delivered
          ? `<span class="block text-[10px] text-amber-700 mt-0.5">${Number(i.qty_delivered).toLocaleString("en-PH")} out</span>`
          : "");

      return (
        `<tr data-item="${i.id}">` +
        `<td>
           <span class="print-edit font-medium text-gray-900" tabindex="0" role="button"
                 data-item="${i.id}" data-field="product_id" data-value="${i.product_id || ""}"
                 title="Click to change the cup">${escapeHtml(i.label || "")}</span>
           ${
             printCupColours(i.product_id).length
               ? `<span class="print-cup-sep">·</span><span class="print-edit print-cup-colour" tabindex="0" role="button"
                        data-item="${i.id}" data-field="cup_color" data-cup="${i.product_id || ""}"
                        data-value="${escapeHtml(i.cup_color || "")}"
                        title="Colour of the cup itself"
                        >${escapeHtml(i.cup_color || "— colour")}</span>`
               : ""
           }
         </td>` +
        (f.lid
          ? `<td><span class="print-edit text-gray-500" tabindex="0" role="button"
                       data-item="${i.id}" data-field="lid_product_id"
                       data-value="${i.lid_product_id || ""}" data-cup="${i.product_id || ""}"
                       title="Click to change the lid"
                       >${escapeHtml(i.lid_label || "—")}</span></td>`
          : "") +
        (f.ink ? `<td>${inkChip(i)}</td>` : "") +
        `<td class="r"><span class="print-edit" tabindex="0" role="button"
                    data-item="${i.id}" data-field="quantity" title="Click to edit"
                    >${Number(i.quantity).toLocaleString("en-PH")}</span></td>` +
        (allDone ? moneyCells : `<td class="r">${pill}</td>`) +
        `</tr>`
      );
    })
    .join("");

  const extras = [];
  if (f.remark) {
    // rendered even when empty: a note you cannot add is not much use, and
    // the placeholder is where you click to add one
    extras.push(
      `<div class="text-xs bg-gray-50 rounded-md px-2 py-1.5">
         <span class="print-edit print-remark ${o.remarks ? "text-gray-600" : "text-gray-300 italic"}"
               tabindex="0" role="button" data-order="${o.id}" data-field="remarks"
               title="Click to edit the note">${escapeHtml(o.remarks || "add a note")}</span>
       </div>`
    );
  }

  return `
    <article class="relative bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden flex flex-col hover:shadow-md hover:border-gray-300 transition" data-order="${o.id}">
      ${
        // A folded corner rather than another chip: it costs no room in the
        // header, so Rush keeps that row to itself, and a folded card reads
        // from the corner of your eye while scanning past.
        o.needs_new_frame
          ? `<span class="print-frame-fold" title="Needs a new frame"><i>new</i></span>`
          : ""
      }
      <div class="flex items-center gap-2.5 pl-3 ${o.needs_new_frame ? "pr-12" : "pr-3"} pt-3 pb-2">
        ${f.logo ? printLogo(o.client_name, false, o.logo_filename) : ""}
        <div class="min-w-0 flex-1">
          <button class="print-client-btn font-semibold text-[15px] leading-tight truncate hover:text-brand-blue text-left block max-w-full" data-client="${o.client_id}">${escapeHtml(o.client_name)} &rsaquo;</button>
          <p class="print-card-sub text-[11px] text-gray-400">${printShortDate(o.order_date)} · ${cups.toLocaleString("en-PH")} cups</p>
        </div>
        <div class="flex flex-wrap items-center gap-1 justify-end shrink-0 max-w-[45%]">
          ${chips.join("")}
          <button class="print-card-menu" type="button" data-order="${o.id}" aria-label="Order actions" title="Order actions">&#8943;</button>
        </div>
      </div>
      <table class="print-lines"><thead>${head}</thead><tbody>${rows}</tbody></table>
      ${extras.length ? `<div class="px-3 pt-2 pb-3 flex flex-col gap-2">${extras.join("")}</div>` : ""}
      ${
        // A footer only when there is something to put in it. An unfinished
        // job has no total to show and nothing to bill, so the card simply
        // ends after its lines. Paid says something; unpaid is the default
        // state of every job and saying it on every card said nothing.
        o.status === "done" || o.is_paid
          ? `<div class="mt-auto flex items-center justify-between gap-2 px-3 py-2 border-t border-gray-100">
               <button class="print-paid-btn text-[11px] font-mono uppercase tracking-wide ${
                 o.is_paid ? "text-green-700" : "text-gray-400 hover:text-gray-700"
               }" data-order="${o.id}" data-paid="${o.is_paid ? 1 : 0}"
                       title="${o.is_paid ? "Mark as unpaid" : "Mark as paid"}">${o.is_paid ? "Paid" : "Mark paid"}</button>
               ${
                 f.amount && o.status === "done"
                   ? `<span class="print-card-total font-semibold text-sm">${printMoney(o.total)}</span>`
                   : ""
               }
             </div>`
          : ""
      }
    </article>`;
}

function printGroupKey(o) {
  if (printState.group === "client") return o.client_name;
  if (printState.group === "ink") {
    const ink = o.items.length && o.items[0].ink_color ? o.items[0].ink_color : "No ink noted";
    return ink;
  }
  return PRINT_STATUS_LABEL[o.status] || o.status;
}

function printSorted(list) {
  const copy = list.slice();
  copy.sort((a, b) => {
    if (printState.sort === "qty") return b.quantity - a.quantity;
    if (printState.sort === "amount") return b.total - a.total;
    if (printState.sort === "due") {
      const ad = a.due_date || "9999", bd = b.due_date || "9999";
      return ad < bd ? -1 : ad > bd ? 1 : (a.order_date || "").localeCompare(b.order_date || "");
    }
    return (a.order_date || "").localeCompare(b.order_date || "");
  });
  return copy;
}

function renderPrintBoard() {
  if (printState.mode === "week") {
    renderPrintWeek();
    return;
  }
  const board = document.getElementById("printBoard");
  const q = (document.getElementById("printSearch").value || "").trim().toLowerCase();

  let list = printOrders.filter((o) => {
    if (!q) return true;
    if (o.client_name.toLowerCase().includes(q)) return true;
    return o.items.some(
      (i) =>
        (i.label || "").toLowerCase().includes(q) ||
        (i.cup_color || "").toLowerCase().includes(q) ||
        (i.lid_label || "").toLowerCase().includes(q) ||
        (i.ink_color || "").toLowerCase().includes(q)
    );
  });

  if (!list.length) {
    board.innerHTML = `<p class="text-sm text-gray-400 italic py-10 text-center">Nothing here yet. Add an order, or try another view.</p>`;
    return;
  }

  list = printSorted(list);

  if (printState.group === "none") {
    board.innerHTML = `<div class="print-grid" data-cols="${printState.cols}">${list.map(printCard).join("")}</div>`;
    wirePrintBoard();
    return;
  }

  const buckets = new Map();
  list.forEach((o) => {
    const k = printGroupKey(o);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(o);
  });

  let keys = [...buckets.keys()];
  if (printState.group === "status") {
    keys.sort(
      (a, b) =>
        PRINT_STATUS_ORDER.indexOf(printStatusFromLabel(a)) -
        PRINT_STATUS_ORDER.indexOf(printStatusFromLabel(b))
    );
  } else {
    keys.sort();
  }

  board.innerHTML = keys
    .map((k) => {
      const group = buckets.get(k);
      const cups = group.reduce((s, o) => s + o.quantity, 0);
      const groupStatus = printState.group === "status" ? printStatusFromLabel(k) : null;
      const tone = groupStatus
        ? PRINT_GROUP_TONE[groupStatus] || "bg-white border-gray-200 text-gray-700"
        : "bg-white border-gray-200 text-gray-700";
      const dot = groupStatus
        ? `<span class="w-2 h-2 rounded-full shrink-0" style="background:${PRINT_STATUS_DOT[groupStatus] || "#9ca3af"}"></span>`
        : "";
      return `
        <section class="flex flex-col gap-3">
          <div class="relative flex items-center justify-center">
            <span class="absolute inset-x-0 top-1/2 h-px bg-gray-200"></span>
            <span class="relative inline-flex items-center gap-2.5 rounded-full border px-4 py-1.5 ${tone}">
              ${dot}
              <h3 class="font-display font-semibold text-[15px] leading-none tracking-tight">${escapeHtml(k)}</h3>
              <span class="text-[11px] leading-none opacity-60">${group.length}</span>
              <span class="w-px h-3 bg-current opacity-20"></span>
              <span class="group-cups text-[11px] leading-none opacity-60">${cups.toLocaleString("en-PH")} cups</span>
            </span>
          </div>
          <div class="print-grid" data-cols="${printState.cols}">${group.map(printCard).join("")}</div>
        </section>`;
    })
    .join("");

  wirePrintBoard();
}

function printStatusFromLabel(label) {
  const hit = Object.keys(PRINT_STATUS_LABEL).find((k) => PRINT_STATUS_LABEL[k] === label);
  return hit || "not_started";
}

// Status popover. One element reused for every pill rather than one per
// line - there are 350 lines in the queue and only ever one popover open.
let printStatusPop = null;

function closeStatusPopover() {
  if (printStatusPop) {
    printStatusPop.remove();
    printStatusPop = null;
  }
}

async function setLineStatus(itemId, body) {
  const res = await fetch(`/api/print/items/${itemId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.message || "Could not update that line.");
    return;
  }
  closeStatusPopover();
  // a status change can move the card into another group, so redraw the
  // whole board rather than patching the one pill
  loadPrintQueue();
}

function openStatusPopover(pill) {
  closeStatusPopover();
  const itemId = pill.dataset.item;
  const current = pill.dataset.status;
  const qty = Number(pill.dataset.qty || 0);

  const pop = document.createElement("div");
  pop.className =
    "fixed z-50 bg-white border border-gray-200 rounded-lg shadow-lg py-1 w-44 text-sm";
  pop.innerHTML =
    ["ongoing", "partial", "not_started", "done", "cancelled"]
      .map(
        (st) =>
          `<button type="button" class="status-opt w-full text-left px-3 py-1.5 hover:bg-gray-50 flex items-center gap-2 ${
            st === current ? "font-semibold" : ""
          }" data-status="${st}">
             <span class="w-2 h-2 rounded-sm" style="background:${PRINT_STATUS_DOT[st]}"></span>
             ${PRINT_STATUS_LABEL[st]}
             ${st === current ? '<span class="ml-auto text-brand-blue">&#10003;</span>' : ""}
           </button>`
      )
      .join("") +
    `<div class="border-t border-gray-100 mt-1 pt-1 px-3 pb-1">
       <label class="block text-[11px] text-gray-500 mb-1">Delivered of ${qty.toLocaleString("en-PH")}</label>
       <div class="flex gap-1">
         <input type="number" min="0" max="${qty}" class="status-qty w-full border border-gray-300 rounded px-1.5 py-1 text-sm text-right" />
         <button type="button" class="status-qty-save bg-brand-blue text-white rounded px-2 text-xs">Set</button>
       </div>
     </div>`;

  document.body.appendChild(pop);
  const r = pill.getBoundingClientRect();
  // flip above the pill when there is no room below
  const top = r.bottom + 260 > window.innerHeight ? r.top - pop.offsetHeight - 4 : r.bottom + 4;
  pop.style.top = `${Math.max(8, top)}px`;
  pop.style.left = `${Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)}px`;

  pop.querySelectorAll(".status-opt").forEach((opt) => {
    opt.addEventListener("click", () => setLineStatus(itemId, { status: opt.dataset.status }));
  });
  const qtyInput = pop.querySelector(".status-qty");
  const save = () => {
    const n = Number(qtyInput.value);
    if (qtyInput.value === "" || Number.isNaN(n)) return;
    setLineStatus(itemId, { qty_delivered: n });
  };
  pop.querySelector(".status-qty-save").addEventListener("click", save);
  qtyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") save();
  });

  printStatusPop = pop;
}

document.addEventListener("click", (e) => {
  if (printStatusPop && !printStatusPop.contains(e.target) && !e.target.closest(".print-line-status")) {
    closeStatusPopover();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeStatusPopover();
});

function wirePrintBoard() {
  document.querySelectorAll(".print-client-btn").forEach((b) => {
    b.addEventListener("click", () => openPrintClient(b.dataset.client));
  });
  document.querySelectorAll(".print-line-status").forEach((pill) => {
    pill.addEventListener("click", (e) => {
      e.stopPropagation();
      openStatusPopover(pill);
    });
  });
  document.querySelectorAll(".print-edit").forEach(wireEditCell);
  document.querySelectorAll(".print-card-menu").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      openCardMenu(b);
    });
  });
  // paid is the one thing you flip constantly, so it's a click on the card
  // rather than a trip into a form
  document.querySelectorAll(".print-paid-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const paid = b.dataset.paid !== "1";
      const res = await fetch(`/api/print/orders/${b.dataset.order}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_paid: paid }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not update that order.");
        return;
      }
      loadPrintQueue();
    });
  });
}

// Cup, lid and quantity read as ordinary text and turn into an input only
// when you click them. Rendering permanent inputs looked tidy but clipped
// the long cup names and threw away the thousands separators on quantity -
// and the table is read far more often than it is edited.
// which colours a cup comes in, straight from the catalogue
function printCupColours(productId) {
  if (!printCatalogue || !printCatalogue.colors) return [];
  return printCatalogue.colors[String(productId)] || [];
}

// Make a cell open its editor on click, or on Enter/Space when focused.
//
// The guard matters: once the editor exists it lives *inside* the cell, so
// its keystrokes bubble up here. Without checking the target, every space
// typed into a note or an ink name was swallowed by the preventDefault
// below and never reached the input.
function wireEditCell(cell) {
  cell.addEventListener("click", () => beginPrintCellEdit(cell));
  cell.addEventListener("keydown", (e) => {
    if (e.target !== cell) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      beginPrintCellEdit(cell);
    }
  });
}

function beginPrintCellEdit(cell) {
  if (cell.querySelector("input") || cell.querySelector("select")) return;

  const field = cell.dataset.field;
  // cup and lid are picked from the price list, never typed - that is the
  // whole reason they are products and not text
  if (field === "product_id" || field === "lid_product_id" || field === "cup_color") {
    beginProductPick(cell, field);
    return;
  }

  const original = printCellRaw(cell);

  const input = document.createElement("input");
  input.className = "print-cell-input" + (field === "quantity" ? " text-right" : "");
  input.value = original;
  if (field === "quantity") {
    input.type = "number";
    input.min = "0";
    input.step = "1";
  }

  const shown = cell.textContent;
  cell.textContent = "";
  cell.appendChild(input);
  input.focus();
  input.select();

  let settled = false;
  const revert = () => {
    cell.textContent = shown;
  };
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const value = input.value;
    if (!commit || String(value).trim() === String(original).trim()) {
      revert();
      return;
    }
    await savePrintCell(cell, value, revert);
  };

  // both: change fires when the value was actually edited (Enter, or focus
  // leaving), blur catches the case where it was not. `settled` makes the
  // second one a no-op, so an edit can never be committed twice.
  input.addEventListener("change", () => finish(true));
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
}

// what the cell holds, without the display formatting
function printCellRaw(cell) {
  const field = cell.dataset.field;
  const text = cell.textContent.trim();
  if (field === "quantity") return text.replace(/[^0-9]/g, "");
  return ["—", "add ink", "add a note", "— colour"].includes(text) ? "" : text;
}

// Save one edited cell. Deliberately does not reload the board: you are
// usually on your way to the next field, and a redraw would take the focus
// with it. The numbers that depend on this line are patched in place
// instead, and the next real load reconciles everything.
async function savePrintCell(cell, raw, revert) {
  const itemId = cell.dataset.item;
  const productId = cell.dataset.product;
  const orderId = cell.dataset.order;
  const field = cell.dataset.field;

  // renaming a client, from the drawer header
  if (cell.dataset.clientField === "name") {
    const text = String(raw).trim();
    if (!text) {
      alert("A client needs a name.");
      revert();
      return;
    }
    const res = await fetch(`/api/print/clients/${cell.dataset.client}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: text }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.message || "Could not rename that client.");
      revert();
      return;
    }
    cell.textContent = text;
    cell.classList.add("saved");
    setTimeout(() => cell.classList.remove("saved"), 900);
    // the name is on every card of theirs, and in the clients list
    loadPrintQueue();
    if (printClientRows.length) loadPrintClientsPage();
    return;
  }

  // a note belongs to the order, not to one of its cup lines
  if (orderId && field === "remarks") {
    const text = String(raw).trim();
    const res = await fetch(`/api/print/orders/${orderId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ remarks: text }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.message || "Could not save that note.");
      revert();
      return;
    }
    cell.textContent = text || "add a note";
    cell.classList.toggle("text-gray-600", !!text);
    cell.classList.toggle("text-gray-300", !text);
    cell.classList.toggle("italic", !text);
    cell.classList.add("saved");
    setTimeout(() => cell.classList.remove("saved"), 900);
    const order = printOrders.find((o) => String(o.id) === String(orderId));
    if (order) order.remarks = text || null;
    return;
  }

  // a price on the pricing page: a number, or blank to clear it
  if (productId) {
    const text = String(raw).trim();
    const money = text === "" || text === "—" ? "" : Number(text);
    if (money !== "" && (!Number.isFinite(money) || money < 0)) {
      alert("A price must be a number, zero or more.");
      revert();
      return;
    }
    const res = await fetch(`/api/print/products/${productId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: money }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.message || "Could not save that price.");
      revert();
      return;
    }
    cell.textContent = money === "" ? "—" : Number(money).toFixed(2);
    cell.classList.add("saved");
    setTimeout(() => cell.classList.remove("saved"), 900);
    // the catalogue is cached, so keep it in step with what was just saved
    if (printCatalogue) {
      for (const list of [printCatalogue.cups, printCatalogue.lids]) {
        const hit = list.find((x) => String(x.id) === String(productId));
        if (hit) hit[field] = money === "" ? null : money;
      }
    }
    return;
  }

  const value = field === "quantity" ? Number(raw || 0) : String(raw).trim();

  if (field === "quantity" && (!Number.isFinite(value) || value < 0)) {
    alert("Quantity must be a whole number, zero or more.");
    revert();
    return;
  }
  if (field === "label" && !value) {
    alert("A line needs a cup.");
    revert();
    return;
  }

  const body = {};
  body[field] = value;
  const res = await fetch(`/api/print/items/${itemId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.message || "Could not save that.");
    revert();
    return;
  }

  cell.textContent =
    field === "quantity"
      ? Number(value).toLocaleString("en-PH")
      : value || (field === "lid" || field === "ink" || field === "cup_color" ? "—" : "");
  if (field === "ink") {
    const bg = value ? inkColor(value) : "transparent";
    cell.style.background = bg;
    cell.style.color = value ? inkTextColor(bg) : "#9ca3af";
    cell.classList.toggle("is-empty", !value);
  }
  cell.classList.add("saved");
  setTimeout(() => cell.classList.remove("saved"), 900);

  // keep the in-memory copy in step, then repaint the figures this line
  // feeds: its own amount, the card's cup count and total, and the group
  // heading above it
  for (const order of printOrders) {
    const item = order.items.find((x) => String(x.id) === String(itemId));
    if (!item) continue;
    if (field === "quantity") item.quantity = value;
    if (field === "label") item.label = value;
    if (field === "lid") item.lid_text = value;
    if (field === "ink") item.ink_color = value || null;
    if (field === "cup_color") item.cup_color = value || null;
    item.amount = Math.round(item.quantity * item.unit_price * 100) / 100;
    order.quantity = order.items.reduce((n, x) => n + x.quantity, 0);
    order.total = Math.round(order.items.reduce((n, x) => n + x.amount, 0) * 100) / 100;
    repaintPrintTotals(order);
    break;
  }
}

// Rewrite the derived numbers around one order, without touching the inputs.
function repaintPrintTotals(order) {
  const card = document.querySelector(`article[data-order="${order.id}"]`);
  if (card) {
    const sub = card.querySelector("p.print-card-sub");
    if (sub) sub.textContent = `${printShortDate(order.order_date)} · ${order.quantity.toLocaleString("en-PH")} cups`;
    const total = card.querySelector(".print-card-total");
    if (total) total.textContent = printMoney(order.total);
    order.items.forEach((i) => {
      const amt = card.querySelector(`tr[data-item="${i.id}"] .pm-amount`);
      if (amt) {
        amt.textContent = Number(i.amount).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      }
    });
  }
  // the group heading carries a cup total of its own
  const section = card ? card.closest("section") : null;
  if (section) {
    const cards = [...section.querySelectorAll("article[data-order]")];
    const cups = cards.reduce((n, el) => {
      const o = printOrders.find((x) => String(x.id) === el.dataset.order);
      return n + (o ? o.quantity : 0);
    }, 0);
    const spans = section.querySelectorAll(".group-cups");
    spans.forEach((el) => (el.textContent = `${cups.toLocaleString("en-PH")} cups`));
  }
}

async function loadPrintQueue() {
  // the board needs the catalogue to know which cups have colours and
  // which lids fit, so it is fetched before the first render rather than
  // when a form happens to open
  await loadPrintCatalogue();
  const board = document.getElementById("printBoard");
  // the week shows what the press actually ran, so it needs the finished
  // jobs as well; the view chips govern the board only
  const view = printState.mode === "week" ? "all" : printState.view;
  const res = await fetch(`/api/print/orders?view=${encodeURIComponent(view)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    board.innerHTML = `<p class="text-sm text-gray-500 py-10 text-center">${escapeHtml(err.message || "Could not load the print queue.")}</p>`;
    return;
  }
  const data = await res.json();
  printOrders = data.orders;

  Object.entries(data.counts).forEach(([k, v]) => {
    const el = document.querySelector(`#printViews [data-n="${k}"]`);
    if (el) el.textContent = v;
  });

  const open = data.counts.open;
  document.getElementById("printSubtitle").textContent =
    `${open} order${open === 1 ? "" : "s"} still open · ongoing first`;

  renderPrintBoard();
}

// ---------------------------------------------------------------------------
// Status board - the landing tab. Four buckets by how far along an order
// is (not started / ongoing / done / done & paid), a compact card per
// order, drag between columns or click a line's status to move it along.
//
// Shares its data with Cup Prints (both read the "all" view so finished
// and cancelled work is visible too, unlike the Board's default "open"
// filter) but keeps its own copy rather than printOrders - the Board's
// list is filtered by printState.view and would be the wrong shape here.
// ---------------------------------------------------------------------------

let printAllOrders = [];
let statusQuery = "";
const statusExpanded = new Set(); // order ids currently expanded

const STATUS_COLUMNS = [
  { key: "not_started", label: "Not started", dot: "#9ca3af" },
  { key: "ongoing", label: "Ongoing", dot: "#1c33bb" },
  { key: "done", label: "Done", dot: "#07c067" },
];

// The API already rolls a whole order up to one status (ongoing wins over
// partial wins over not-started, done only once every line is) - reuse
// that rather than re-deriving it from the lines here. Cancelled orders
// sit outside all four buckets, the same way "open" already excludes them.
function statusBucket(o) {
  if (o.status === "done") return "done";
  if (o.status === "ongoing" || o.status === "partial") return "ongoing";
  if (o.status === "not_started") return "not_started";
  return null;
}

async function fetchAllPrintOrders() {
  const res = await fetch("/api/print/orders?view=all");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Could not load the print queue.");
  }
  const data = await res.json();
  printAllOrders = data.orders;
  return data;
}

// A name picker for a text field. The browser's own <datalist> popup is drawn
// by the browser, and inside a modal it can land off screen - this one is part
// of the page, so it always sits right under the field.
function attachCombo(input, drop, getNames, allowNew = false) {
  let active = -1;
  const options = () => [...drop.querySelectorAll(".combo-opt")];
  const render = () => {
    const q = input.value.trim();
    const ql = q.toLowerCase();
    const names = getNames().filter((n) => !ql || n.toLowerCase().includes(ql)).sort((a, b) => a.localeCompare(b)).slice(0, 8);
    const rows = names.map(
      (n) => `<button type="button" class="combo-opt w-full text-left px-3 py-1.5 hover:bg-gray-50" data-name="${escapeHtml(n)}">${poClientHighlight(n, q)}</button>`
    );
    if (allowNew && q && !names.some((n) => n.toLowerCase() === ql)) {
      rows.push(
        `<button type="button" class="combo-opt w-full text-left px-3 py-1.5 hover:bg-gray-50 text-brand-blue border-t border-gray-100" data-name="${escapeHtml(q)}">+ New &ldquo;${escapeHtml(q)}&rdquo;</button>`
      );
    }
    drop.innerHTML = rows.length ? rows.join("") : `<p class="px-3 py-2 text-gray-400 italic">No match.</p>`;
    active = -1;
    drop.classList.remove("hidden");
    options().forEach((b) =>
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        input.value = b.dataset.name;
        drop.classList.add("hidden");
      })
    );
  };
  // suggestions appear only once something is typed, never just on focus
  input.addEventListener("input", () => (input.value.trim() ? render() : drop.classList.add("hidden")));
  input.addEventListener("blur", () => setTimeout(() => drop.classList.add("hidden"), 120));
  input.addEventListener("keydown", (e) => {
    if (drop.classList.contains("hidden")) return;
    const opts = options();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!opts.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length;
      opts.forEach((o, i) => o.classList.toggle("bg-gray-100", i === active));
      opts[active].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      input.value = opts[active].dataset.name;
      drop.classList.add("hidden");
    } else if (e.key === "Escape") {
      drop.classList.add("hidden");
    }
  });
}

// ---------------------------------------------------------------------------
// Install as an app. Chrome and Edge fire `beforeinstallprompt` once the app
// qualifies; keeping that event lets "Install app" in the account menu open the
// browser's own install dialog. Safari on iPhone/iPad has no such event, so
// there the same item explains Share > Add to Home Screen. Once installed (or
// when already running as the installed app) the item disappears.
// ---------------------------------------------------------------------------
{
  let installEvent = null;
  const standalone = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const buttons = () => document.querySelectorAll(".install-app-btn");
  const show = (on) => buttons().forEach((b) => b.classList.toggle("hidden", !on));

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installEvent = e;
    if (!standalone()) show(true);
  });
  window.addEventListener("appinstalled", () => {
    installEvent = null;
    show(false);
  });
  // iPhone and iPad: no prompt event, so offer the instructions instead
  if (isIos && !standalone()) show(true);

  buttons().forEach((b) =>
    b.addEventListener("click", async () => {
      if (installEvent) {
        installEvent.prompt();
        await installEvent.userChoice.catch(() => {});
        installEvent = null;
        show(false);
      } else if (isIos) {
        confirmDialog("Tap the Share button in Safari, then choose “Add to Home Screen”. The app opens full screen from your home screen.", {
          title: "Install on this device",
          confirmLabel: "Got it",
        });
      }
    })
  );
}

// An in-page stand-in for window.confirm: native dialogs can be suppressed
// by the browser (the Claude app's pane returns false without showing
// anything), which made every delete button look dead.
function confirmDialog(message, { title = "Are you sure?", confirmLabel = "Delete" } = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById("confirmModal");
    document.getElementById("confirmTitle").textContent = title;
    document.getElementById("confirmMessage").textContent = message;
    const okBtn = document.getElementById("confirmOk");
    const cancelBtn = document.getElementById("confirmCancel");
    okBtn.textContent = confirmLabel;
    const finish = (answer) => {
      modal.classList.add("hidden");
      modal.classList.remove("flex");
      okBtn.removeEventListener("click", onOk);
      cancelBtn.removeEventListener("click", onCancel);
      modal.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      resolve(answer);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => {
      if (e.target === modal) finish(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") finish(false);
    };
    okBtn.addEventListener("click", onOk);
    cancelBtn.addEventListener("click", onCancel);
    modal.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
    modal.classList.remove("hidden");
    modal.classList.add("flex");
    cancelBtn.focus();
  });
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "That didn't save.");
  }
  return res.json().catch(() => ({}));
}

// Board, Status and Cup Prints each keep their own copy of the same
// orders (printOrders vs printAllOrders), so an edit that started in one
// of them - a delete, a cup/lid/colour change via the Board's own
// picker - needs to refresh whichever others exist in the DOM. Cheap
// enough: a handful of small GETs, called only after something changed.
function refreshAllPrintViews() {
  if (document.getElementById("tabPrintBtn")) loadPrintQueue(); // archived - see templates/index.html
  if (document.getElementById("statusBoard")) loadStatusBoard();
  if (document.getElementById("cupPrintsBody")) loadCupPrints();
}

async function setItemStatus(itemId, status) {
  await postJSON(`/api/print/items/${itemId}`, { status });
}

async function setOrderPaid(orderId, isPaid) {
  await postJSON(`/api/print/orders/${orderId}`, { is_paid: isPaid });
}

// Dragging a card onto a column bulk-sets every line on the order to
// match - the three columns are meant to be a complete description of the
// order, not just its first line. Payment is not tracked here; that lives
// in the POS.
async function applyStatusBucket(order, bucketKey) {
  const lineStatus = bucketKey === "not_started" ? "not_started" : bucketKey === "ongoing" ? "ongoing" : "done";
  await Promise.all(order.items.map((i) => setItemStatus(i.id, lineStatus)));
}

async function loadStatusBoard() {
  const board = document.getElementById("statusBoard");
  try {
    await loadPrintCatalogue();
    await fetchAllPrintOrders();
  } catch (err) {
    board.innerHTML = `<p class="text-sm text-gray-500 py-10 text-center">${escapeHtml(err.message)}</p>`;
    return;
  }
  renderStatusBoard();
}

function statusCardHTML(o) {
  const bucket = statusBucket(o);
  const isOpen = statusExpanded.has(o.id);
  // Just what's on the press and how many - lid and per-line status are
  // one more click away in Cup Prints if they're needed; here the card
  // moves as a whole order, not line by line.
  const linesHTML = o.items
    .map(
      (i) => `
        <div class="flex items-center gap-2">
          <span class="flex-1 min-w-0 truncate">${escapeHtml(i.label || "")}</span>
          <span class="text-[11px] text-gray-400 shrink-0">${Number(i.quantity).toLocaleString("en-PH")}</span>
        </div>`
    )
    .join("");

  return `
    <article class="kb-card bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden" draggable="true" data-order-card="${o.id}">
      <button type="button" class="kb-card-face flex items-center gap-2.5 w-full text-left px-2.5 py-2" data-toggle="${o.id}">
        ${printLogo(o.client_name, false, o.logo_filename)}
        <span class="flex-1 min-w-0 font-semibold text-[14px] leading-tight truncate">${escapeHtml(o.client_name)}</span>
        <svg class="kb-card-chevron shrink-0 text-gray-400" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
      </button>
      <div class="kb-card-details"><div><div class="px-2.5 pb-2.5 flex flex-col gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px] text-gray-500"><b class="text-gray-900 font-semibold">${Number(o.quantity).toLocaleString("en-PH")}</b> cups</span>
          ${o.due_date ? printChip(`Due ${printShortDate(o.due_date)}`, "bg-gray-50 text-gray-500 border-gray-200") : ""}
          ${o.is_rush ? printChip("Rush", "bg-red-50 text-red-600 border-red-200") : ""}
          ${o.needs_new_frame ? printChip("New logo", "bg-amber-50 text-amber-700 border-amber-200") : ""}
        </div>
        <div class="flex flex-col gap-1 text-[12.5px] border-t border-gray-100 pt-2">${linesHTML}</div>
        ${o.remarks ? `<p class="text-[11.5px] text-gray-600 italic bg-gray-50 rounded-md px-2 py-1.5">${escapeHtml(o.remarks)}</p>` : ""}
      </div></div></div>
    </article>`;
}

function renderStatusBoard() {
  const q = statusQuery.trim().toLowerCase();
  const visible = printAllOrders.filter((o) => !q || o.client_name.toLowerCase().includes(q));

  const open = visible.filter((o) => ["not_started", "ongoing"].includes(statusBucket(o))).length;
  document.getElementById("statusSubtitle").textContent =
    `${open} open job${open === 1 ? "" : "s"} · drag a card, or click it open`;

  const board = document.getElementById("statusBoard");
  board.innerHTML = STATUS_COLUMNS.map((col) => {
    const list = visible.filter((o) => statusBucket(o) === col.key);
    const cups = list.reduce((s, o) => s + o.quantity, 0);
    const body = list.length
      ? list.map(statusCardHTML).join("")
      : `<p class="text-xs text-gray-400 italic border border-dashed border-gray-300 rounded-lg text-center py-4 px-2">Nothing here${q ? ` for "${escapeHtml(statusQuery.trim())}"` : ""}.</p>`;
    return `
      <div class="kb-col shrink-0" style="width:22rem">
        <div class="flex items-center gap-2 px-3 pt-3 pb-2">
          <span class="w-2 h-2 rounded-full shrink-0" style="background:${col.dot}"></span>
          <h3 class="text-[14.5px] font-semibold flex-1 min-w-0">${col.label}</h3>
          <span class="text-[11px] font-semibold bg-white/70 rounded-full px-2 py-0.5">${list.length}</span>
        </div>
        <p class="text-[11px] text-gray-400 px-3 -mt-1 mb-1">${cups ? Number(cups).toLocaleString("en-PH") + " cups" : "—"}</p>
        <div class="kb-col-body px-2 pb-2" data-bucket="${col.key}">${body}</div>
      </div>`;
  }).join("");

  wireStatusBoard();
}

// FLIP: capture where every card sits before a mutation, apply it, wait
// for the server, re-render, then animate each surviving card from its
// old spot to its new one - covers the card that moved and any
// neighbours that shift to fill the gap.
async function withStatusFlip(mutate) {
  const board = document.getElementById("statusBoard");
  const before = {};
  board.querySelectorAll("[data-order-card]").forEach((el) => {
    before[el.dataset.orderCard] = el.getBoundingClientRect();
  });

  try {
    await mutate();
    await fetchAllPrintOrders();
  } catch (err) {
    alert(err.message || "Could not update that order.");
  }
  renderStatusBoard();

  requestAnimationFrame(() => {
    document.querySelectorAll("[data-order-card]").forEach((el) => {
      const prev = before[el.dataset.orderCard];
      if (!prev) return;
      const next = el.getBoundingClientRect();
      const dx = prev.left - next.left, dy = prev.top - next.top;
      if (!dx && !dy) return;
      el.style.transition = "none";
      el.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => {
        el.style.transition = "transform .3s cubic-bezier(.2,.8,.2,1)";
        el.style.transform = "";
      });
    });
  });
}

function wireStatusBoard() {
  const board = document.getElementById("statusBoard");

  // expand / collapse - a plain class toggle, never through a re-render,
  // so the grid-rows transition has a real "before" state to animate from
  board.querySelectorAll("[data-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.toggle;
      const card = btn.closest(".kb-card");
      if (card.classList.toggle("expanded")) statusExpanded.add(id);
      else statusExpanded.delete(id);
    });
  });

  board.querySelectorAll(".kb-card").forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", card.dataset.orderCard);
      e.dataTransfer.effectAllowed = "move";
      requestAnimationFrame(() => card.classList.add("dragging"));
    });
    card.addEventListener("dragend", () => card.classList.remove("dragging"));
  });

  board.querySelectorAll(".kb-col-body").forEach((zone) => {
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      zone.classList.add("drag-over");
    });
    zone.addEventListener("dragleave", (e) => {
      if (!zone.contains(e.relatedTarget)) zone.classList.remove("drag-over");
    });
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("drag-over");
      const id = e.dataTransfer.getData("text/plain");
      const order = printAllOrders.find((o) => String(o.id) === id);
      if (!order || statusBucket(order) === zone.dataset.bucket) return;
      withStatusFlip(() => applyStatusBucket(order, zone.dataset.bucket));
    });
  });
}

if (document.getElementById("statusSearch")) {
  document.getElementById("statusSearch").addEventListener("input", (e) => {
    statusQuery = e.target.value;
    renderStatusBoard();
  });
}
if (document.getElementById("statusNewBtn")) {
  document.getElementById("statusNewBtn").addEventListener("click", openPrintOrderForm);
}

// ---------------------------------------------------------------------------
// Cup Prints - a spreadsheet over the same orders, shaped like the sheet
// this app replaced: one row per cup line, an order's shared fields
// (date, deadline, client, new logo, paid, remarks) spanning its rows.
// ---------------------------------------------------------------------------

let cupPrintsPageSize = 50;
let cupPrintsPage = 1;
let cupPrintsPages = 1;
let cupPrintsTotal = 0;
let cupPrintsToPrint = 0;
let cupPrintsQuery = "";
let cupPrintsOrders = [];
let cupPrintsRequest = 0;
let cupPrintsSearchTimer = null;
const CUP_PRINTS_FILTERS = [
  ["date_from", "cupPrintsFrom"], ["date_to", "cupPrintsTo"], ["status", "cupPrintsStatus"],
  ["logo", "cupPrintsLogo"], ["placed_by", "cupPrintsPlacedBy"],
];

function cupPrintsFilterValues() {
  const out = {};
  CUP_PRINTS_FILTERS.forEach(([key, id]) => { out[key] = document.getElementById(id)?.value || ""; });
  return out;
}

function cupPrintsFiltersActive() {
  return !!cupPrintsQuery.trim() || Object.values(cupPrintsFilterValues()).some(Boolean);
}

async function loadCupPrints() {
  const body = document.getElementById("cupPrintsBody");
  try {
    await loadPrintCatalogue();
  } catch (err) {
    body.innerHTML = `<tr><td colspan="11" class="text-center text-sm text-gray-400 italic py-8">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  await loadPrintPeople();
  const sel = document.getElementById("cupPrintsPlacedBy");
  if (sel) {
    const keep = sel.value;
    sel.innerHTML = `<option value="">All</option><option value="none">Not set</option>` +
      printPeople.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    sel.value = keep;
  }
  await loadCupPrintsPage({ page: 1 });
}

// One page at a time, newest first, over every order ever - not just the open
// set. Filters are applied on the server, since the matching orders are
// mostly not on the page being shown.
async function loadCupPrintsPage({ page = cupPrintsPage } = {}) {
  const request = ++cupPrintsRequest;
  const params = new URLSearchParams();
  params.set("limit", String(cupPrintsPageSize));
  params.set("page", String(page));
  if (cupPrintsQuery.trim()) params.set("q", cupPrintsQuery.trim());
  Object.entries(cupPrintsFilterValues()).forEach(([key, value]) => { if (value) params.set(key, value); });

  try {
    const res = await fetch(`/api/print/orders/history?${params.toString()}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Could not load Cup Prints.");
    if (request !== cupPrintsRequest) return; // a newer filter change is already on its way
    cupPrintsOrders = data.orders;
    cupPrintsTotal = data.total;
    cupPrintsToPrint = data.cups_to_print || 0;
    cupPrintsPages = data.pages;
    cupPrintsPage = data.page;
  } catch (err) {
    if (request !== cupPrintsRequest) return;
    document.getElementById("cupPrintsBody").innerHTML =
      `<tr><td colspan="11" class="text-center text-sm text-gray-400 italic py-8">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  renderCupPrints();
}

// After an inline edit, re-fetch the page being looked at (an edit can change
// what a filter matches, so the page is re-asked rather than patched).
async function reloadCupPrintsSamePage() {
  await loadCupPrintsPage({ page: cupPrintsPage });
}

function cupPrintsPagerItems(page, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const set = new Set([1, pages, page - 1, page, page + 1]);
  const nums = [...set].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const out = [];
  nums.forEach((n, i) => {
    if (i && n - nums[i - 1] > 1) out.push("…");
    out.push(n);
  });
  return out;
}

function renderCupPrintsPager() {
  const range = document.getElementById("cupPrintsRange");
  const box = document.getElementById("cupPrintsPages");
  const pager = document.getElementById("cupPrintsPager");
  const first = cupPrintsTotal ? (cupPrintsPage - 1) * cupPrintsPageSize + 1 : 0;
  const last = Math.min(cupPrintsPage * cupPrintsPageSize, cupPrintsTotal);
  range.textContent = cupPrintsTotal
    ? `Orders ${first.toLocaleString("en-PH")}–${last.toLocaleString("en-PH")} of ${cupPrintsTotal.toLocaleString("en-PH")}`
    : "No orders";
  pager.style.display = cupPrintsTotal ? "" : "none";
  document.getElementById("cupPrintsToPrint").textContent = cupPrintsToPrint.toLocaleString("en-PH");
  const btn = (label, target, { active = false, disabled = false } = {}) =>
    `<button type="button" data-page="${target}" ${disabled ? "disabled" : ""} class="min-w-[2rem] px-2 py-1 rounded-md border text-sm ${
      active ? "bg-brand-blue text-white border-brand-blue" : "border-gray-300 text-gray-700 hover:bg-gray-50"
    } ${disabled ? "opacity-40 cursor-default" : ""}">${label}</button>`;
  box.innerHTML = btn("‹ Prev", cupPrintsPage - 1, { disabled: cupPrintsPage <= 1 }) +
    cupPrintsPagerItems(cupPrintsPage, cupPrintsPages).map((n) =>
      n === "…" ? `<span class="px-1 text-gray-400">…</span>` : btn(n, n, { active: n === cupPrintsPage })).join("") +
    btn("Next ›", cupPrintsPage + 1, { disabled: cupPrintsPage >= cupPrintsPages });
  box.querySelectorAll("button[data-page]:not([disabled])").forEach((b) => {
    b.addEventListener("click", async () => {
      await loadCupPrintsPage({ page: Number(b.dataset.page) });
      document.getElementById("cupPrintsBody").closest(".overflow-auto").scrollTop = 0;
    });
  });
}

// Who can be named as having placed an order: the sales side of the roster
// and the owner, from the server. Fetched once, and again whenever
// the order form opens.
let printPeople = [];
async function loadPrintPeople() {
  try {
    const res = await fetch("/api/print/order-people");
    if (res.ok) printPeople = (await res.json()).people || [];
  } catch (err) {
    // the dropdowns just fall back to whoever is already on the orders
  }
}

function personOptionsHtml(current) {
  const names = current && !printPeople.includes(current) ? [...printPeople, current] : printPeople;
  return `<option value="">—</option>` + names.map((n) => `<option value="${escapeHtml(n)}"${n === current ? " selected" : ""}>${escapeHtml(n)}</option>`).join("");
}

function cupYesNoSelect(kind, orderId, current) {
  const cls = `${kind === "logo" ? "cps-sel-logo" : "cps-sel-paid"} ${current ? "v-yes" : "v-no"}`;
  const val = current ? "Yes" : "No";
  return `<select class="cps-select ${cls}" data-kind="${kind}" data-order="${orderId}">` +
    ["Yes", "No"].map((o) => `<option${o === val ? " selected" : ""}>${o}</option>`).join("") +
    `</select>`;
}

function cupStatusSelect(orderId, itemId, current) {
  const opts = [["not_started", "Not Started"], ["ongoing", "Ongoing"], ["done", "Done"]];
  const known = opts.some((p) => p[0] === current) ? current : "not_started";
  return `<select class="cps-select cps-sel-status st-${known}" data-kind="status" data-order="${orderId}" data-item="${itemId}">` +
    opts.map((p) => `<option value="${p[0]}"${p[0] === current ? " selected" : ""}>${p[1]}</option>`).join("") +
    `</select>`;
}

function cupRemarksHTML(o) {
  const has = !!o.remarks;
  return `<span class="cps-remarks${has ? "" : " is-empty"}">${has ? escapeHtml(o.remarks) : "—"}</span>`;
}

// The lines in this table are read-only: cup, colour, lid, quantity, ink,
// the logo flag and the note are plain text. Changing any of them goes
// through the Edit button (the order form), so nothing gets altered by an
// accidental click. Only the status dropdown stays live - that is the
// day-to-day "this line is printing / done" action, not an edit.
function cupItemCellHTML(i) {
  // Most cups have no fixed colour list - only Double Wall does - so the
  // colour only shows up where it means something, same rule the order
  // form uses.
  const colourHTML = printCupColours(i.product_id).length && i.cup_color
    ? `<span class="print-cup-sep">·</span><span class="print-cup-colour">${escapeHtml(i.cup_color)}</span>`
    : "";
  return `<td><span class="font-medium text-gray-900 whitespace-nowrap">${escapeHtml(i.label || "")}</span>${colourHTML}</td>`;
}
function cupLidCellHTML(i) {
  // a split line lists each lid with its share of the cups
  if (i.lid_split) {
    return `<td>${i.lids.map((l) => `<div class="text-gray-500 whitespace-nowrap">${escapeHtml(l.label || "Lid")}
      <span class="text-gray-400">×${Number(l.quantity).toLocaleString("en-PH")}</span></div>`).join("")}${
      i.no_lid_qty ? `<div class="text-gray-400 italic whitespace-nowrap">No lid ×${Number(i.no_lid_qty).toLocaleString("en-PH")}</div>` : ""}</td>`;
  }
  return `<td><span class="text-gray-500 whitespace-nowrap">${escapeHtml(i.lid_label && i.lid_label !== "—" ? i.lid_label : "—")}</span></td>`;
}
function cupQtyCellHTML(i) {
  return `<td class="text-right whitespace-nowrap">${Number(i.quantity).toLocaleString("en-PH")}</td>`;
}
// "Color" on the sheet this replaced is the print colour, not the cup's
// own shell colour (cup_color, which only Double Wall has and is rarely
// set) - the same chip the Board uses for exactly that field, minus the
// click-to-edit behaviour.
function cupInkCellHTML(i) {
  const ink = i.ink_color || "";
  const bg = ink ? inkColor(ink) : "transparent";
  const fg = ink ? inkTextColor(bg) : "#9ca3af";
  return `<td class="whitespace-nowrap"><span class="print-ink-chip${ink ? "" : " is-empty"}" style="background:${bg};color:${fg}">${escapeHtml(ink || "—")}</span></td>`;
}
function cupLogoCellHTML(o) {
  const yes = !!o.needs_new_frame;
  return `<span class="cps-select cps-static cps-sel-logo ${yes ? "v-yes" : "v-no"}">${yes ? "Yes" : "No"}</span>`;
}

function cupPrintsRowsHTML(list) {
  const out = [];
  list.forEach((o, gi) => {
    // any line still open - not just not-started - is the one thing worth
    // flagging without opening the row: an order isn't off the press's
    // plate just because part of it moved to ongoing
    const flagged = o.status !== "done" && o.status !== "cancelled";
    // "new" means this is the only order this client has ever placed -
    // client_order_count comes from the server against the client's full
    // history, not just whatever page of Cup Prints happens to be loaded
    const isNewClient = o.client_order_count === 1;
    // one badge covers both - a new client's first order needs a new frame
    // for the same reason, so two icons would usually just say the same
    // thing twice
    const newTitle =
      o.needs_new_frame && isNewClient
        ? "New client · needs a new frame"
        : o.needs_new_frame
        ? "Needs a new frame"
        : "New client";
    const badges = [
      o.is_draft ? `<span class="cps-draft" title="Draft - not finalized yet">Draft</span>` : "",
      o.is_rush ? `<span class="text-amber-500" title="Rush order">&#9889;</span>` : "",
      o.needs_new_frame || isNewClient ? `<span class="text-emerald-500" title="${newTitle}">&#127381;</span>` : "",
    ]
      .filter(Boolean)
      .join(" ");
    o.items.forEach((i, li) => {
      const first = li === 0;
      const cells = [];
      if (first) cells.push(`<td rowspan="${o.items.length}" class="text-[11px] text-gray-500 whitespace-nowrap${flagged ? " cps-flag-not-started" : ""}">${printShortDate(o.order_date)}</td>`);
      if (first) cells.push(`<td rowspan="${o.items.length}" class="font-semibold text-[13px] whitespace-nowrap">${escapeHtml(o.client_name)}${o.is_discounted ? ` <span class="disc-badge" title="Discounted client - has special prices under Discounts">% Disc</span>` : ""}${badges ? ` ${badges}` : ""}</td>`);
      cells.push(cupItemCellHTML(i));
      cells.push(cupLidCellHTML(i));
      if (first) cells.push(`<td rowspan="${o.items.length}">${cupLogoCellHTML(o)}</td>`);
      cells.push(cupQtyCellHTML(i));
      cells.push(cupInkCellHTML(i));
      cells.push(`<td>${cupStatusSelect(o.id, i.id, i.status)}</td>`);
      if (first) {
        cells.push(`<td rowspan="${o.items.length}" class="whitespace-nowrap">${o.due_date ? printShortDate(o.due_date) : "—"}</td>`);
        cells.push(`<td rowspan="${o.items.length}"><div class="flex items-center gap-1">` +
          `<button type="button" class="cps-edit-btn" data-order="${o.id}" title="Edit this order - add, change or remove cups">Edit</button>` +
          `<button type="button" class="cps-quote-btn" data-order="${o.id}" title="Price this order from the price list and prepare a receipt for the client">Quote</button>` +
          `</div></td>`);
        cells.push(
          `<td rowspan="${o.items.length}" style="max-width:14rem">` +
            `<div class="flex items-start gap-1.5">${cupRemarksHTML(o)}` +
            `<button type="button" class="cps-menu-btn" data-order="${o.id}" title="Order actions" aria-label="Order actions">&#8943;</button>` +
            `</div></td>`
        );
      }
      out.push(`<tr class="${first && gi > 0 ? "group-start" : ""}">${cells.join("")}</tr>`);
    });
    if (gi < list.length - 1) out.push(`<tr class="spacer"><td colspan="11"></td></tr>`);
  });
  return out.join("");
}

function renderCupPrints() {
  // already sorted newest-first and filtered server-side - no client-side
  // filter/sort needed against a page that holds only part of the matches
  const body = document.getElementById("cupPrintsBody");
  body.innerHTML = cupPrintsOrders.length
    ? cupPrintsRowsHTML(cupPrintsOrders)
    : `<tr><td colspan="11" class="text-center text-sm text-gray-400 italic py-8">${
        cupPrintsFiltersActive() ? "No orders match these filters." : "No orders yet."}</td></tr>`;
  const clear = document.getElementById("cupPrintsClear");
  if (clear) clear.style.display = cupPrintsFiltersActive() ? "" : "none";
  renderCupPrintsPager();
  wireCupPrints();
}

function wireCupPrints() {
  const body = document.getElementById("cupPrintsBody");

  body.querySelectorAll(".cps-menu-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openCupPrintsMenu(btn);
    });
  });

  body.querySelectorAll(".cps-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const order = cupPrintsOrders.find((o) => String(o.id) === btn.dataset.order);
      if (order) openPrintOrderForm(order);
    });
  });

  body.querySelectorAll(".cps-quote-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const order = cupPrintsOrders.find((o) => String(o.id) === btn.dataset.order);
      if (order) openCupQuote(order);
    });
  });

  body.querySelectorAll("select.cps-select").forEach((sel) => {
    sel.addEventListener("change", async () => {
      const orderId = sel.dataset.order;
      const kind = sel.dataset.kind;
      try {
        if (kind === "logo") await postJSON(`/api/print/orders/${orderId}`, { needs_new_frame: sel.value === "Yes" });
        else if (kind === "paid") await postJSON(`/api/print/orders/${orderId}`, { is_paid: sel.value === "Yes" });
        else if (kind === "status") await setItemStatus(sel.dataset.item, sel.value);
        await reloadCupPrintsSamePage();
      } catch (err) {
        alert(err.message || "Could not update that order.");
      }
    });
  });

}

if (document.getElementById("cupPrintsSearch")) {
  document.getElementById("cupPrintsSearch").addEventListener("input", (e) => {
    cupPrintsQuery = e.target.value;
    // debounced and server-side: the matching order may not be on this page
    clearTimeout(cupPrintsSearchTimer);
    cupPrintsSearchTimer = setTimeout(() => loadCupPrintsPage({ page: 1 }), 250);
  });
  CUP_PRINTS_FILTERS.forEach(([, id]) => {
    document.getElementById(id).addEventListener("change", () => loadCupPrintsPage({ page: 1 }));
  });
  document.getElementById("cupPrintsPageSize").addEventListener("change", (e) => {
    cupPrintsPageSize = Number(e.target.value) || 50;
    loadCupPrintsPage({ page: 1 });
  });
  document.getElementById("cupPrintsClear").addEventListener("click", () => {
    cupPrintsQuery = "";
    document.getElementById("cupPrintsSearch").value = "";
    CUP_PRINTS_FILTERS.forEach(([, id]) => { document.getElementById(id).value = ""; });
    loadCupPrintsPage({ page: 1 });
  });
}
if (document.getElementById("cupPrintsNewBtn")) {
  document.getElementById("cupPrintsNewBtn").addEventListener("click", openPrintOrderForm);
}

// ---------------------------------------------------------------------------
// Client drawer
// ---------------------------------------------------------------------------

function closePrintDrawer() {
  document.getElementById("printDrawer").classList.remove("print-drawer-open");
  document.getElementById("printScrim").classList.add("hidden");
}

// Merge a duplicate client into another one (superuser only)
let mergeFrom = null;

async function openMergeClient(client) {
  mergeFrom = client;
  await loadPrintClients();
  document.getElementById("mergeClientTitle").textContent = `Merge ${client.name} into…`;
  document.getElementById("mergeClientTarget").value = "";
  document.getElementById("mergeClientError").classList.add("hidden");
  const modal = document.getElementById("mergeClientModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  const target = document.getElementById("mergeClientTarget");
  target.focus();
  // list everyone straight away, even if the window never reports the focus
  target.dispatchEvent(new Event("focus"));
}

function closeMergeClient() {
  const modal = document.getElementById("mergeClientModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function submitMergeClient() {
  const errorEl = document.getElementById("mergeClientError");
  errorEl.classList.add("hidden");
  const typed = document.getElementById("mergeClientTarget").value.trim();
  const others = printClients.filter((x) => x.id !== mergeFrom.id);
  // the exact name, else the same name ignoring spacing and punctuation, else
  // the one client the text narrows the list to
  const near = clientPickerMatches(typed, others);
  const target =
    others.find((x) => x.name.toLowerCase() === typed.toLowerCase()) ||
    others.find((x) => typed && clientPickerKey(x.name) === clientPickerKey(typed)) ||
    (typed && near.length === 1 ? near[0] : null);
  if (!target) {
    errorEl.textContent = typed && near.length > 1
      ? `${near.length} clients match that - pick one from the list.`
      : "Pick the client to keep from the list.";
    errorEl.classList.remove("hidden");
    return;
  }
  const ok = await confirmDialog(
    `Every order, collection and detail of ${mergeFrom.name} moves to ${target.name}, and ${mergeFrom.name} is deleted. This can't be undone.`,
    { title: `Merge into ${target.name}?`, confirmLabel: "Merge" }
  );
  if (!ok) return;
  const res = await fetch(`/api/print/clients/${mergeFrom.id}/merge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ into_id: target.id }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    errorEl.textContent = data.message || "Could not merge those.";
    errorEl.classList.remove("hidden");
    return;
  }
  closeMergeClient();
  closePrintDrawer();
  loadPrintClients();
  loadPrintClientsPage();
  refreshAllPrintViews();
  if (window.loadCollections) window.loadCollections();
}
// A name reduced to letters and digits, so "sun child malaya" finds
// "Sunchild Malaya" and "beans & bottles" finds "Beans and Bottles".
function clientPickerKey(text) {
  return String(text || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
}

// Clients matching what was typed, best first: names that start with it, then
// ones containing it, then ones holding every typed word wherever they fall.
// Spacing, case and punctuation are ignored. Nothing typed lists everyone.
function clientPickerMatches(query, clients) {
  const whole = clientPickerKey(query);
  const words = String(query || "").toLowerCase().split(/\s+/).map(clientPickerKey).filter(Boolean);
  const ranked = [];
  clients.forEach((c) => {
    const key = clientPickerKey(c.name);
    let rank = null;
    if (!whole) rank = 3;
    else if (key.startsWith(whole)) rank = 0;
    else if (key.includes(whole)) rank = 1;
    else if (words.length > 1 && words.every((w) => key.includes(w))) rank = 2;
    if (rank !== null) ranked.push({ c, rank });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.c.name.localeCompare(b.c.name));
  return ranked.map((r) => r.c);
}

// A client picker for the merge box: the whole list the moment it is clicked
// (scrollable), narrowed as you type, with each client's logo and order count
// so look-alikes can be told apart.
function attachClientPicker(input, drop, getClients) {
  let active = -1;
  const LIMIT = 60;
  const options = () => [...drop.querySelectorAll(".picker-opt")];
  const choose = (name) => {
    input.value = name;
    drop.classList.add("hidden");
  };
  const render = () => {
    const q = input.value.trim();
    const all = clientPickerMatches(q, getClients());
    const shown = all.slice(0, LIMIT);
    drop.innerHTML = shown.length
      ? shown
          .map(
            (c) => `<button type="button" class="picker-opt w-full flex items-center gap-2.5 text-left px-2.5 py-1.5 hover:bg-gray-50" data-name="${escapeHtml(c.name)}">
              ${poClientAvatar(c.name, c.logo_filename)}
              <span class="flex-1 min-w-0 truncate">${poClientHighlight(c.name, q)}</span>
              ${c.order_count ? `<span class="text-[10px] text-gray-400 shrink-0">${c.order_count} order${c.order_count === 1 ? "" : "s"}</span>` : ""}
            </button>`
          )
          .join("") +
        (all.length > LIMIT ? `<p class="px-3 py-1.5 text-[11px] text-gray-400 border-t border-gray-100">${all.length - LIMIT} more — keep typing to narrow it.</p>` : "")
      : `<p class="px-3 py-2 text-gray-400 italic">No client matches “${escapeHtml(q)}”.</p>`;
    active = -1;
    drop.classList.remove("hidden");
    options().forEach((b) =>
      b.addEventListener("mousedown", (e) => {
        e.preventDefault(); // before the input's blur would close the list
        choose(b.dataset.name);
      })
    );
  };
  input.addEventListener("focus", render);
  input.addEventListener("input", render);
  input.addEventListener("blur", () => setTimeout(() => drop.classList.add("hidden"), 120));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && drop.classList.contains("hidden")) return render();
    if (drop.classList.contains("hidden")) return;
    const opts = options();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!opts.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length;
      opts.forEach((o, i) => o.classList.toggle("bg-gray-100", i === active));
      opts[active].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      // Enter takes the highlighted row, or the only/top match
      e.preventDefault();
      const pick = opts[active >= 0 ? active : 0];
      if (pick) choose(pick.dataset.name);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      drop.classList.add("hidden");
    }
  });
}

attachClientPicker(
  document.getElementById("mergeClientTarget"),
  document.getElementById("mergeClientDropdown"),
  () => printClients.filter((x) => !mergeFrom || x.id !== mergeFrom.id)
);
document.getElementById("mergeClientCancel").addEventListener("click", closeMergeClient);
document.getElementById("mergeClientGo").addEventListener("click", submitMergeClient);

async function openPrintClient(clientId) {
  const res = await fetch(`/api/print/clients/${clientId}`);
  if (!res.ok) {
    alert("Could not load that client.");
    return;
  }
  const data = await res.json();
  const c = data.client;
  const t = data.totals;

  document.getElementById("printDrawerLogo").outerHTML =
    printLogo(c.name, true, c.logo_filename).replace('class="', 'id="printDrawerLogo" class="');
  document.getElementById("printDrawerName").innerHTML =
    `<span class="print-edit" tabindex="0" role="button" data-client-field="name"
           data-client="${c.id}" title="Click to rename">${escapeHtml(c.name)}</span>`;
  const store = data.store || { receipts: 0, recent: [], months: [] };
  const hasStore = store.receipts > 0;
  const hasCups = t.orders > 0;
  document.getElementById("printDrawerSub").textContent = [
    hasCups && `${t.orders} cup order${t.orders === 1 ? "" : "s"}`,
    hasStore && `${store.receipts} store receipt${store.receipts === 1 ? "" : "s"}`,
    c.created_at && `client since ${printShortDate(c.created_at.slice(0, 10))}`,
  ].filter(Boolean).join(" · ") || "No orders or store purchases yet";

  const contactRow = (label, field, value) => `
    <div class="flex items-center gap-2 py-1.5 border-b border-dashed border-gray-100 text-sm">
      <span class="text-xs text-gray-500 w-24 shrink-0">${label}</span>
      <input class="print-contact flex-1 min-w-0 border border-transparent hover:border-gray-200 focus:border-brand-blue rounded px-1 py-0.5 text-sm"
             data-client="${c.id}" data-field="${field}" value="${escapeHtml(value || "")}" placeholder="Not on file" />
    </div>`;

  const deals = data.deals.length
    ? `<table class="w-full text-sm">${data.deals
        .map(
          (d) =>
            `<tr class="border-b border-gray-100 last:border-0">
               <td class="py-1">${escapeHtml([d.family, d.size].filter(Boolean).join(" "))}</td>
               <td class="py-1 text-right">${printMoney(d.price)}</td>
             </tr>`
        )
        .join("")}</table>`
    : `<p class="text-xs text-gray-400 italic">No agreed prices yet — the grid rate applies.</p>`;

  const sectionHead = (title) =>
    `<div class="flex items-center gap-2"><span class="text-[11px] text-gray-400 uppercase tracking-wide font-mono">${title}</span><span class="flex-1 h-px bg-gray-100"></span></div>`;
  const tile = (label, value, cls) => `
    <div class="bg-gray-50 border border-gray-100 rounded-lg px-2.5 py-1.5 min-w-0">
      <p class="text-[10px] text-gray-400 uppercase tracking-wide font-mono">${label}</p>
      <p class="font-display font-semibold text-base truncate ${cls || ""}">${value}</p>
    </div>`;
  const card = (title, sub, inner) => `
    <section class="bg-white border border-gray-200 rounded-xl shadow-sm flex flex-col min-h-0 lg:max-h-[calc(92vh-6.5rem)]">
      <div class="px-4 pt-3 pb-2 border-b border-gray-100 shrink-0">
        <h4 class="text-sm font-semibold text-gray-900">${title}</h4>
        ${sub ? `<p class="text-[11px] text-gray-400">${sub}</p>` : ""}
      </div>
      <div class="px-4 py-3 overflow-y-auto flex flex-col gap-4">${inner}</div>
    </section>`;

  const discountRow = (d) => `
    <div class="flex items-center gap-2 py-1.5 border-b border-dashed border-gray-100 text-sm">
      <input class="print-discount-field flex-1 min-w-0 border border-transparent hover:border-gray-200 focus:border-brand-blue rounded px-1 py-0.5 text-sm"
             data-discount="${d.id}" data-field="item" value="${escapeHtml(d.item)}" placeholder="Item" />
      <input class="print-discount-field flex-1 min-w-0 border border-transparent hover:border-gray-200 focus:border-brand-blue rounded px-1 py-0.5 text-sm text-right"
             data-discount="${d.id}" data-field="discount" value="${escapeHtml(d.discount)}" placeholder="Discount" />
      <button type="button" class="print-discount-remove text-gray-400 hover:text-red-600 shrink-0" data-discount="${d.id}" aria-label="Remove">&#10005;</button>
    </div>`;
  const discounts = data.discounts.length
    ? data.discounts.map(discountRow).join("")
    : `<p class="text-xs text-gray-400 italic">No special discounts yet.</p>`;

  // ---- column 1: who they are
  const detailsCol = card("Details", "Click a field to edit - it saves when you click away", `
    <div class="flex items-center gap-3">
      ${printLogo(c.name, true, c.logo_filename)}
      <div class="flex-1 min-w-0">
        <p class="text-xs text-gray-500 mb-1.5">${
          c.logo_filename ? "The logo we print for them." : "No logo yet — a monogram stands in."
        }</p>
        <div class="flex gap-2">
          <label class="text-xs border border-gray-300 rounded-md px-2 py-1 cursor-pointer hover:border-gray-400 transition">
            ${c.logo_filename ? "Replace" : "Upload logo"}
            <input type="file" accept="image/png,image/jpeg,image/webp" class="hidden print-logo-input" data-client="${c.id}" />
          </label>
          ${
            c.logo_filename
              ? `<button type="button" class="print-logo-remove text-xs border border-gray-300 rounded-md px-2 py-1 text-gray-500 hover:text-red-600 hover:border-red-300 transition" data-client="${c.id}">Remove</button>`
              : ""
          }
        </div>
        <p class="print-logo-note text-[11px] text-gray-400 mt-1"></p>
      </div>
    </div>
    <div class="flex flex-col gap-1">
      ${sectionHead("Contact")}
      <div>
        ${contactRow("Instagram", "instagram", c.instagram)}
        ${contactRow("Facebook", "facebook", c.facebook)}
        ${contactRow("Primary Contact", "primary_contact", c.primary_contact)}
        ${contactRow("Secondary Contact", "secondary_contact", c.secondary_contact)}
        ${contactRow("Phone", "phone", c.phone)}
        ${contactRow("Email", "email", c.email)}
      </div>
    </div>
    <div class="flex flex-col gap-1">
      ${sectionHead("Business details · for sales invoices")}
      <div>
        ${contactRow("Trade Name", "trade_name", c.trade_name)}
        ${contactRow("TIN", "tax_id", c.tax_id)}
      </div>
    </div>
    <div class="flex flex-col gap-1">${sectionHead("Agreed prices")}${deals}</div>
    <div class="flex flex-col gap-2">
      ${sectionHead("Special discounts")}
      <p class="text-[11px] text-gray-400 -mt-1">Link each one to a cup or lid under Discounts so quotes use it.</p>
      <div id="clientDiscountsBody">${discounts}</div>
      <div class="flex items-center gap-2">
        <input id="newDiscountItem" type="text" placeholder="Item" class="flex-1 min-w-0 border border-gray-300 rounded px-2 py-1 text-sm" />
        <input id="newDiscountValue" type="text" placeholder="Discount" class="flex-1 min-w-0 border border-gray-300 rounded px-2 py-1 text-sm" />
        <button id="addDiscountBtn" type="button" class="text-xs border border-gray-300 rounded-md px-2 py-1 hover:border-gray-400 shrink-0" data-client="${c.id}">+ Add</button>
      </div>
      <p class="text-[11px] text-gray-400">For items outside the cup catalogue — a bulk rate or a promo, typed by hand.</p>
    </div>
    ${
      IS_SUPERUSER
        ? `<div class="flex flex-col gap-2">${sectionHead("Duplicate?")}
            <p class="text-xs text-gray-500">Entered twice under slightly different names? Fold this client into the right one - its orders, collections and purchases move across, and the name is remembered for imports.</p>
            <button type="button" id="mergeClientBtn" class="self-start text-xs border border-gray-300 rounded-md px-2.5 py-1 hover:border-brand-blue hover:text-brand-blue transition">Merge into another client&hellip;</button>
          </div>`
        : ""
    }`);

  // ---- column 2: what they buy over the counter
  const monthName = (key) => new Date(key + "-01T00:00:00").toLocaleString("en-PH", { month: "short" });
  const maxMonth = Math.max(...store.months.map((m) => Math.abs(m.net)), 1);
  const spend = store.months
    .map(
      (m) => `<div class="flex-1 min-w-0 flex flex-col items-center gap-1" title="${monthName(m.month)}: ${printMoney(m.net)}">
        <div class="flex items-end w-full justify-center" style="height:46px"><div style="width:60%;max-width:26px;height:${Math.max((Math.max(m.net, 0) / maxMonth) * 46, m.net > 0 ? 2 : 0)}px;background:#16a34a;border-radius:4px 4px 0 0"></div></div>
        <span class="text-[10px] text-gray-400">${monthName(m.month)}</span></div>`
    )
    .join("");
  const methodName = { cash: "Cash", gcash: "GCash", bank: "Bank", po: "PO" };
  const storeCol = hasStore
    ? card("Store purchases", "From imported StoreHub receipts", `
      <div class="grid grid-cols-2 gap-2">
        ${tile("Total", printMoney(store.net))}
        ${tile("Receipts", store.receipts)}
        ${tile("Average", printMoney(store.average))}
        ${tile("Last purchase", printShortDate(store.last.slice(0, 10)))}
      </div>
      <div><p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-1">Last 6 months</p>${
        store.months.some((m) => m.net !== 0) ? `<div class="flex gap-1">${spend}</div>` : `<p class="text-xs text-gray-400 italic">Nothing bought in the last 6 months.</p>`
      }</div>
      <div>
        <table class="w-full text-sm">${store.recent
          .map(
            (r) => `<tr class="border-b border-gray-100 last:border-0 ${r.is_cancelled ? "opacity-50 line-through" : ""}">
              <td class="py-1 text-xs text-gray-400 whitespace-nowrap">${printShortDate(r.txn_time.slice(0, 10))}</td>
              <td class="py-1 text-xs text-gray-400">${escapeHtml(r.txn_type === "Sale" ? "" : r.txn_type)}${r.own_use ? " own use" : ""}</td>
              <td class="py-1 text-xs text-gray-400">${r.method ? methodName[r.method] : ""}</td>
              <td class="py-1 text-right ${r.amount < 0 ? "text-red-600" : ""}">${printMoney(r.amount)}</td></tr>`
          )
          .join("")}</table>
        ${store.receipts > store.recent.length ? `<p class="text-[11px] text-gray-400 mt-1">Latest ${store.recent.length} of ${store.receipts}.</p>` : ""}
      </div>`)
    : "";

  // ---- column 3: cup prints, when they have any
  const history = data.history.length
    ? `<table class="w-full text-sm"><thead><tr class="text-[10px] uppercase tracking-wide font-mono text-gray-400"><th class="text-left font-normal pb-1">Date</th><th class="text-right font-normal pb-1">Cups</th><th class="text-right font-normal pb-1">Total</th></tr></thead>${data.history
        .map(
          (h) => `<tr class="border-b border-gray-100 last:border-0">
            <td class="py-1 text-xs text-gray-400 whitespace-nowrap">${printShortDate(h.order_date)}</td>
            <td class="py-1 text-right">${Number(h.cups).toLocaleString("en-PH")}</td>
            <td class="py-1 text-right">${printMoney(h.total)}</td></tr>`
        )
        .join("")}</table>
       ${t.orders > data.history.length ? `<p class="text-[11px] text-gray-400 mt-1">Latest ${data.history.length} of ${t.orders}.</p>` : ""}`
    : "";
  const cupCol = hasCups
    ? card("Cup prints", "Printed orders", `
      <div class="grid grid-cols-2 gap-2">
        ${tile("Orders", t.orders)}
        ${tile("Cups", Number(t.cups).toLocaleString("en-PH"))}
        ${tile("Order value", printMoney(t.value))}
      </div>
      <div>${history}</div>`)
    : "";

  // columns only for what applies: a client who never bought over the counter
  // (or never printed) doesn't get an empty one
  const cols = [detailsCol, storeCol, cupCol].filter(Boolean);
  const drawer = document.getElementById("printDrawer");
  drawer.classList.remove("max-w-xl", "max-w-4xl", "max-w-6xl");
  drawer.classList.add(["max-w-xl", "max-w-4xl", "max-w-6xl"][cols.length - 1]);
  document.getElementById("printDrawerBody").innerHTML = `
    <div class="grid gap-3 p-3 ${cols.length === 3 ? "lg:grid-cols-3" : cols.length === 2 ? "sm:grid-cols-2" : ""}">
      ${cols.join("")}
      ${cols.length === 1 ? `<p class="text-xs text-gray-400 text-center pb-1">No cup orders or store purchases yet.</p>` : ""}
    </div>`;

  const nameCell = document.querySelector('[data-client-field="name"]');
  if (nameCell) wireEditCell(nameCell);
  const mergeBtn = document.getElementById("mergeClientBtn");
  if (mergeBtn) mergeBtn.addEventListener("click", () => openMergeClient(c));

  const drawerBody = document.getElementById("printDrawerBody");
  const note = drawerBody.querySelector(".print-logo-note");
  const fileInput = drawerBody.querySelector(".print-logo-input");
  if (fileInput) {
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      note.textContent = "Uploading…";
      const form = new FormData();
      form.append("logo", file);
      const res = await fetch(`/api/print/clients/${fileInput.dataset.client}/logo`, {
        method: "POST",
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        note.textContent = "";
        alert(data.message || "Could not upload that logo.");
        return;
      }
      await openPrintClient(fileInput.dataset.client);
      loadPrintQueue();
    });
  }
  const removeBtn = drawerBody.querySelector(".print-logo-remove");
  if (removeBtn) {
    removeBtn.addEventListener("click", async () => {
      const res = await fetch(`/api/print/clients/${removeBtn.dataset.client}/logo`, { method: "DELETE" });
      if (!res.ok) {
        alert("Could not remove that logo.");
        return;
      }
      await openPrintClient(removeBtn.dataset.client);
      loadPrintQueue();
    });
  }

  // contact fields save on blur - no save button to forget
  document.querySelectorAll(".print-contact").forEach((input) => {
    input.addEventListener("change", async () => {
      const body = {};
      body[input.dataset.field] = input.value.trim();
      const res = await fetch(`/api/print/clients/${input.dataset.client}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not save that.");
      }
    });
  });

  // discount rows save on blur, same as contact fields - both cells of the
  // row are sent together since the endpoint replaces the whole row
  drawerBody.querySelectorAll(".print-discount-field").forEach((input) => {
    input.addEventListener("change", async () => {
      const row = input.closest("div");
      const item = row.querySelector('[data-field="item"]').value.trim();
      const discount = row.querySelector('[data-field="discount"]').value.trim();
      if (!item || !discount) {
        alert("Both an item and a discount are needed.");
        await openPrintClient(c.id);
        return;
      }
      const res = await fetch(`/api/print/clients/${c.id}/discounts/${input.dataset.discount}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item, discount }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not save that.");
      }
    });
  });
  drawerBody.querySelectorAll(".print-discount-remove").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!(await confirmDialog("This special price will be removed from the client.", { title: "Remove this discount?", confirmLabel: "Remove" }))) return;
      const res = await fetch(`/api/print/clients/${c.id}/discounts/${btn.dataset.discount}`, { method: "DELETE" });
      if (!res.ok) {
        alert("Could not remove that discount.");
        return;
      }
      await openPrintClient(c.id);
    });
  });
  const addDiscountBtn = drawerBody.querySelector("#addDiscountBtn");
  if (addDiscountBtn) {
    addDiscountBtn.addEventListener("click", async () => {
      const item = document.getElementById("newDiscountItem").value.trim();
      const discount = document.getElementById("newDiscountValue").value.trim();
      if (!item || !discount) {
        alert("Both an item and a discount are needed.");
        return;
      }
      const res = await fetch(`/api/print/clients/${c.id}/discounts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item, discount }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not add that discount.");
        return;
      }
      await openPrintClient(c.id);
    });
  }

  document.getElementById("printScrim").classList.remove("hidden");
  document.getElementById("printDrawer").classList.add("print-drawer-open");
}

// ---------------------------------------------------------------------------
// New order form
//
// The client field used to be a native <input list> datalist - cheap, but
// browsers only prefix-match it, don't show anything on focus, and give
// it no visual "this opens a list" cue. This is a small combobox instead:
// filters by substring, offers "+ New client" when nothing matches (the
// order endpoint already creates an unknown name on save), arrow keys
// and Enter work, and clicking out or Escape closes it.
// ---------------------------------------------------------------------------

let poClientActiveIndex = -1;

// Ranked by order_count so the clients actually being printed for
// surface first - on an empty query that's "who orders the most",
// on a real query it's the tiebreak among whatever matches.
function poClientMatches(q) {
  const query = q.trim().toLowerCase();
  const list = query ? printClients.filter((c) => c.name.toLowerCase().includes(query)) : printClients;
  return list.slice().sort((a, b) => (b.order_count || 0) - (a.order_count || 0)).slice(0, 8);
}

// A small stand-in for printLogo() at dropdown-row size - printLogo's
// own two sizes both run bigger than a list row wants.
function poClientAvatar(name, logoFile) {
  if (logoFile) {
    return `<div class="w-6 h-6 rounded-full overflow-hidden shrink-0 bg-white" style="box-shadow:inset 0 0 0 1px rgba(17,24,39,.12)">
               <img src="/static/uploads/${escapeHtml(logoFile)}" alt="" class="w-full h-full object-contain" />
             </div>`;
  }
  const h = printClientHue(name || "?");
  const letter = escapeHtml((name || "?").replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase() || "?");
  return `<div class="w-6 h-6 rounded-full grid place-items-center font-display font-bold text-[10px] shrink-0"
               style="background:hsl(${h},62%,93%);color:hsl(${h},55%,32%);box-shadow:inset 0 0 0 1px rgba(17,24,39,.1)">${letter}</div>`;
}

// Bolds the part of the name that matched, so a long, similar-looking
// roster ("Beans and Bottles" / "Beans and Bottles (new logo)") is easy
// to tell apart at a glance while typing.
function poClientHighlight(name, query) {
  if (!query) return escapeHtml(name);
  const idx = name.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return escapeHtml(name);
  return (
    escapeHtml(name.slice(0, idx)) +
    `<b class="text-brand-blue font-semibold">${escapeHtml(name.slice(idx, idx + query.length))}</b>` +
    escapeHtml(name.slice(idx + query.length))
  );
}

function renderPoClientDropdown() {
  const input = document.getElementById("poClient");
  const drop = document.getElementById("poClientDropdown");
  const trimmed = input.value.trim();
  const matches = poClientMatches(input.value);
  const exact = trimmed && matches.some((c) => c.name.toLowerCase() === trimmed.toLowerCase());

  if (!matches.length && !trimmed) {
    drop.innerHTML = `<p class="px-3 py-2 text-gray-400 italic">No clients yet - type a name to add one.</p>`;
    drop.classList.remove("hidden");
    return;
  }

  const rows = matches.map(
    (c) => `<button type="button" class="po-client-opt w-full flex items-center gap-2.5 text-left px-2.5 py-1.5 hover:bg-gray-50" data-name="${escapeHtml(c.name)}">
              ${poClientAvatar(c.name, c.logo_filename)}
              <span class="flex-1 min-w-0 truncate">${poClientHighlight(c.name, trimmed)}</span>
              ${c.order_count ? `<span class="text-[10px] text-gray-400 shrink-0">${c.order_count} order${c.order_count === 1 ? "" : "s"}</span>` : ""}
            </button>`
  );
  if (trimmed && !exact) {
    rows.push(
      `<button type="button" class="po-client-opt w-full flex items-center gap-2.5 text-left px-2.5 py-1.5 hover:bg-gray-50 text-brand-blue border-t border-gray-100" data-name="${escapeHtml(trimmed)}">
         <span class="w-6 h-6 rounded-full border border-dashed border-brand-blue/50 grid place-items-center shrink-0 text-xs leading-none">+</span>
         <span class="flex-1 min-w-0 truncate">New client &ldquo;${escapeHtml(trimmed)}&rdquo;</span>
       </button>`
    );
  }

  poClientActiveIndex = -1;
  drop.innerHTML = rows.join("");
  drop.classList.remove("hidden");

  drop.querySelectorAll(".po-client-opt").forEach((btn) => {
    // mousedown, not click: it fires before the input's blur would close
    // the list out from under it
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      pickPoClient(btn.dataset.name);
    });
  });
}

function pickPoClient(name) {
  document.getElementById("poClient").value = name;
  document.getElementById("poClientDropdown").classList.add("hidden");
}

function movePoClientActive(delta) {
  const opts = [...document.querySelectorAll("#poClientDropdown .po-client-opt")];
  if (!opts.length) return;
  poClientActiveIndex = (poClientActiveIndex + delta + opts.length) % opts.length;
  opts.forEach((o, i) => o.classList.toggle("bg-gray-100", i === poClientActiveIndex));
  opts[poClientActiveIndex].scrollIntoView({ block: "nearest" });
}

// `item` is an existing cup line when the form is editing an order, so the
// row comes up filled in and keeps the line's id - that id is what tells
// the server to update the line rather than add a new one.
function poItemRow(item) {
  const cat = printCatalogue || { cups: [], lids: [], fits: {} };
  // a cup since taken off the price list still has to show as what it is
  const missingCup = item && item.product_id && !cat.cups.some((c) => String(c.id) === String(item.product_id));
  const cupOptions =
    `<option value="">${item && !item.product_id ? escapeHtml(item.label || "Pick a cup…") : "Pick a cup…"}</option>` +
    (missingCup ? `<option value="${item.product_id}">${escapeHtml(item.label || "")}</option>` : "") +
    // Double Wall BLUE is a price-list row, not a cup to pick: Blue (and
    // Orange) is chosen as the colour of a Double Wall cup, which is then
    // priced from it. An old line already on that cup still shows it above.
    cat.cups.filter((c) => c.family !== "Double Wall BLUE")
      .map((c) => `<option value="${c.id}">${escapeHtml(c.label)}</option>`).join("");

  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td class="py-1 pr-2">
      <select class="po-cup w-full border border-gray-300 rounded px-2 py-1">${cupOptions}</select>
      <select class="po-cup-colour w-full border border-gray-200 rounded px-2 py-1 mt-1 text-xs hidden"></select>
      <input class="po-cup-colour-text w-full border border-gray-200 rounded px-2 py-1 mt-1 text-xs hidden" placeholder="Cup colour (optional)" />
    </td>
    <td class="py-1 pr-2 align-top">
      <select class="po-lid w-full border border-gray-300 rounded px-2 py-1" disabled><option value="">Pick a cup first</option></select>
      <div class="po-lid-split hidden"></div>
      <button type="button" class="po-lid-toggle hidden mt-1 text-[11px] text-brand-blue hover:underline">Split lids, or fewer lids than cups</button>
    </td>
    <td class="py-1 pr-2"><input class="po-ink w-full border border-gray-300 rounded px-2 py-1" placeholder="Black" list="poInkList" /></td>
    <td class="py-1 pr-2"><input class="po-qty w-full border border-gray-300 rounded px-2 py-1 text-right" type="number" min="0" step="1" /></td>
    <td class="py-1"><button class="po-remove text-gray-400 hover:text-red-600" aria-label="Remove">&#10005;</button></td>`;

  const cupSel = tr.querySelector(".po-cup");
  const lidSel = tr.querySelector(".po-lid");
  const qty = tr.querySelector(".po-qty");

  // the lid list only ever offers what fits the chosen cup
  const fillLids = () => {
    const allowed = (cat.fits[cupSel.value] || []).map(String);
    const options = cat.lids.filter((l) => allowed.includes(String(l.id)));
    lidSel.disabled = !cupSel.value;
    lidSel.innerHTML =
      `<option value="">${cupSel.value ? "No lid" : "Pick a cup first"}</option>` +
      options.map((l) => `<option value="${l.id}">${escapeHtml(l.family)}</option>`).join("");
    splitBtn.classList.toggle("hidden", !cupSel.value);
    // the split's own lid pickers follow the cup too, keeping what still fits
    splitBox.querySelectorAll(".po-split-lid").forEach((sel) => {
      const keep = sel.value;
      sel.innerHTML = splitLidOptions();
      sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "";
    });
  };

  // Lid split: some clients want part of a run with one lid and part with
  // another (150 strawless, 100 dome). The cup, colour and print colour stay
  // one line - the print is one run - and the lids share its quantity.
  const SPLIT_LABEL = "Split lids, or fewer lids than cups";
  const splitBox = tr.querySelector(".po-lid-split");
  const splitBtn = tr.querySelector(".po-lid-toggle");
  let splitOn = false;
  const splitLidOptions = () => {
    const allowed = (cat.fits[cupSel.value] || []).map(String);
    return `<option value="">Pick a lid…</option>` +
      cat.lids.filter((l) => allowed.includes(String(l.id)))
        .map((l) => `<option value="${l.id}">${escapeHtml(l.family)}</option>`).join("");
  };
  const splitRows = () => [...splitBox.querySelectorAll(".po-split-row")];
  const lineTotal = () => Number(qty.value || 0);
  const updateSplitNote = () => {
    const note = splitBox.querySelector(".po-split-note");
    if (!note) return;
    const parts = splitRows().map((r) => Number(r.querySelector(".po-split-qty").value || 0));
    const sum = parts.reduce((a, b) => a + b, 0);
    const left = lineTotal() - sum;
    const fmt = (n) => n.toLocaleString("en-PH");
    // lids can cover fewer cups than the line (dine-in takes none), never more
    note.textContent = left < 0
      ? `${fmt(sum)} lids is more than the ${fmt(lineTotal())} cups on this line`
      : `${fmt(sum)} lid${sum === 1 ? "" : "s"}` + (left > 0 ? ` · ${fmt(left)} cup${left === 1 ? "" : "s"} without a lid` : " · every cup has a lid");
    note.className = `po-split-note text-[11px] mt-1 ${left < 0 ? "text-red-600" : "text-gray-500"}`;
  };
  const addSplitRow = (lidId, q, label) => {
    const row = document.createElement("div");
    row.className = "po-split-row flex items-center gap-1 mt-1 first:mt-0";
    row.innerHTML = `
      <select class="po-split-lid flex-1 min-w-0 border border-gray-300 rounded px-2 py-1">${splitLidOptions()}</select>
      <input class="po-split-qty w-20 border border-gray-300 rounded px-2 py-1 text-right" type="number" min="0" step="1" placeholder="Qty" />
      <button type="button" class="po-split-remove text-gray-400 hover:text-red-600" aria-label="Remove this lid">&#10005;</button>`;
    const sel = row.querySelector(".po-split-lid");
    if (lidId) {
      if (![...sel.options].some((o) => o.value === String(lidId))) {
        sel.insertAdjacentHTML("beforeend", `<option value="${lidId}">${escapeHtml(label || "")}</option>`);
      }
      sel.value = String(lidId);
    }
    const qInput = row.querySelector(".po-split-qty");
    qInput.value = q || "";
    qInput.addEventListener("input", updateSplitNote);
    row.querySelector(".po-split-remove").addEventListener("click", () => {
      row.remove();
      if (!splitRows().length) exitSplit();
      else updateSplitNote();
    });
    splitBox.insertBefore(row, splitBox.querySelector(".po-split-add"));
    return row;
  };
  const enterSplit = (entries) => {
    splitOn = true;
    lidSel.classList.add("hidden");
    splitBox.classList.remove("hidden");
    splitBox.innerHTML = `<button type="button" class="po-split-add mt-1 text-[11px] text-brand-blue hover:underline">+ Add a lid</button>
      <p class="po-split-note text-[11px] mt-1"></p>`;
    splitBox.querySelector(".po-split-add").addEventListener("click", () => { addSplitRow("", "", ""); updateSplitNote(); });
    (entries && entries.length ? entries : [{ lid_product_id: lidSel.value, quantity: lineTotal() }, {}])
      .forEach((e) => addSplitRow(e.lid_product_id, e.quantity, e.label));
    splitBtn.textContent = "Back to one lid";
    updateSplitNote();
  };
  const exitSplit = () => {
    const first = splitRows()[0];
    const keep = first ? first.querySelector(".po-split-lid").value : "";
    splitOn = false;
    splitBox.innerHTML = "";
    splitBox.classList.add("hidden");
    lidSel.classList.remove("hidden");
    if (keep && ![...lidSel.options].some((o) => o.value === keep)) {
      lidSel.insertAdjacentHTML("beforeend", `<option value="${keep}">${escapeHtml(first.querySelector(".po-split-lid").selectedOptions[0].textContent)}</option>`);
    }
    lidSel.value = keep;
    splitBtn.textContent = SPLIT_LABEL;
  };
  splitBtn.addEventListener("click", () => (splitOn ? exitSplit() : enterSplit()));
  qty.addEventListener("input", () => { if (splitOn) updateSplitNote(); });
  // what the save reads: null for the usual single lid, else the split
  tr.poGetLids = () => (splitOn
    ? splitRows().map((r) => {
        const sel = r.querySelector(".po-split-lid");
        return {
          lid_product_id: sel.value ? Number(sel.value) : null,
          lid: sel.value ? sel.selectedOptions[0].textContent : "",
          quantity: Number(r.querySelector(".po-split-qty").value || 0),
        };
      })
    : null);

  // Only Double Wall cups have a colour list, so only they show a colour
  // field. Other cups hide it (and drop anything typed); an existing line
  // that already has a colour still shows it below, so nothing is lost.
  const colourSel = tr.querySelector(".po-cup-colour");
  const colourText = tr.querySelector(".po-cup-colour-text");
  const fillColours = () => {
    const options = printCupColours(cupSel.value);
    const hasList = options.length > 0;
    colourSel.classList.toggle("hidden", !hasList);
    colourText.classList.add("hidden");
    colourSel.innerHTML =
      `<option value="">Cup colour…</option>` +
      options.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    colourText.value = "";
    if (!hasList) colourSel.value = "";
  };

  cupSel.addEventListener("change", () => {
    fillLids();
    fillColours();
  });
  tr.querySelector(".po-remove").addEventListener("click", () => tr.remove());

  if (item) {
    tr.dataset.itemId = item.id;
    cupSel.value = item.product_id ? String(item.product_id) : "";
    fillLids();
    fillColours();
    if (item.lid_product_id) {
      if (![...lidSel.options].some((o) => o.value === String(item.lid_product_id))) {
        lidSel.insertAdjacentHTML("beforeend", `<option value="${item.lid_product_id}">${escapeHtml(item.lid_label || "")}</option>`);
      }
      lidSel.value = String(item.lid_product_id);
    }
    qty.value = item.quantity || "";
    if (item.lid_split) enterSplit(item.lids);
    if (item.cup_color) {
      if (!colourSel.classList.contains("hidden")) {
        if (![...colourSel.options].some((o) => o.value === item.cup_color)) {
          colourSel.insertAdjacentHTML("beforeend", `<option value="${escapeHtml(item.cup_color)}">${escapeHtml(item.cup_color)}</option>`);
        }
        colourSel.value = item.cup_color;
      } else {
        colourText.classList.remove("hidden");
        colourText.value = item.cup_color;
      }
    }
    tr.querySelector(".po-ink").value = item.ink_color || "";
    qty.value = item.quantity || "";
  }
  return tr;
}

// The order being edited, or null when the form is taking a new one. The
// same form does both, so adding cups to a saved order looks exactly like
// entering them the first time.
let poEditing = null;

async function openPrintOrderForm(order) {
  // also wired straight to the "+ New order" buttons, which pass a click event
  poEditing = order && Array.isArray(order.items) ? order : null;
  await loadPrintCatalogue();
  await loadPrintClients(); // fresh, in case one was added since page load
  await loadPrintPeople();
  const o = poEditing;
  document.getElementById("poClient").value = o ? o.client_name : "";
  document.getElementById("poClientDropdown").classList.add("hidden");
  document.getElementById("poDate").value = o ? o.order_date || "" : isoDate(new Date());
  document.getElementById("poDue").value = o ? o.due_date || "" : "";
  document.getElementById("poRemarks").value = o ? o.remarks || "" : "";
  document.getElementById("poRush").checked = !!(o && o.is_rush);
  document.getElementById("poFrame").checked = !!(o && o.needs_new_frame);
  document.getElementById("poPaid").checked = !!(o && o.is_paid);
  // empty on a new order: whoever is logged in is often not the one who took
  // it, so nothing is guessed
  document.getElementById("poPlacedBy").innerHTML = personOptionsHtml(o ? o.placed_by || "" : "");

  document.getElementById("poTitle").textContent = !o
    ? "New print order"
    : o.is_draft ? "Edit draft order" : "Edit print order";
  document.getElementById("poSubtitle").textContent = !o
    ? "Client, cups, and anything the sheet used to hold."
    : o.is_draft
    ? "Still a draft - finalize it once the client confirms."
    : "Add, change or remove cups. Lines already printed keep their status.";
  // new: Save as draft + Save order. Editing a draft: Save changes (stays
  // a draft) + Finalize order. Editing a finalized order: Save changes.
  document.getElementById("poDraft").classList.toggle("hidden", !!o);
  document.getElementById("poSave").textContent = o ? "Save changes" : "Save order";
  document.getElementById("poFinalize").classList.toggle("hidden", !(o && o.is_draft));

  const body = document.getElementById("poItems");
  body.innerHTML = "";
  if (o && o.items.length) o.items.forEach((i) => body.appendChild(poItemRow(i)));
  else body.appendChild(poItemRow());

  // suggest the inks already on the board rather than making them be typed
  // from memory
  const inks = [...new Set(printOrders.flatMap((o) => o.items.map((i) => i.ink_color)).filter(Boolean))].sort();
  let inkList = document.getElementById("poInkList");
  if (!inkList) {
    inkList = document.createElement("datalist");
    inkList.id = "poInkList";
    document.body.appendChild(inkList);
  }
  inkList.innerHTML = inks.map((i) => `<option value="${escapeHtml(i)}"></option>`).join("");


  const modal = document.getElementById("printOrderModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  if (!o) document.getElementById("poClient").focus();
}

function closePrintOrderForm() {
  const modal = document.getElementById("printOrderModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

// draft: true saves it as not finalized yet, false finalizes it. Left out
// when editing, so an order stays whatever it already was.
async function savePrintOrder({ draft } = {}) {
  const cat = printCatalogue || { cups: [], lids: [] };
  const items = [...document.querySelectorAll("#poItems tr")]
    .map((tr) => {
      // an option added for a cup or lid no longer on the price list isn't
      // in the catalogue, so its label comes off the option itself
      const cupSel = tr.querySelector(".po-cup");
      const lidSel = tr.querySelector(".po-lid");
      const cupId = cupSel.value ? Number(cupSel.value) : null;
      const lidId = lidSel.value ? Number(lidSel.value) : null;
      const cup = cat.cups.find((c) => c.id === cupId);
      // a lid split replaces the single lid: the first lid stands in for the
      // line's own lid and the whole list goes along
      const lids = tr.poGetLids ? tr.poGetLids() : null;
      const lidIdUsed = lids ? lids[0].lid_product_id : lidId;
      const lid = cat.lids.find((l) => l.id === lidIdUsed);
      return {
        id: tr.dataset.itemId ? Number(tr.dataset.itemId) : undefined,
        product_id: cupId,
        lid_product_id: lidIdUsed,
        lids: lids || undefined,
        label: cup ? cup.label : cupId ? cupSel.selectedOptions[0].textContent : "",
        lid: lid ? lid.family : lids ? lids[0].lid : lidId ? lidSel.selectedOptions[0].textContent : "",
        // ink is per line: one order can print different colours on
        // different cups
        ink: tr.querySelector(".po-ink").value.trim(),
        // whichever control is live for this cup - the dropdown for
        // Double Wall's fixed list, free text for everything else
        cup_color: (tr.querySelector(".po-cup-colour").value || tr.querySelector(".po-cup-colour-text").value).trim(),
        quantity: Number(tr.querySelector(".po-qty").value || 0),
      };
    })
    // an existing line the sheet import never matched to a cup has no
    // product, but it is still a line - keep it
    .filter((i) => i.product_id || i.id);

  const editing = poEditing;
  const asDraft = draft === undefined ? !!(editing && editing.is_draft) : draft;

  // Who took the order is required - new orders, drafts, and any order that
  // already names someone. (An old finished order that never had a name can
  // still be edited without one; the server applies the same rule.)
  const placedSel = document.getElementById("poPlacedBy");
  placedSel.classList.remove("po-invalid");
  const placedRequired = !editing || !!editing.placed_by || !!editing.is_draft;
  if (placedRequired && !placedSel.value) {
    placedSel.classList.add("po-invalid");
    placedSel.focus();
    alert("Pick who placed this order.");
    return;
  }

  // A lid split can cover fewer cups than the line (dine-in takes no lid) but
  // never more, draft or not
  for (const tr of document.querySelectorAll("#poItems tr")) {
    const lids = tr.poGetLids && tr.poGetLids();
    if (!lids) continue;
    const total = Number(tr.querySelector(".po-qty").value || 0);
    const ids = lids.map((l) => l.lid_product_id);
    let problem = "";
    if (lids.some((l) => !l.lid_product_id)) problem = "Pick a lid for every row of the lid split, or remove the empty one.";
    else if (new Set(ids).size !== ids.length) problem = "The same lid is in the split twice - combine them into one row.";
    else if (lids.some((l) => l.quantity <= 0)) problem = "Every lid in the split needs a quantity.";
    else if (lids.reduce((n, l) => n + l.quantity, 0) > total) {
      problem = `The lids add up to ${lids.reduce((n, l) => n + l.quantity, 0).toLocaleString("en-PH")} but the line is only ${total.toLocaleString("en-PH")} cups.`;
    }
    if (problem) {
      tr.querySelector(".po-lid-split").classList.add("po-invalid");
      alert(problem);
      return;
    }
  }

  // A draft can be saved half-filled; a finalized order needs its cups, the
  // print colour and a quantity on every line (the lid stays optional).
  document.querySelectorAll("#poItems .po-invalid").forEach((el) => el.classList.remove("po-invalid"));
  if (!asDraft) {
    let firstBad = null;
    document.querySelectorAll("#poItems tr").forEach((tr) => {
      const cupSel = tr.querySelector(".po-cup");
      const ink = tr.querySelector(".po-ink");
      const qty = tr.querySelector(".po-qty");
      const untouched = !tr.dataset.itemId && !cupSel.value && !ink.value.trim() && !Number(qty.value);
      if (untouched) return;
      [
        [cupSel, !cupSel.value && !tr.dataset.itemId],
        [ink, !ink.value.trim()],
        [qty, !(Number(qty.value) > 0)],
      ].forEach(([el, bad]) => {
        if (!bad) return;
        el.classList.add("po-invalid");
        firstBad = firstBad || el;
      });
    });
    if (!items.length) {
      const first = document.querySelector("#poItems .po-cup");
      if (first) first.classList.add("po-invalid");
      firstBad = first;
    }
    if (firstBad) {
      firstBad.focus();
      alert("Every cup line needs a cup, a color and a quantity before the order can be finalized. Use Save as draft if it isn't ready yet.");
      return;
    }
  }

  if (!items.length) {
    alert("Pick a cup on at least one line before saving.");
    return;
  }

  const removed = editing ? editing.items.filter((i) => !items.some((x) => x.id === i.id)) : [];
  if (removed.length) {
    const ok = await confirmDialog(
      removed.map((i) => `${i.label || "Cup"} · ${Number(i.quantity).toLocaleString("en-PH")} cups`).join(", "),
      { title: `Remove ${removed.length} cup line${removed.length === 1 ? "" : "s"} from this order?`, confirmLabel: "Remove" }
    );
    if (!ok) return;
  }

  const res = await fetch(editing ? `/api/print/orders/${editing.id}/edit` : "/api/print/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      is_draft: asDraft,
      client: document.getElementById("poClient").value.trim(),
      order_date: document.getElementById("poDate").value,
      due_date: document.getElementById("poDue").value,
      is_rush: document.getElementById("poRush").checked,
      needs_new_frame: document.getElementById("poFrame").checked,
      is_paid: document.getElementById("poPaid").checked,
      placed_by: document.getElementById("poPlacedBy").value,
      remarks: document.getElementById("poRemarks").value,
      items,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    alert(data.message || "Could not save that order.");
    return;
  }
  poEditing = null;
  closePrintOrderForm();
  await loadPrintClients();
  // Board, Status and Cup Prints all share this one form now (each has
  // its own "+ New order" button) - refresh every one that exists,
  // rather than only the Board's own, or the new order won't show up
  // without switching tabs away and back
  refreshAllPrintViews();
}

async function loadPrintClients() {
  const res = await fetch("/api/print/clients");
  if (!res.ok) return;
  const data = await res.json();
  printClients = data.clients;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

// printOrderModal, not tabPrintBtn: this block also wires the new-order
// form itself (poCancel, poSave, poAddRow, the client combobox) and the
// client drawer, both shared with Status and Cup Prints now - gating the
// whole thing on the archived Board's tab button meant Cancel, Save,
// "+ Add another cup" and the client dropdown silently never got wired
// up at all, board archived or not. The Board-only bits above (view
// chips, group/sort/cols, field toggles) stay in this same block - their
// elements are still in the archived markup, so wiring them costs
// nothing; nothing can click them.
if (document.getElementById("printOrderModal")) {
  document.querySelectorAll("#printViews .print-view-btn").forEach((b) => {
    b.classList.toggle("active-print-view", b.dataset.view === printState.view);
    b.addEventListener("click", () => {
      document.querySelectorAll("#printViews .print-view-btn").forEach((x) => x.classList.remove("active-print-view"));
      b.classList.add("active-print-view");
      printState.view = b.dataset.view;
      savePrintPrefs();
      loadPrintQueue();
    });
  });

  [["printGroup", "group"], ["printSort", "sort"], ["printCols", "cols"]].forEach(([id, key]) => {
    const sel = document.getElementById(id);
    sel.value = printState[key];
    sel.addEventListener("change", () => {
      printState[key] = sel.value;
      savePrintPrefs();
      renderPrintBoard();
    });
  });

  document.getElementById("printSearch").addEventListener("input", renderPrintBoard);

  // Group / sort / layout are settings, not daily controls - they stay out
  // of the way until asked for, and the board remembers if you like them
  // open.
  const controls = document.getElementById("printControls");
  const controlsBtn = document.getElementById("printControlsBtn");
  const applyControlsVisibility = () => {
    controls.classList.toggle("hidden", !printState.showControls);
    controlsBtn.classList.toggle("bg-blue-50", printState.showControls);
    controlsBtn.classList.toggle("border-blue-200", printState.showControls);
    controlsBtn.classList.toggle("text-brand-blue", printState.showControls);
  };
  controlsBtn.addEventListener("click", () => {
    printState.showControls = !printState.showControls;
    if (!printState.showControls) document.getElementById("printCustomize").classList.add("hidden");
    savePrintPrefs();
    applyControlsVisibility();
  });
  applyControlsVisibility();

  const czBtn = document.getElementById("printCzBtn");
  czBtn.addEventListener("click", () => {
    document.getElementById("printCustomize").classList.toggle("hidden");
  });

  document.querySelectorAll("#printFieldToggles .print-toggle").forEach((t) => {
    const field = t.dataset.f;
    t.classList.toggle("active-print-toggle", !!printState.fields[field]);
    t.addEventListener("click", () => {
      printState.fields[field] = !printState.fields[field];
      t.classList.toggle("active-print-toggle", printState.fields[field]);
      savePrintPrefs();
      renderPrintBoard();
    });
  });

  document.getElementById("printNewBtn").addEventListener("click", openPrintOrderForm);
  document.getElementById("poCancel").addEventListener("click", closePrintOrderForm);
  document.getElementById("poSave").addEventListener("click", () => savePrintOrder({ draft: poEditing ? undefined : false }));
  document.getElementById("poDraft").addEventListener("click", () => savePrintOrder({ draft: true }));
  document.getElementById("poFinalize").addEventListener("click", () => savePrintOrder({ draft: false }));
  document.getElementById("poAddRow").addEventListener("click", () => {
    document.getElementById("poItems").appendChild(poItemRow());
  });

  const poClientInput = document.getElementById("poClient");
  // suggestions appear only once something is typed, never just on focus
  poClientInput.addEventListener("input", () =>
    poClientInput.value.trim() ? renderPoClientDropdown() : document.getElementById("poClientDropdown").classList.add("hidden")
  );
  poClientInput.addEventListener("blur", () => {
    // a short delay so a mousedown pick (which preventDefaults) still
    // lands before the list disappears out from under it
    setTimeout(() => document.getElementById("poClientDropdown").classList.add("hidden"), 120);
  });
  poClientInput.addEventListener("keydown", (e) => {
    const drop = document.getElementById("poClientDropdown");
    if (drop.classList.contains("hidden")) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      movePoClientActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      movePoClientActive(-1);
    } else if (e.key === "Enter" && poClientActiveIndex >= 0) {
      e.preventDefault();
      const opts = [...drop.querySelectorAll(".po-client-opt")];
      pickPoClient(opts[poClientActiveIndex].dataset.name);
    } else if (e.key === "Escape") {
      drop.classList.add("hidden");
    }
  });

  document.getElementById("printDrawerClose").addEventListener("click", closePrintDrawer);
  document.getElementById("printScrim").addEventListener("click", closePrintDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closePrintDrawer();
      closePrintOrderForm();
    }
  });

  loadPrintClients();
}


// ---------------------------------------------------------------------------
// Admin app - Collections, Expenses, Inventory, Notes. Back-office
// record-keeping that isn't payroll and isn't a print job. Guarded on
// collectionsView existing at all: unlike Cup Printing (whose shared modals
// - printOrderModal, printDrawer - are always rendered regardless of
// has_cup_printing_app), every element this section touches lives inside
// the has_office_app-gated markup, so none of it can assume it's there.
if (document.getElementById("collectionsView")) {

// Collections - a real Purchase Order ledger per client, entered by hand
// (this replaces one Google Sheet per client). Deliberately independent of
// print_orders/print_order_items: a PO is what was actually invoiced, which
// is not the same number as the internal job-tracking totals Cup Printing
// keeps. Only clients with at least one PO show up here.
let collectionsClients = [];
let collectionsPOs = [];
let collectionsQuery = "";
let collectionsViewMode = "flat"; // "flat" (one row per PO, default) or "grouped" (one row per client)
let collectionsFilterMode = "all"; // "all" | "outstanding" | "paid"

async function loadCollections() {
  const body = document.getElementById("collectionsBody");
  try {
    const [clientsRes, posRes] = await Promise.all([
      fetch("/api/office/purchase-orders/clients"),
      fetch("/api/office/purchase-orders"),
    ]);
    if (!clientsRes.ok || !posRes.ok) throw new Error("Could not load collections.");
    collectionsClients = (await clientsRes.json()).clients;
    collectionsPOs = (await posRes.json()).pos;
  } catch (err) {
    body.innerHTML = `<tr><td class="text-sm text-gray-500 py-6 text-center">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  renderCollections();
}

function collectionsPassesFilter(balance) {
  if (collectionsFilterMode === "outstanding") return balance > 0;
  if (collectionsFilterMode === "paid") return balance <= 0;
  return true;
}

// ---- Collections dashboard -------------------------------------------------
// Everything below works off collectionsPOs (the flat PO list, with each
// PO's terms, due date and payments), so it always agrees with the table.

function addDaysISO(iso, days) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + days);
  return isoDate(d);
}
function daysBetweenISO(fromIso, toIso) {
  return Math.round((new Date(toIso + "T00:00:00") - new Date(fromIso + "T00:00:00")) / 86400000);
}

// Where an unpaid PO stands against its due date. null for a paid PO or one
// with no terms (entered before terms existed), which has no due date.
function poDueState(po, todayIso) {
  if (po.balance <= 0 || !po.due_date) return null;
  const diff = daysBetweenISO(todayIso, po.due_date); // + = days left, - = days late
  if (diff < 0) return { kind: "overdue", days: -diff };
  if (diff <= 7) return { kind: "soon", days: diff };
  return { kind: "ok", days: diff };
}

function poDueHTML(po, withDate) {
  if (!po.due_date) return "";
  const date = printShortDate(po.due_date);
  if (po.balance <= 0) return `<span class="text-gray-400">${withDate ? date : "paid"}</span>`;
  const st = poDueState(po, isoDate(new Date()));
  if (st.kind === "overdue") return `<span class="text-red-600 font-medium">${withDate ? date + " · " : ""}${st.days}d late</span>`;
  if (st.kind === "soon") return `<span class="text-amber-600 font-medium">${withDate ? date + " · " : ""}${st.days === 0 ? "due today" : "in " + st.days + "d"}</span>`;
  return `<span class="text-gray-500">${date}</span>`;
}

function dashMoneyShort(n) {
  const abs = Math.abs(n);
  if (abs >= 1e6) return "₱" + (n / 1e6).toFixed(abs >= 1e7 ? 0 : 1) + "M";
  if (abs >= 1e3) return "₱" + (n / 1e3).toFixed(abs >= 1e5 ? 0 : 1) + "k";
  return "₱" + Math.round(n);
}

function renderCollectionsDashboard() {
  const host = document.getElementById("collectionsDashboard");
  if (!host) return;
  if (collectionsDashHidden || !collectionsPOs.length) {
    host.innerHTML = "";
    return;
  }
  const today = isoDate(new Date());
  const open = collectionsPOs.filter((po) => po.balance > 0);

  // --- headline numbers
  const invoiced = collectionsPOs.reduce((n, po) => n + po.amount, 0);
  const collected = collectionsPOs.reduce((n, po) => n + po.collected, 0);
  const outstanding = open.reduce((n, po) => n + po.balance, 0);
  const rate = invoiced ? Math.round((collected / invoiced) * 100) : 0;
  const withState = open.map((po) => ({ po, st: poDueState(po, today) }));
  const overdue = withState.filter((x) => x.st && x.st.kind === "overdue");
  const soon = withState.filter((x) => x.st && x.st.kind === "soon");
  const overdueAmt = overdue.reduce((n, x) => n + x.po.balance, 0);
  const soonAmt = soon.reduce((n, x) => n + x.po.balance, 0);

  const tile = (label, value, sub, tone) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0">
      <p class="text-[10px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="text-xl font-semibold mt-0.5 truncate ${tone || "text-gray-900"}">${value}</p>
      <p class="text-[11px] text-gray-500 mt-0.5 truncate">${sub}</p>
    </div>`;
  const tiles = [
    tile("Invoiced", printMoney(invoiced), `${collectionsPOs.length} purchase order${collectionsPOs.length === 1 ? "" : "s"}`),
    tile("Collected", printMoney(collected), `${rate}% of invoiced`),
    tile("Outstanding", printMoney(outstanding), `${open.length} unpaid PO${open.length === 1 ? "" : "s"}`, outstanding > 0 ? "text-gray-900" : "text-gray-400"),
    tile("Overdue", printMoney(overdueAmt), overdue.length ? `${overdue.length} PO${overdue.length === 1 ? "" : "s"} past due` : "Nothing past due", overdueAmt > 0 ? "text-red-600" : "text-gray-400"),
    tile("Due in 7 days", printMoney(soonAmt), soon.length ? `${soon.length} PO${soon.length === 1 ? "" : "s"} coming up` : "Nothing due this week", soonAmt > 0 ? "text-amber-600" : "text-gray-400"),
  ].join("");

  // --- aging of what is still owed
  const buckets = [
    { key: "ok", label: "Not yet due", color: "#9ca3af", sum: 0, n: 0 },
    { key: "d30", label: "1–30 days late", color: "#f59e0b", sum: 0, n: 0 },
    { key: "d60", label: "31–60 days late", color: "#ea580c", sum: 0, n: 0 },
    { key: "d61", label: "Over 60 days late", color: "#dc2626", sum: 0, n: 0 },
    { key: "none", label: "No terms set", color: "#d1d5db", sum: 0, n: 0 },
  ];
  const bucketOf = (k) => buckets.find((b) => b.key === k);
  withState.forEach(({ po, st }) => {
    let b;
    if (!st) b = bucketOf(po.due_date ? "ok" : "none");
    else if (st.kind !== "overdue") b = bucketOf("ok");
    else b = bucketOf(st.days <= 30 ? "d30" : st.days <= 60 ? "d60" : "d61");
    b.sum += po.balance;
    b.n += 1;
  });
  const maxBucket = Math.max(...buckets.map((b) => b.sum), 1);
  const aging = outstanding > 0
    ? buckets
        .filter((b) => b.n > 0 || b.key !== "none")
        .map(
          (b) => `
      <div class="flex items-center gap-3 text-xs py-1" title="${b.label}: ${printMoney(b.sum)} across ${b.n} PO${b.n === 1 ? "" : "s"}">
        <span class="w-32 shrink-0 text-gray-600">${b.label}</span>
        <div class="flex-1 h-4 bg-gray-50 rounded-sm overflow-hidden"><div style="width:${(b.sum / maxBucket) * 100}%;background:${b.color};height:100%;border-radius:0 4px 4px 0"></div></div>
        <span class="w-24 shrink-0 text-right font-medium text-gray-800">${printMoney(b.sum)}</span>
        <span class="w-14 shrink-0 text-right text-gray-400 whitespace-nowrap">${b.n} PO${b.n === 1 ? "" : "s"}</span>
      </div>`
        )
        .join("")
    : `<p class="text-sm text-gray-400 py-6 text-center">Everything has been collected.</p>`;

  // --- invoiced vs collected, last 6 months
  const months = [];
  const now = new Date();
  for (let k = 5; k >= 0; k--) {
    const d = new Date(now.getFullYear(), now.getMonth() - k, 1);
    months.push({ key: isoDate(d).slice(0, 7), label: d.toLocaleString("en-PH", { month: "short" }), inv: 0, col: 0 });
  }
  collectionsPOs.forEach((po) => {
    const m = months.find((x) => x.key === (po.po_date || "").slice(0, 7));
    if (m) m.inv += po.amount;
    (po.payments || []).forEach((p) => {
      const pm = months.find((x) => x.key === p.paid_date.slice(0, 7));
      if (pm) pm.col += p.amount;
    });
  });
  const maxMonth = Math.max(...months.map((m) => Math.max(m.inv, m.col)), 1);
  const BAR_H = 110;
  const chart = months
    .map(
      (m) => `
      <div class="flex-1 min-w-0 flex flex-col items-center gap-1" title="${m.label}: ${printMoney(m.inv)} invoiced, ${printMoney(m.col)} collected">
        <div class="relative w-full flex-1" style="min-height:${BAR_H}px">
          <div class="absolute inset-0 flex items-end gap-[2px] justify-center">
            <div style="width:40%;max-width:22px;height:${(m.inv / maxMonth) * 100}%;min-height:${m.inv ? 2 : 0}px;background:#1e3a8a;border-radius:4px 4px 0 0"></div>
            <div style="width:40%;max-width:22px;height:${(m.col / maxMonth) * 100}%;min-height:${m.col ? 2 : 0}px;background:#16a34a;border-radius:4px 4px 0 0"></div>
          </div>
        </div>
        <span class="text-[10px] text-gray-500">${m.label}</span>
        <span class="text-[10px] text-gray-400 leading-none">${m.inv ? dashMoneyShort(m.inv) : ""}</span>
      </div>`
    )
    .join("");

  // --- how clients actually pay
  const paidWithTerms = collectionsPOs.filter((po) => po.balance <= 0 && po.due_date && po.last_paid_date);
  const onTime = paidWithTerms.filter((po) => po.last_paid_date <= po.due_date).length;
  const onTimeRate = paidWithTerms.length ? Math.round((onTime / paidWithTerms.length) * 100) : null;
  const avgDays = paidWithTerms.length
    ? Math.round(paidWithTerms.reduce((n, po) => n + daysBetweenISO(po.po_date, po.last_paid_date), 0) / paidWithTerms.length)
    : null;
  const avgTerms = paidWithTerms.length
    ? Math.round(paidWithTerms.reduce((n, po) => n + po.terms_days, 0) / paidWithTerms.length)
    : null;
  const behaviour = paidWithTerms.length
    ? `<div class="grid grid-cols-3 gap-2 text-center mb-3">
         <div class="bg-gray-50 rounded-lg py-2"><p class="text-lg font-semibold ${onTimeRate >= 70 ? "text-green-700" : onTimeRate >= 40 ? "text-amber-600" : "text-red-600"}">${onTimeRate}%</p><p class="text-[10px] uppercase tracking-wide text-gray-400">Paid on time</p></div>
         <div class="bg-gray-50 rounded-lg py-2"><p class="text-lg font-semibold text-gray-900">${avgDays}d</p><p class="text-[10px] uppercase tracking-wide text-gray-400">Avg days to pay</p></div>
         <div class="bg-gray-50 rounded-lg py-2"><p class="text-lg font-semibold text-gray-900">${avgTerms}d</p><p class="text-[10px] uppercase tracking-wide text-gray-400">Avg terms given</p></div>
       </div>`
    : `<p class="text-xs text-gray-400 mb-3">Payment habits show up here once POs with terms have been paid off.</p>`;

  // top balances by client, with how much of it is already late
  const lateByClient = {};
  overdue.forEach((x) => (lateByClient[x.po.client_id] = (lateByClient[x.po.client_id] || 0) + x.po.balance));
  const top = collectionsClients.filter((c) => c.balance > 0).sort((a, b) => b.balance - a.balance).slice(0, 5);
  const maxTop = Math.max(...top.map((c) => c.balance), 1);
  const topRows = top.length
    ? top
        .map((c) => {
          const late = lateByClient[c.id] || 0;
          return `
      <div class="flex items-center gap-2 text-xs py-1 cursor-pointer hover:bg-gray-50 rounded" data-dash-client="${c.id}" title="${escapeHtml(c.name)}: ${printMoney(c.balance)} owed${late ? ", " + printMoney(late) + " of it overdue" : ""}">
        <span class="w-28 shrink-0 truncate text-gray-700">${escapeHtml(c.name)}</span>
        <div class="flex-1 h-3 bg-gray-50 rounded-sm overflow-hidden flex">
          <div style="width:${((c.balance - late) / maxTop) * 100}%;background:#9ca3af;height:100%"></div>
          <div style="width:${(late / maxTop) * 100}%;background:#dc2626;height:100%"></div>
        </div>
        <span class="w-20 shrink-0 text-right font-medium text-gray-800">${printMoney(c.balance)}</span>
      </div>`;
        })
        .join("")
    : `<p class="text-sm text-gray-400 py-3 text-center">No balances outstanding.</p>`;

  // --- what to chase first: most overdue, then soonest due
  const urgent = [...withState]
    .filter((x) => x.st && x.st.kind !== "ok")
    .sort((a, b) => (a.st.kind === b.st.kind ? (a.st.kind === "overdue" ? b.st.days - a.st.days : a.st.days - b.st.days) : a.st.kind === "overdue" ? -1 : 1))
    .slice(0, 6);
  const urgentRows = urgent.length
    ? urgent
        .map(
          ({ po }) => `
      <tr class="cursor-pointer hover:bg-gray-50" data-dash-client="${po.client_id}">
        <td class="py-1.5 pr-2 font-medium text-gray-900 truncate max-w-[9rem]">${escapeHtml(po.client_name)}</td>
        <td class="py-1.5 pr-2 text-gray-400 whitespace-nowrap">${printShortDate(po.po_date)} · ${po.terms_days}d</td>
        <td class="py-1.5 pr-2 text-right whitespace-nowrap">${printMoney(po.balance)}</td>
        <td class="py-1.5 text-right whitespace-nowrap">${poDueHTML(po)}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="py-6 text-center text-gray-400">Nothing overdue or due this week.</td></tr>`;

  const card = (title, sub, body) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0 flex flex-col">
      <h4 class="text-sm font-semibold text-gray-900">${title}</h4>
      <p class="text-[11px] text-gray-400 mb-2">${sub}</p>
      <div class="flex-1 flex flex-col min-h-0">${body}</div>
    </div>`;

  host.innerHTML = `
    <div class="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-3">${tiles}</div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-3">
      ${card("Who owes what, and how late", "Unpaid balance by how far past its due date", aging)}
      ${card(
        "Invoiced vs collected",
        `<span class="inline-block w-2 h-2 rounded-sm align-middle" style="background:#1e3a8a"></span> Invoiced <span class="inline-block w-2 h-2 rounded-sm align-middle ml-2" style="background:#16a34a"></span> Collected · last 6 months`,
        `<div class="flex gap-1 pt-1 flex-1">${chart}</div>`
      )}
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
      ${card("Chase these first", "Most overdue, then due in the next 7 days", `<table class="w-full text-xs"><tbody class="divide-y divide-gray-100">${urgentRows}</tbody></table>`)}
      ${card("How clients pay", "Based on POs that have been paid off · red = already overdue", behaviour + topRows)}
    </div>`;

  host.querySelectorAll("[data-dash-client]").forEach((el) => {
    el.addEventListener("click", () => openCollectionsClient(el.dataset.dashClient));
  });
}

let collectionsDashHidden = false;
try {
  collectionsDashHidden = localStorage.getItem("collectionsDashHidden") === "1";
} catch (e) {}
{
  const btn = document.getElementById("collectionsDashToggle");
  btn.textContent = collectionsDashHidden ? "Show dashboard" : "Hide dashboard";
  btn.addEventListener("click", () => {
    collectionsDashHidden = !collectionsDashHidden;
    try {
      localStorage.setItem("collectionsDashHidden", collectionsDashHidden ? "1" : "0");
    } catch (e) {}
    btn.textContent = collectionsDashHidden ? "Show dashboard" : "Hide dashboard";
    renderCollectionsDashboard();
  });
}

function renderCollectionsHead() {
  const headRow = document.getElementById("collectionsHeadRow");
  headRow.innerHTML =
    collectionsViewMode === "grouped"
      ? `<th class="text-left px-3 py-2">Client</th>
         <th class="text-right px-3 py-2">PO Count</th>
         <th class="text-right px-3 py-2">Invoiced</th>
         <th class="text-right px-3 py-2">Collected</th>
         <th class="text-right px-3 py-2">Balance</th>`
      : `<th class="text-left px-3 py-2">Date</th>
         <th class="text-left px-3 py-2">Client</th>
         <th class="text-right px-3 py-2">Amount</th>
         <th class="text-right px-3 py-2">Collected</th>
         <th class="text-right px-3 py-2">Balance</th>
         <th class="text-left px-3 py-2">Terms</th>
         <th class="text-left px-3 py-2">Due</th>
         <th class="text-left px-3 py-2">Paid Date</th>
         <th class="text-left px-3 py-2">Remarks</th>
         <th class="px-3 py-2"></th>`;
}

// Whether the drawer currently on screen belongs to this client - so an
// action taken from the flat list (which doesn't open the drawer) still
// refreshes it if it happens to already be open, without ever *opening*
// it as a side effect of adding a payment or deleting a PO.
function collectionsDrawerOpenFor(clientId) {
  const scrim = document.getElementById("collectionsScrim");
  return !scrim.classList.contains("hidden") && String(collectionsCurrentClientId) === String(clientId);
}

function renderCollections() {
  renderCollectionsHead();
  const body = document.getElementById("collectionsBody");
  const q = collectionsQuery.trim().toLowerCase();
  const colspan = collectionsViewMode === "grouped" ? 5 : 10;
  renderCollectionsDashboard();

  const outstanding = collectionsClients.filter((c) => c.balance > 0);
  const totalBalance = outstanding.reduce((n, c) => n + c.balance, 0);
  document.getElementById("collectionsSubtitle").textContent = outstanding.length
    ? `${printMoney(totalBalance)} outstanding across ${outstanding.length} client${outstanding.length === 1 ? "" : "s"}`
    : "Nothing outstanding.";

  if (collectionsViewMode === "grouped") {
    const rows = collectionsClients.filter(
      (c) => (!q || c.name.toLowerCase().includes(q)) && collectionsPassesFilter(c.balance)
    );
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="${colspan}" class="text-sm text-gray-400 py-6 text-center">${
        collectionsClients.length ? "Nothing matches that search or filter." : "No purchase orders yet - add one with “+ New PO”."
      }</td></tr>`;
      return;
    }
    body.innerHTML = rows
      .map(
        (c) => `
      <tr class="hover:bg-gray-50 cursor-pointer" data-client="${c.id}">
        <td class="px-3 py-2 font-medium text-gray-900">${escapeHtml(c.name)}</td>
        <td class="px-3 py-2 text-right text-gray-500">${c.po_count}</td>
        <td class="px-3 py-2 text-right">${printMoney(c.invoiced)}</td>
        <td class="px-3 py-2 text-right">${printMoney(c.collected)}</td>
        <td class="px-3 py-2 text-right ${c.balance > 0 ? "text-red-600 font-semibold" : "text-gray-400"}">${printMoney(c.balance)}</td>
      </tr>`
      )
      .join("");
  } else {
    const rows = collectionsPOs.filter(
      (po) => (!q || po.client_name.toLowerCase().includes(q)) && collectionsPassesFilter(po.balance)
    );
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="${colspan}" class="text-sm text-gray-400 py-6 text-center">${
        collectionsPOs.length ? "Nothing matches that search or filter." : "No purchase orders yet - add one with “+ New PO”."
      }</td></tr>`;
      return;
    }
    body.innerHTML = rows
      .map(
        (po) => `
      <tr class="hover:bg-gray-50">
        <td class="px-3 py-2 text-gray-500 whitespace-nowrap cursor-pointer hover:underline" data-open="${po.client_id}">${printShortDate(po.po_date)}</td>
        <td class="px-3 py-2 font-medium text-gray-900 cursor-pointer hover:underline" data-open="${po.client_id}">${escapeHtml(po.client_name)}</td>
        <td class="px-3 py-2 text-right">${printMoney(po.amount)}</td>
        <td class="px-3 py-2 text-right">${printMoney(po.collected)}</td>
        <td class="px-3 py-2 text-right ${po.balance > 0 ? "text-red-600 font-semibold" : "text-gray-400"}">${printMoney(po.balance)}</td>
        <td class="px-3 py-2 text-gray-500 whitespace-nowrap">${po.terms_days ? po.terms_days + " days" : "No terms"}</td>
        <td class="px-3 py-2 whitespace-nowrap">${po.terms_days ? poDueHTML(po, true) : `<span class="text-gray-300">—</span>`}</td>
        <td class="px-3 py-2 text-gray-500 whitespace-nowrap">${po.last_paid_date ? printShortDate(po.last_paid_date) : "—"}</td>
        <td class="px-3 py-2 text-gray-500">${escapeHtml(po.remarks || "—")}</td>
        <td class="px-3 py-2 text-right whitespace-nowrap">
          ${po.balance > 0 ? `<button type="button" class="po-list-payment text-xs text-brand-blue hover:underline" data-po="${po.id}" data-client="${po.client_id}">+ Payment</button>` : ""}
          <button type="button" class="po-list-delete text-gray-300 hover:text-red-600 ml-2" data-po="${po.id}" data-client="${po.client_id}" title="Delete PO" aria-label="Delete PO">&#10005;</button>
        </td>
      </tr>`
      )
      .join("");
  }

  body.querySelectorAll("tr[data-client]").forEach((row) => {
    row.addEventListener("click", () => openCollectionsClient(row.dataset.client));
  });
  body.querySelectorAll("[data-open]").forEach((el) => {
    el.addEventListener("click", () => openCollectionsClient(el.dataset.open));
  });
  body.querySelectorAll(".po-list-payment").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openPoPaymentModal(btn.dataset.po, btn.dataset.client);
    });
  });
  body.querySelectorAll(".po-list-delete").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!(await confirmDialog("Any payments logged against it are deleted too. This can't be undone.", { title: "Delete this purchase order?" }))) return;
      const res = await fetch(`/api/office/purchase-orders/${btn.dataset.po}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not delete that PO.");
        return;
      }
      if (collectionsDrawerOpenFor(btn.dataset.client)) await openCollectionsClient(btn.dataset.client);
      loadCollections();
    });
  });
}

function setCollectionsView(mode) {
  collectionsViewMode = mode;
  const grouped = document.getElementById("collectionsViewGrouped");
  const flat = document.getElementById("collectionsViewFlat");
  grouped.classList.toggle("bg-brand-blue", mode === "grouped");
  grouped.classList.toggle("text-white", mode === "grouped");
  grouped.classList.toggle("bg-white", mode !== "grouped");
  grouped.classList.toggle("text-gray-600", mode !== "grouped");
  flat.classList.toggle("bg-brand-blue", mode === "flat");
  flat.classList.toggle("text-white", mode === "flat");
  flat.classList.toggle("bg-white", mode !== "flat");
  flat.classList.toggle("text-gray-600", mode !== "flat");
  renderCollections();
}

document.getElementById("collectionsViewGrouped").addEventListener("click", () => setCollectionsView("grouped"));
document.getElementById("collectionsViewFlat").addEventListener("click", () => setCollectionsView("flat"));
document.getElementById("collectionsFilter").addEventListener("change", (e) => {
  collectionsFilterMode = e.target.value;
  renderCollections();
});
document.getElementById("collectionsSearch").addEventListener("input", (e) => {
  collectionsQuery = e.target.value;
  renderCollections();
});

let collectionsCurrentClientId = null;

async function openCollectionsClient(clientId) {
  const scrim = document.getElementById("collectionsScrim");
  const drawer = document.getElementById("collectionsDrawer");
  const bodyEl = document.getElementById("collectionsDrawerBody");
  bodyEl.innerHTML = `<p class="text-sm text-gray-400 text-center py-8">Loading…</p>`;
  scrim.classList.remove("hidden");
  drawer.classList.remove("translate-x-full");
  collectionsCurrentClientId = clientId;

  const res = await fetch(`/api/office/purchase-orders/clients/${clientId}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    bodyEl.innerHTML = `<p class="text-sm text-red-600 text-center py-8">${escapeHtml(err.message || "Could not load this client.")}</p>`;
    return;
  }
  const data = await res.json();

  document.getElementById("collectionsDrawerName").textContent = data.client.name;
  document.getElementById("collectionsDrawerSub").textContent =
    `${printMoney(data.totals.invoiced)} invoiced · ${printMoney(data.totals.collected)} collected`;

  renderCollectionsDrawerBody(data);
}

function poStatusHTML(po) {
  if (po.balance <= 0) return `<span class="text-green-700 font-medium">Paid</span>`;
  if (po.collected > 0) return `<span class="text-amber-600">${printMoney(po.collected)} of ${printMoney(po.amount)}</span>`;
  return `<span class="text-red-600">Not paid</span>`;
}

function renderCollectionsDrawerBody(data) {
  const bodyEl = document.getElementById("collectionsDrawerBody");
  const balanceClass = data.totals.balance > 0 ? "text-red-600" : "text-gray-900";

  const poRows = data.pos.length
    ? data.pos
        .map((po) => {
          const open = poPaymentsOpen.has(po.id) && po.payments.length;
          const caret = po.payments.length
            ? `<button type="button" class="po-pay-toggle text-gray-400 hover:text-brand-blue mr-1" data-po="${po.id}" aria-label="${open ? "Hide" : "Show"} payments" title="${po.payments.length} payment${po.payments.length === 1 ? "" : "s"}">${open ? "&#9662;" : "&#9656;"}</button>`
            : `<span class="inline-block w-3 mr-1"></span>`;
          const payRows = open
            ? po.payments
                .map(
                  (p) => `
      <tr class="bg-gray-50" data-pay="${p.id}">
        <td class="py-1 pl-4 pr-2 text-xs text-gray-500 whitespace-nowrap">&#8627; ${printShortDate(p.paid_date)}</td>
        <td class="py-1 pr-2 text-right text-xs">${printMoney(p.amount)}</td>
        <td class="py-1 pr-2 text-xs text-gray-400 text-right">paid</td>
        <td class="py-1 pr-2 text-xs text-gray-500">${escapeHtml(p.note || "—")}</td>
        <td class="py-1 text-right whitespace-nowrap">
          <button type="button" class="pay-edit text-xs text-brand-blue hover:underline" data-pay="${p.id}" data-po="${po.id}">Edit</button>
          <button type="button" class="pay-delete text-gray-300 hover:text-red-600 ml-2" data-pay="${p.id}" aria-label="Delete payment">&#10005;</button>
        </td>
      </tr>`
                )
                .join("")
            : "";
          return `
      <tr data-po="${po.id}">
        <td class="py-1.5 pr-2 text-gray-500 whitespace-nowrap">${caret}${printShortDate(po.po_date)}${
          po.terms_days ? `<span class="block text-[10px] text-gray-400 pl-4">${po.terms_days}d · ${poDueHTML(po)}</span>` : ""
        }</td>
        <td class="py-1.5 pr-2 text-right">${printMoney(po.amount)}</td>
        <td class="py-1.5 pr-2 text-right whitespace-nowrap">${poStatusHTML(po)}</td>
        <td class="py-1.5 pr-2 text-gray-500">${escapeHtml(po.remarks || "—")}</td>
        <td class="py-1.5 text-right whitespace-nowrap">
          ${po.balance > 0 ? `<button type="button" class="po-add-payment text-xs text-brand-blue hover:underline" data-po="${po.id}">+ payment</button>` : ""}
          <button type="button" class="po-delete text-gray-300 hover:text-red-600 ml-2" data-po="${po.id}" aria-label="Delete PO">&#10005;</button>
        </td>
      </tr>${payRows}`;
        })
        .join("")
    : `<tr><td colspan="5" class="py-3 text-gray-400 text-center">No purchase orders yet.</td></tr>`;

  bodyEl.innerHTML = `
    <div class="grid grid-cols-3 gap-2 text-center">
      <div class="border border-gray-200 rounded-lg py-2">
        <p class="text-[10px] uppercase tracking-wide text-gray-400">Invoiced</p>
        <p class="font-semibold">${printMoney(data.totals.invoiced)}</p>
      </div>
      <div class="border border-gray-200 rounded-lg py-2">
        <p class="text-[10px] uppercase tracking-wide text-gray-400">Collected</p>
        <p class="font-semibold">${printMoney(data.totals.collected)}</p>
      </div>
      <div class="border border-gray-200 rounded-lg py-2">
        <p class="text-[10px] uppercase tracking-wide text-gray-400">Balance</p>
        <p class="font-semibold ${balanceClass}">${printMoney(data.totals.balance)}</p>
      </div>
    </div>

    <div>
      <h4 class="text-xs uppercase tracking-wide text-gray-400 font-mono mb-2">Add a PO</h4>
      <form id="drawerPoForm" class="flex flex-wrap gap-2 items-start">
        <input name="po_date" type="date" value="${isoDate(new Date())}" class="border border-gray-300 rounded-lg px-2 py-1.5 text-sm w-36" />
        <input name="amount" type="number" step="0.01" min="0.01" placeholder="Amount" required class="border border-gray-300 rounded-lg px-2 py-1.5 text-sm w-28" />
        <select name="terms_days" class="border border-gray-300 rounded-lg px-2 py-1.5 text-sm w-28">
          <option value="" selected>No terms</option>
          <option value="15">15 days</option>
          <option value="30">30 days</option>
          <option value="45">45 days</option>
          <option value="60">60 days</option>
        </select>
        <input name="remarks" type="text" placeholder="Remarks (optional)" class="border border-gray-300 rounded-lg px-2 py-1.5 text-sm flex-1 min-w-[8rem]" />
        <button type="submit" class="bg-brand-green text-white text-sm font-semibold px-3 py-1.5 rounded-lg hover:opacity-90 transition">Add</button>
      </form>
      <p id="drawerPoError" class="text-xs text-red-600 mt-1 hidden"></p>
    </div>

    <div>
      <h4 class="text-xs uppercase tracking-wide text-gray-400 font-mono mb-2">Purchase orders</h4>
      <table class="w-full text-sm"><tbody>${poRows}</tbody></table>
    </div>
  `;

  document.getElementById("drawerPoForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = document.getElementById("drawerPoError");
    errorEl.classList.add("hidden");
    const fd = new FormData(e.target);
    try {
      await postJSON("/api/office/purchase-orders", {
        client_id: data.client.id,
        po_date: fd.get("po_date"),
        amount: fd.get("amount"),
        terms_days: fd.get("terms_days"),
        remarks: fd.get("remarks"),
      });
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove("hidden");
      return;
    }
    await openCollectionsClient(data.client.id);
    loadCollections();
  });

  bodyEl.querySelectorAll(".po-add-payment").forEach((btn) => {
    btn.addEventListener("click", () => openPoPaymentModal(btn.dataset.po, data.client.id));
  });
  bodyEl.querySelectorAll(".po-pay-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.po);
      if (poPaymentsOpen.has(id)) poPaymentsOpen.delete(id);
      else poPaymentsOpen.add(id);
      renderCollectionsDrawerBody(data);
    });
  });
  bodyEl.querySelectorAll(".pay-edit").forEach((btn) => {
    btn.addEventListener("click", () => {
      const po = data.pos.find((x) => String(x.id) === btn.dataset.po);
      const pay = po && po.payments.find((x) => String(x.id) === btn.dataset.pay);
      if (pay) openPoPaymentModal(po.id, data.client.id, pay);
    });
  });
  bodyEl.querySelectorAll(".pay-delete").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!(await confirmDialog("The payment is removed and the balance goes back up.", { title: "Delete this payment?" }))) return;
      const res = await fetch(`/api/office/purchase-order-payments/${btn.dataset.pay}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not delete that payment.");
        return;
      }
      await openCollectionsClient(data.client.id);
      loadCollections();
    });
  });
  bodyEl.querySelectorAll(".po-delete").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!(await confirmDialog("Any payments logged against it are deleted too. This can't be undone.", { title: "Delete this purchase order?" }))) return;
      const res = await fetch(`/api/office/purchase-orders/${btn.dataset.po}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not delete that PO.");
        return;
      }
      await openCollectionsClient(data.client.id);
      loadCollections();
    });
  });
}

let poPaymentTarget = null; // { poId, clientId, paymentId? } for whichever "+ Payment" / Edit was clicked
const poPaymentsOpen = new Set(); // POs whose payments are showing in the client drawer

// With `payment`, the same form edits that payment instead of adding one
function openPoPaymentModal(poId, clientId, payment) {
  poPaymentTarget = { poId, clientId, paymentId: payment ? payment.id : null };
  document.getElementById("poPaymentTitle").textContent = payment ? "Edit payment" : "Log a payment";
  document.getElementById("poPaymentAmount").value = payment ? payment.amount : "";
  document.getElementById("poPaymentDate").value = payment ? payment.paid_date : isoDate(new Date());
  document.getElementById("poPaymentNote").value = payment ? payment.note || "" : "";
  document.getElementById("poPaymentError").classList.add("hidden");
  const modal = document.getElementById("poPaymentModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("poPaymentAmount").focus();
}

function closePoPaymentModal() {
  const modal = document.getElementById("poPaymentModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  poPaymentTarget = null;
}

async function savePoPayment() {
  if (!poPaymentTarget) return;
  const errorEl = document.getElementById("poPaymentError");
  errorEl.classList.add("hidden");
  const { poId, clientId, paymentId } = poPaymentTarget;
  try {
    await postJSON(paymentId ? `/api/office/purchase-order-payments/${paymentId}` : `/api/office/purchase-orders/${poId}/payments`, {
      amount: document.getElementById("poPaymentAmount").value,
      paid_date: document.getElementById("poPaymentDate").value,
      note: document.getElementById("poPaymentNote").value,
    });
    // a payment just added is worth seeing: open that PO's list
    if (!paymentId) poPaymentsOpen.add(Number(poId));
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  closePoPaymentModal();
  if (collectionsDrawerOpenFor(clientId)) await openCollectionsClient(clientId);
  loadCollections();
}

document.getElementById("poPaymentCancel").addEventListener("click", closePoPaymentModal);
document.getElementById("poPaymentSave").addEventListener("click", savePoPayment);

function closeCollectionsDrawer() {
  document.getElementById("collectionsScrim").classList.add("hidden");
  document.getElementById("collectionsDrawer").classList.add("translate-x-full");
}

document.getElementById("collectionsDrawerClose").addEventListener("click", closeCollectionsDrawer);
document.getElementById("collectionsScrim").addEventListener("click", closeCollectionsDrawer);

// "+ New PO" - the same client picker as the New Order form (poClientMatches
// / poClientAvatar / poClientHighlight, all keyed off the shared printClients
// array), including its "+ New client" row: typing a name nothing matches
// offers to create that client on save, same as a cup print order does.
let newPoClientActiveIndex = -1;

function renderNewPoClientDropdown() {
  const input = document.getElementById("newPoClient");
  const drop = document.getElementById("newPoClientDropdown");
  const trimmed = input.value.trim();
  const matches = poClientMatches(input.value);
  const exact = trimmed && matches.some((c) => c.name.toLowerCase() === trimmed.toLowerCase());

  if (!matches.length && !trimmed) {
    drop.innerHTML = `<p class="px-3 py-2 text-gray-400 italic">No clients yet - type a name to add one.</p>`;
    drop.classList.remove("hidden");
    return;
  }

  const rows = matches.map(
    (c) => `<button type="button" class="new-po-client-opt w-full flex items-center gap-2.5 text-left px-2.5 py-1.5 hover:bg-gray-50" data-name="${escapeHtml(c.name)}">
              ${poClientAvatar(c.name, c.logo_filename)}
              <span class="flex-1 min-w-0 truncate">${poClientHighlight(c.name, trimmed)}</span>
            </button>`
  );
  if (trimmed && !exact) {
    rows.push(
      `<button type="button" class="new-po-client-opt w-full flex items-center gap-2.5 text-left px-2.5 py-1.5 hover:bg-gray-50 text-brand-blue border-t border-gray-100" data-name="${escapeHtml(trimmed)}">
         <span class="w-6 h-6 rounded-full border border-dashed border-brand-blue/50 grid place-items-center shrink-0 text-xs leading-none">+</span>
         <span class="flex-1 min-w-0 truncate">New client &ldquo;${escapeHtml(trimmed)}&rdquo;</span>
       </button>`
    );
  }

  newPoClientActiveIndex = -1;
  drop.innerHTML = rows.join("");
  drop.classList.remove("hidden");

  drop.querySelectorAll(".new-po-client-opt").forEach((btn) => {
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      input.value = btn.dataset.name;
      drop.classList.add("hidden");
    });
  });
}

function moveNewPoClientActive(delta) {
  const opts = [...document.querySelectorAll("#newPoClientDropdown .new-po-client-opt")];
  if (!opts.length) return;
  newPoClientActiveIndex = (newPoClientActiveIndex + delta + opts.length) % opts.length;
  opts.forEach((o, i) => o.classList.toggle("bg-gray-100", i === newPoClientActiveIndex));
  opts[newPoClientActiveIndex].scrollIntoView({ block: "nearest" });
}

async function openNewPoModal() {
  await loadPrintClients();
  document.getElementById("newPoClient").value = "";
  document.getElementById("newPoDate").value = isoDate(new Date());
  document.getElementById("newPoAmount").value = "";
  document.getElementById("newPoTerms").value = "";
  document.getElementById("newPoDueHint").textContent = "No due date unless terms are picked.";
  document.getElementById("newPoRemarks").value = "";
  document.getElementById("newPoError").classList.add("hidden");
  document.getElementById("newPoClientDropdown").classList.add("hidden");
  const modal = document.getElementById("newPoModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("newPoClient").focus();
}

function closeNewPoModal() {
  const modal = document.getElementById("newPoModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function saveNewPo() {
  const errorEl = document.getElementById("newPoError");
  errorEl.classList.add("hidden");
  const name = document.getElementById("newPoClient").value.trim();
  if (!name) {
    errorEl.textContent = "Type a client's name.";
    errorEl.classList.remove("hidden");
    return;
  }
  let client = printClients.find((c) => c.name.toLowerCase() === name.toLowerCase());
  try {
    if (!client) {
      // an unknown name creates the client, same as a cup print order does
      const res = await fetch("/api/print/clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Could not add that client.");
      client = { id: data.id, name, order_count: 0 };
      printClients.push(client);
    }
    await postJSON("/api/office/purchase-orders", {
      client_id: client.id,
      po_date: document.getElementById("newPoDate").value,
      amount: document.getElementById("newPoAmount").value,
      terms_days: document.getElementById("newPoTerms").value,
      remarks: document.getElementById("newPoRemarks").value,
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  closeNewPoModal();
  loadCollections();
  if (String(collectionsCurrentClientId) === String(client.id)) openCollectionsClient(client.id);
}

// show the due date as soon as both the date and the terms are known
function updateNewPoDueHint() {
  const date = document.getElementById("newPoDate").value;
  const terms = Number(document.getElementById("newPoTerms").value);
  document.getElementById("newPoDueHint").textContent =
    date && terms ? `Due ${printShortDate(addDaysISO(date, terms))}` : "No due date unless terms are picked.";
}
document.getElementById("newPoTerms").addEventListener("change", updateNewPoDueHint);
document.getElementById("newPoDate").addEventListener("change", updateNewPoDueHint);
document.getElementById("newPoBtn").addEventListener("click", openNewPoModal);
document.getElementById("newPoCancel").addEventListener("click", closeNewPoModal);
document.getElementById("newPoSave").addEventListener("click", saveNewPo);

const newPoClientInput = document.getElementById("newPoClient");
newPoClientInput.addEventListener("input", () =>
  newPoClientInput.value.trim() ? renderNewPoClientDropdown() : document.getElementById("newPoClientDropdown").classList.add("hidden")
);
newPoClientInput.addEventListener("blur", () => {
  setTimeout(() => document.getElementById("newPoClientDropdown").classList.add("hidden"), 120);
});
newPoClientInput.addEventListener("keydown", (e) => {
  const drop = document.getElementById("newPoClientDropdown");
  if (drop.classList.contains("hidden")) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    moveNewPoClientActive(1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    moveNewPoClientActive(-1);
  } else if (e.key === "Enter" && newPoClientActiveIndex >= 0) {
    e.preventDefault();
    const opts = [...drop.querySelectorAll(".new-po-client-opt")];
    newPoClientInput.value = opts[newPoClientActiveIndex].dataset.name;
    drop.classList.add("hidden");
  } else if (e.key === "Escape") {
    drop.classList.add("hidden");
  }
});

// A generic click-to-edit cell shared by Expenses and Inventory: text until
// clicked, then an input in the same spot - the same interaction as
// print-edit, but posting to /api/office/... and keyed by data-record
// (which table) rather than an item/order id.
function wireOfficeEditCell(cell) {
  cell.addEventListener("click", () => beginOfficeCellEdit(cell));
  cell.addEventListener("keydown", (e) => {
    if (e.target !== cell) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      beginOfficeCellEdit(cell);
    }
  });
}

function beginOfficeCellEdit(cell) {
  if (cell.querySelector("input")) return;
  const type = cell.dataset.type || "text";
  const shown = cell.textContent;
  // a spelled-out date or a peso amount is only how the value looks; edit the real one
  const original = cell.dataset.value !== undefined ? cell.dataset.value : shown.trim() === "—" ? "" : shown.trim();

  const input = document.createElement("input");
  input.className = "print-cell-input" + (type === "number" ? " text-right" : "");
  input.type = type === "number" ? "number" : type === "date" ? "date" : "text";
  if (type === "number") input.step = "0.01";
  input.value = original;

  cell.textContent = "";
  cell.appendChild(input);
  input.focus();
  input.select();

  let settled = false;
  const revert = () => {
    cell.textContent = shown;
  };
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const value = input.value;
    if (!commit || String(value).trim() === String(original).trim()) {
      revert();
      return;
    }
    await saveOfficeCell(cell, value);
  };

  input.addEventListener("change", () => finish(true));
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
}

async function saveOfficeCell(cell, raw) {
  const record = cell.dataset.record;
  const id = cell.dataset.id;
  const field = cell.dataset.field;
  const type = cell.dataset.type || "text";
  const url = record === "expense" ? `/api/office/expenses/${id}` : `/api/office/inventory/${id}`;

  let value = raw;
  if (type === "number") {
    value = raw.trim() === "" ? null : Number(raw);
    if (value !== null && !Number.isFinite(value)) {
      alert("Enter a number.");
      return;
    }
  } else {
    value = String(raw).trim();
  }

  try {
    await postJSON(url, { [field]: value });
  } catch (err) {
    alert(err.message);
  }
  // simplest correct redraw: the full list, not just this cell - these
  // tables are small, and a partial patch risks drifting from what the
  // server actually stored (e.g. an empty string normalised to null), and
  // also undoes an invalid edit by simply showing what's still saved
  if (record === "expense") loadExpenses();
  else loadInventory();
}

// Expenses - money going out. A flat list, inline-edited, newest first.
let officeExpenses = [];
let expensesYear = null;
let expensesPage = 1;
let expensesPageSize = 25; // 0 = show all
try {
  const saved = Number(localStorage.getItem("mpd.expensesPageSize"));
  if ([0, 25, 50, 100].includes(saved) && localStorage.getItem("mpd.expensesPageSize") !== null) expensesPageSize = saved;
} catch (e) {
  // storage blocked - the default page size it is
}

// the years that have expenses, plus this one (and next, from December) so a
// new year is ready the moment it starts
function expenseYears() {
  const years = new Set(officeExpenses.map((e) => Number((e.expense_date || "").slice(0, 4))).filter(Boolean));
  const now = new Date();
  years.add(now.getFullYear());
  if (now.getMonth() === 11) years.add(now.getFullYear() + 1);
  return [...years].sort((a, b) => b - a);
}

// "October 12" - the year is the dropdown above the table
function expenseDateLabel(iso) {
  if (!iso) return "";
  return new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric" });
}

// every category already in use, one spelling each (the most common one),
// so the dropdown doesn't offer "Printing materials" and "Printing Materials"
function expenseCategories() {
  const counts = new Map();
  officeExpenses.forEach((e) => {
    const name = (e.category || "").trim();
    if (!name) return;
    const key = name.toLowerCase();
    const spellings = counts.get(key) || new Map();
    spellings.set(name, (spellings.get(name) || 0) + 1);
    counts.set(key, spellings);
  });
  return [...counts.values()]
    .map((spellings) => [...spellings.entries()].sort((a, b) => b[1] - a[1])[0][0])
    .sort((a, b) => a.localeCompare(b));
}

async function loadExpenses() {
  const body = document.getElementById("expensesBody");
  const res = await fetch("/api/office/expenses");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    body.innerHTML = `<tr><td colspan="9" class="text-sm text-gray-500 py-6 text-center">${escapeHtml(err.message || "Could not load expenses.")}</td></tr>`;
    return;
  }
  const data = await res.json();
  officeExpenses = data.expenses;
  renderExpenses();
}

function renderExpenses() {
  const body = document.getElementById("expensesBody");
  const years = expenseYears();
  if (expensesYear === null || !years.includes(expensesYear)) expensesYear = new Date().getFullYear();
  const yearSelect = document.getElementById("expensesYear");
  yearSelect.innerHTML = years.map((y) => `<option value="${y}" ${y === expensesYear ? "selected" : ""}>${y}</option>`).join("");

  const shown = officeExpenses.filter((e) => (e.expense_date || "").startsWith(String(expensesYear)));
  const total = shown.reduce((n, e) => n + e.amount, 0);
  document.getElementById("expensesSubtitle").textContent = shown.length
    ? `${printMoney(total)} across ${shown.length} expense${shown.length === 1 ? "" : "s"} in ${expensesYear}`
    : "Money going out.";

  const pager = document.getElementById("expensesPager");
  if (!shown.length) {
    pager.classList.add("hidden");
    body.innerHTML = `<tr><td colspan="9" class="text-sm text-gray-400 py-6 text-center">No expenses logged in ${expensesYear}.</td></tr>`;
    return;
  }

  // a page at a time, or everything when the size is "All"
  const pages = expensesPageSize ? Math.ceil(shown.length / expensesPageSize) : 1;
  expensesPage = Math.min(Math.max(expensesPage, 1), pages);
  const start = expensesPageSize ? (expensesPage - 1) * expensesPageSize : 0;
  const pageRows = expensesPageSize ? shown.slice(start, start + expensesPageSize) : shown;
  pager.classList.remove("hidden");
  document.getElementById("expensesPageSize").value = String(expensesPageSize);
  document.getElementById("expensesPagerInfo").textContent =
    pages > 1 ? `Showing ${start + 1}\u2013${start + pageRows.length} of ${shown.length}` : `Showing all ${shown.length}`;
  document.getElementById("expensesPageLabel").textContent = pages > 1 ? `Page ${expensesPage} of ${pages}` : "";
  document.getElementById("expensesPrev").disabled = expensesPage <= 1;
  document.getElementById("expensesNext").disabled = expensesPage >= pages;
  document.getElementById("expensesPrev").classList.toggle("invisible", pages <= 1);
  document.getElementById("expensesNext").classList.toggle("invisible", pages <= 1);

  body.innerHTML = pageRows.map(expenseRowHTML).join("");
  body.querySelectorAll(".office-edit").forEach(wireOfficeEditCell);
  body.querySelectorAll(".expense-type-select").forEach((sel) => {
    sel.addEventListener("change", async () => {
      try {
        await postJSON(`/api/office/expenses/${sel.dataset.id}`, { expense_type: sel.value });
      } catch (err) {
        alert(err.message);
      }
      loadExpenses();
    });
  });
  body.querySelectorAll(".office-delete-expense").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!(await confirmDialog("This expense will be removed for good. This can't be undone.", { title: "Delete this expense?" }))) return;
      const res = await fetch(`/api/office/expenses/${btn.dataset.id}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not delete that expense.");
        return;
      }
      loadExpenses();
    });
  });
}

// `shown` is an optional nicer text for the cell ("October 12", "₱1,200.00");
// the real value rides along in data-value so editing starts from that.
function officeEditSpan(record, id, field, value, type, extraClass, shown) {
  const display = shown || (value === null || value === undefined || value === "" ? "—" : value);
  const raw = shown ? ` data-value="${escapeHtml(String(value ?? ""))}"` : "";
  return `<span class="print-edit office-edit${extraClass ? " " + extraClass : ""}" data-record="${record}" data-id="${id}" data-field="${field}"${type ? ` data-type="${type}"` : ""}${raw} tabindex="0" role="button">${escapeHtml(String(display))}</span>`;
}

function expenseRowHTML(e) {
  return `
    <tr data-id="${e.id}">
      <td class="px-3 py-2">${officeEditSpan("expense", e.id, "expense_date", e.expense_date, "date", "", expenseDateLabel(e.expense_date))}</td>
      <td class="px-3 py-2 font-medium text-gray-900">${officeEditSpan("expense", e.id, "item", e.item)}</td>
      <td class="px-3 py-2">${officeEditSpan("expense", e.id, "category", e.category)}</td>
      <td class="px-3 py-2"><select class="expense-type-select text-xs border border-gray-200 rounded-md px-1.5 py-0.5 ${e.expense_type === "capital" ? "bg-amber-50 text-amber-800" : "bg-gray-50 text-gray-600"}" data-id="${e.id}">
        <option value="operating" ${e.expense_type !== "capital" ? "selected" : ""}>Operating</option>
        <option value="capital" ${e.expense_type === "capital" ? "selected" : ""}>Capital</option></select></td>
      <td class="px-3 py-2 text-gray-500">${officeEditSpan("expense", e.id, "description", e.description)}</td>
      <td class="px-3 py-2 text-right">${officeEditSpan("expense", e.id, "amount", e.amount.toFixed(2), "number", "", printMoney(e.amount))}</td>
      <td class="px-3 py-2">${officeEditSpan("expense", e.id, "paid_by", e.paid_by)}</td>
      <td class="px-3 py-2 text-gray-500">${officeEditSpan("expense", e.id, "note", e.note)}</td>
      <td class="px-3 py-2 text-right">${
        IS_SUPERUSER
          ? `<button type="button" class="office-delete-expense text-gray-300 hover:text-red-600" data-id="${e.id}" aria-label="Delete">&#10005;</button>`
          : ""
      }</td>
    </tr>`;
}

const EXPENSE_FORM_FIELDS = ["Item", "Date", "Amount", "Description", "Note"];
const EXPENSE_NEW_CATEGORY = "__new__";

function fillExpenseCategories() {
  const select = document.getElementById("expenseCategory");
  select.innerHTML =
    `<option value="">Choose&hellip;</option>` +
    expenseCategories().map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("") +
    `<option value="${EXPENSE_NEW_CATEGORY}">+ New category&hellip;</option>`;
  select.value = "";
  document.getElementById("expenseCategoryNew").classList.add("hidden");
  document.getElementById("expenseCategoryNew").value = "";
}

function openExpenseModal() {
  EXPENSE_FORM_FIELDS.forEach((f) => (document.getElementById(`expense${f}`).value = ""));
  fillExpenseCategories();
  // everything so far is paid from the company; change it when someone else paid
  document.getElementById("expensePaidBy").value = "Company";
  document.getElementById("expenseDate").value = isoDate(new Date());
  document.getElementById("expenseType").value = "operating";
  document.getElementById("expenseError").classList.add("hidden");
  const modal = document.getElementById("expenseModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("expenseItem").focus();
}

function closeExpenseModal() {
  const modal = document.getElementById("expenseModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function saveExpense() {
  const errorEl = document.getElementById("expenseError");
  errorEl.classList.add("hidden");
  const value = (f) => document.getElementById(`expense${f}`).value;
  const category =
    value("Category") === EXPENSE_NEW_CATEGORY ? value("CategoryNew").trim() : value("Category");
  if (!value("Item").trim() || !category || !value("PaidBy").trim() || !(Number(value("Amount")) > 0)) {
    errorEl.textContent = "Item, amount, category and paid by are all needed.";
    errorEl.classList.remove("hidden");
    return;
  }
  try {
    await postJSON("/api/office/expenses", {
      expense_date: value("Date"),
      amount: value("Amount"),
      item: value("Item"),
      expense_type: document.getElementById("expenseType").value,
      description: value("Description"),
      category,
      paid_by: value("PaidBy"),
      note: value("Note"),
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  closeExpenseModal();
  loadExpenses();
}

document.getElementById("expenseAddBtn").addEventListener("click", openExpenseModal);
document.getElementById("expenseCategory").addEventListener("change", (e) => {
  const input = document.getElementById("expenseCategoryNew");
  input.classList.toggle("hidden", e.target.value !== EXPENSE_NEW_CATEGORY);
  if (e.target.value === EXPENSE_NEW_CATEGORY) input.focus();
});
document.getElementById("expensesYear").addEventListener("change", (e) => {
  expensesYear = Number(e.target.value);
  expensesPage = 1;
  renderExpenses();
});
document.getElementById("expensesPageSize").addEventListener("change", (e) => {
  expensesPageSize = Number(e.target.value);
  expensesPage = 1;
  try {
    localStorage.setItem("mpd.expensesPageSize", String(expensesPageSize));
  } catch (err) {
    // not remembered, still applied
  }
  renderExpenses();
});
document.getElementById("expensesPrev").addEventListener("click", () => {
  expensesPage -= 1;
  renderExpenses();
});
document.getElementById("expensesNext").addEventListener("click", () => {
  expensesPage += 1;
  renderExpenses();
});
document.getElementById("expenseCancel").addEventListener("click", closeExpenseModal);
document.getElementById("expenseSave").addEventListener("click", saveExpense);

// Inventory - stock on hand. Quantity is adjusted rather than freely
// retyped, so a change stays traceable in office_inventory_adjustments.
let officeInventory = [];

async function loadInventory() {
  const body = document.getElementById("inventoryBody");
  const res = await fetch("/api/office/inventory");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    body.innerHTML = `<tr><td colspan="6" class="text-sm text-gray-500 py-6 text-center">${escapeHtml(err.message || "Could not load inventory.")}</td></tr>`;
    return;
  }
  const data = await res.json();
  officeInventory = data.items;
  renderInventory();
}

function renderInventory() {
  const body = document.getElementById("inventoryBody");
  if (!officeInventory.length) {
    body.innerHTML = `<tr><td colspan="6" class="text-sm text-gray-400 py-6 text-center">Nothing on the list yet.</td></tr>`;
    return;
  }

  body.innerHTML = officeInventory.map(inventoryRowHTML).join("");
  body.querySelectorAll(".office-edit").forEach(wireOfficeEditCell);
  body.querySelectorAll(".inventory-adjust").forEach((btn) => {
    btn.addEventListener("click", () => adjustInventoryPrompt(btn.dataset.id));
  });
  body.querySelectorAll(".office-delete-inventory").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!(await confirmDialog("This item will be removed from the stock list. This can't be undone.", { title: "Delete this item?" }))) return;
      const res = await fetch(`/api/office/inventory/${btn.dataset.id}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not delete that item.");
        return;
      }
      loadInventory();
    });
  });
}

function inventoryRowHTML(i) {
  const low = i.low_stock_at !== null && i.quantity <= i.low_stock_at;
  return `
    <tr data-id="${i.id}">
      <td class="px-3 py-2 font-medium text-gray-900">${officeEditSpan("inventory", i.id, "name", i.name)}</td>
      <td class="px-3 py-2">${officeEditSpan("inventory", i.id, "unit", i.unit)}</td>
      <td class="px-3 py-2 text-right ${low ? "text-red-600 font-semibold" : ""}">
        ${i.quantity.toLocaleString("en-PH")}
        <button type="button" class="inventory-adjust ml-2 text-xs text-brand-blue hover:underline" data-id="${i.id}">adjust</button>
      </td>
      <td class="px-3 py-2 text-right">${officeEditSpan("inventory", i.id, "low_stock_at", i.low_stock_at, "number")}</td>
      <td class="px-3 py-2 text-gray-500">${officeEditSpan("inventory", i.id, "note", i.note)}</td>
      <td class="px-3 py-2 text-right"><button type="button" class="office-delete-inventory text-gray-300 hover:text-red-600" data-id="${i.id}" aria-label="Delete">&#10005;</button></td>
    </tr>`;
}

async function adjustInventoryPrompt(itemId) {
  const item = officeInventory.find((i) => String(i.id) === String(itemId));
  const raw = prompt(`Adjust ${item ? item.name : "this item"} by how much? (negative to subtract)`, "");
  if (raw === null) return;
  const delta = Number(raw);
  if (!Number.isFinite(delta) || delta === 0) {
    alert("Enter a non-zero number.");
    return;
  }
  const reason = prompt("Reason (optional):", "") || "";
  try {
    await postJSON(`/api/office/inventory/${itemId}/adjust`, { delta, reason });
  } catch (err) {
    alert(err.message);
    return;
  }
  loadInventory();
}

document.getElementById("inventoryAddBtn").addEventListener("click", async () => {
  const name = prompt("Item name:");
  if (!name || !name.trim()) return;
  try {
    await postJSON("/api/office/inventory", { name: name.trim() });
  } catch (err) {
    alert(err.message);
    return;
  }
  loadInventory();
});

// Discounts - every client's special prices in one list. The rows are the
// same ones the client drawer's "Special discounts" section edits, so the
// two views never disagree. Price/discount is free text: a flat price
// ("3.80") and a percentage ("10% off") both live here.
let officeDiscounts = [];

// A row's link to the price list: what it prices (a cup or a lid) and, for a
// cup, whether the amount covers the cup alone or the cup with a lid.
function discountProductOptions(selected) {
  const cat = printCatalogue;
  if (!cat) return `<option value="">Not linked</option>`;
  const opt = (id, label) => `<option value="${id}"${String(id) === String(selected) ? " selected" : ""}>${escapeHtml(label)}</option>`;
  return `<option value="">Not linked</option>
    <optgroup label="Cups">${cat.cups.map((c) => opt(c.id, c.label)).join("")}</optgroup>
    <optgroup label="Lids">${cat.lids.map((l) => opt(l.id, l.family)).join("")}</optgroup>`;
}

function discountIsCup(id) {
  return !!(printCatalogue && id && printCatalogue.cups.some((c) => c.id === Number(id)));
}

function discountLidOptions(cupId, row) {
  const cat = printCatalogue;
  const allowed = (cat.fits[String(cupId)] || []).map(String);
  const cur = row && row.includes_lid ? (row.lid_product_id ? String(row.lid_product_id) : "any") : "";
  const o = (v, label) => `<option value="${v}"${v === cur ? " selected" : ""}>${label}</option>`;
  return o("", "price is for the cup alone") + o("any", "price is cup + any lid") +
    cat.lids.filter((l) => allowed.includes(String(l.id))).map((l) => o(String(l.id), `price is cup + ${escapeHtml(l.family)}`)).join("");
}

// the typed item, read for a cup it plainly names: "PPY 16oz w/ Strawless" is
// PPY 16oz with a lid. Only offered when exactly one cup fits, never applied.
function suggestDiscountLink(item) {
  const cat = printCatalogue;
  if (!cat) return null;
  const s = String(item || "").toLowerCase();
  const size = (s.match(/(\d+)\s*oz/) || [])[1];
  if (!size) return null;
  const families = [
    [/\bppy\b/, "PPY"], [/\bppu\b/, "PPU"], [/dabba/, "Dabba"], [/paper\s*cup/, "Paper Cup"],
    [/double\s*wall|d\.?\s*wall|dwall/, /blue/.test(s) ? "Double Wall BLUE" : "Double Wall"],
    [/pet\s*u\s*90/, /black/.test(s) ? "PET U 90 Black  - Thick" : "PET U 90 - Thick"],
    [/pet\s*-?\s*98/, /black/.test(s) ? "PET 98 Black - Thick" : "PET 98mm"],
    [/pet\s*-?\s*95/, "PET 95mm"],
  ];
  const hit = families.find(([re]) => re.test(s));
  if (!hit) return null;
  const cup = cat.cups.find((c) => c.family === hit[1] && c.size === `${size}oz`);
  if (!cup) return null;
  return { cup, withLid: /\bw\/|\bwith\b/.test(s) };
}

async function loadDiscounts() {
  const body = document.getElementById("discountsBody");
  await loadPrintCatalogue();
  const res = await fetch("/api/office/discounts");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    body.innerHTML = `<tr><td colspan="5" class="text-sm text-gray-500 py-6 text-center">${escapeHtml(err.message || "Could not load discounts.")}</td></tr>`;
    return;
  }
  officeDiscounts = (await res.json()).discounts;
  renderDiscounts();
}

const discountSel = "border border-gray-200 hover:border-gray-300 focus:border-brand-blue rounded px-1 py-0.5 text-xs bg-white w-full max-w-[15rem]";

function discountLinkCell(d) {
  const linked = !!d.product_id;
  const sug = !linked ? suggestDiscountLink(d.item) : null;
  return `
    <select class="discount-link ${discountSel}" data-id="${d.id}">${discountProductOptions(d.product_id)}</select>
    ${linked && discountIsCup(d.product_id)
      ? `<select class="discount-lid ${discountSel} mt-1" data-id="${d.id}">${discountLidOptions(d.product_id, d)}</select>` : ""}
    ${sug
      ? `<button type="button" class="discount-suggest block text-[11px] text-brand-blue hover:underline mt-0.5 text-left" data-id="${d.id}"
                 data-product="${sug.cup.id}" data-lid="${sug.withLid ? 1 : 0}">Link to ${escapeHtml(sug.cup.label)}${sug.withLid ? " + any lid" : ""}?</button>`
      : ""}`;
}

async function saveDiscountLink(row, payload) {
  try {
    await postJSON(`/api/print/clients/${row.client_id}/discounts/${row.id}`, payload);
  } catch (err) {
    alert(err.message);
    renderDiscounts();
    return;
  }
  if ("product_id" in payload) row.product_id = payload.product_id;
  if ("includes_lid" in payload) row.includes_lid = payload.includes_lid;
  if ("lid_product_id" in payload) row.lid_product_id = payload.lid_product_id;
  if (payload.includes_lid === false) row.lid_product_id = null;
  renderDiscounts();
}

function renderDiscounts() {
  const body = document.getElementById("discountsBody");
  const q = document.getElementById("discountsSearch").value.trim().toLowerCase();
  const rows = q
    ? officeDiscounts.filter((d) => (d.client_name + " " + d.item).toLowerCase().includes(q))
    : officeDiscounts;
  const clients = new Set(rows.map((d) => d.client_id)).size;
  document.getElementById("discountsSubtitle").textContent = rows.length
    ? `${rows.length} item${rows.length === 1 ? "" : "s"} across ${clients} client${clients === 1 ? "" : "s"}`
    : "Special prices by client.";

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="5" class="text-sm text-gray-400 py-6 text-center">${
      officeDiscounts.length ? "Nothing matches that search." : "No special prices yet - add one with \u201c+ Add\u201d."
    }</td></tr>`;
    return;
  }

  const cell = "w-full border border-transparent hover:border-gray-200 focus:border-brand-blue rounded px-1 py-0.5 text-sm";
  let prevClient = null;
  body.innerHTML = rows
    .map((d) => {
      const first = d.client_id !== prevClient;
      prevClient = d.client_id;
      return `
      <tr class="${first ? "border-t border-gray-200" : ""}">
        <td class="px-3 py-1.5 font-medium text-gray-900 align-middle">${first ? escapeHtml(d.client_name) : ""}</td>
        <td class="px-3 py-1.5"><input class="discount-field ${cell}" data-id="${d.id}" data-field="item" value="${escapeHtml(d.item)}" /></td>
        <td class="px-3 py-1.5 align-top">${discountLinkCell(d)}</td>
        <td class="px-3 py-1.5"><div class="flex items-center justify-end gap-0.5">${
          /^\d+(\.\d+)?$/.test(d.discount) ? `<span class="text-gray-500">₱</span>` : ""
        }<input class="discount-field ${cell} text-right" style="width:4.25rem" data-id="${d.id}" data-field="discount" value="${escapeHtml(d.discount)}" /></div></td>
        <td class="px-3 py-1.5 text-right"><button type="button" class="discount-delete text-gray-300 hover:text-red-600" data-id="${d.id}" aria-label="Delete">&#10005;</button></td>
      </tr>`;
    })
    .join("");

  body.querySelectorAll(".discount-field").forEach((input) => {
    input.addEventListener("change", async () => {
      const row = officeDiscounts.find((d) => String(d.id) === input.dataset.id);
      const next = { item: row.item, discount: row.discount, [input.dataset.field]: input.value.trim() };
      if (!next.item || !next.discount) {
        alert("Both an item and a price/discount are needed.");
        renderDiscounts();
        return;
      }
      try {
        await postJSON(`/api/print/clients/${row.client_id}/discounts/${row.id}`, next);
      } catch (err) {
        alert(err.message);
        renderDiscounts();
        return;
      }
      row.item = next.item;
      row.discount = next.discount;
    });
  });
  body.querySelectorAll(".discount-link").forEach((sel) => sel.addEventListener("change", () => {
    const row = officeDiscounts.find((d) => String(d.id) === sel.dataset.id);
    saveDiscountLink(row, { product_id: sel.value ? Number(sel.value) : null, includes_lid: false, lid_product_id: null });
  }));
  body.querySelectorAll(".discount-lid").forEach((sel) => sel.addEventListener("change", () => {
    const row = officeDiscounts.find((d) => String(d.id) === sel.dataset.id);
    const v = sel.value;
    saveDiscountLink(row, v === "" ? { includes_lid: false } : v === "any" ? { includes_lid: true, lid_product_id: null } : { includes_lid: true, lid_product_id: Number(v) });
  }));
  body.querySelectorAll(".discount-suggest").forEach((btn) => btn.addEventListener("click", () => {
    const row = officeDiscounts.find((d) => String(d.id) === btn.dataset.id);
    saveDiscountLink(row, { product_id: Number(btn.dataset.product), includes_lid: btn.dataset.lid === "1", lid_product_id: null });
  }));
  body.querySelectorAll(".discount-delete").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = officeDiscounts.find((d) => String(d.id) === btn.dataset.id);
      if (!(await confirmDialog("This special price will be removed from the client.", { title: `Remove ${row.item} for ${row.client_name}?`, confirmLabel: "Remove" }))) return;
      const res = await fetch(`/api/print/clients/${row.client_id}/discounts/${row.id}`, { method: "DELETE" });
      if (!res.ok) {
        alert("Could not remove that.");
        return;
      }
      loadDiscounts();
    });
  });
}

function syncDiscountModalLink() {
  const product = document.getElementById("discountProduct");
  const wrap = document.getElementById("discountLidWrap");
  const isCup = discountIsCup(product.value);
  wrap.classList.toggle("hidden", !isCup);
  if (isCup) document.getElementById("discountLidMode").innerHTML = discountLidOptions(product.value, null);
}

async function openDiscountModal() {
  await loadPrintClients();
  await loadPrintCatalogue();
  ["discountClient", "discountItem", "discountValue"].forEach((id) => (document.getElementById(id).value = ""));
  document.getElementById("discountProduct").innerHTML = discountProductOptions("");
  syncDiscountModalLink();
  document.getElementById("discountError").classList.add("hidden");
  const modal = document.getElementById("discountModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("discountClient").focus();
}

function closeDiscountModal() {
  const modal = document.getElementById("discountModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function saveDiscount() {
  const errorEl = document.getElementById("discountError");
  errorEl.classList.add("hidden");
  const name = document.getElementById("discountClient").value.trim();
  const item = document.getElementById("discountItem").value.trim();
  const discount = document.getElementById("discountValue").value.trim();
  if (!name || !item || !discount) {
    errorEl.textContent = "A client, an item and a price/discount are all needed.";
    errorEl.classList.remove("hidden");
    return;
  }
  try {
    let client = printClients.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!client) {
      const res = await fetch("/api/print/clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Could not add that client.");
      client = { id: data.id, name };
    }
    const productId = document.getElementById("discountProduct").value;
    const lidMode = document.getElementById("discountLidMode").value;
    const link = productId ? { product_id: Number(productId) } : {};
    if (productId && discountIsCup(productId) && lidMode) {
      link.includes_lid = true;
      link.lid_product_id = lidMode === "any" ? null : Number(lidMode);
    }
    await postJSON(`/api/print/clients/${client.id}/discounts`, { item, discount, ...link });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  closeDiscountModal();
  loadDiscounts();
}

attachCombo(
  document.getElementById("discountClient"),
  document.getElementById("discountClientDropdown"),
  () => printClients.map((c) => c.name),
  true
);
document.getElementById("discountAddBtn").addEventListener("click", openDiscountModal);
document.getElementById("discountProduct").addEventListener("change", syncDiscountModalLink);
// typing "PPY 16oz w/ Strawless" offers the matching cup, same as the list does
document.getElementById("discountItem").addEventListener("change", (e) => {
  const product = document.getElementById("discountProduct");
  const sug = !product.value && suggestDiscountLink(e.target.value);
  if (!sug) return;
  product.value = String(sug.cup.id);
  syncDiscountModalLink();
  if (sug.withLid) document.getElementById("discountLidMode").value = "any";
});
document.getElementById("discountCancel").addEventListener("click", closeDiscountModal);
document.getElementById("discountSave").addEventListener("click", saveDiscount);
document.getElementById("discountsSearch").addEventListener("input", renderDiscounts);

// Notes - miscellaneous admin records, optionally with one attachment.
let officeNotes = [];
const notesExpanded = new Set();

async function loadNotes() {
  const list = document.getElementById("notesList");
  const res = await fetch("/api/office/notes");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    list.innerHTML = `<p class="text-sm text-gray-500 py-6 text-center">${escapeHtml(err.message || "Could not load notes.")}</p>`;
    return;
  }
  const data = await res.json();
  officeNotes = data.notes;
  renderNotes();
}

function renderNotes() {
  const list = document.getElementById("notesList");
  if (!officeNotes.length) {
    list.innerHTML = `<p class="text-sm text-gray-400 py-6 text-center">No notes yet.</p>`;
    return;
  }
  list.innerHTML = officeNotes.map(noteCardHTML).join("");

  list.querySelectorAll("[data-note-toggle]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.noteToggle;
      notesExpanded.has(id) ? notesExpanded.delete(id) : notesExpanded.add(id);
      renderNotes();
    });
  });
  list.querySelectorAll("[data-note-save]").forEach((btn) => {
    btn.addEventListener("click", () => saveNote(btn.dataset.noteSave));
  });
  list.querySelectorAll("[data-note-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!(await confirmDialog("This note, and any attachment on it, will be removed. This can't be undone.", { title: "Delete this note?" }))) return;
      const res = await fetch(`/api/office/notes/${btn.dataset.noteDelete}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not delete that note.");
        return;
      }
      loadNotes();
    });
  });
  list.querySelectorAll("[data-note-attach]").forEach((input) => {
    input.addEventListener("change", () => uploadNoteAttachment(input.dataset.noteAttach, input));
  });
  list.querySelectorAll("[data-note-remove-attach]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const res = await fetch(`/api/office/notes/${btn.dataset.noteRemoveAttach}/attachment`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not remove that attachment.");
        return;
      }
      loadNotes();
    });
  });
}

function noteCardHTML(n) {
  const isOpen = notesExpanded.has(String(n.id));
  const updated = n.updated_at
    ? new Date(n.updated_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";

  if (!isOpen) {
    return `
      <div class="border border-gray-200 rounded-xl bg-white shadow-sm px-4 py-3 cursor-pointer hover:border-gray-300" data-note-toggle="${n.id}">
        <div class="flex items-center justify-between gap-3">
          <h3 class="font-semibold text-sm truncate">${escapeHtml(n.title)}</h3>
          <span class="text-[11px] text-gray-400 shrink-0">${updated}</span>
        </div>
        ${n.body ? `<p class="text-sm text-gray-500 mt-1 truncate">${escapeHtml(n.body)}</p>` : ""}
      </div>`;
  }

  const attachment = n.attachment_filename
    ? `<p class="text-xs mt-1">
         <a href="/static/uploads/${encodeURIComponent(n.attachment_filename)}" target="_blank" class="text-brand-blue hover:underline">${escapeHtml(n.attachment_filename)}</a>
         <button type="button" data-note-remove-attach="${n.id}" class="text-gray-400 hover:text-red-600 ml-2">remove</button>
       </p>`
    : `<label class="text-xs text-brand-blue hover:underline cursor-pointer mt-1 inline-block">
         Attach a file
         <input type="file" class="hidden" data-note-attach="${n.id}" />
       </label>`;

  return `
    <div class="border border-gray-200 rounded-xl bg-white shadow-sm px-4 py-3">
      <div class="flex items-center justify-between gap-3 mb-2 cursor-pointer" data-note-toggle="${n.id}">
        <h3 class="font-semibold text-sm">${escapeHtml(n.title)}</h3>
        <span class="text-[11px] text-gray-400">${updated}</span>
      </div>
      <input type="text" value="${escapeHtml(n.title)}" data-note-field="title" class="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm font-semibold mb-2" />
      <textarea data-note-field="body" rows="4" class="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm mb-2">${escapeHtml(n.body || "")}</textarea>
      ${attachment}
      <div class="flex justify-between items-center mt-3">
        <button type="button" data-note-delete="${n.id}" class="text-xs text-red-600 hover:underline">Delete</button>
        <button type="button" data-note-save="${n.id}" class="bg-brand-green text-white text-sm font-semibold px-3 py-1.5 rounded-lg hover:opacity-90 transition">Save</button>
      </div>
    </div>`;
}

async function saveNote(noteId) {
  const card = document.querySelector(`[data-note-save="${noteId}"]`).closest(".border");
  const title = card.querySelector('[data-note-field="title"]').value.trim();
  const body = card.querySelector('[data-note-field="body"]').value;
  if (!title) {
    alert("Enter a title.");
    return;
  }
  try {
    await postJSON(`/api/office/notes/${noteId}`, { title, body });
  } catch (err) {
    alert(err.message);
    return;
  }
  loadNotes();
}

async function uploadNoteAttachment(noteId, input) {
  const file = input.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch(`/api/office/notes/${noteId}/attachment`, { method: "POST", body: fd });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.message || "Could not upload that file.");
    return;
  }
  loadNotes();
}

document.getElementById("noteAddBtn").addEventListener("click", async () => {
  const title = prompt("Note title:");
  if (!title || !title.trim()) return;
  let id;
  try {
    const res = await fetch("/api/office/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: title.trim() }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Could not add that note.");
    id = (await res.json()).id;
  } catch (err) {
    alert(err.message);
    return;
  }
  notesExpanded.add(String(id));
  loadNotes();
});

// showTab() (defined far above, outside this guard) calls these by bare
// name whenever its own tab buttons exist - which only happens together
// with this block having run, so the call is always reachable when made.
// But `async function` declarations, unlike plain ones, don't get
// Annex B's leak-to-the-enclosing-scope treatment in a block, so without
// this they'd stay trapped in here and throw "not defined" from outside.
window.loadCollections = loadCollections;
window.loadExpenses = loadExpenses;
window.loadInventory = loadInventory;
window.loadDiscounts = loadDiscounts;
window.loadNotes = loadNotes;

} // end has_office_app guard

// ---------------------------------------------------------------------------
// Operations app (owners only) - Master Sales, Monthly Sales, Monthly OpEx,
// Supplier, Purchase Order, Operating Expense, Capital Expense.
//
// The server refuses every /api/ops write from anyone but the superuser, so
// OPS_EDIT only decides whether the controls are drawn: co-owners get the
// same pages with plain text where the inputs would be.
// ---------------------------------------------------------------------------
if (document.getElementById("tabMasterSalesBtn")) {

const OPS_EDIT = IS_SUPERUSER;
const OPS_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const OPS_IN = "w-full min-w-0 border border-transparent hover:border-gray-200 focus:border-brand-blue rounded px-1 py-0.5 text-sm bg-transparent";

document.querySelectorAll(".ops-edit-only").forEach((el) => el.classList.toggle("hidden", !OPS_EDIT));
document.querySelectorAll(".ops-viewonly").forEach((el) => el.classList.toggle("hidden", OPS_EDIT));

function opsFmt(n) {
  return Number(n || 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function opsRaw(s) {
  return String(s).replace(/,/g, "").trim();
}
function opsDateLabel(iso) {
  if (!iso) return "";
  return new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
// "Oct 1" - the year is already in the month header above it
function opsDayLabel(iso) {
  return new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric" });
}
function opsProfitClass(n) {
  return Number(n) < 0 ? "text-red-600" : "text-green-600";
}

async function opsApi(url, method = "GET", body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "That didn't work.");
  return data;
}

// Native alert() is swallowed by some browsers, so errors get a banner.
function opsToast(message) {
  const el = document.createElement("div");
  el.className = "fixed bottom-4 left-1/2 -translate-x-1/2 z-[70] bg-red-600 text-white text-sm px-4 py-2 rounded-lg shadow-lg";
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// Inputs for editors, plain text for co-owners.
function opsNum(value, attrs, cls = "", peso = false) {
  const shown = value === null || value === undefined ? "" : opsFmt(value);
  if (!OPS_EDIT) return `<span class="${cls}">${peso && value ? "₱ " : ""}${shown || "—"}</span>`;
  const input = `<input type="text" inputmode="decimal" data-num="1" ${attrs} value="${shown}" class="${OPS_IN} text-right ${cls}" />`;
  // the peso sign only shows once a cell has a figure in it; invisible (not
  // hidden) so the column doesn't shift when one appears
  return peso ? `<div class="flex items-center"><span class="ops-peso text-gray-400 ${value ? "" : "invisible"}">₱</span>${input}</div>` : input;
}
function opsText(value, attrs, cls = "", extra = "") {
  if (!OPS_EDIT) return `<span class="${cls}">${escapeHtml(value || "") || "—"}</span>`;
  return `<input type="text" ${attrs} ${extra} value="${escapeHtml(value || "")}" class="${OPS_IN} ${cls}" />`;
}
function opsDate(value, attrs, cls = "") {
  if (!OPS_EDIT) return `<span class="${cls}">${value ? opsDateLabel(value) : "—"}</span>`;
  return `<input type="date" ${attrs} value="${value || ""}" class="${OPS_IN} ${cls}" />`;
}

document.addEventListener("focusin", (e) => {
  if (e.target.dataset && e.target.dataset.num) e.target.value = opsRaw(e.target.value);
});
document.addEventListener("focusout", (e) => {
  const t = e.target;
  if (t.dataset && t.dataset.num && t.value !== "" && !Number.isNaN(Number(opsRaw(t.value)))) {
    t.value = opsFmt(opsRaw(t.value));
  }
});
function opsNumValue(input) {
  const raw = opsRaw(input.value);
  if (raw === "") return "";
  const n = Number(raw);
  return Number.isNaN(n) ? null : n;
}

// a read-only money figure with the peso sign hard left, like the input cells
function opsPeso(v) {
  return `<div class="flex justify-between gap-1"><span class="text-gray-400">₱</span><span>${opsFmt(v)}</span></div>`;
}

function opsFillYears(select, years, year) {
  select.innerHTML = years.map((y) => `<option value="${y}" ${y === year ? "selected" : ""}>${y}</option>`).join("");
}
function opsOpenModal(id) {
  const modal = document.getElementById(id);
  modal.classList.remove("hidden");
  modal.classList.add("flex");
}
function opsCloseModal(id) {
  const modal = document.getElementById(id);
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}
const opsHead = "text-[10px] uppercase tracking-wide font-mono text-gray-400";
const opsLoadError = (el, err) => {
  el.innerHTML = `<p class="text-sm text-gray-500 p-6 text-center">${escapeHtml(err.message)}</p>`;
};

// ---------------------------------------------------------------------------
// Monthly Sales - every day of the year on one page, grouped by month
// ---------------------------------------------------------------------------
let supplierCardId = null;
let opsSales = { year: null, years: [], days: [], opex: {} };
// One month on screen at a time, picked from the month tabs; the rest of the
// year is a click away rather than a scroll away.
let salesMonth = null;
let salesMonthYear = null;
const salesHasData = {};
const SALES_FIELDS = ["sales", "gross_profit", "cash", "gcash", "bank", "po", "own_use"];
const SALES_LABELS = { sales: "Sales", gross_profit: "Gross Profit", cash: "Cash", gcash: "Gcash", bank: "Bank", po: "PO", own_use: "Own Use" };

function salesIsoToday() {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

// The current month in the current year; otherwise the latest month that
// has entries; otherwise January.
function salesDefaultMonth() {
  const today = salesIsoToday();
  if (Number(today.slice(0, 4)) === opsSales.year) return Number(today.slice(5, 7));
  const withData = opsSales.days.map((d) => Number(d.sale_date.slice(5, 7)));
  return withData.length ? Math.max(...withData) : 1;
}

async function loadMonthlySales(year) {
  const body = document.getElementById("salesBody");
  try {
    opsSales = await opsApi("/api/ops/sales" + (year ? `?year=${year}` : ""));
  } catch (err) {
    opsLoadError(body, err);
    return;
  }
  opsFillYears(document.getElementById("salesYear"), opsSales.years, opsSales.year);
  if (salesMonth === null || salesMonthYear !== opsSales.year) {
    salesMonth = salesDefaultMonth();
    salesMonthYear = opsSales.year;
  }
  renderSales();
}

// Only worth flagging once a payment channel has been filled in - older
// months were kept without the Cash/Gcash/Bank/PO split at all.
// What Sales says minus what the payment channels add up to - the amount a
// day is out by. Blank until a channel has been filled in.
function salesDiscrepancy(d) {
  const channels = d.cash + d.gcash + d.bank + d.po;
  // what the shop took for its own use is part of Sales but nobody paid for it
  return channels > 0 ? Math.round((d.sales - channels - (d.own_use || 0)) * 100) / 100 : null;
}

function salesDiscText(v) {
  if (v === null) return "";
  if (Math.abs(v) < 0.005) return "0.00";
  return (v < 0 ? "-₱ " : "₱ ") + opsFmt(Math.abs(v));
}

function salesDiscClass(v) {
  return v === null || Math.abs(v) < 0.005 ? "text-gray-400" : "text-red-600";
}

function salesMismatch(d) {
  const channels = d.cash + d.gcash + d.bank + d.po;
  return channels > 0 && d.sales !== 0 && Math.abs(d.sales - channels - (d.own_use || 0)) > 0.5;
}

function renderSales() {
  const body = document.getElementById("salesBody");
  const days = opsSales.days;
  const year = opsSales.year;
  const m = salesMonth;
  const key = `${year}-${String(m).padStart(2, "0")}`;
  const today = salesIsoToday();
  document.getElementById("salesSubtitle").textContent = days.length
    ? `${days.length} day${days.length === 1 ? "" : "s"} logged in ${year}.`
    : `${year} is laid out and ready - type into any day to start.`;

  const byMonth = {};
  days.forEach((d) => (byMonth[Number(d.sale_date.slice(5, 7))] ||= []).push(d));
  for (let i = 1; i <= 12; i++) salesHasData[i] = !!byMonth[i];

  // Underlined month tabs with a small bar under each one showing how that
  // month's sales compare - so the strongest and weakest months read at a glance.
  const monthSales = (i) => (byMonth[i] || []).reduce((n, d) => n + d.sales, 0);
  const topSales = Math.max(1, ...OPS_MONTHS.map((_, i) => monthSales(i + 1)));
  const arrow = (label, step, off) =>
    `<button type="button" data-step="${step}" ${off ? "disabled" : ""} class="self-start px-2 pt-1.5 pb-1 text-lg leading-none ${off ? "text-gray-200" : "text-gray-400 hover:text-gray-700"} transition">${label}</button>`;
  document.getElementById("salesChips").innerHTML =
    arrow("&lsaquo;", -1, m === 1) +
    OPS_MONTHS.map((name, i) => {
      const n = i + 1;
      const active = n === m;
      const total = monthSales(n);
      const height = total ? Math.max(3, Math.round((total / topSales) * 22)) : 0;
      return `<div data-month="${n}" title="${name}${total ? " - " + printMoney(total) : " - no sales yet"}" class="shrink-0 cursor-pointer flex flex-col items-center">
        <span class="px-4 pt-1.5 pb-1.5 text-sm border-b-2 -mb-px transition ${
          active ? "border-brand-blue text-brand-blue font-semibold" : byMonth[n] ? "border-transparent text-gray-600 hover:text-gray-900" : "border-transparent text-gray-300 hover:text-gray-500"
        }">${name}</span>
        <span class="flex items-end h-6 pt-1.5"><span class="block w-5 rounded-sm ${active ? "bg-brand-blue" : "bg-gray-300"}" style="height:${height}px"></span></span>
      </div>`;
    }).join("") +
    arrow("&rsaquo;", 1, m === 12);

  const have = new Map((byMonth[m] || []).map((d) => [Number(d.sale_date.slice(8, 10)), d]));
  const daysInMonth = new Date(year, m, 0).getDate();

  const blankCell = (iso, f) =>
    OPS_EDIT
      ? `<div class="flex items-center"><span class="ops-peso text-gray-400 invisible">₱</span><input type="text" inputmode="decimal" data-num="1" data-date="${iso}" data-f="${f}" class="${OPS_IN} text-right" /></div>`
      : `<span class="text-gray-300">—</span>`;

  let dayRows = "";
  for (let day = 1; day <= daysInMonth; day++) {
    const d = have.get(day);
    const iso = `${key}-${String(day).padStart(2, "0")}`;
    const isToday = iso === today;
    if (!d) {
      dayRows += `<tr data-row-date="${iso}" class="${isToday ? "bg-blue-50" : "bg-gray-50/60"}">
        <td class="px-3 py-1 whitespace-nowrap text-gray-400">${opsDayLabel(iso)}</td>
        ${SALES_FIELDS.map((f) => `<td class="px-3 py-1">${blankCell(iso, f)}</td>`).join("")}
        <td class="px-3 py-1 text-gray-300">${OPS_EDIT ? `<input type="date" data-date="${iso}" data-f="collected_date" class="${OPS_IN}" />` : "—"}</td>
        <td></td><td></td></tr>`;
      continue;
    }
    const bad = salesMismatch(d);
    dayRows += `<tr data-day="${d.id}" data-row-date="${iso}" class="${bad ? "bg-amber-50" : isToday ? "bg-blue-50" : ""}" ${bad ? 'title="Cash + Gcash + Bank + PO + Own Use doesn\'t add up to Sales"' : ""}>
      <td class="px-3 py-1 whitespace-nowrap">${opsDayLabel(d.sale_date)}${d.note ? ` <span class="text-[10px] text-gray-400 italic">${escapeHtml(d.note)}</span>` : ""}</td>
      ${SALES_FIELDS.map((f) => `<td class="px-3 py-1">${opsNum(d[f] || null, `data-day="${d.id}" data-f="${f}"`, "", true)}</td>`).join("")}
      <td class="px-3 py-1 whitespace-nowrap">${opsDate(d.collected_date, `data-day="${d.id}" data-f="collected_date"`)}</td>
      <td class="ops-disc px-3 py-1 text-right ${salesDiscClass(salesDiscrepancy(d))}">${salesDiscText(salesDiscrepancy(d))}</td>
      <td class="px-3 py-1 text-right">${OPS_EDIT ? `<button type="button" class="sales-del text-gray-300 hover:text-red-600" data-day="${d.id}" aria-label="Delete">&#10005;</button>` : ""}</td>
    </tr>`;
  }
  const kpi = (f, label) =>
    `<span class="mr-4 whitespace-nowrap"><span class="text-white/60 text-[10px] uppercase tracking-wide font-mono">${label}</span> <b data-t="${f}"></b></span>`;
  // Net Profit gets the lighter-blue tint the navbar's tab buttons sit on
  const kpiNet = `<span class="inline-flex items-baseline gap-2 whitespace-nowrap bg-white/10 rounded-lg px-3 py-1.5"><span class="text-white/60 text-[10px] uppercase tracking-wide font-mono">Net Profit</span> <b class="text-base" data-t="net"></b></span>`;

  body.innerHTML = `<table class="w-full min-w-[44rem]"><tbody>
    <tr class="bg-brand-blue text-white sales-head">
      <td colspan="11" class="px-3 py-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="inline-flex items-center gap-3">
            <span class="font-display font-semibold text-2xl">${OPS_MONTHS[m - 1]} ${year}</span>
            <button type="button" class="sales-summary-btn bg-white/10 hover:bg-white/20 text-white text-sm font-medium rounded-md px-3 py-1 transition">Summary</button>
          </span>
          <span class="text-sm">${kpi("sales", "Sales")}${kpi("profit", "Profit")}${kpi("opex", "Op. Expense")}${kpiNet}</span>
        </div>
      </td>
    </tr>
    <tr class="${opsHead} bg-gray-50">
      <th class="text-left px-3 py-1.5">Date</th>
      ${SALES_FIELDS.map((f) => `<th class="text-right px-3 py-1.5">${SALES_LABELS[f]}</th>`).join("")}
      <th class="text-left px-3 py-1.5">Collected</th>
      <th class="text-right px-3 py-1.5">Discrepancy</th>
      <th class="px-3 py-1.5"></th></tr>
    ${dayRows}
    <tr class="font-semibold bg-gray-50">
      <td class="px-3 py-1.5">Total</td>
      ${SALES_FIELDS.map((f) => `<td class="px-3 py-1.5 text-right" data-t="sum_${f}"></td>`).join("")}
      <td></td>
      <td class="px-3 py-1.5 text-right" data-t="sum_disc"></td>
      <td></td>
    </tr></tbody></table>`;
  salesRecompute();
}

function salesRecompute() {
  const m = salesMonth;
  const list = opsSales.days.filter((d) => Number(d.sale_date.slice(5, 7)) === m);
  const sums = {};
  SALES_FIELDS.forEach((f) => (sums[f] = list.reduce((n, d) => n + d[f], 0)));
  const opex = opsSales.opex[m] || 0;
  const set = (name, text) => {
    const el = document.querySelector(`#salesBody [data-t="${name}"]`);
    if (el) el.textContent = text;
  };
  SALES_FIELDS.forEach((f) => set(`sum_${f}`, (sums[f] ? "₱ " : "") + opsFmt(sums[f])));
  const discs = list.map(salesDiscrepancy).filter((v) => v !== null);
  const discTotal = Math.round(discs.reduce((n, v) => n + v, 0) * 100) / 100;
  const discEl = document.querySelector('#salesBody [data-t="sum_disc"]');
  if (discEl) {
    discEl.textContent = discs.length ? salesDiscText(discTotal) : "";
    discEl.className = `px-3 py-1.5 text-right ${salesDiscClass(discs.length ? discTotal : null)}`;
  }
  set("sales", printMoney(sums.sales));
  set("profit", printMoney(sums.gross_profit));
  set("opex", printMoney(opex));
  set("net", printMoney(sums.gross_profit - opex));
}

function salesFocusRow(iso, field = "sales") {
  const tr = document.querySelector(`#salesBody tr[data-row-date="${iso}"]`);
  if (!tr) return;
  tr.scrollIntoView({ block: "center" });
  const input = tr.querySelector(`[data-f="${field}"]`);
  if (input && input.tagName === "INPUT") input.focus();
}

const salesBodyEl = document.getElementById("salesBody");
salesBodyEl.addEventListener("click", async (e) => {
  if (e.target.closest(".sales-summary-btn")) return openSalesSummary();
  const del = e.target.closest(".sales-del");
  if (!del) return;
  const d = opsSales.days.find((x) => String(x.id) === del.dataset.day);
  const ok = await confirmDialog(`${opsDateLabel(d.sale_date)}'s sales entry will be removed. This can't be undone.`, { title: "Delete this day?" });
  if (!ok) return;
  try {
    await opsApi(`/api/ops/sales/${d.id}`, "DELETE");
  } catch (err) {
    opsToast(err.message);
  }
  loadMonthlySales(opsSales.year);
});
salesBodyEl.addEventListener("change", async (e) => {
  const input = e.target;
  const f = input.dataset.f;
  if (!f) return;
  const isNum = SALES_FIELDS.includes(f);
  const value = isNum ? opsNumValue(input) : input.value;
  if (value === null) {
    opsToast("That needs to be a number.");
    return renderSales();
  }

  // an empty day: the first value typed creates the day with it in
  if (input.dataset.date) {
    if (value === "") return;
    const iso = input.dataset.date;
    try {
      await opsApi("/api/ops/sales", "POST", { sale_date: iso, [f]: value });
    } catch (err) {
      opsToast(err.message);
      return loadMonthlySales(opsSales.year);
    }
    // Tab-ing across a new day should land in the next cell, not drop focus
    // when the table redraws
    const next = e.relatedTarget && e.relatedTarget.dataset ? e.relatedTarget.dataset : null;
    await loadMonthlySales(opsSales.year);
    if (next && next.date === iso && next.f) {
      const target = document.querySelector(`#salesBody tr[data-row-date="${iso}"] [data-f="${next.f}"]`);
      if (target) target.focus();
    }
    return;
  }

  const d = opsSales.days.find((x) => String(x.id) === input.dataset.day);
  try {
    await opsApi(`/api/ops/sales/${d.id}`, "POST", { [f]: value });
  } catch (err) {
    opsToast(err.message);
    return loadMonthlySales(opsSales.year);
  }
  d[f] = isNum ? Number(value) || 0 : value || null;
  const peso = input.parentElement && input.parentElement.querySelector(".ops-peso");
  if (peso) peso.classList.toggle("invisible", !d[f]);
  salesRecompute();
  const row = input.closest("tr");
  row.classList.toggle("bg-amber-50", salesMismatch(d));
  const discCell = row.querySelector(".ops-disc");
  if (discCell) {
    const v = salesDiscrepancy(d);
    discCell.textContent = salesDiscText(v);
    discCell.className = `ops-disc px-3 py-1 text-right ${salesDiscClass(v)}`;
  }
  salesRecompute();
});
document.getElementById("salesChips").addEventListener("click", (e) => {
  const hit = e.target.closest("[data-month], [data-step]");
  if (!hit || hit.disabled) return;
  salesMonth = hit.dataset.step ? Math.min(12, Math.max(1, salesMonth + Number(hit.dataset.step))) : Number(hit.dataset.month);
  renderSales();
});
document.getElementById("salesYear").addEventListener("change", (e) => loadMonthlySales(Number(e.target.value)));
// Import a StoreHub "Transactions" export: the server reads the file and
// reports what each day would become; nothing is saved until Import is pressed.
let storehubFile = null;

async function storehubSend(apply) {
  const form = new FormData();
  form.append("file", storehubFile);
  form.append("apply", apply ? "1" : "0");
  const res = await fetch("/api/ops/sales/storehub", { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "That didn't work.");
  return data;
}

function renderStorehubPreview(data) {
  const money = (v) => (v ? opsFmt(v) : "&mdash;");
  const todayIso = salesIsoToday();
  const badge = {
    new: `<span class="text-xs rounded-full px-2 py-0.5 bg-green-100 text-green-700">New</span>`,
    update: `<span class="text-xs rounded-full px-2 py-0.5 bg-amber-100 text-amber-700">Replaces</span>`,
    same: `<span class="text-xs rounded-full px-2 py-0.5 bg-gray-100 text-gray-500">Already there</span>`,
  };
  const rows = data.days
    .map((d) => {
      const notes = [];
      if (d.status === "update") notes.push(`was ${printMoney(d.was.sales)}${d.was.own_use ? ` + ${printMoney(d.was.own_use)} own use` : ""}`);
      if (d.summary && d.fills_gp) notes.push(`gross profit ${printMoney(d.gross_profit)} filled in`);
      if (d.own_use) notes.push(`${d.own_use_receipts} own-use receipt${d.own_use_receipts === 1 ? "" : "s"} (${printMoney(d.own_use)}) counted in Sales`);
      if (d.cancelled) notes.push(`${d.cancelled} cancelled receipt${d.cancelled === 1 ? "" : "s"} (${printMoney(d.cancelled_amount)}) left out`);
      if (d.card_cheque) notes.push(`${printMoney(d.card_cheque)} card/cheque counted as Bank`);
      if (d.date === todayIso) notes.push("today - may not be complete");
      return `<tr class="border-b border-gray-100">
        <td class="py-1.5 pr-3 whitespace-nowrap font-medium">${opsDateLabel(d.date)}</td>
        <td class="py-1.5 pr-3 text-right text-gray-500">${d.receipts}</td>
        <td class="py-1.5 pr-3 text-right font-medium">${opsFmt(d.sales)}</td>
        <td class="py-1.5 pr-3 text-right">${money(d.cash)}</td>
        <td class="py-1.5 pr-3 text-right">${money(d.gcash)}</td>
        <td class="py-1.5 pr-3 text-right">${money(d.bank)}</td>
        <td class="py-1.5 pr-3 text-right">${money(d.po)}</td>
        <td class="py-1.5 pr-3 text-right">${money(d.own_use)}</td>
        <td class="py-1.5">${badge[d.status]}</td>
        <td class="py-1.5 pl-3 text-xs text-gray-400">${notes.join(" &middot; ")}</td></tr>`;
    })
    .join("");
  const total = data.days.reduce((n, d) => n + d.sales, 0);
  const isSummary = data.days.some((d) => d.summary);
  const touching = data.days.filter((d) => d.status !== "same").length;
  // the same file also files each receipt under the client it names
  const cl = data.clients;
  const clientTodo = cl ? cl.counts.new + cl.counts.update : 0;
  const clientLine = cl
    ? `<p class="text-sm mt-2">Also files <b>${clientTodo}</b> receipt${clientTodo === 1 ? "" : "s"} under <b>${cl.clients}</b> existing client${cl.clients === 1 ? "" : "s"}${
        cl.counts.same ? ` <span class="text-gray-400">(${cl.counts.same} already there)</span>` : ""
      }.${
        cl.skipped_customers
          ? ` <span class="text-gray-400">${cl.skipped_customers} customer${cl.skipped_customers === 1 ? "" : "s"} (${cl.skipped_receipts} receipt${cl.skipped_receipts === 1 ? "" : "s"}) aren't clients yet and are skipped - add them with Import StoreHub on the Clients tab.</span>`
          : ""
      }</p>`
    : "";
  document.getElementById("storehubPreview").innerHTML = `
    <table class="w-full text-sm">
      <thead><tr class="${opsHead} border-b border-gray-200">
        <th class="text-left py-1.5 pr-3">Day</th><th class="text-right py-1.5 pr-3">Receipts</th><th class="text-right py-1.5 pr-3">Sales</th>
        <th class="text-right py-1.5 pr-3">Cash</th><th class="text-right py-1.5 pr-3">Gcash</th><th class="text-right py-1.5 pr-3">Bank</th><th class="text-right py-1.5 pr-3">PO</th><th class="text-right py-1.5 pr-3">Own Use</th>
        <th class="text-left py-1.5"></th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>
    <p class="text-sm mt-3"><b>${data.days.length}</b> day${data.days.length === 1 ? "" : "s"}, <b>${printMoney(total)}</b> in sales.
      ${touching ? `${touching} will be added or changed.` : "Everything is already in Monthly Sales."}
      <span class="text-gray-400">${
        isSummary
          ? "This is a daily-totals file: it has no payment split or own use, so Cash, Gcash, Bank, PO and Own Use stay as they are. Gross profit is filled in only on days where it is empty."
          : "Gross profit, collected dates and notes are left as they are."
      }</span></p>${clientLine}`;
  const go = document.getElementById("storehubGo");
  const todo = touching || clientTodo;
  go.disabled = !todo;
  go.classList.toggle("opacity-50", !todo);
  go.textContent = touching ? `Import ${touching} day${touching === 1 ? "" : "s"}` : clientTodo ? "Import client receipts" : "Nothing to import";
}

document.getElementById("salesImportBtn").addEventListener("click", () => document.getElementById("salesImportFile").click());
document.getElementById("salesImportFile").addEventListener("change", async (e) => {
  storehubFile = e.target.files[0];
  e.target.value = "";
  if (!storehubFile) return;
  document.getElementById("storehubFile").textContent = storehubFile.name;
  document.getElementById("storehubError").classList.add("hidden");
  document.getElementById("storehubPreview").innerHTML = `<p class="text-sm text-gray-400">Reading the file&hellip;</p>`;
  opsOpenModal("storehubModal");
  try {
    renderStorehubPreview(await storehubSend(false));
  } catch (err) {
    document.getElementById("storehubPreview").innerHTML = "";
    document.getElementById("storehubGo").disabled = true;
    const el = document.getElementById("storehubError");
    el.textContent = err.message;
    el.classList.remove("hidden");
  }
});
document.getElementById("storehubCancel").addEventListener("click", () => opsCloseModal("storehubModal"));
document.getElementById("storehubGo").addEventListener("click", async () => {
  const go = document.getElementById("storehubGo");
  go.disabled = true;
  try {
    const data = await storehubSend(true);
    opsCloseModal("storehubModal");
    const last = data.days[data.days.length - 1].date;
    salesMonth = Number(last.slice(5, 7));
    salesMonthYear = Number(last.slice(0, 4));
    await loadMonthlySales(salesMonthYear);
  } catch (err) {
    const el = document.getElementById("storehubError");
    el.textContent = err.message;
    el.classList.remove("hidden");
    go.disabled = false;
  }
});

document.getElementById("salesAddDay").addEventListener("click", async () => {
  const today = salesIsoToday();
  const year = Number(today.slice(0, 4));
  if (year !== opsSales.year) await loadMonthlySales(year);
  salesMonth = Number(today.slice(5, 7));
  salesMonthYear = year;
  renderSales();
  salesFocusRow(today);
});

// ---------------------------------------------------------------------------
// Monthly summary card - one month's headline figures on a single card, built
// to be screenshotted for reporting. Compares against the month before and
// the same month a year earlier wherever there is data to compare with.
// ---------------------------------------------------------------------------
function salesStats(data, m) {
  const days = data.days.filter((d) => Number(d.sale_date.slice(5, 7)) === m);
  const sum = (f) => days.reduce((n, d) => n + d[f], 0);
  const sales = sum("sales");
  const gp = sum("gross_profit");
  const opex = (data.opex && data.opex[m]) || 0;
  const trading = days.filter((d) => d.sales > 0);
  const best = trading.reduce((a, d) => (!a || d.sales > a.sales ? d : a), null);
  const worst = trading.reduce((a, d) => (!a || d.sales < a.sales ? d : a), null);
  return {
    has: days.length > 0,
    sales, gp, opex, net: gp - opex,
    tradingDays: trading.length,
    best, worst,
    channels: { cash: sum("cash"), gcash: sum("gcash"), bank: sum("bank"), po: sum("po") },
  };
}

function pctChange(cur, prev) {
  if (!prev) return null;
  return ((cur - prev) / Math.abs(prev)) * 100;
}

// goodWhenUp: for costs a rise is bad news, so the colours flip
function deltaHTML(pct, label, goodWhenUp = true) {
  if (pct === null || !Number.isFinite(pct)) return "";
  const up = pct >= 0;
  const good = up === goodWhenUp;
  return `<span class="${good ? "text-green-600" : "text-red-600"} whitespace-nowrap">${up ? "&#9650;" : "&#9660;"} ${Math.abs(pct).toFixed(1)}%</span> <span class="text-gray-400">${label}</span>`;
}

async function openSalesSummary() {
  const year = opsSales.year;
  const m = salesMonth;
  const card = document.getElementById("salesSummaryCard");
  card.innerHTML = `<p class="p-10 text-center text-sm text-gray-400">Working it out&hellip;</p>`;
  opsOpenModal("salesSummaryModal");

  let prevYearData = { days: [], opex: {} };
  try {
    prevYearData = await opsApi(`/api/ops/sales?year=${year - 1}`);
  } catch (err) {
    // no earlier year to compare with is fine
  }
  const cur = salesStats(opsSales, m);
  const prevMonthKey = m > 1 ? [opsSales, m - 1] : [prevYearData, 12];
  const prev = salesStats(prevMonthKey[0], prevMonthKey[1]);
  const prevLabel = `${OPS_MONTHS[prevMonthKey[1] - 1]}`;
  const yoy = salesStats(prevYearData, m);

  // year to date, January through this month
  const ytd = { sales: 0, gp: 0, opex: 0 };
  for (let i = 1; i <= m; i++) {
    const s = salesStats(opsSales, i);
    ytd.sales += s.sales;
    ytd.gp += s.gp;
    ytd.opex += s.opex;
  }

  const opexKnown = cur.opex > 0;
  const tile = (label, value, deltas, dark = false, valueCls = "") => `
    <div class="${dark ? "bg-brand-blue text-white" : "bg-gray-50 border border-gray-100"} rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono ${dark ? "text-white/60" : "text-gray-400"}">${label}</p>
      <p class="font-semibold text-2xl mt-0.5 ${valueCls}">${value}</p>
      <div class="text-xs mt-1 space-y-0.5 ${dark ? "[&_.text-gray-400]:text-white/50" : ""}">${deltas || "&nbsp;"}</div>
    </div>`;
  const deltas = (curV, prevV, yoyV, goodWhenUp = true) => {
    const a = prev.has ? deltaHTML(pctChange(curV, prevV), `vs ${prevLabel}`, goodWhenUp) : "";
    const b = yoy.has ? deltaHTML(pctChange(curV, yoyV), `vs ${OPS_MONTHS[m - 1].slice(0, 3)} ${year - 1}`, goodWhenUp) : "";
    return [a, b].filter(Boolean).map((x) => `<p>${x}</p>`).join("");
  };
  const stat = (label, value, sub = "") => `
    <div class="border border-gray-100 rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="font-semibold text-lg mt-0.5">${value}</p>
      ${sub ? `<p class="text-xs text-gray-400 mt-0.5">${sub}</p>` : ""}
    </div>`;
  const pct = (v) => (Number.isFinite(v) ? `${v.toFixed(1)}%` : "&mdash;");

  const grossMargin = cur.sales ? (cur.gp / cur.sales) * 100 : NaN;
  const opexPct = cur.sales && opexKnown ? (cur.opex / cur.sales) * 100 : NaN;
  const netMargin = cur.sales && opexKnown ? (cur.net / cur.sales) * 100 : NaN;
  const avgDaily = cur.tradingDays ? cur.sales / cur.tradingDays : 0;

  const ch = cur.channels;
  const chTotal = ch.cash + ch.gcash + ch.bank + ch.po;
  const mix = [
    ["Cash", ch.cash, "bg-brand-blue"],
    ["Gcash", ch.gcash, "bg-brand-green"],
    ["Bank", ch.bank, "bg-brand-tan"],
    ["PO", ch.po, "bg-gray-400"],
  ];
  const mixHTML = chTotal
    ? `<div class="flex h-3 rounded-full overflow-hidden bg-gray-100">${mix
        .filter(([, v]) => v > 0)
        .map(([, v, c]) => `<div class="${c}" style="width:${(v / chTotal) * 100}%"></div>`)
        .join("")}</div>
       <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3">${mix
         .map(([label, v, c]) => `<div class="text-sm"><span class="inline-block w-2.5 h-2.5 rounded-full ${c} mr-1.5 align-middle"></span>${label}<p class="font-semibold">${printMoney(v)}</p><p class="text-xs text-gray-400">${((v / chTotal) * 100).toFixed(1)}%</p></div>`)
         .join("")}</div>
       ${cur.sales && chTotal < cur.sales * 0.98 ? `<p class="text-[11px] text-gray-400 mt-2">Split recorded for ${((chTotal / cur.sales) * 100).toFixed(0)}% of the month's sales.</p>` : ""}`
    : `<p class="text-sm text-gray-400">No Cash / Gcash / Bank / PO split recorded for this month.</p>`;

  const ytdNet = ytd.gp - ytd.opex;
  card.innerHTML = `
    <div class="bg-brand-blue text-white px-6 py-5 flex items-start justify-between gap-4">
      <div>
        <p class="text-[11px] uppercase tracking-widest text-white/60 font-mono">Monthly sales report</p>
        <h3 class="font-display font-semibold text-3xl leading-tight">${OPS_MONTHS[m - 1]} ${year}</h3>
      </div>
      <div class="text-right shrink-0">
        <p class="font-display font-semibold">Metro Packaging Depot</p>
        <p class="text-xs text-white/60">${cur.tradingDays} trading day${cur.tradingDays === 1 ? "" : "s"}</p>
        <button type="button" id="salesSummaryClose" class="mt-1 text-xs text-white/70 hover:text-white underline">Close</button>
      </div>
    </div>
    <div class="p-6 flex flex-col gap-5">
      <div class="grid grid-cols-2 gap-3">
        ${tile("Sales", printMoney(cur.sales), deltas(cur.sales, prev.sales, yoy.sales))}
        ${tile("Gross profit", printMoney(cur.gp), deltas(cur.gp, prev.gp, yoy.gp))}
        ${tile("Operating expense", opexKnown ? printMoney(cur.opex) : "&mdash;", opexKnown ? deltas(cur.opex, prev.opex, yoy.opex, false) : `<p class="text-gray-400">Not entered yet</p>`)}
        ${tile("Net profit", printMoney(cur.net), opexKnown ? deltas(cur.net, prev.net, yoy.net) : `<p class="text-gray-400">Before operating expense</p>`, false, cur.net < 0 ? "text-red-600" : "text-green-600")}
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        ${stat("Gross margin", pct(grossMargin), "gross profit / sales")}
        ${stat("OpEx % of sales", pct(opexPct))}
        ${stat("Net margin", pct(netMargin))}
        ${stat("Average day", cur.tradingDays ? printMoney(avgDaily) : "&mdash;", `over ${cur.tradingDays} trading day${cur.tradingDays === 1 ? "" : "s"}`)}
        ${stat("Best day", cur.best ? printMoney(cur.best.sales) : "&mdash;", cur.best ? opsDayLabel(cur.best.sale_date) : "")}
        ${stat("Slowest day", cur.worst ? printMoney(cur.worst.sales) : "&mdash;", cur.worst ? opsDayLabel(cur.worst.sale_date) : "")}
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">How customers paid</p>
        ${mixHTML}
      </div>
      <div class="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3">
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-1">Year to date &middot; ${m === 1 ? "January" : "January &ndash; " + OPS_MONTHS[m - 1]} ${year}</p>
        <div class="grid grid-cols-3 gap-3 text-sm">
          <div><p class="text-gray-400 text-xs">Sales</p><p class="font-semibold">${printMoney(ytd.sales)}</p></div>
          <div><p class="text-gray-400 text-xs">Gross profit</p><p class="font-semibold">${printMoney(ytd.gp)}</p></div>
          <div><p class="text-gray-400 text-xs">Net profit</p><p class="font-semibold">${printMoney(ytdNet)}</p></div>
        </div>
      </div>
      <p class="text-[11px] text-gray-400">Percentages compare with ${prev.has ? prevLabel : "the previous month (no data)"}${yoy.has ? ` and ${OPS_MONTHS[m - 1]} ${year - 1}` : ""}. Net profit is gross profit less operating expense.</p>
    </div>`;
  document.getElementById("salesSummaryClose").addEventListener("click", closeSalesSummary);
}

function closeSalesSummary() {
  supplierCardId = null;
  opsCloseModal("salesSummaryModal");
}
document.getElementById("salesSummaryModal").addEventListener("click", (e) => {
  if (e.target.id === "salesSummaryModal") closeSalesSummary();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSalesSummary();
});

// ---------------------------------------------------------------------------
// Monthly OpEx - the cost grid, plus the electric sub-meter that feeds it
// ---------------------------------------------------------------------------
let opsOpex = { year: null, years: [], months: [] };
// the electric sub-meter table is tucked away until asked for
let opexMeterOpen = false;
const OPEX_COLS = [
  ["rent", "Rent"], ["salary", "Salary"], ["electric", "Electric"], ["water", "Water"],
  ["internet", "Internet"], ["rent_tax_bookkeeper", "Rent Tax + Book keeper"], ["govt_contribution", "Gov't Contribution"],
  ["misc", "Misc"],
];

async function loadMonthlyOpex(year) {
  const body = document.getElementById("opexBody");
  try {
    opsOpex = await opsApi("/api/ops/monthly-opex" + (year ? `?year=${year}` : ""));
  } catch (err) {
    opsLoadError(body, err);
    return;
  }
  // Net Profit is the year's gross profit less these costs
  try {
    const sales = await opsApi(`/api/ops/sales?year=${opsOpex.year}`);
    opsOpex.gp = sales.days.reduce((n, d) => n + d.gross_profit, 0);
  } catch (err) {
    opsOpex.gp = 0;
  }
  opsFillYears(document.getElementById("opexYear"), opsOpex.years, opsOpex.year);
  renderOpex();
}

function opexRowTotal(row) {
  return OPEX_COLS.reduce((n, [f]) => n + (row[f] || 0), 0);
}

function renderOpex() {
  const rows = opsOpex.months;
  const banner = `
    <div class="bg-brand-blue text-white flex flex-wrap items-center justify-between gap-2" style="padding:14px 16px">
      <span class="inline-flex items-center gap-3">
        <span class="font-display font-semibold text-2xl">Year ${opsOpex.year}</span>
        <button type="button" class="opex-summary-btn bg-white/10 hover:bg-white/20 text-white text-sm font-medium rounded-md px-3 py-1 transition">Summary</button>
      </span>
    </div>`;
  const grid = `
    <div class="overflow-x-auto border border-gray-200 rounded-xl bg-white shadow-sm">
      ${banner}
      <table class="text-sm w-full">
        <thead><tr class="${opsHead} bg-gray-50 border-b border-gray-200">
          <th class="text-left px-3 py-2">Month</th>
          ${OPEX_COLS.map(([, label]) => `<th class="text-right px-3 py-2">${label}</th>`).join("")}
          <th class="text-right px-3 py-2 text-green-700">Total</th></tr></thead>
        <tbody class="divide-y divide-gray-100">
          ${rows.map((r) => `<tr>
            <td class="px-3 py-1 whitespace-nowrap">${OPS_MONTHS[r.month - 1]}</td>
            ${OPEX_COLS.map(([f]) => `<td class="px-3 py-1" style="min-width:7.5rem">${opsNum(r[f], `data-m="${r.month}" data-f="${f}"`, "", true)}</td>`).join("")}
            <td class="px-3 py-1 text-right font-semibold" data-row-total="${r.month}"></td></tr>`).join("")}
        </tbody>
        <tfoot><tr class="font-semibold bg-gray-50 border-t border-gray-200">
          <td class="px-3 py-1.5">Total</td>
          ${OPEX_COLS.map(([f]) => `<td class="px-3 py-1.5 text-right" data-col-total="${f}"></td>`).join("")}
          <td class="px-3 py-1.5 text-right" data-col-total="all"></td></tr></tfoot>
      </table>
    </div>`;
  const meter = `
    <div class="overflow-x-auto border border-gray-200 rounded-xl bg-white shadow-sm">
      <table class="text-sm">
        <thead><tr class="${opsHead} bg-gray-50 border-b border-gray-200">
          <th class="text-left px-3 py-2">Month</th><th class="text-right px-3 py-2">Sub meter before</th>
          <th class="text-right px-3 py-2">Sub meter after</th><th class="text-right px-3 py-2">Consume</th>
          <th class="text-right px-3 py-2">Rate</th><th class="text-right px-3 py-2">Amount</th></tr></thead>
        <tbody class="divide-y divide-gray-100">
          ${rows.map((r) => `<tr>
            <td class="px-3 py-1 whitespace-nowrap">${OPS_MONTHS[r.month - 1]}</td>
            <td class="px-3 py-1" style="min-width:6rem">${opsNum(r.meter_before, `data-m="${r.month}" data-meter="meter_before"`)}</td>
            <td class="px-3 py-1" style="min-width:6rem">${opsNum(r.meter_after, `data-m="${r.month}" data-meter="meter_after"`)}</td>
            <td class="px-3 py-1 text-right" data-consume="${r.month}"></td>
            <td class="px-3 py-1" style="min-width:6rem">${opsNum(r.rate, `data-m="${r.month}" data-meter="rate"`, "", true)}</td>
            <td class="px-3 py-1 text-right" data-amount="${r.month}"></td></tr>`).join("")}
        </tbody>
      </table>
      <p class="text-[11px] text-gray-400 px-3 py-2 border-t border-gray-100">Once after and rate are in, that month's Electric is set to consume &times; rate. A blank &ldquo;before&rdquo; starts from last month's &ldquo;after&rdquo; (January's from last December's).</p>
    </div>`;
  document.getElementById("opexBody").innerHTML = `<div class="w-full min-w-0">${grid}</div>
    <div class="w-full max-w-3xl">
      <button type="button" id="opexMeterToggle" class="flex items-center gap-2 text-sm font-medium text-gray-700 hover:text-brand-blue transition">
        <span id="opexMeterCaret" class="inline-block w-3">${opexMeterOpen ? "&#9662;" : "&#9656;"}</span>Electric meter
        <span class="text-xs font-normal text-gray-400">sub-meter readings that set the Electric figure</span>
      </button>
      <div id="opexMeterBody" class="mt-2 ${opexMeterOpen ? "" : "hidden"}">${meter}</div>
    </div>`;
  opexRecompute();
}

function opexRecompute() {
  const rows = opsOpex.months;
  rows.forEach((r) => {
    const t = document.querySelector(`[data-row-total="${r.month}"]`);
    if (t) t.textContent = opexRowTotal(r) ? "₱ " + opsFmt(opexRowTotal(r)) : "";
    // a month with no "before" of its own starts where the month before ended -
    // January's is last December's, so the readings carry on from year to year
    const prevAfter = r.month > 1 ? rows[r.month - 2].meter_after : opsOpex.carry_after;
    const start = r.meter_before != null ? r.meter_before : prevAfter;
    const consume = start != null && r.meter_after != null ? r.meter_after - start : null;
    const c = document.querySelector(`[data-consume="${r.month}"]`);
    if (c) c.textContent = consume === null ? "" : opsFmt(consume).replace(/\.00$/, "");
    const a = document.querySelector(`[data-amount="${r.month}"]`);
    if (a) a.textContent = consume !== null && r.rate != null && consume * r.rate ? "₱ " + opsFmt(consume * r.rate) : "";
    const before = document.querySelector(`input[data-m="${r.month}"][data-meter="meter_before"]`);
    if (before) before.placeholder = prevAfter != null ? opsFmt(prevAfter) : "";
  });
  OPEX_COLS.forEach(([f]) => {
    const el = document.querySelector(`[data-col-total="${f}"]`);
    if (el) {
      const colTotal = rows.reduce((n, r) => n + (r[f] || 0), 0);
      el.textContent = (colTotal ? "₱ " : "") + opsFmt(colTotal);
    }
  });
  const yearTotal = rows.reduce((n, r) => n + opexRowTotal(r), 0);
  const all = document.querySelector('[data-col-total="all"]');
  if (all) all.textContent = (yearTotal ? "₱ " : "") + opsFmt(yearTotal);
}

// Year summary card - where the money goes, month by month and by category,
// built to be screenshotted like the monthly sales one.
async function openOpexSummary() {
  const card = document.getElementById("salesSummaryCard");
  card.innerHTML = `<p class="p-10 text-center text-sm text-gray-400">Working it out&hellip;</p>`;
  opsOpenModal("salesSummaryModal");

  const year = opsOpex.year;
  let prevTotal = 0;
  try {
    const prev = await opsApi(`/api/ops/monthly-opex?year=${year - 1}`);
    prevTotal = prev.months.reduce((n, r) => n + opexRowTotal(r), 0);
  } catch (err) {
    // no earlier year to compare with is fine
  }

  const rows = opsOpex.months;
  const monthTotals = rows.map(opexRowTotal);
  const total = monthTotals.reduce((n, v) => n + v, 0);
  const filled = monthTotals.map((v, i) => [v, i]).filter(([v]) => v > 0);
  const avg = filled.length ? total / filled.length : 0;
  const high = filled.reduce((a, c) => (!a || c[0] > a[0] ? c : a), null);
  const low = filled.reduce((a, c) => (!a || c[0] < a[0] ? c : a), null);
  const gp = opsOpex.gp || 0;
  const net = gp - total;
  const categories = OPEX_COLS.map(([f, label]) => [label, rows.reduce((n, r) => n + (r[f] || 0), 0)])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  const topMonth = Math.max(1, ...monthTotals);

  const tile = (label, value, sub, dark = false) => `
    <div class="${dark ? "bg-brand-blue text-white" : "bg-gray-50 border border-gray-100"} rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono ${dark ? "text-white/60" : "text-gray-400"}">${label}</p>
      <p class="font-semibold text-2xl mt-0.5">${value}</p>
      <div class="text-xs mt-1 ${dark ? "[&_.text-gray-400]:text-white/50" : ""}">${sub || "&nbsp;"}</div>
    </div>`;
  const change = prevTotal ? deltaHTML(pctChange(total, prevTotal), `vs ${year - 1}`, false) : "";

  const bars = rows
    .map((r, i) => {
      const v = monthTotals[i];
      const h = v ? Math.max(4, Math.round((v / topMonth) * 80)) : 0;
      return `<div class="flex-1 flex flex-col items-center justify-end gap-1" title="${OPS_MONTHS[i]}${v ? " - " + printMoney(v) : ""}">
        <span class="block w-full rounded-sm bg-brand-blue" style="height:${h}px"></span>
        <span class="text-[11px] text-gray-400">${OPS_MONTHS[i].slice(0, 3)}</span></div>`;
    })
    .join("");
  const catBars = categories.length
    ? categories
        .map(([label, v]) => `<div>
          <div class="flex justify-between text-sm"><span>${label}</span><span class="font-semibold">${printMoney(v)} <span class="text-gray-400 font-normal">${((v / total) * 100).toFixed(1)}%</span></span></div>
          <div class="h-2 rounded-full bg-gray-100 mt-1"><div class="h-2 rounded-full bg-brand-blue" style="width:${(v / total) * 100}%"></div></div></div>`)
        .join("")
    : `<p class="text-sm text-gray-400">No costs entered for ${year} yet.</p>`;

  card.innerHTML = `
    <div class="bg-brand-blue text-white px-6 py-5 flex items-start justify-between gap-4">
      <div>
        <p class="text-[11px] uppercase tracking-widest text-white/60 font-mono">Operating expense report</p>
        <h3 class="font-display font-semibold text-3xl leading-tight">Year ${year}</h3>
      </div>
      <div class="text-right shrink-0">
        <p class="font-display font-semibold">Metro Packaging Depot</p>
        <p class="text-xs text-white/60">${filled.length} month${filled.length === 1 ? "" : "s"} entered</p>
        <button type="button" id="salesSummaryClose" class="mt-1 text-xs text-white/70 hover:text-white underline">Close</button>
      </div>
    </div>
    <div class="p-6 flex flex-col gap-5">
      <div class="grid grid-cols-2 gap-3">
        ${tile("Total operating expense", printMoney(total), change, true)}
        ${tile("Monthly average", filled.length ? printMoney(avg) : "&mdash;", filled.length ? `over ${filled.length} month${filled.length === 1 ? "" : "s"}` : "")}
        ${tile("Highest month", high ? printMoney(high[0]) : "&mdash;", high ? OPS_MONTHS[high[1]] : "")}
        ${tile("Lowest month", low ? printMoney(low[0]) : "&mdash;", low ? OPS_MONTHS[low[1]] : "")}
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">Month by month</p>
        <div class="flex items-end gap-1.5" style="height:112px">${bars}</div>
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">Where it goes</p>
        <div class="flex flex-col gap-3">${catBars}</div>
      </div>
      <div class="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3">
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-1">Net profit for ${year}</p>
        <div class="grid grid-cols-3 gap-3 text-sm">
          <div><p class="text-gray-400 text-xs">Gross profit</p><p class="font-semibold">${printMoney(gp)}</p></div>
          <div><p class="text-gray-400 text-xs">Operating expense</p><p class="font-semibold">${printMoney(total)}</p></div>
          <div><p class="text-gray-400 text-xs">Net profit</p><p class="font-semibold">${printMoney(net)}</p></div>
        </div>
      </div>
      <p class="text-[11px] text-gray-400">Net profit is the year's gross profit from Monthly Sales less the operating expense above.${prevTotal ? ` The change compares with ${year - 1}.` : ""}</p>
    </div>`;
  document.getElementById("salesSummaryClose").addEventListener("click", closeSalesSummary);
}

document.getElementById("opexBody").addEventListener("click", (e) => {
  if (e.target.closest(".opex-summary-btn")) return openOpexSummary();
  if (e.target.closest("#opexMeterToggle")) {
    opexMeterOpen = !opexMeterOpen;
    document.getElementById("opexMeterBody").classList.toggle("hidden", !opexMeterOpen);
    document.getElementById("opexMeterCaret").innerHTML = opexMeterOpen ? "&#9662;" : "&#9656;";
  }
});

document.getElementById("opexBody").addEventListener("change", async (e) => {
  const input = e.target;
  const m = Number(input.dataset.m);
  if (!m) return;
  const row = opsOpex.months[m - 1];
  const value = opsNumValue(input);
  if (value === null) {
    opsToast("That needs to be a number.");
    return renderOpex();
  }
  try {
    if (input.dataset.f) {
      await opsApi("/api/ops/monthly-opex", "POST", { year: opsOpex.year, month: m, field: input.dataset.f, value });
      row[input.dataset.f] = value === "" ? null : value;
    } else {
      const res = await opsApi("/api/ops/electric", "POST", { year: opsOpex.year, month: m, field: input.dataset.meter, value });
      row[input.dataset.meter] = value === "" ? null : value;
      if (res.electric !== null && res.electric !== undefined) {
        row.electric = res.electric;
        const cell = document.querySelector(`input[data-m="${m}"][data-f="electric"]`);
        if (cell) cell.value = opsFmt(res.electric);
      }
    }
  } catch (err) {
    opsToast(err.message);
    return loadMonthlyOpex(opsOpex.year);
  }
  // the peso sign appears once a cell has a figure in it
  const peso = input.parentElement && input.parentElement.querySelector(".ops-peso");
  if (peso) peso.classList.toggle("invisible", !value);
  opexRecompute();
});
document.getElementById("opexYear").addEventListener("change", (e) => loadMonthlyOpex(Number(e.target.value)));

// ---------------------------------------------------------------------------
// Supplier
// ---------------------------------------------------------------------------
let opsSuppliers = [];

async function loadSuppliers() {
  const body = document.getElementById("suppliersBody");
  try {
    opsSuppliers = (await opsApi("/api/ops/suppliers")).suppliers;
  } catch (err) {
    body.innerHTML = `<tr><td colspan="10" class="text-sm text-gray-500 p-6 text-center">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  body.innerHTML = opsSuppliers.length
    ? opsSuppliers
        .map((s) => `<tr>
          <td class="px-3 py-1.5 font-medium text-gray-900"><button type="button" class="supplier-open hover:text-brand-blue text-left" data-id="${s.id}">${escapeHtml(s.name)} &rsaquo;</button></td>
          <td class="px-3 py-1.5">${opsText(s.contact_person, `data-id="${s.id}" data-f="contact_person"`, "", 'placeholder="—"')}</td>
          <td class="px-3 py-1.5">${opsText(s.contact_number, `data-id="${s.id}" data-f="contact_number"`, "", 'inputmode="tel" placeholder="—"')}</td>
          <td class="px-3 py-1.5">${opsText(s.location, `data-id="${s.id}" data-f="location"`)}</td>
          <td class="px-3 py-1.5">${opsText(s.product, `data-id="${s.id}" data-f="product"`)}</td>
          <td class="px-3 py-1.5">${opsText(s.terms, `data-id="${s.id}" data-f="terms"`, "", 'placeholder="Pay on order"')}</td>
          <td class="px-3 py-1.5 text-right">${printMoney(s.ordered)}</td>
          <td class="px-3 py-1.5 text-right">${printMoney(s.paid)}</td>
          <td class="px-3 py-1.5 text-right font-medium ${s.balance > 0.005 ? "text-red-600" : s.balance < -0.005 ? "text-green-600" : "text-gray-400"}">${s.balance < -0.005 ? "-" : ""}${printMoney(Math.abs(s.balance))}${s.balance < -0.005 ? ` <span class="text-[11px] font-normal">credit</span>` : ""}</td>
          <td class="px-3 py-1.5 text-right whitespace-nowrap">${OPS_EDIT && s.balance > 0.005 ? `<button type="button" class="supplier-pay text-xs border border-gray-300 rounded-md px-2 py-0.5 hover:border-brand-blue hover:text-brand-blue transition" data-id="${s.id}">Pay</button>` : ""}
            ${OPS_EDIT ? `<button type="button" class="supplier-del text-gray-300 hover:text-red-600 ml-2" data-id="${s.id}" aria-label="Delete">&#10005;</button>` : ""}</td></tr>`)
        .join("")
    : `<tr><td colspan="10" class="text-sm text-gray-400 p-6 text-center">No suppliers yet.</td></tr>`;
}

document.getElementById("suppliersBody").addEventListener("change", async (e) => {
  const input = e.target;
  if (!input.dataset.id) return;
  try {
    await opsApi(`/api/ops/suppliers/${input.dataset.id}`, "POST", { [input.dataset.f]: input.value });
  } catch (err) {
    opsToast(err.message);
  }
  loadSuppliers();
});
let supplierPayTarget = null;
function openSupplierPay(s) {
  supplierPayTarget = s.id;
  document.getElementById("supplierPayTitle").textContent = `Pay ${s.name}`;
  document.getElementById("supplierPayOwed").textContent = `${printMoney(s.balance)} outstanding. A payment is applied to the oldest unpaid purchase orders first.`;
  document.getElementById("supplierPayDate").value = isoDate(new Date());
  document.getElementById("supplierPayAmount").value = "";
  document.getElementById("supplierPayError").classList.add("hidden");
  opsOpenModal("supplierPayModal");
  document.getElementById("supplierPayAmount").focus();
}
document.getElementById("suppliersBody").addEventListener("click", async (e) => {
  const opener = e.target.closest(".supplier-open");
  if (opener) return openSupplierCard(Number(opener.dataset.id));
  const pay = e.target.closest(".supplier-pay");
  if (pay) return openSupplierPay(opsSuppliers.find((x) => String(x.id) === pay.dataset.id));
  const del = e.target.closest(".supplier-del");
  if (!del) return;
  const s = opsSuppliers.find((x) => String(x.id) === del.dataset.id);
  const ok = await confirmDialog("A supplier with purchase orders can't be deleted.", { title: `Delete ${s.name}?` });
  if (!ok) return;
  try {
    await opsApi(`/api/ops/suppliers/${s.id}`, "DELETE");
  } catch (err) {
    opsToast(err.message);
  }
  loadSuppliers();
});
document.getElementById("supplierAddBtn").addEventListener("click", () => {
  ["supplierName", "supplierContactPerson", "supplierContactNumber", "supplierLocation", "supplierProduct"].forEach((id) => (document.getElementById(id).value = ""));
  document.getElementById("supplierError").classList.add("hidden");
  opsOpenModal("supplierModal");
  document.getElementById("supplierName").focus();
});
document.getElementById("supplierPayCancel").addEventListener("click", () => opsCloseModal("supplierPayModal"));
document.getElementById("supplierPaySave").addEventListener("click", async () => {
  const errorEl = document.getElementById("supplierPayError");
  try {
    await opsApi(`/api/ops/suppliers/${supplierPayTarget}/pay`, "POST", {
      pay_date: document.getElementById("supplierPayDate").value,
      amount: document.getElementById("supplierPayAmount").value,
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  opsCloseModal("supplierPayModal");
  await loadSuppliers();
  // paying from a supplier's card: show it again with the new balance
  if (supplierCardId && !document.getElementById("salesSummaryModal").classList.contains("hidden")) openSupplierCard(supplierCardId);
});
document.getElementById("supplierCancel").addEventListener("click", () => opsCloseModal("supplierModal"));
document.getElementById("supplierSave").addEventListener("click", async () => {
  const errorEl = document.getElementById("supplierError");
  try {
    await opsApi("/api/ops/suppliers", "POST", {
      name: document.getElementById("supplierName").value,
      contact_person: document.getElementById("supplierContactPerson").value,
      contact_number: document.getElementById("supplierContactNumber").value,
      location: document.getElementById("supplierLocation").value,
      product: document.getElementById("supplierProduct").value,
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  opsCloseModal("supplierModal");
  loadSuppliers();
});

// Supplier summary card - what we buy, from whom, and what is still owed,
// across every year on record. Built to be screenshotted.
async function openSupplierSummary() {
  supplierCardId = null;
  const card = document.getElementById("salesSummaryCard");
  card.innerHTML = `<p class="p-10 text-center text-sm text-gray-400">Working it out&hellip;</p>`;
  opsOpenModal("salesSummaryModal");

  let suppliers = [];
  const orders = [];
  try {
    suppliers = (await opsApi("/api/ops/suppliers")).suppliers;
    const first = await opsApi("/api/ops/purchase-orders");
    orders.push(...first.pos);
    for (const y of first.years.filter((y) => y !== first.year)) {
      orders.push(...(await opsApi(`/api/ops/purchase-orders?year=${y}`)).pos);
    }
  } catch (err) {
    card.innerHTML = `<p class="p-10 text-center text-sm text-gray-500">${escapeHtml(err.message)}</p>`;
    return;
  }

  const ordered = orders.reduce((n, p) => n + p.amount, 0);
  const paid = orders.reduce((n, p) => n + p.paid, 0);
  const owed = ordered - paid;
  const count = orders.length;
  const biggest = orders.reduce((a, p) => (!a || p.amount > a.amount ? p : a), null);

  const bySupplier = suppliers
    .filter((s) => s.ordered > 0)
    .sort((a, b) => b.ordered - a.ordered);
  const top = bySupplier[0];

  const monthTotals = new Map();
  orders.forEach((p) => {
    const k = p.order_date.slice(0, 7);
    monthTotals.set(k, (monthTotals.get(k) || 0) + p.amount);
  });
  const monthKeys = [...monthTotals.keys()].sort();
  const nowKey = salesIsoToday().slice(0, 7);
  const fullMonths = monthKeys.filter((k) => k < nowKey);
  const lastSix = fullMonths.slice(-6);
  const avgMonth = lastSix.length ? lastSix.reduce((n, k) => n + monthTotals.get(k), 0) / lastSix.length : 0;
  const peak = Math.max(1, ...monthKeys.map((k) => monthTotals.get(k)));

  const yearTotals = new Map();
  orders.forEach((p) => yearTotals.set(p.order_date.slice(0, 4), (yearTotals.get(p.order_date.slice(0, 4)) || 0) + p.amount));
  const years = [...yearTotals.keys()].sort();

  const tile = (label, value, sub, dark = false) => `
    <div class="${dark ? "bg-brand-blue text-white" : "bg-gray-50 border border-gray-100"} rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono ${dark ? "text-white/60" : "text-gray-400"}">${label}</p>
      <p class="font-semibold text-2xl mt-0.5">${value}</p>
      <div class="text-xs mt-1 ${dark ? "[&_.text-gray-400]:text-white/50" : "text-gray-500"}">${sub || "&nbsp;"}</div>
    </div>`;
  const stat = (label, value, sub = "") => `
    <div class="border border-gray-100 rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="font-semibold text-lg mt-0.5">${value}</p>
      ${sub ? `<p class="text-xs text-gray-400 mt-0.5">${sub}</p>` : ""}
    </div>`;

  const bars = monthKeys
    .map((k) => {
      const v = monthTotals.get(k);
      const h = Math.max(3, Math.round((v / peak) * 80));
      const m = Number(k.slice(5, 7));
      return `<div class="flex-1 min-w-[18px] flex flex-col items-center justify-end gap-1" title="${OPS_MONTHS[m - 1]} ${k.slice(0, 4)} - ${printMoney(v)}">
        <span class="block w-full rounded-sm ${k === nowKey ? "bg-brand-blue/40" : "bg-brand-blue"}" style="height:${h}px"></span>
        <span class="text-[10px] text-gray-400">${OPS_MONTHS[m - 1].slice(0, 1)}</span></div>`;
    })
    .join("");

  const supplierBars = bySupplier
    .slice(0, 8)
    .map((s) => `<div>
      <div class="flex justify-between text-sm"><span>${escapeHtml(s.name)}</span><span class="font-semibold">${printMoney(s.ordered)} <span class="text-gray-400 font-normal">${((s.ordered / ordered) * 100).toFixed(1)}%</span></span></div>
      <div class="h-2 rounded-full bg-gray-100 mt-1"><div class="h-2 rounded-full bg-brand-blue" style="width:${(s.ordered / ordered) * 100}%"></div></div></div>`)
    .join("");
  const rest = bySupplier.slice(8);

  const owing = suppliers.filter((s) => Math.abs(s.balance) > 0.005).sort((a, b) => b.balance - a.balance);
  const owingHTML = owing.length
    ? owing
        .map((s) => `<div class="flex justify-between text-sm py-1 border-b border-gray-100 last:border-0"><span>${escapeHtml(s.name)}${s.terms ? ` <span class="text-xs text-gray-400">${escapeHtml(s.terms)}</span>` : ""}</span><span class="font-semibold ${s.balance > 0 ? "text-red-600" : "text-green-600"}">${s.balance < 0 ? "-" : ""}${printMoney(Math.abs(s.balance))}${s.balance < 0 ? " <span class=\"text-xs font-normal\">credit</span>" : ""}</span></div>`)
        .join("")
    : `<p class="text-sm text-gray-400">Nothing outstanding.</p>`;

  const yearStrip = years
    .map((y, i) => {
      const prev = i ? yearTotals.get(years[i - 1]) : 0;
      const partial = String(new Date().getFullYear()) === y;
      return `<div><p class="text-gray-400 text-xs">${y}${partial ? " so far" : ""}</p><p class="font-semibold">${printMoney(yearTotals.get(y))}</p>${prev && !partial ? `<p class="text-xs">${deltaHTML(pctChange(yearTotals.get(y), prev), `vs ${years[i - 1]}`, false)}</p>` : ""}</div>`;
    })
    .join("");

  card.innerHTML = `
    <div class="bg-brand-blue text-white px-6 py-5 flex items-start justify-between gap-4">
      <div>
        <p class="text-[11px] uppercase tracking-widest text-white/60 font-mono">Supplier report</p>
        <h3 class="font-display font-semibold text-3xl leading-tight">${years.length > 1 ? `${years[0]} &ndash; ${years[years.length - 1]}` : years[0] || "No orders yet"}</h3>
      </div>
      <div class="text-right shrink-0">
        <p class="font-display font-semibold">Metro Packaging Depot</p>
        <p class="text-xs text-white/60">${bySupplier.length} supplier${bySupplier.length === 1 ? "" : "s"}</p>
        <button type="button" id="salesSummaryClose" class="mt-1 text-xs text-white/70 hover:text-white underline">Close</button>
      </div>
    </div>
    <div class="p-6 flex flex-col gap-5">
      <div class="grid grid-cols-2 gap-3">
        ${tile("Total ordered", printMoney(ordered), `${count} purchase order${count === 1 ? "" : "s"}`, true)}
        ${tile("Paid", printMoney(paid), ordered ? `${((paid / ordered) * 100).toFixed(1)}% of what was ordered` : "")}
        ${tile("Still owed", printMoney(Math.max(0, owed)), owed > 0.005 ? "across open and part-paid orders" : "all settled")}
        ${tile("Average order", count ? printMoney(ordered / count) : "&mdash;", biggest ? `largest ${printMoney(biggest.amount)} &middot; ${escapeHtml(biggest.supplier)}` : "")}
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        ${stat("Top supplier", top ? escapeHtml(top.name) : "&mdash;", top && ordered ? `${((top.ordered / ordered) * 100).toFixed(1)}% of all spend` : "")}
        ${stat("Average month", lastSix.length ? printMoney(avgMonth) : "&mdash;", lastSix.length ? `last ${lastSix.length} full month${lastSix.length === 1 ? "" : "s"}` : "")}
        ${stat("Top 3 share", bySupplier.length ? `${((bySupplier.slice(0, 3).reduce((n, s) => n + s.ordered, 0) / ordered) * 100).toFixed(1)}%` : "&mdash;", "of spend with three suppliers")}
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">Spend by month</p>
        <div class="flex items-end gap-1" style="height:104px">${bars}</div>
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">Where the money goes</p>
        <div class="flex flex-col gap-3">${supplierBars}</div>
        ${rest.length ? `<p class="text-xs text-gray-400 mt-2">+ ${rest.length} more, ${printMoney(rest.reduce((n, s) => n + s.ordered, 0))} together</p>` : ""}
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-1">Balance by supplier</p>
        ${owingHTML}
      </div>
      <div class="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3">
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-1">By year</p>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">${yearStrip}</div>
      </div>
      <p class="text-[11px] text-gray-400">A negative balance is a credit: more was paid to that supplier than was ordered. The current month is still in progress and left out of the monthly average.</p>
    </div>`;
  document.getElementById("salesSummaryClose").addEventListener("click", closeSalesSummary);
}
document.getElementById("supplierSummaryBtn").addEventListener("click", openSupplierSummary);

// One supplier's card: its figures, its orders, and - for the superuser - the
// place its name and details are edited (the table only shows the name).
async function fetchAllPurchaseOrders() {
  const first = await opsApi("/api/ops/purchase-orders");
  const orders = [...first.pos];
  for (const y of first.years.filter((y) => y !== first.year)) {
    orders.push(...(await opsApi(`/api/ops/purchase-orders?year=${y}`)).pos);
  }
  return orders;
}

async function openSupplierCard(supplierId) {
  supplierCardId = supplierId;
  const card = document.getElementById("salesSummaryCard");
  card.innerHTML = `<p class="p-10 text-center text-sm text-gray-400">Working it out&hellip;</p>`;
  opsOpenModal("salesSummaryModal");

  let suppliers;
  let all;
  try {
    suppliers = (await opsApi("/api/ops/suppliers")).suppliers;
    all = await fetchAllPurchaseOrders();
  } catch (err) {
    card.innerHTML = `<p class="p-10 text-center text-sm text-gray-500">${escapeHtml(err.message)}</p>`;
    return;
  }
  const s = suppliers.find((x) => x.id === supplierId);
  if (!s) {
    closeSalesSummary();
    return;
  }
  const orders = all.filter((p) => p.supplier_id === supplierId).sort((a, b) => b.order_date.localeCompare(a.order_date) || b.txn_no.localeCompare(a.txn_no, undefined, { numeric: true }));
  const totalAll = suppliers.reduce((n, x) => n + x.ordered, 0);
  const count = orders.length;
  const biggest = orders.reduce((a, p) => (!a || p.amount > a.amount ? p : a), null);
  const open = orders.filter((p) => p.balance > 0.005);

  const monthTotals = new Map();
  const yearTotals = new Map();
  orders.forEach((p) => {
    const k = p.order_date.slice(0, 7);
    monthTotals.set(k, (monthTotals.get(k) || 0) + p.amount);
    yearTotals.set(k.slice(0, 4), (yearTotals.get(k.slice(0, 4)) || 0) + p.amount);
  });
  const monthKeys = [...monthTotals.keys()].sort();
  const peak = Math.max(1, ...monthKeys.map((k) => monthTotals.get(k)));
  const years = [...yearTotals.keys()].sort();
  const nowKey = salesIsoToday().slice(0, 7);

  const tile = (label, value, sub, dark = false) => `
    <div class="${dark ? "bg-brand-blue text-white" : "bg-gray-50 border border-gray-100"} rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono ${dark ? "text-white/60" : "text-gray-400"}">${label}</p>
      <p class="font-semibold text-2xl mt-0.5">${value}</p>
      <div class="text-xs mt-1 ${dark ? "text-white/60" : "text-gray-500"}">${sub || "&nbsp;"}</div>
    </div>`;
  const stat = (label, value, sub = "") => `
    <div class="border border-gray-100 rounded-xl px-4 py-3">
      <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="font-semibold text-lg mt-0.5">${value}</p>
      ${sub ? `<p class="text-xs text-gray-400 mt-0.5">${sub}</p>` : ""}
    </div>`;
  const field = (label, key, value, ph) => `
    <label class="text-sm block">
      <span class="text-[11px] uppercase tracking-wide font-mono text-gray-400 block mb-1">${label}</span>
      ${OPS_EDIT
        ? `<input type="text" data-supplier-field="${key}" value="${escapeHtml(value || "")}" placeholder="${ph}" class="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />`
        : `<span>${escapeHtml(value || "") || "&mdash;"}</span>`}
    </label>`;

  const bars = monthKeys
    .map((k) => {
      const v = monthTotals.get(k);
      const h = Math.max(3, Math.round((v / peak) * 70));
      const m = Number(k.slice(5, 7));
      return `<div class="flex-1 min-w-[18px] flex flex-col items-center justify-end gap-1" title="${OPS_MONTHS[m - 1]} ${k.slice(0, 4)} - ${printMoney(v)}">
        <span class="block w-full rounded-sm ${k === nowKey ? "bg-brand-blue/40" : "bg-brand-blue"}" style="height:${h}px"></span>
        <span class="text-[10px] text-gray-400">${OPS_MONTHS[m - 1].slice(0, 1)}</span></div>`;
    })
    .join("");

  // Orders can be shown in full, and each order's payments can be opened
  // (all at once, or one by one) - so a statement can be screenshotted.
  const view = { all: false, pays: false, open: new Set() };
  const drawOrders = () => {
    const host = document.getElementById("supplierCardOrders");
    if (!host) return;
    const shown = view.all ? orders : orders.slice(0, 10);
    const rows = shown
      .map((p) => {
        const expanded = view.pays || view.open.has(p.id);
        const pays = expanded
          ? p.payments.length
            ? p.payments
                .map((x) => `<tr class="bg-gray-50"><td></td><td colspan="2" class="py-0.5 pl-4 text-xs text-gray-500">&#8627; Paid ${opsDateLabel(x.pay_date)}${x.note ? ` &middot; ${escapeHtml(x.note)}` : ""}</td><td class="py-0.5 pr-3 text-right text-xs text-gray-600 whitespace-nowrap">${printMoney(x.amount)}</td><td></td></tr>`)
                .join("")
            : `<tr class="bg-gray-50"><td></td><td colspan="4" class="py-0.5 pl-4 text-xs text-gray-400 italic">&#8627; No payments yet</td></tr>`
          : "";
        return `<tr class="border-b border-gray-100">
          <td class="py-1 pr-3 text-gray-500 whitespace-nowrap"><button type="button" class="card-pay-toggle text-gray-400 hover:text-brand-blue mr-1" data-po="${p.id}" aria-label="Show payments">${expanded ? "&#9662;" : "&#9656;"}</button>${opsDateLabel(p.order_date)}</td>
          <td class="py-1 pr-3 whitespace-nowrap">${escapeHtml(p.txn_no)}</td>
          <td class="py-1 pr-3 text-gray-500">${escapeHtml(p.description || "") || "&mdash;"}</td>
          <td class="py-1 pr-3 text-right whitespace-nowrap">${printMoney(p.amount)}</td>
          <td class="py-1 text-right"><span class="text-xs rounded-full px-2 py-0.5 ${PO_STATUS_CLASS[p.status]}">${p.status}</span></td></tr>${pays}`;
      })
      .join("");
    host.innerHTML = `
      <div class="flex items-center justify-between mb-1">
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400">${view.all ? "All orders" : "Latest orders"}</p>
        <span class="text-xs">
          <button type="button" id="cardTogglePays" class="text-brand-blue hover:underline">${view.pays ? "Hide payments" : "Show payments"}</button>
          ${count > 10 ? `<span class="text-gray-300 mx-1">&middot;</span><button type="button" id="cardToggleAll" class="text-brand-blue hover:underline">${view.all ? "Latest 10" : `All ${count}`}</button>` : ""}
        </span>
      </div>
      <table class="w-full text-sm"><tbody>${rows}</tbody></table>`;
    document.getElementById("cardTogglePays").addEventListener("click", () => {
      view.pays = !view.pays;
      view.open.clear();
      drawOrders();
    });
    const allBtn = document.getElementById("cardToggleAll");
    if (allBtn) allBtn.addEventListener("click", () => {
      view.all = !view.all;
      drawOrders();
    });
    host.querySelectorAll(".card-pay-toggle").forEach((btn) =>
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.po);
        view.open.has(id) ? view.open.delete(id) : view.open.add(id);
        drawOrders();
      })
    );
  };

  const yearStrip = years
    .map((y, i) => {
      const prev = i ? yearTotals.get(years[i - 1]) : 0;
      const partial = String(new Date().getFullYear()) === y;
      return `<div><p class="text-gray-400 text-xs">${y}${partial ? " so far" : ""}</p><p class="font-semibold">${printMoney(yearTotals.get(y))}</p>${prev && !partial ? `<p class="text-xs">${deltaHTML(pctChange(yearTotals.get(y), prev), `vs ${years[i - 1]}`, false)}</p>` : ""}</div>`;
    })
    .join("");

  card.innerHTML = `
    <div class="bg-brand-blue text-white px-6 py-5 flex items-start justify-between gap-4">
      <div class="min-w-0 flex-1">
        <p class="text-[11px] uppercase tracking-widest text-white/60 font-mono">Supplier</p>
        ${OPS_EDIT
          ? `<input type="text" data-supplier-field="name" value="${escapeHtml(s.name)}" class="w-full bg-transparent border-b border-white/30 focus:border-white font-display font-semibold text-3xl leading-tight outline-none" />`
          : `<h3 class="font-display font-semibold text-3xl leading-tight">${escapeHtml(s.name)}</h3>`}
      </div>
      <div class="text-right shrink-0">
        <p class="font-display font-semibold">Metro Packaging Depot</p>
        <p class="text-xs text-white/60">${count} purchase order${count === 1 ? "" : "s"}</p>
        <button type="button" id="salesSummaryClose" class="mt-1 text-xs text-white/70 hover:text-white underline">Close</button>
      </div>
    </div>
    <div class="p-6 flex flex-col gap-5">
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        ${field("Contact person", "contact_person", s.contact_person, "Not on file")}
        ${field("Contact number", "contact_number", s.contact_number, "Not on file")}
        ${field("Location", "location", s.location, "Not on file")}
        ${field("Product", "product", s.product, "Not on file")}
        ${field("Terms", "terms", s.terms, "Pay on order")}
      </div>
      <div class="grid grid-cols-2 gap-3">
        ${tile("Total ordered", printMoney(s.ordered), totalAll ? `${((s.ordered / totalAll) * 100).toFixed(1)}% of all supplier spend` : "", true)}
        ${tile("Paid", printMoney(s.paid), s.ordered ? `${((s.paid / s.ordered) * 100).toFixed(1)}% of what was ordered` : "")}
        ${tile(s.balance < -0.005 ? "Credit" : "Still owed", printMoney(Math.abs(s.balance)), s.balance > 0.005 ? `${open.length} open or part-paid order${open.length === 1 ? "" : "s"}${OPS_EDIT ? ` &middot; <button type="button" id="supplierCardPay" class="text-brand-blue underline">Pay</button>` : ""}` : s.balance < -0.005 ? "paid more than was ordered" : "all settled")}
        ${tile("Average order", count ? printMoney(s.ordered / count) : "&mdash;", biggest ? `largest ${printMoney(biggest.amount)} &middot; ${escapeHtml(biggest.txn_no)}` : "")}
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        ${stat("First order", count ? opsDateLabel(orders[count - 1].order_date) : "&mdash;")}
        ${stat("Latest order", count ? opsDateLabel(orders[0].order_date) : "&mdash;")}
        ${stat("Orders per month", monthKeys.length ? (count / monthKeys.length).toFixed(1) : "&mdash;", monthKeys.length ? `across ${monthKeys.length} active month${monthKeys.length === 1 ? "" : "s"}` : "")}
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-2">Spend by month</p>
        ${monthKeys.length ? `<div class="flex items-end gap-1" style="height:90px">${bars}</div>` : `<p class="text-sm text-gray-400">No orders yet.</p>`}
      </div>
      ${years.length ? `<div class="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3">
        <p class="text-[11px] uppercase tracking-wide font-mono text-gray-400 mb-1">By year</p>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">${yearStrip}</div></div>` : ""}
      ${count ? `<div id="supplierCardOrders"></div>` : ""}
    </div>`;
  document.getElementById("salesSummaryClose").addEventListener("click", closeSalesSummary);
  drawOrders();
  const payBtn = document.getElementById("supplierCardPay");
  if (payBtn) payBtn.addEventListener("click", () => openSupplierPay(s));
}

// the card is where a supplier is edited: each field saves as you leave it
document.getElementById("salesSummaryCard").addEventListener("change", async (e) => {
  const input = e.target;
  const key = input.dataset && input.dataset.supplierField;
  if (!key || !supplierCardId) return;
  try {
    await opsApi(`/api/ops/suppliers/${supplierCardId}`, "POST", { [key]: input.value });
  } catch (err) {
    opsToast(err.message);
    return openSupplierCard(supplierCardId);
  }
  loadSuppliers();
});

// ---------------------------------------------------------------------------
// Purchase Order - supplier POs and the payments against them
// ---------------------------------------------------------------------------
let opsPO = { year: null, years: [], pos: [], monthly: {}, total_purchase: 0, total_payments: 0 };
const poOpen = new Set();
let poPayTarget = null; // po id a payment is being logged against
// newest orders first until told otherwise; the filters narrow the year's list
const poFilters = { q: "", supplier: "", status: "", month: "", dir: "desc" };
// the table shows a page at a time; Next / Prev / the numbers move through the
// filtered list, and anything that changes the list goes back to page one
const PO_PAGE_SIZE = 20;
let poPage = 1;

function poVisible() {
  const q = poFilters.q.trim().toLowerCase();
  const list = opsPO.pos.filter(
    (p) =>
      (!poFilters.supplier || p.supplier === poFilters.supplier) &&
      (!poFilters.status || p.status === poFilters.status) &&
      (!poFilters.month || Number(p.order_date.slice(5, 7)) === Number(poFilters.month)) &&
      (!q || `${p.txn_no} ${p.supplier} ${p.description || ""}`.toLowerCase().includes(q))
  );
  const sign = poFilters.dir === "desc" ? -1 : 1;
  return list.sort((a, b) => sign * (a.order_date.localeCompare(b.order_date) || a.txn_no.localeCompare(b.txn_no, undefined, { numeric: true })));
}

// the dropdowns list what this year actually has, keeping any pick that still exists
function fillPoFilters() {
  const keep = (id, value) => {
    const el = document.getElementById(id);
    if ([...el.options].some((o) => o.value === value)) el.value = value;
    else el.value = "";
  };
  const suppliers = [...new Set(opsPO.pos.map((p) => p.supplier))].sort((a, b) => a.localeCompare(b));
  document.getElementById("poFilterSupplier").innerHTML =
    `<option value="">All suppliers</option>` + suppliers.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
  document.getElementById("poFilterMonth").innerHTML =
    `<option value="">All months</option>` + OPS_MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join("");
  keep("poFilterSupplier", poFilters.supplier);
  keep("poFilterMonth", poFilters.month);
  poFilters.supplier = document.getElementById("poFilterSupplier").value;
  poFilters.month = document.getElementById("poFilterMonth").value;
}
const PO_STATUS_CLASS = {
  Paid: "bg-green-100 text-green-700",
  Partial: "bg-amber-100 text-amber-700",
  Open: "bg-gray-100 text-gray-600",
};

async function loadPurchaseOrders(year) {
  const body = document.getElementById("poBody");
  try {
    opsPO = await opsApi("/api/ops/purchase-orders" + (year ? `?year=${year}` : ""));
    opsSuppliers = (await opsApi("/api/ops/suppliers")).suppliers;
  } catch (err) {
    opsLoadError(body, err);
    return;
  }
  opsFillYears(document.getElementById("poYear"), opsPO.years, opsPO.year);
  fillPoFilters();
  document.getElementById("poSupplierList").innerHTML = opsSuppliers.map((s) => `<option value="${escapeHtml(s.name)}"></option>`).join("");
  renderPurchaseOrders();
}

function renderPurchaseOrders() {
  const kpi = (label, value, cls = "") =>
    `<div class="bg-white border border-gray-200 rounded-lg px-3 py-2"><p class="${opsHead}">${label}</p><p class="font-semibold text-lg ${cls}">${printMoney(value)}</p></div>`;
  // the three figures follow the filters, so "FK Merchandising, Partial" shows what is owed there
  const visible = poVisible();
  const totalPurchase = visible.reduce((n, p) => n + p.amount, 0);
  const totalPaid = visible.reduce((n, p) => n + p.paid, 0);
  const balance = totalPurchase - totalPaid;
  document.getElementById("poKpis").innerHTML =
    kpi("Total purchase", totalPurchase) + kpi("Payments", totalPaid) + kpi("Balance", balance, balance > 0 ? "text-red-600" : "");
  const filtered = visible.length !== opsPO.pos.length;
  document.getElementById("poCount").textContent = filtered ? `Showing ${visible.length} of ${opsPO.pos.length}` : `${opsPO.pos.length} order${opsPO.pos.length === 1 ? "" : "s"}`;

  // one page of the filtered list (an edit that moves or removes rows can leave
  // the page being looked at past the end, so it is pulled back)
  const poPages = Math.max(1, Math.ceil(visible.length / PO_PAGE_SIZE));
  poPage = Math.min(Math.max(1, poPage), poPages);
  const pageRows = visible.slice((poPage - 1) * PO_PAGE_SIZE, poPage * PO_PAGE_SIZE);
  renderPoPager(visible.length, poPages);

  const body = document.getElementById("poBody");
  if (!visible.length) {
    body.innerHTML = `<p class="text-sm text-gray-400 p-8 text-center">${
      opsPO.pos.length ? "No purchase orders match these filters." : `No purchase orders in ${opsPO.year}.`
    }</p>`;
  } else {
    const rows = pageRows
      .map((p) => {
        const open = poOpen.has(p.id);
        const pays = open
          ? `<tr class="bg-gray-50"><td colspan="9" class="px-3 py-2">
              <div class="max-w-md ml-6">
                ${p.boxes || p.delivery_date ? `<p class="text-xs text-gray-500 mb-1">${p.boxes ? `${p.boxes} boxes` : ""}${p.boxes && p.delivery_date ? " &middot; " : ""}${p.delivery_date ? `Delivered ${opsDateLabel(p.delivery_date)}` : ""}</p>` : ""}
                ${p.payments.length ? p.payments.map((x) => `<div class="flex items-center gap-2 py-0.5">
                    <span class="w-36">${opsDate(x.pay_date, `data-pay="${x.id}" data-f="pay_date"`)}</span>
                    <span class="w-36">${opsNum(x.amount, `data-pay="${x.id}" data-f="amount"`, "", true)}</span>
                    ${x.note ? `<span class="text-xs text-gray-400 italic">${escapeHtml(x.note)}</span>` : ""}
                    ${OPS_EDIT ? `<button type="button" class="pay-del text-gray-300 hover:text-red-600" data-pay="${x.id}" aria-label="Delete">&#10005;</button>` : ""}
                  </div>`).join("") : `<p class="text-xs text-gray-400 italic">No payments yet.</p>`}
                ${OPS_EDIT ? `<button type="button" class="pay-add text-xs text-brand-blue hover:underline mt-1" data-po="${p.id}">+ Log a payment</button>` : ""}
              </div></td></tr>`
          : "";
        return `<tr data-po="${p.id}">
          <td class="px-3 py-1.5 whitespace-nowrap">${opsDate(p.order_date, `data-po="${p.id}" data-f="order_date"`)}</td>
          <td class="px-3 py-1.5" style="min-width:6rem">${opsText(p.txn_no, `data-po="${p.id}" data-f="txn_no"`)}</td>
          <td class="px-3 py-1.5" style="min-width:9rem">${opsText(p.supplier, `data-po="${p.id}" data-f="supplier"`, "", 'list="poSupplierList"')}</td>
          <td class="px-3 py-1.5 text-gray-600" style="min-width:9rem">${opsText(p.description, `data-po="${p.id}" data-f="description"`, "", 'placeholder="—"')}</td>
          <td class="px-3 py-1.5" style="min-width:8.5rem">${opsNum(p.amount, `data-po="${p.id}" data-f="amount"`, "", true)}</td>
          <td class="px-3 py-1.5" style="min-width:8.5rem">${p.status === "Partial" ? opsPeso(p.paid) : ""}</td>
          <td class="px-3 py-1.5 ${p.balance > 0 ? "text-red-600" : "text-green-600"}" style="min-width:8.5rem">${Math.abs(p.balance) > 0.005 ? opsPeso(p.balance) : ""}</td>
          <td class="px-3 py-1.5"><span class="text-xs rounded-full px-2 py-0.5 ${PO_STATUS_CLASS[p.status]}">${p.status}</span></td>
          <td class="px-3 py-1.5 text-right whitespace-nowrap">
            <button type="button" class="po-toggle text-xs text-brand-blue hover:underline" data-po="${p.id}">${open ? "Hide" : "Payments"} (${p.payments.length})</button>
            ${OPS_EDIT ? `<button type="button" class="po-del text-gray-300 hover:text-red-600 ml-2" data-po="${p.id}" aria-label="Delete">&#10005;</button>` : ""}
          </td></tr>${pays}`;
      })
      .join("");
    body.innerHTML = `<table class="w-full text-sm">
      <thead><tr class="${opsHead} bg-gray-50 border-b border-gray-200">
        <th class="text-left px-3 py-2 po-sort cursor-pointer select-none" title="Click to reverse the order">Order date ${poFilters.dir === "desc" ? "&#9660;" : "&#9650;"}</th><th class="text-left px-3 py-2">Transaction no</th>
        <th class="text-left px-3 py-2">Supplier</th><th class="text-left px-3 py-2">Description</th><th class="text-right px-3 py-2">Amount</th>
        <th class="text-right px-3 py-2">Paid</th><th class="text-right px-3 py-2">Balance</th>
        <th class="text-left px-3 py-2">Status</th><th class="px-3 py-2"></th></tr></thead>
      <tbody class="divide-y divide-gray-100">${rows}</tbody></table>`;
  }

  renderPoMonthly();
}

// What was ordered in a month. This month's figure sits under the year and
// New PO buttons; "View year" opens every month in a popup. Looking at a year
// that is not this one has no "this month", so the card shows that year's total.
function renderPoMonthly() {
  const host = document.getElementById("poMonthly");
  if (!host) return;
  const months = Object.keys(opsPO.monthly).map(Number).sort((a, b) => a - b);
  const yearTotal = months.reduce((n, m) => n + Number(opsPO.monthly[m] || 0), 0);
  const now = new Date();
  const thisYear = Number(opsPO.year) === now.getFullYear();
  const label = thisYear ? `${OPS_MONTHS[now.getMonth()]} ${opsPO.year}` : `${opsPO.year} total`;
  const amount = thisYear ? Number(opsPO.monthly[now.getMonth() + 1] || 0) : yearTotal;
  host.innerHTML = `<div class="min-w-0">
      <p class="${opsHead}">Monthly transaction &middot; ${escapeHtml(label)}</p>
      <p class="font-semibold text-lg">${printMoney(amount)}</p>
    </div>
    <button type="button" id="poMonthlyBtn" class="text-xs font-semibold text-brand-blue border border-gray-200 rounded-lg px-2.5 py-1.5 hover:bg-gray-50 transition whitespace-nowrap">View year</button>`;
  document.getElementById("poMonthlyBtn").addEventListener("click", () => {
    document.getElementById("poMonthlyTitle").textContent = `Monthly transaction · ${opsPO.year}`;
    const currentMonth = thisYear ? now.getMonth() + 1 : 0;
    document.getElementById("poMonthlyList").innerHTML = months.length
      ? months
          .map(
            (m) => `<div class="flex justify-between gap-3 px-3 py-1.5 text-sm border-b border-gray-100 ${m === currentMonth ? "bg-blue-50 font-medium" : ""}"><span>${OPS_MONTHS[m - 1]}</span><span>${printMoney(opsPO.monthly[m])}</span></div>`
          )
          .join("") +
        `<div class="flex justify-between gap-3 px-3 py-2 text-sm font-semibold bg-gray-50 rounded-b-lg"><span>Total</span><span>${printMoney(yearTotal)}</span></div>`
      : `<p class="text-xs text-gray-400 italic px-3 py-3">Nothing yet.</p>`;
    opsOpenModal("poMonthlyModal");
  });
}

// "Orders 1-20 of 186" and Prev / numbers / Next, drawn into `host`; onPage(n) is
// called with the page that was picked. Used by the tables that show a page at a time.
function renderTablePager(host, { page, pages, total, size, noun, onPage }) {
  if (!total) {
    host.innerHTML = "";
    return;
  }
  const first = (page - 1) * size + 1;
  const last = Math.min(page * size, total);
  const btn = (label, target, { active = false, disabled = false } = {}) =>
    `<button type="button" data-tp="${target}" ${disabled ? "disabled" : ""} class="min-w-[2rem] px-2 py-1 rounded-md border text-sm ${
      active ? "bg-brand-blue text-white border-brand-blue" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
    } ${disabled ? "opacity-40 cursor-default" : ""}">${label}</button>`;
  host.innerHTML =
    `<span class="text-xs text-gray-500">${noun} ${first.toLocaleString("en-PH")}&ndash;${last.toLocaleString("en-PH")} of ${total.toLocaleString("en-PH")}</span>` +
    (pages > 1
      ? `<div class="flex flex-wrap items-center gap-1">` +
        btn("‹ Prev", page - 1, { disabled: page <= 1 }) +
        cupPrintsPagerItems(page, pages).map((n) => (n === "…" ? `<span class="px-1 text-gray-400">…</span>` : btn(n, n, { active: n === page }))).join("") +
        btn("Next ›", page + 1, { disabled: page >= pages }) +
        `</div>`
      : "");
  host.querySelectorAll("button[data-tp]:not([disabled])").forEach((b) => b.addEventListener("click", () => onPage(Number(b.dataset.tp))));
}

function renderPoPager(total, pages) {
  renderTablePager(document.getElementById("poPager"), {
    page: poPage, pages, total, size: PO_PAGE_SIZE, noun: "Orders",
    onPage: (n) => {
      poPage = n;
      renderPurchaseOrders();
      document.getElementById("poBody").scrollIntoView({ block: "start" });
    },
  });
}

const poBodyEl = document.getElementById("poBody");
poBodyEl.addEventListener("change", async (e) => {
  const input = e.target;
  const isPay = input.dataset.pay;
  if (!isPay && !input.dataset.po) return;
  const f = input.dataset.f;
  const value = f === "amount" ? opsNumValue(input) : input.value;
  if (value === null || (value === "" && f !== "description")) {
    opsToast("That can't be blank.");
    return renderPurchaseOrders();
  }
  try {
    await opsApi(isPay ? `/api/ops/po-payments/${isPay}` : `/api/ops/purchase-orders/${input.dataset.po}`, "POST", { [f]: value });
  } catch (err) {
    opsToast(err.message);
  }
  loadPurchaseOrders(opsPO.year);
});
poBodyEl.addEventListener("click", async (e) => {
  if (e.target.closest(".po-sort")) {
    poFilters.dir = poFilters.dir === "desc" ? "asc" : "desc";
    poPage = 1;
    return renderPurchaseOrders();
  }
  const toggle = e.target.closest(".po-toggle");
  if (toggle) {
    const id = Number(toggle.dataset.po);
    poOpen.has(id) ? poOpen.delete(id) : poOpen.add(id);
    return renderPurchaseOrders();
  }
  const add = e.target.closest(".pay-add");
  if (add) {
    poPayTarget = Number(add.dataset.po);
    const p = opsPO.pos.find((x) => x.id === poPayTarget);
    document.getElementById("poPayTitle").textContent = `Log a payment - ${p.txn_no}`;
    document.getElementById("poPayDate").value = isoDate(new Date());
    document.getElementById("poPayAmount").value = p.balance > 0 ? p.balance : "";
    document.getElementById("poPayError").classList.add("hidden");
    opsOpenModal("poPayModal");
    return document.getElementById("poPayAmount").focus();
  }
  const payDel = e.target.closest(".pay-del");
  if (payDel) {
    if (!(await confirmDialog("This payment will be removed and the balance goes back up.", { title: "Delete this payment?" }))) return;
    try {
      await opsApi(`/api/ops/po-payments/${payDel.dataset.pay}`, "DELETE");
    } catch (err) {
      opsToast(err.message);
    }
    return loadPurchaseOrders(opsPO.year);
  }
  const del = e.target.closest(".po-del");
  if (del) {
    const p = opsPO.pos.find((x) => String(x.id) === del.dataset.po);
    if (!(await confirmDialog("Any payments logged against it are deleted too. This can't be undone.", { title: `Delete ${p.txn_no}?` }))) return;
    try {
      await opsApi(`/api/ops/purchase-orders/${p.id}`, "DELETE");
    } catch (err) {
      opsToast(err.message);
    }
    loadPurchaseOrders(opsPO.year);
  }
});
document.getElementById("poYear").addEventListener("change", (e) => {
  poPage = 1;
  loadPurchaseOrders(Number(e.target.value));
});
document.getElementById("poSearch").addEventListener("input", (e) => {
  poFilters.q = e.target.value;
  poPage = 1;
  renderPurchaseOrders();
});
[["poFilterSupplier", "supplier"], ["poFilterStatus", "status"], ["poFilterMonth", "month"]].forEach(([id, key]) => {
  document.getElementById(id).addEventListener("change", (e) => {
    poFilters[key] = e.target.value;
    poPage = 1;
    renderPurchaseOrders();
  });
});
document.getElementById("poClearFilters").addEventListener("click", () => {
  Object.assign(poFilters, { q: "", supplier: "", status: "", month: "" });
  document.getElementById("poSearch").value = "";
  ["poFilterSupplier", "poFilterStatus", "poFilterMonth"].forEach((id) => (document.getElementById(id).value = ""));
  poPage = 1;
  renderPurchaseOrders();
});

document.getElementById("poAddBtn").addEventListener("click", () => {
  document.getElementById("poTxn").placeholder = `e.g. ${new Date().getFullYear()}-0001`;
  ["poSupplier", "poDescription", "poAmountInput", "poTxn"].forEach((id) => (document.getElementById(id).value = ""));
  document.getElementById("poDateInput").value = isoDate(new Date());
  document.getElementById("poError").classList.add("hidden");
  // most orders are settled when placed, so that's the starting point and the
  // part-payment fields stay out of the way
  document.getElementById("opsPoPaid").checked = true;
  document.getElementById("poPaidFields").classList.add("hidden");
  document.getElementById("poPaidAmount").value = "";
  document.getElementById("poPaidDate").value = "";
  opsOpenModal("poModal");
  document.getElementById("poSupplier").focus();
});
attachCombo(
  document.getElementById("poSupplier"),
  document.getElementById("poSupplierDropdown"),
  () => opsSuppliers.map((s) => s.name),
  true
);
document.getElementById("opsPoPaid").addEventListener("change", (e) => {
  document.getElementById("poPaidFields").classList.toggle("hidden", e.target.checked);
});
document.getElementById("opsPoCancel").addEventListener("click", () => opsCloseModal("poModal"));
document.getElementById("opsPoSave").addEventListener("click", async () => {
  const errorEl = document.getElementById("poError");
  let created;
  try {
    created = await opsApi("/api/ops/purchase-orders", "POST", {
      supplier: document.getElementById("poSupplier").value,
      description: document.getElementById("poDescription").value,
      order_date: document.getElementById("poDateInput").value,
      amount: document.getElementById("poAmountInput").value,
      txn_no: document.getElementById("poTxn").value,
      paid: document.getElementById("opsPoPaid").checked,
      paid_amount: document.getElementById("poPaidAmount").value,
      paid_date: document.getElementById("poPaidDate").value,
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  opsCloseModal("poModal");
  poPage = 1;
  loadPurchaseOrders(Number(document.getElementById("poDateInput").value.slice(0, 4)));
});
document.getElementById("poPayCancel").addEventListener("click", () => opsCloseModal("poPayModal"));
document.getElementById("poMonthlyClose").addEventListener("click", () => opsCloseModal("poMonthlyModal"));
document.getElementById("poMonthlyModal").addEventListener("click", (e) => {
  if (e.target.id === "poMonthlyModal") opsCloseModal("poMonthlyModal");
});
document.addEventListener("keydown", (e) => {
  const m = document.getElementById("poMonthlyModal");
  if (e.key === "Escape" && !m.classList.contains("hidden")) opsCloseModal("poMonthlyModal");
});
document.getElementById("poPaySave").addEventListener("click", async () => {
  const errorEl = document.getElementById("poPayError");
  try {
    await opsApi(`/api/ops/purchase-orders/${poPayTarget}/payments`, "POST", {
      pay_date: document.getElementById("poPayDate").value,
      amount: document.getElementById("poPayAmount").value,
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  opsCloseModal("poPayModal");
  poOpen.add(poPayTarget);
  loadPurchaseOrders(opsPO.year);
});

// ---------------------------------------------------------------------------
// Operating Expense and Capital Expense - windows onto the Admin expenses list.
// Both are filterable and sortable, newest purchase first until a heading is clicked.
// ---------------------------------------------------------------------------
const expSort = { operating: { key: "expense_date", dir: -1 }, capital: { key: "expense_date", dir: -1 } };
let opExpData = null;
let capData = null;
// Operating Expense shows a page at a time; anything that changes the list
// (a filter, the sort, the year) goes back to page one
const OPEXP_PAGE_SIZE = 30;
let opExpPage = 1;

// one spelling per name, ignoring case ("Printing materials" / "Printing Materials")
function expUnique(values) {
  const seen = new Map();
  values.forEach((v) => {
    const name = (v || "").trim();
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  });
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
function expFill(select, allLabel, values) {
  const keep = select.value;
  select.innerHTML =
    `<option value="">${allLabel}</option>` + values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("");
  select.value = values.includes(keep) ? keep : "";
}
function expFillMonths(select, isoDates) {
  const keep = select.value;
  const months = [...new Set(isoDates.filter(Boolean).map((d) => Number(d.slice(5, 7))))].sort((a, b) => a - b);
  select.innerHTML =
    `<option value="">All months</option>` + months.map((m) => `<option value="${m}">${OPS_MONTHS[m - 1]}</option>`).join("");
  select.value = months.map(String).includes(keep) ? keep : "";
}
function expSorted(rows, sort) {
  const blank = (v) => v === null || v === undefined || v === "";
  return [...rows].sort((a, b) => {
    const x = a[sort.key];
    const y = b[sort.key];
    if (blank(x) !== blank(y)) return blank(x) ? 1 : -1; // empty cells always last
    let c = 0;
    if (!blank(x)) c = typeof x === "number" ? x - y : String(x).localeCompare(String(y));
    if (c) return c * sort.dir;
    return (b.expense_date || "").localeCompare(a.expense_date || "") || b.id - a.id;
  });
}
function expHasText(row, fields, q) {
  return !q || fields.some((f) => (row[f] || "").toLowerCase().includes(q));
}

// Headings sort when clicked: text A-Z first, dates and amounts largest/newest first
function wireExpSort(viewId, kind, keys, firstDesc, rerender) {
  const heads = [...document.querySelectorAll(`#${viewId} thead th`)];
  heads.forEach((th, i) => {
    th.dataset.label = th.textContent.trim();
    if (!keys[i]) return;
    th.dataset.sort = keys[i];
    th.classList.add("cursor-pointer", "select-none", "hover:text-gray-700");
  });
  document.querySelector(`#${viewId} thead tr`).addEventListener("click", (e) => {
    const th = e.target.closest("th[data-sort]");
    if (!th) return;
    const s = expSort[kind];
    if (s.key === th.dataset.sort) s.dir *= -1;
    else {
      s.key = th.dataset.sort;
      s.dir = firstDesc.includes(s.key) ? -1 : 1;
    }
    rerender();
  });
}
function expArrows(viewId, kind) {
  const s = expSort[kind];
  document.querySelectorAll(`#${viewId} thead th[data-sort]`).forEach((th) => {
    th.textContent = th.dataset.label + (th.dataset.sort === s.key ? (s.dir === 1 ? " \u25B2" : " \u25BC") : "");
  });
}

async function loadOperatingExpense(year) {
  const body = document.getElementById("opExpBody");
  try {
    opExpData = await opsApi("/api/ops/operating-expenses?type=operating" + (year ? `&year=${year}` : ""));
  } catch (err) {
    body.innerHTML = `<tr><td colspan="7" class="text-sm text-gray-500 p-6 text-center">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  opsFillYears(document.getElementById("opExpYear"), opExpData.years, opExpData.year);
  renderOperatingExpense();
}

function renderOperatingExpense() {
  const data = opExpData;
  if (!data) return;
  const el = (id) => document.getElementById(id);
  expFill(el("opExpCategory"), "All categories", expUnique(data.expenses.map((x) => x.category)));
  expFill(el("opExpPaidBy"), "Anyone paid", expUnique(data.expenses.map((x) => x.paid_by)));
  expFillMonths(el("opExpMonth"), data.expenses.map((x) => x.expense_date));
  const q = el("opExpSearch").value.trim().toLowerCase();
  const cat = el("opExpCategory").value.toLowerCase();
  const paid = el("opExpPaidBy").value.toLowerCase();
  const mon = el("opExpMonth").value;
  const active = !!(q || cat || paid || mon);
  el("opExpClear").classList.toggle("hidden", !active);

  const rows = expSorted(
    data.expenses.filter(
      (x) =>
        (!cat || (x.category || "").toLowerCase() === cat) &&
        (!paid || (x.paid_by || "").toLowerCase() === paid) &&
        (!mon || Number(x.expense_date.slice(5, 7)) === Number(mon)) &&
        expHasText(x, ["item", "description", "note", "category", "paid_by"], q)
    ),
    expSort.operating
  );
  const total = rows.reduce((n, x) => n + x.amount, 0);
  const noun = (n) => `expense${n === 1 ? "" : "s"}`;
  // one page of the list (an edit elsewhere can leave the page being looked at past the end)
  const opPages = Math.max(1, Math.ceil(rows.length / OPEXP_PAGE_SIZE));
  opExpPage = Math.min(Math.max(1, opExpPage), opPages);
  const pageRows = rows.slice((opExpPage - 1) * OPEXP_PAGE_SIZE, opExpPage * OPEXP_PAGE_SIZE);
  renderTablePager(el("opExpPager"), {
    page: opExpPage, pages: opPages, total: rows.length, size: OPEXP_PAGE_SIZE, noun: "Expenses",
    onPage: (n) => {
      opExpPage = n;
      renderOperatingExpense();
      el("opExpBody").closest(".overflow-x-auto").scrollIntoView({ block: "start" });
    },
  });
  el("opExpSubtitle").textContent = !data.expenses.length
    ? "The same list as Admin \u203a Expenses, without the capital items."
    : active
    ? `${printMoney(total)} across ${rows.length} of ${data.expenses.length} ${noun(data.expenses.length)} in ${data.year}.`
    : `${printMoney(data.total)} across ${data.expenses.length} ${noun(data.expenses.length)} in ${data.year}.`;

  const cell = (v) => escapeHtml(v || "") || "\u2014";
  const body = el("opExpBody");
  body.innerHTML = rows.length
    ? pageRows
        .map(
          (x) => `<tr>
          <td class="px-3 py-1.5 whitespace-nowrap">${opsDateLabel(x.expense_date)}</td>
          <td class="px-3 py-1.5 font-medium text-gray-900">${cell(x.item)}</td>
          <td class="px-3 py-1.5">${cell(x.category)}</td>
          <td class="px-3 py-1.5 text-gray-500">${cell(x.description)}</td>
          <td class="px-3 py-1.5" style="min-width:8.5rem">${opsPeso(x.amount)}</td>
          <td class="px-3 py-1.5">${cell(x.paid_by)}</td>
          <td class="px-3 py-1.5 text-gray-500">${cell(x.note)}</td></tr>`
        )
        .join("") +
      `<tr class="font-semibold bg-gray-50"><td class="px-3 py-2" colspan="4">Total &middot; all ${rows.length.toLocaleString("en-PH")} ${noun(rows.length)}${active ? " (filtered)" : ""}</td><td class="px-3 py-2">${opsPeso(total)}</td><td colspan="2"></td></tr>`
    : `<tr><td colspan="7" class="text-sm text-gray-400 p-6 text-center">${data.expenses.length ? "Nothing matches these filters." : `Nothing in ${data.year}.`}</td></tr>`;
  expArrows("operatingExpenseView", "operating");
}

wireExpSort(
  "operatingExpenseView", "operating",
  ["expense_date", "item", "category", "description", "amount", "paid_by", "note"],
  ["expense_date", "amount"],
  () => {
    opExpPage = 1;
    renderOperatingExpense();
  }
);
["opExpSearch", "opExpCategory", "opExpPaidBy", "opExpMonth"].forEach((id) =>
  document.getElementById(id).addEventListener("input", () => {
    opExpPage = 1;
    renderOperatingExpense();
  })
);
document.getElementById("opExpClear").addEventListener("click", () => {
  ["opExpSearch", "opExpCategory", "opExpPaidBy", "opExpMonth"].forEach((id) => (document.getElementById(id).value = ""));
  opExpPage = 1;
  renderOperatingExpense();
});

// Capital Expense is an asset register: everything bought up to the chosen
// year, written off a little each month from the month after it was bought.
// It opens on what was bought in the year; the scope picker widens it to the
// whole register (older items still being written off).
async function loadCapitalExpense(year) {
  const body = document.getElementById("capExpBody");
  try {
    capData = await opsApi("/api/ops/assets" + (year ? `?year=${year}` : ""));
  } catch (err) {
    body.innerHTML = `<tr><td colspan="10" class="text-sm text-gray-500 p-6 text-center">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  opsFillYears(document.getElementById("capExpYear"), capData.years, capData.year);
  const scope = document.getElementById("capExpScope");
  const keep = scope.value || "year";
  scope.innerHTML = `<option value="year">Bought in ${capData.year}</option><option value="all">Everything up to ${capData.year}</option>`;
  scope.value = keep;
  const head = document.getElementById("capDepHead");
  head.dataset.label = `Depreciation ${capData.year}`;
  renderCapitalExpense();
}

function renderCapitalExpense() {
  const data = capData;
  if (!data) return;
  const el = (id) => document.getElementById(id);
  const inScope = data.assets.filter((a) => el("capExpScope").value === "all" || a.expense_date.startsWith(String(data.year)));
  expFill(el("capExpCategory"), "All categories", expUnique(inScope.map((a) => a.category)));
  expFillMonths(el("capExpMonth"), inScope.map((a) => a.expense_date));
  const q = el("capExpSearch").value.trim().toLowerCase();
  const cat = el("capExpCategory").value.toLowerCase();
  const mon = el("capExpMonth").value;
  const active = !!(q || cat || mon);
  el("capExpClear").classList.toggle("hidden", !active);

  const rows = expSorted(
    inScope.filter(
      (a) =>
        (!cat || (a.category || "").toLowerCase() === cat) &&
        (!mon || Number(a.expense_date.slice(5, 7)) === Number(mon)) &&
        expHasText(a, ["item", "category"], q)
    ),
    expSort.capital
  );
  const sum = (f) => rows.reduce((n, a) => n + (a[f] || 0), 0);
  const t = data.totals;
  el("capExpSubtitle").textContent = data.assets.length
    ? `Bought in ${data.year}: ${printMoney(t.bought_in_year)} \u00b7 depreciation ${printMoney(t.dep_year)} \u00b7 book value at year end ${printMoney(t.book_value)}`
    : "Machines, molds, renovation and fixtures.";

  const lifeYears = (m) => String(Math.round((m / 12) * 100) / 100);
  const body = el("capExpBody");
  body.innerHTML = rows.length
    ? rows
        .map(
          (a) => `<tr>
          <td class="px-3 py-1.5 whitespace-nowrap">${opsDateLabel(a.expense_date)}</td>
          <td class="px-3 py-1.5 font-medium text-gray-900">${escapeHtml(a.item)}</td>
          <td class="px-3 py-1.5">${escapeHtml(a.category || "") || "\u2014"}</td>
          <td class="px-3 py-1.5" style="min-width:8.5rem">${opsPeso(a.cost)}</td>
          <td class="px-3 py-1.5" style="min-width:5rem" title="${a.life_is_default ? "The usual life for this category - type a number to change it" : "Set by hand"}">${
            OPS_EDIT
              ? `<input type="text" inputmode="decimal" data-asset="${a.id}" data-f="life_years" value="${lifeYears(a.life_months)}" class="${OPS_IN} text-right ${a.life_is_default ? "text-gray-400" : ""}" />`
              : `<span class="${a.life_is_default ? "text-gray-400" : ""}">${lifeYears(a.life_months)}</span>`
          }</td>
          <td class="px-3 py-1.5" style="min-width:7rem">${opsNum(a.salvage || null, `data-asset="${a.id}" data-f="salvage_value"`, "", true)}</td>
          <td class="px-3 py-1.5 whitespace-nowrap text-gray-500">${opsDateLabel(a.starts)}</td>
          <td class="px-3 py-1.5" style="min-width:8.5rem">${a.dep_year ? opsPeso(a.dep_year) : ""}</td>
          <td class="px-3 py-1.5" style="min-width:8.5rem">${opsPeso(a.accumulated)}</td>
          <td class="px-3 py-1.5 font-medium" style="min-width:8.5rem">${opsPeso(a.book_value)}</td></tr>`
        )
        .join("") +
      `<tr class="font-semibold bg-gray-50"><td class="px-3 py-2" colspan="3">Total${active || el("capExpScope").value === "year" ? ` (${rows.length} item${rows.length === 1 ? "" : "s"})` : ""}</td><td class="px-3 py-2">${opsPeso(sum("cost"))}</td><td colspan="3"></td><td class="px-3 py-2">${opsPeso(sum("dep_year"))}</td><td class="px-3 py-2">${opsPeso(sum("accumulated"))}</td><td class="px-3 py-2">${opsPeso(sum("book_value"))}</td></tr>`
    : `<tr><td colspan="10" class="text-sm text-gray-400 p-6 text-center">${
        inScope.length ? "Nothing matches these filters." : el("capExpScope").value === "all" ? `No capital purchases up to ${data.year}.` : `No capital purchases in ${data.year}.`
      }</td></tr>`;
  expArrows("capitalExpenseView", "capital");
}

wireExpSort(
  "capitalExpenseView", "capital",
  ["expense_date", "item", "category", "cost", "life_months", "salvage", "starts", "dep_year", "accumulated", "book_value"],
  ["expense_date", "cost", "life_months", "salvage", "starts", "dep_year", "accumulated", "book_value"],
  renderCapitalExpense
);
["capExpScope", "capExpSearch", "capExpCategory", "capExpMonth"].forEach((id) =>
  document.getElementById(id).addEventListener("input", renderCapitalExpense)
);
document.getElementById("capExpClear").addEventListener("click", () => {
  ["capExpSearch", "capExpCategory", "capExpMonth"].forEach((id) => (document.getElementById(id).value = ""));
  renderCapitalExpense();
});
document.getElementById("capExpBody").addEventListener("change", async (e) => {
  const input = e.target;
  if (!input.dataset.asset) return;
  const f = input.dataset.f;
  const raw = opsRaw(input.value);
  try {
    await opsApi(`/api/ops/assets/${input.dataset.asset}`, "POST", { [f]: raw });
  } catch (err) {
    opsToast(err.message);
  }
  loadCapitalExpense(Number(document.getElementById("capExpYear").value) || undefined);
});
document.getElementById("opExpYear").addEventListener("change", (e) => {
  opExpPage = 1;
  loadOperatingExpense(Number(e.target.value));
});
document.getElementById("capExpYear").addEventListener("change", (e) => loadCapitalExpense(Number(e.target.value)));

// ---------------------------------------------------------------------------
// Master Sales - computed roll-ups
// ---------------------------------------------------------------------------
let masterData = null;
let masterYear = null; // "all", or a year; starts on the latest one
let chartYear = "all"; // the chart's own filter

async function loadMasterSales() {
  const body = document.getElementById("masterSalesBody");
  try {
    masterData = await opsApi("/api/ops/master");
  } catch (err) {
    opsLoadError(body, err);
    return;
  }
  renderMaster();
}

function renderMaster() {
  const body = document.getElementById("masterSalesBody");
  const data = masterData;

  // Money cells put the peso sign hard left and the figure hard right, the
  // same alignment Monthly Sales uses.
  const money = (v, cls = "", bold = false) => {
    const n = Number(v) || 0;
    return `<td class="px-3 py-1 ${cls} ${bold ? "font-semibold" : ""}"><div class="flex justify-between gap-3"><span class="text-gray-400 font-normal">₱</span><span>${n < 0 ? "-" : ""}${opsFmt(Math.abs(n))}</span></div></td>`;
  };
  const profit = (v, bold) => money(v, opsProfitClass(v), bold);
  const pctText = (v, goodWhenUp = true) => {
    if (v === null || !Number.isFinite(v)) return `<span class="text-gray-300">&mdash;</span>`;
    const good = (v >= 0) === goodWhenUp;
    return `<span class="${good ? "text-green-600" : "text-red-600"}">${v >= 0 ? "+" : ""}${v.toFixed(1)}%</span>`;
  };
  const plain = (v) => `<span class="text-gray-600">${Number.isFinite(v) ? v.toFixed(1) + "%" : "&mdash;"}</span>`;

  const months = data.months;
  const keyOf = (m) => m.year * 12 + m.month - 1;
  const byKey = new Map(months.map((m) => [keyOf(m), m]));
  const now = new Date();
  const curKey = now.getFullYear() * 12 + now.getMonth();
  const monthName = (m) => OPS_MONTHS[m.month - 1];
  const mom = (m) => {
    const prev = byKey.get(keyOf(m) - 1);
    return prev && prev.sales && m.sales ? (m.sales / prev.sales - 1) * 100 : null;
  };
  const margin = (m) => (m.sales ? (m.gross_profit / m.sales) * 100 : NaN);
  const opexShare = (m) => (m.sales ? (m.opex / m.sales) * 100 : NaN);

  // ---- analytics -----------------------------------------------------------
  const full = months.filter((m) => m.sales > 0 && keyOf(m) < curKey);
  const lastFull = full[full.length - 1];
  const tiles = [];
  const tile = (label, value, sub) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3">
      <p class="${opsHead}">${label}</p>
      <p class="font-semibold text-xl mt-0.5">${value}</p>
      <p class="text-xs text-gray-500 mt-0.5">${sub || "&nbsp;"}</p>
    </div>`;

  if (lastFull) {
    tiles.push(tile(`${monthName(lastFull)} ${lastFull.year} sales`, printMoney(lastFull.sales), `${pctText(mom(lastFull))} <span class="text-gray-400">vs previous month</span>`));
  }
  const latestYear = months.length ? Math.max(...months.map((m) => m.year)) : null;
  if (latestYear) {
    const pairs = full.filter((m) => m.year === latestYear && byKey.get(keyOf(m) - 12) && byKey.get(keyOf(m) - 12).sales > 0);
    if (pairs.length) {
      const cur = pairs.reduce((n, m) => n + m.sales, 0);
      const prev = pairs.reduce((n, m) => n + byKey.get(keyOf(m) - 12).sales, 0);
      const span = pairs.length === 1 ? monthName(pairs[0]) : `${monthName(pairs[0]).slice(0, 3)}&ndash;${monthName(pairs[pairs.length - 1]).slice(0, 3)}`;
      tiles.push(tile(`${span} ${latestYear} vs ${latestYear - 1}`, printMoney(cur), `${pctText((cur / prev - 1) * 100)} <span class="text-gray-400">same months last year</span>`));
    }
  }
  if (full.length) {
    const best = full.reduce((a, m) => (m.sales > a.sales ? m : a));
    const bestProfit = full.reduce((a, m) => (m.op_profit > a.op_profit ? m : a));
    tiles.push(tile("Best month", printMoney(best.sales), `${monthName(best)} ${best.year} &middot; best operating profit ${monthName(bestProfit).slice(0, 3)} ${bestProfit.year}`));
    const yearMonths = full.filter((m) => m.year === latestYear);
    const ys = yearMonths.reduce((n, m) => n + m.sales, 0);
    const yg = yearMonths.reduce((n, m) => n + m.gross_profit, 0);
    const yo = yearMonths.reduce((n, m) => n + m.opex, 0);
    if (ys) {
      tiles.push(tile(`${latestYear} margins`, `${((yg / ys) * 100).toFixed(1)}% gross`, `OpEx takes ${((yo / ys) * 100).toFixed(1)}% of sales &middot; ${(((yg - yo) / ys) * 100).toFixed(1)}% left`));
    }
  }

  // sales, gross profit, operating expense and operating profit by month,
  // oldest to newest - for one year or for everything
  const chartMonths = chartYear === "all" ? months : months.filter((m) => String(m.year) === chartYear);
  const SERIES = [
    ["Sales", "bg-brand-blue", (m) => m.sales],
    ["Gross profit", "bg-brand-tan", (m) => m.gross_profit],
    ["Operating expense", "bg-gray-400", (m) => m.opex],
    ["Operating profit", "bg-brand-green", (m) => m.op_profit],
  ];
  const peak = Math.max(1, ...chartMonths.map((m) => m.sales), ...chartMonths.map((m) => m.opex));
  const chartH = 120;
  const scale = chartH / peak;
  const chartYears = [...new Set(months.map((m) => m.year))];
  const chartPicker = `<select id="masterChartYear" class="border border-gray-300 rounded-md px-2 py-0.5 text-xs">
    <option value="all" ${chartYear === "all" ? "selected" : ""}>All years</option>
    ${chartYears.map((y) => `<option value="${y}" ${String(y) === chartYear ? "selected" : ""}>${y}</option>`).join("")}</select>`;
  const chart = chartMonths.length
    ? `<div class="flex items-end gap-2 overflow-x-auto pb-1" style="min-height:${chartH + 34}px">${chartMonths
        .map((m, i) => {
          const showYear = i === 0 || m.month === 1;
          const partial = keyOf(m) === curKey;
          const bars = SERIES.map(([, color, pick]) => {
            const v = pick(m);
            const loss = v < 0;
            const h = v > 0 ? Math.max(3, Math.round(v * scale)) : loss ? 3 : 0;
            return `<div class="flex-1 rounded-t-sm ${loss ? "bg-red-500" : color} ${partial ? "opacity-50" : ""}" style="height:${h}px"></div>`;
          }).join("");
          return `<div class="flex flex-col items-center shrink-0" style="width:58px" title="${monthName(m)} ${m.year}${partial ? " (in progress)" : ""} - sales ${printMoney(m.sales)}, gross profit ${printMoney(m.gross_profit)}, operating expense ${printMoney(m.opex)}, operating profit ${printMoney(m.op_profit)}">
            <div class="flex items-end gap-0.5 w-full" style="height:${chartH}px">${bars}</div>
            <span class="text-[11px] text-gray-500 mt-1">${monthName(m).slice(0, 3)}</span>
            <span class="text-[10px] text-gray-300 h-3">${showYear ? m.year : ""}</span>
          </div>`;
        })
        .join("")}</div>
       <div class="flex flex-wrap items-center gap-4 text-xs text-gray-500 mt-1">
         ${SERIES.map(([label, color]) => `<span><span class="inline-block w-2.5 h-2.5 rounded-sm ${color} mr-1 align-middle"></span>${label}</span>`).join("")}
         <span class="text-gray-400">Fainter bars = month still in progress</span>
       </div>`
    : `<p class="text-sm text-gray-400">Nothing logged yet.</p>`;

  // ---- tables --------------------------------------------------------------
  // only the table scrolls sideways - the blue title bar and the note stay put,
  // so a narrow screen never leaves the header cut off
  const card = (title, note, head, rows, extra = "") => `
    <div class="border border-gray-200 rounded-xl bg-white shadow-sm overflow-hidden min-w-0">
      <div class="bg-brand-blue text-white px-4 py-2 flex items-center justify-between gap-3"><p class="font-display font-semibold">${title}</p>${extra}</div>
      <div class="overflow-x-auto">
        <table class="w-full"><thead><tr class="${opsHead} bg-gray-50 border-b border-gray-200">${head}</tr></thead>
          <tbody class="divide-y divide-gray-100">${rows}</tbody></table>
      </div>
      ${note ? `<p class="text-[11px] text-gray-400 px-4 py-2 border-t border-gray-100">${note}</p>` : ""}
    </div>`;
  const th = (labels, left = 2) => labels.map((l, i) => `<th class="px-3 py-2 ${i < left ? "text-left" : "text-right"}">${l}</th>`).join("");

  const years = [...new Set(months.map((m) => m.year))];
  if (masterYear === null || (masterYear !== "all" && !years.includes(Number(masterYear)))) {
    masterYear = years.length ? String(years[years.length - 1]) : "all";
  }
  const shownYears = masterYear === "all" ? years : [Number(masterYear)];
  // the lifetime row is always the whole history, whatever year is showing
  const life = [months.reduce((n, m) => n + m.sales, 0), months.reduce((n, m) => n + m.gross_profit, 0), months.reduce((n, m) => n + m.opex, 0)];
  const yearPicker = `<select id="masterYearSelect" class="bg-white/10 border border-white/25 text-white text-sm font-medium rounded-md px-2 py-1 focus:outline-none">
    <option value="all" ${masterYear === "all" ? "selected" : ""} class="text-gray-900">All years</option>
    ${years.map((y) => `<option value="${y}" ${String(y) === masterYear ? "selected" : ""} class="text-gray-900">${y}</option>`).join("")}</select>`;
  const monthRows = shownYears
    .map((y) => {
      const list = months.filter((m) => m.year === y);
      const tot = [0, 0, 0];
      const lines = list.map((m) => {
        tot[0] += m.sales; tot[1] += m.gross_profit; tot[2] += m.opex;
        const inProgress = keyOf(m) === curKey;
        return `<tr><td class="px-3 py-1 text-gray-400">${y}</td><td class="px-3 py-1">${monthName(m)}${inProgress ? ` <span class="text-[11px] text-gray-400 italic">in progress</span>` : ""}</td>
          ${money(m.sales)}<td class="px-3 py-1 text-right">${inProgress ? `<span class="text-gray-300">&mdash;</span>` : pctText(mom(m))}</td>${money(m.gross_profit)}<td class="px-3 py-1 text-right">${plain(margin(m))}</td>${money(m.opex)}<td class="px-3 py-1 text-right">${plain(opexShare(m))}</td>${profit(m.op_profit)}</tr>`;
      });
      const total = { sales: tot[0], gross_profit: tot[1], opex: tot[2] };
      return lines.join("") + `<tr class="font-semibold bg-gray-50"><td class="px-3 py-1">${y}</td><td class="px-3 py-1">Total</td>${money(tot[0], "", true)}<td></td>${money(tot[1], "", true)}<td class="px-3 py-1 text-right">${plain(margin(total))}</td>${money(tot[2], "", true)}<td class="px-3 py-1 text-right">${plain(opexShare(total))}</td>${profit(tot[1] - tot[2], true)}</tr>`;
    })
    .join("");
  const lifeTotal = { sales: life[0], gross_profit: life[1], opex: life[2] };
  const revenue = card(
    "Metro Packaging Depot Revenue", "Sales change compares with the month before. Gross margin is gross profit &divide; sales; OpEx is its share of sales.",
    th(["Year", "Month", "Sales", "vs prior month", "Gross Profit", "Gross margin", "Operating Expense", "OpEx % of sales", "Operating Profit"]),
    (monthRows || `<tr><td colspan="9" class="px-3 py-6 text-center text-gray-400">Nothing logged yet.</td></tr>`) +
      (years.length ? `<tr class="font-semibold border-t-2 border-gray-300"><td class="px-3 py-1.5" colspan="2">Lifetime Total</td>${money(life[0], "", true)}<td></td>${money(life[1], "", true)}<td class="px-3 py-1 text-right">${plain(margin(lifeTotal))}</td>${money(life[2], "", true)}<td class="px-3 py-1 text-right">${plain(opexShare(lifeTotal))}</td>${profit(life[1] - life[2], true)}</tr>` : ""),
    yearPicker
  );

  const quarterly = card(
    "Quarterly Report", "Sales change compares with the quarter before; a quarter still in progress is marked.",
    th(["Year", "Quarter", "Sales", "vs prior quarter", "Gross Profit", "Monthly OpEx", "Ops Profit"]),
    data.quarterly
      .map((q, i) => {
        const prev = data.quarterly[i - 1];
        const inProgress = q.year === now.getFullYear() && q.quarter === Math.floor(now.getMonth() / 3) + 1;
        const change = prev && prev.sales && q.sales ? (q.sales / prev.sales - 1) * 100 : null;
        return `<tr><td class="px-3 py-1 text-gray-400">${q.year}</td><td class="px-3 py-1">Q${q.quarter}${inProgress ? ` <span class="text-[11px] text-gray-400 italic">in progress</span>` : ""}</td>${money(q.sales)}<td class="px-3 py-1 text-right">${inProgress ? `<span class="text-gray-300">&mdash;</span>` : pctText(change)}</td>${money(q.gross_profit)}${money(q.opex)}${profit(q.op_profit)}</tr>`;
      })
      .join("") || `<tr><td colspan="7" class="px-3 py-6 text-center text-gray-400">Nothing logged yet.</td></tr>`
  );

  const lifeNet = data.annual.reduce((n, a) => n + a.net_profit, 0);
  const annual = card(
    "Annual Income Statement",
    "COGS = Sales &minus; Gross Profit. OpEx/Asset is the year's operating and capital expenses together; Net Profit charges all of it to the year it was spent. Net After Depreciation instead spreads each capital item over its life.",
    th(["Year", "Sales", "Monthly OpEx", "COGS", "OpEx/Asset", "Net Profit", "Depreciation", "Net After Depreciation"], 1),
    data.annual.map((a) => `<tr><td class="px-3 py-1 font-medium">${a.year}</td>${money(a.sales)}${money(a.opex)}${money(a.cogs)}${money(a.opex_asset)}${profit(a.net_profit)}${money(a.depreciation)}${profit(a.net_profit_after_dep)}</tr>`).join("") +
      (data.annual.length ? `<tr class="font-semibold border-t-2 border-gray-300"><td class="px-3 py-1.5" colspan="5">Lifetime Net Profit</td>${profit(lifeNet, true)}${money(data.annual.reduce((n, a) => n + a.depreciation, 0), "", true)}${profit(data.annual.reduce((n, a) => n + a.net_profit_after_dep, 0), true)}</tr>` : "")
  );

  body.innerHTML = `
    ${tiles.length ? `<div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">${tiles.join("")}</div>` : ""}
    <div class="border border-gray-200 rounded-xl bg-white shadow-sm px-4 py-3">
      <div class="flex items-center justify-between gap-3 mb-2">
        <p class="${opsHead}">Sales, profit and expense by month</p>
        ${chartPicker}
      </div>
      ${chart}
    </div>
    ${revenue}
    <div class="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">${quarterly}${annual}</div>`;
  const chartSel = document.getElementById("masterChartYear");
  if (chartSel) {
    chartSel.addEventListener("change", (e) => {
      chartYear = e.target.value;
      renderMaster();
    });
  }
  const picker = document.getElementById("masterYearSelect");
  if (picker) {
    picker.addEventListener("change", (e) => {
      masterYear = e.target.value;
      renderMaster();
    });
  }
}

window.loadMasterSales = loadMasterSales;
window.loadMonthlySales = loadMonthlySales;
window.loadMonthlyOpex = loadMonthlyOpex;
window.loadSuppliers = loadSuppliers;
window.loadPurchaseOrders = loadPurchaseOrders;
window.loadOperatingExpense = loadOperatingExpense;
window.loadCapitalExpense = loadCapitalExpense;

} // end has_ops_app guard

// ---------------------------------------------------------------------------
// App switching (Payroll & HRMS <-> Admin)
//
// One navbar, two apps. The tabs carry data-app, so switching is a matter
// of showing that app's tabs and landing on its first one. The brand block
// in the header is the switch - its subtitle already named the app.
//
// Crossing into Payroll asks for the PIN again. That is not a wall against
// someone who knows it; it is there because the shop computer is shared and
// a manager's session sits open on it.
// ---------------------------------------------------------------------------

const appSwitchBtn = document.getElementById("appSwitchBtn");
const appMenu = document.getElementById("appMenu");
const appLabel = document.getElementById("appLabel");
const payrollLockModal = document.getElementById("payrollLockModal");

const APP_NAMES = { payroll: "Payroll and HRMS", admin: "Cup Printing", clients: "Clients", products: "Products", office: "Admin", ops: "Operations" };
// where each app opens: the first thing you want to see in it
const APP_HOME = { payroll: "dashboard", admin: "status", clients: "clientsdash", products: "products", office: "collections", ops: "masterSales" };

let currentApp = "payroll";
// seeded from the server so a reload inside the unlock window doesn't
// re-prompt, and an expired one does
// The superuser never has to unlock payroll, so the flag is sticky for
// them - leaving the app must not arm the PIN prompt again. The same goes
// for a co-owner (an outside account, not a manager): their payroll is
// read-only and the server never asks them for a PIN.
const payrollAlwaysUnlocked =
  document.body.dataset.superuser === "1" || (!IS_MANAGER && !CURRENT_USER.staff_name);
let payrollUnlocked = payrollAlwaysUnlocked || document.body.dataset.payrollUnlocked === "1";
let pendingApp = null; // the app to enter once the PIN lands

function appTabButtons(app) {
  return [...document.querySelectorAll(".tab-btn[data-app]")].filter((b) => b.dataset.app === app);
}

function applyApp(app) {
  currentApp = app;
  if (appLabel) appLabel.textContent = APP_NAMES[app];

  document.querySelectorAll(".tab-btn[data-app]").forEach((b) => {
    b.classList.toggle("hidden", b.dataset.app !== app);
  });
  document.querySelectorAll("#appMenu .app-choice").forEach((c) => {
    c.querySelector(".app-tick").classList.toggle("hidden", c.dataset.app !== app);
  });
  // the padlock only means anything while payroll is actually locked
  const lock = document.querySelector('#appMenu .app-choice[data-app="payroll"] .app-lock');
  if (lock) lock.classList.toggle("hidden", payrollUnlocked);

  try {
    localStorage.setItem("mpd.app", app);
  } catch (e) {
    // storage blocked - the app just won't be remembered next visit
  }

  // land on a tab that belongs to this app, keeping the current one if it
  // already does
  const active = document.querySelector(".tab-btn.active-tab");
  if (!active || active.dataset.app !== app) {
    const home = TABS[APP_HOME[app]] ? APP_HOME[app] : null;
    const first = appTabButtons(app)[0];
    if (home) showTab(home);
    else if (first) first.click();
  }
}

function switchApp(app) {
  closeAppMenu();
  if (app === currentApp) return;
  if (app === "payroll" && !payrollUnlocked) {
    pendingApp = app;
    openPayrollLock();
    return;
  }
  if ((app === "admin" || app === "clients" || app === "products") && payrollUnlocked && !payrollAlwaysUnlocked) {
    // leaving payroll drops the unlock, so coming back asks again
    fetch("/api/payroll/lock", { method: "POST" }).catch(() => {});
    payrollUnlocked = false;
  }
  applyApp(app);
}

function openAppMenu() {
  if (appMenu) appMenu.classList.remove("hidden");
}
function closeAppMenu() {
  if (appMenu) appMenu.classList.add("hidden");
}

function openPayrollLock() {
  if (!payrollLockModal) return;
  document.getElementById("payrollLockPin").value = "";
  document.getElementById("payrollLockError").textContent = "";
  payrollLockModal.classList.remove("hidden");
  payrollLockModal.classList.add("flex");
  document.getElementById("payrollLockPin").focus();
}

function closePayrollLock() {
  if (!payrollLockModal) return;
  payrollLockModal.classList.add("hidden");
  payrollLockModal.classList.remove("flex");
  pendingApp = null;
}

async function submitPayrollPin() {
  const pin = document.getElementById("payrollLockPin").value;
  const errorEl = document.getElementById("payrollLockError");
  const res = await fetch("/api/payroll/unlock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    errorEl.textContent = data.message || "Could not unlock.";
    document.getElementById("payrollLockPin").select();
    return;
  }
  payrollUnlocked = true;
  const target = pendingApp || "payroll";
  closePayrollLock();
  applyApp(target);
}

// A locked reply can also arrive mid-session, when the ten minutes run out
// while the payroll tab is open. Rather than each caller handling 423, one
// wrapper turns it into the same prompt.
const _fetch = window.fetch;
window.fetch = async function (...args) {
  const res = await _fetch.apply(this, args);
  if (res.status === 423) {
    payrollUnlocked = false;
    openPayrollLock();
  }
  // a view-only account (a co-owner without full access) can open everything
  // and change nothing; the server refuses every write and this says so
  const url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
  if (res.status === 403 && (CURRENT_USER.is_view_only || (CURRENT_USER.cup_printing_read_only && url.includes("/api/print/")))) {
    const el = document.createElement("div");
    el.textContent = "This account is view-only - nothing was changed.";
    el.className = "fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] bg-gray-900 text-white text-sm rounded-lg px-4 py-2 shadow-lg";
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }
  return res;
};

if (appSwitchBtn) {
  appSwitchBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    appMenu.classList.contains("hidden") ? openAppMenu() : closeAppMenu();
  });
  document.querySelectorAll("#appMenu .app-choice").forEach((c) => {
    c.addEventListener("click", () => switchApp(c.dataset.app));
  });
  document.addEventListener("click", (e) => {
    if (appMenu && !appMenu.contains(e.target) && e.target !== appSwitchBtn) closeAppMenu();
  });

  document.getElementById("payrollLockCancel").addEventListener("click", closePayrollLock);
  document.getElementById("payrollLockGo").addEventListener("click", submitPayrollPin);
  document.getElementById("payrollLockPin").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitPayrollPin();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAppMenu();
      closePayrollLock();
    }
  });

  // open where they left off, but never straight into a locked payroll
  let remembered = "payroll";
  try {
    remembered = localStorage.getItem("mpd.app") || "payroll";
  } catch (e) {
    // storage blocked - fall back to payroll
  }
  if (remembered === "payroll" && !payrollUnlocked) remembered = "admin";
  // access can have been revoked since that value was saved (an app choice
  // no longer offered in the menu) - fall back rather than landing on tabs
  // that were hidden for exactly that reason
  if (remembered !== "payroll" && !document.querySelector(`#appMenu .app-choice[data-app="${remembered}"]`)) {
    remembered = "payroll";
  }
  applyApp(remembered);
}


// ---------------------------------------------------------------------------
// Catalogue - the cups and lids from the price list, and which lid fits
// which cup. Loaded once and shared by the order form and the pricing page.
//
// The variable itself is declared way up near printOrders/printClients,
// not here - the app-switcher setup below reads the last-used app from
// localStorage and, for a remembered "admin" app, synchronously chains
// into loadPrintQueue() -> loadPrintCatalogue() before the script has
// finished its first pass. A `let` declared here would still be in its
// temporal dead zone at that point, throwing "Cannot access
// 'printCatalogue' before initialization" on every cold load that lands
// on Cup Printing.
// ---------------------------------------------------------------------------

async function loadPrintCatalogue() {
  if (printCatalogue) return printCatalogue;
  const res = await fetch("/api/print/catalogue");
  if (!res.ok) return null;
  printCatalogue = await res.json();
  return printCatalogue;
}

// A client's special price is typed into Clients > Discounts: "3.80" is the
// price itself, "10% off" is a percentage. Anything else is only a note.
function parseDiscountValue(text) {
  const s = String(text || "").trim().replace(/^₱\s*/, "");
  let m = s.match(/^(\d+(?:\.\d+)?)$/);
  if (m) return { type: "price", n: Number(m[1]) };
  m = s.match(/^(\d+(?:\.\d+)?)\s*%/);
  if (m) return { type: "percent", n: Number(m[1]) };
  return null;
}
function applyDiscountValue(v, regular) {
  return v.type === "price" ? v.n : regular * (1 - v.n / 100);
}

// what a line costs: the print tier for its quantity, plus the lid. With a
// client's discount rows (`rules`), a row linked to this cup or lid replaces
// the matching part - or the whole line, when its price covers cup and lid
// together. `discountApplied` says one did; `source` names the row.
// tierQty: the quantity that picks the print tier when it isn't the line's own
// (a lid-split line is one print run, so each lid's share uses the whole run)
function priceBreakdown(cup, lid, qty, rules, tierQty) {
  if (!cup) return { print: 0, lid: 0, unit: 0, regularUnit: 0, regularPrint: 0, discountApplied: false, fallback: false, source: "" };
  const regular = (tierQty || qty) >= 1000 ? cup.print_only_1k : cup.print_only_sub1k;
  const regularPrint = regular != null ? regular : (cup.print_only_sub1k != null ? cup.print_only_sub1k : cup.print_only_1k) || 0;
  const regularLid = lid ? (lid.wholesale != null ? lid.wholesale : lid.retail) || 0 : 0;
  const regularUnit = Math.round((regularPrint + regularLid) * 100) / 100;
  let print = regularPrint;
  let lidPrice = regularLid;
  let source = "";
  let discountApplied = false;

  if (rules && rules.length) {
    const usable = rules
      .map((r) => ({ r, v: parseDiscountValue(r.discount) }))
      .filter((x) => x.v && x.r.product_id);
    const bundled = lid
      ? usable
          .filter((x) => x.r.product_id === cup.id && x.r.includes_lid && (x.r.lid_product_id == null || x.r.lid_product_id === lid.id))
          .sort((a, b) => (b.r.lid_product_id != null) - (a.r.lid_product_id != null))[0]
      : null;
    if (bundled) {
      const unit = Math.round(applyDiscountValue(bundled.v, regularPrint + regularLid) * 100) / 100;
      return { print: unit, lid: 0, unit, regularUnit, regularPrint, discountApplied: true, fallback: false, source: bundled.r.item };
    }
    const cupRule = usable.find((x) => x.r.product_id === cup.id && !x.r.includes_lid);
    const lidRule = lid ? usable.find((x) => x.r.product_id === lid.id && !x.r.includes_lid) : null;
    if (cupRule) print = applyDiscountValue(cupRule.v, regularPrint);
    if (lidRule) lidPrice = applyDiscountValue(lidRule.v, regularLid);
    discountApplied = !!(cupRule || lidRule);
    source = [cupRule && cupRule.r.item, lidRule && lidRule.r.item].filter(Boolean).join(" + ");
  }
  return {
    print, lid: lidPrice, regularUnit, regularPrint, discountApplied, source,
    fallback: !!(rules && rules.length) && !discountApplied,
    unit: Math.round((print + lidPrice) * 100) / 100,
  };
}

function priceFor(cup, lid, qty, rules) {
  return priceBreakdown(cup, lid, qty, rules).unit;
}

// ---------------------------------------------------------------------------
// Clients page
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Clients dashboard - computed server-side over every client and order (the
// Clients list is paginated, so it can't answer questions about the whole
// book). Print-order data only: what was ordered and whether it's marked
// paid, the same thing the Clients list's Owed column already shows.
// ---------------------------------------------------------------------------

function clientsDashAvatar(c) {
  return printLogo(c.name, false, c.logo_filename).replace("w-9 h-9 text-sm", "w-5 h-5 text-[9px]");
}

// ---------------------------------------------------------------------------
// Cup printing dashboard. "Printed" is the daily total entered for payroll
// (the real output); "ordered" is what clients asked for. They are different
// numbers on purpose - the gap between them is the story - so each keeps its
// own colour. Months before anyone entered daily counts say so rather than
// showing a zero that looks like a bad month.
// ---------------------------------------------------------------------------

async function loadCupDashboard() {
  const host = document.getElementById("cupDashBody");
  let data;
  try {
    const res = await fetch("/api/print/dashboard");
    if (!res.ok) throw new Error("Could not load the dashboard.");
    data = await res.json();
  } catch (err) {
    host.innerHTML = `<p class="text-sm text-gray-500 py-8 text-center">${escapeHtml(err.message)}</p>`;
    return;
  }
  renderCupDashboard(data);
}

function renderCupDashboard(d) {
  const host = document.getElementById("cupDashBody");
  const t = d.totals;
  const fmt = (n) => Number(n || 0).toLocaleString("en-PH");
  const monthLong = (key) => new Date(key + "-01T00:00:00").toLocaleString("en-US", { month: "long" });
  const monthShort = (key) => new Date(key + "-01T00:00:00").toLocaleString("en-US", { month: "short" });
  const change = (now, before) => (before ? Math.round(((now - before) / before) * 100) : null);
  const arrow = (pct) => (pct === null ? "" : `<span class="${pct >= 0 ? "text-green-700" : "text-red-600"}">${pct >= 0 ? "▲" : "▼"} ${Math.abs(pct)}%</span>`);

  // when daily counts began, so earlier months read "no count"
  const counted = d.months.filter((m) => m.print_days > 0);
  const countsFrom = counted.length ? counted[0].month : null;
  document.getElementById("cupDashSubtitle").textContent = countsFrom
    ? `${fmt(t.printed_12)} cups printed in the last 12 months - ${fmt(t.printed_12 - t.printed_12_estimated)} counted daily since ${monthLong(countsFrom)}` +
      `${t.printed_12_estimated ? `, ${fmt(t.printed_12_estimated)} estimated from delivered orders before that` : ""} · ${fmt(t.ordered_12)} ordered`
    : "No daily printed counts have been entered yet - add them on the Payroll tab.";

  const tile = (label, value, sub, tone) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0">
      <p class="text-[10px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="text-xl font-semibold mt-0.5 truncate ${tone || "text-gray-900"}">${value}</p>
      <p class="text-[11px] text-gray-500 mt-0.5 leading-snug">${sub}</p>
    </div>`;
  const thisKey = d.months[d.months.length - 1].month;
  const lastKey = d.months[d.months.length - 2].month;
  const tiles = [
    tile("Printed this month", fmt(t.printed_this_month), `${t.print_days_this_month} print days · ${monthShort(lastKey)} ${fmt(t.printed_last_month)} ${arrow(change(t.printed_this_month, t.printed_last_month))}`),
    tile("Ordered this month", fmt(t.ordered_this_month), `${t.orders_this_month} orders · ${monthShort(lastKey)} ${fmt(t.ordered_last_month)}`),
    tile("Avg per print day", fmt(t.avg_daily_30), "last 30 days, days we printed"),
    tile("Best day", t.best_day ? fmt(t.best_day.qty) : "—", t.best_day ? printShortDate(t.best_day.date) : "no counts yet"),
    tile("Still to do", fmt(t.queue_cups), `${t.queue_lines} line${t.queue_lines === 1 ? "" : "s"} in ${t.queue_orders} order${t.queue_orders === 1 ? "" : "s"}${t.oldest_open_days !== null ? ` · oldest ${t.oldest_open_days}d` : ""}`, t.queue_cups > 0 ? "text-brand-blue" : "text-gray-400"),
    tile("Rush · new frame", `${t.rush_open} · ${t.frame_open}`, "open orders marked rush · needing a new frame", t.rush_open ? "text-amber-600" : ""),
  ].join("");

  // ---- printed vs ordered, by month (bars are a share of the card's height)
  const maxMonth = Math.max(...d.months.map((m) => Math.max(m.printed, m.ordered)), 1);
  const monthly = d.months
    .map((m) => {
      const est = m.estimated;
      const k = (m.printed / 1000).toFixed(m.printed >= 100000 ? 0 : 1) + "k";
      return `<div class="flex-1 min-w-0 flex flex-col items-center gap-1" title="${monthLong(m.month)}: ${est ? fmt(m.printed) + " printed (estimated - no daily counts that month, so taken as what its orders delivered)" : m.print_days ? fmt(m.printed) + " printed over " + m.print_days + " days" : "nothing printed"} · ${fmt(m.ordered)} ordered in ${m.orders} orders">
        <div class="relative w-full flex-1" style="min-height:130px">
          <div class="absolute inset-0 flex items-end gap-[2px] justify-center">
            <div style="width:42%;max-width:20px;height:${(m.printed / maxMonth) * 100}%;min-height:${m.printed ? 2 : 0}px;background:${est ? "repeating-linear-gradient(135deg,#1e3a8a 0 3px,#9fb0de 3px 6px)" : "#1e3a8a"};border-radius:4px 4px 0 0"></div>
            <div style="width:42%;max-width:20px;height:${(m.ordered / maxMonth) * 100}%;min-height:${m.ordered ? 2 : 0}px;background:#16a34a;border-radius:4px 4px 0 0"></div>
          </div>
        </div>
        <span class="text-[10px] text-gray-500">${monthShort(m.month)}</span>
        <span class="text-[9px] leading-none ${est ? "text-gray-400" : "text-gray-500"}">${m.printed ? k : "—"}</span>
      </div>`;
    })
    .join("");

  // ---- last 30 days
  const maxDay = Math.max(...d.daily.map((x) => x.qty), 1);
  const daily = d.daily
    .map(
      (x) => `<div class="flex-1 min-w-0 flex flex-col items-center" title="${printShortDate(x.date)}: ${x.qty ? fmt(x.qty) + " printed" : "nothing counted"}">
        <div class="relative w-full flex-1" style="min-height:130px"><div class="absolute inset-0 flex items-end justify-center">
          <div style="width:70%;height:${(x.qty / maxDay) * 100}%;min-height:${x.qty ? 2 : 0}px;background:#1e3a8a;border-radius:3px 3px 0 0"></div></div></div>
      </div>`
    )
    .join("");

  // ---- horizontal bar lists
  const bars = (rows, color, empty) =>
    rows.length
      ? rows
          .map((r) => {
            const max = Math.max(...rows.map((x) => x.cups), 1);
            return `<div class="flex items-center gap-2 text-xs py-1" title="${escapeHtml(r.label)}: ${fmt(r.cups)} cups (${r.share}%)">
              <span class="w-32 shrink-0 truncate text-gray-700">${escapeHtml(r.label)}</span>
              <div class="flex-1 h-3 bg-gray-50 rounded-sm overflow-hidden"><div style="width:${(r.cups / max) * 100}%;background:${color};height:100%;border-radius:0 4px 4px 0"></div></div>
              <span class="w-16 shrink-0 text-right font-medium text-gray-800">${fmt(r.cups)}</span>
              <span class="w-9 shrink-0 text-right text-gray-400">${r.share}%</span></div>`;
          })
          .join("")
      : `<p class="text-sm text-gray-400 py-4 text-center">${empty}</p>`;

  // a weekday with only a day or two of data (a one-off Sunday) is shown, but
  // doesn't set the scale for the rest
  const maxWd = Math.max(...d.weekday.filter((w) => w.days >= 3).map((w) => w.avg), 1);
  const weekday = d.weekday
    .map(
      (w) => `<div class="flex-1 min-w-0 flex flex-col items-center gap-1" title="${w.day}: ${fmt(w.avg)} on average over ${w.days} day${w.days === 1 ? "" : "s"}${w.days < 3 ? " (too few days to compare)" : ""}">
        <div class="relative w-full flex-1" style="min-height:90px"><div class="absolute inset-0 flex items-end justify-center">
          <div style="width:55%;max-width:30px;height:${Math.min(100, (w.avg / maxWd) * 100)}%;min-height:${w.avg ? 2 : 0}px;background:${w.days < 3 ? "#9ca3af" : "#1e3a8a"};border-radius:4px 4px 0 0"></div></div></div>
        <span class="text-[10px] text-gray-500">${w.day}</span>
        <span class="text-[9px] text-gray-400 leading-none">${w.avg ? (w.avg / 1000).toFixed(1) + "k" : "—"}</span></div>`
    )
    .join("");

  const clientRows = d.clients.length
    ? d.clients
        .map(
          (c) => `<tr class="cursor-pointer hover:bg-gray-50" data-dash-client="${c.id}">
            <td class="py-1.5 pr-2 font-medium text-gray-900 truncate max-w-[10rem]">${escapeHtml(c.name)}</td>
            <td class="py-1.5 pr-2 text-gray-400 whitespace-nowrap">${c.orders} order${c.orders === 1 ? "" : "s"}</td>
            <td class="py-1.5 text-right whitespace-nowrap">${fmt(c.cups)} cups</td></tr>`
        )
        .join("")
    : `<tr><td colspan="3" class="py-4 text-center text-gray-400">No orders yet.</td></tr>`;

  const card = (title, sub, body) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0 flex flex-col">
      <h4 class="text-sm font-semibold text-gray-900">${title}</h4>
      <p class="text-[11px] text-gray-400 mb-2">${sub}</p>
      <div class="flex-1 flex flex-col min-h-0">${body}</div>
    </div>`;
  const legend = `<span class="inline-block w-2 h-2 rounded-sm align-middle" style="background:#1e3a8a"></span> Printed <span class="inline-block w-2 h-2 rounded-sm align-middle ml-2" style="background:repeating-linear-gradient(135deg,#1e3a8a 0 2px,#9fb0de 2px 4px)"></span> Printed (estimated) <span class="inline-block w-2 h-2 rounded-sm align-middle ml-2" style="background:#16a34a"></span> Ordered`;

  // since counts began: what was asked for against what came off the machines
  const sinceOrdered = d.months.filter((m) => m.print_days > 0).reduce((n, m) => n + m.ordered, 0);
  const sincePrinted = d.months.filter((m) => m.print_days > 0).reduce((n, m) => n + m.printed, 0);
  const gap = sinceOrdered - sincePrinted;
  const insight = countsFrom
    ? `<p class="text-[11px] text-gray-500 mt-2">Since ${monthLong(countsFrom)}: <b>${fmt(sincePrinted)}</b> printed against <b>${fmt(sinceOrdered)}</b> ordered ` +
      `(${gap >= 0 ? fmt(gap) + " more ordered than printed" : fmt(-gap) + " more printed than ordered"}). The two don't line up month to month: an order and its printing can fall in different months.</p>`
    : "";

  host.innerHTML = `
    <div class="grid grid-cols-2 lg:grid-cols-6 gap-3 mb-3">${tiles}</div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-3">
      ${card("Printed vs ordered, by month", `${legend} · last 12 months`, `<div class="flex gap-1 pt-1 flex-1">${monthly}</div>${insight}`)}
      ${card("Output, last 30 days", "Cups printed each day (blank = nothing counted)", `<div class="flex gap-[2px] pt-1 flex-1">${daily}</div>`)}
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-3 mb-3">
      ${card("What we print", "Cups by type, orders from the last 90 days", bars(d.products, "#1e3a8a", "No orders in the last 90 days."))}
      ${card("Ink colours", "Cups by print colour, last 90 days", bars(d.inks, "#8a6a3e", "No ink colours recorded."))}
      ${card("Busiest days of the week", `Average cups on a print day, last 90 days${t.lid_rate !== null ? ` · ${t.lid_rate}% of lines include a lid` : ""}`, `<div class="flex gap-1 pt-1 flex-1">${weekday}</div>`)}
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
      ${card("Biggest clients by cups", "Cups ordered, last 12 months · click to open", `<table class="w-full text-xs"><tbody class="divide-y divide-gray-100">${clientRows}</tbody></table>`)}
      ${card("Lids", "Lid on the order, last 90 days", bars(d.lids, "#16a34a", "No lids on recent orders."))}
    </div>`;

  host.querySelectorAll("[data-dash-client]").forEach((el) => el.addEventListener("click", () => openPrintClient(el.dataset.dashClient)));
}

async function loadClientsDashboard() {
  const host = document.getElementById("clientsDashBody");
  let data;
  try {
    const res = await fetch("/api/print/clients/dashboard");
    if (!res.ok) throw new Error("Could not load the dashboard.");
    data = await res.json();
  } catch (err) {
    host.innerHTML = `<p class="text-sm text-gray-500 py-8 text-center">${escapeHtml(err.message)}</p>`;
    return;
  }
  renderClientsDashboard(data);
}

function renderClientsDashboard(d) {
  const host = document.getElementById("clientsDashBody");
  const t = d.totals;
  const pct = (n, of) => (of ? Math.round((n / of) * 100) : 0);

  document.getElementById("clientsDashSubtitle").textContent =
    `${t.clients} clients · ${t.ordering} have bought · ${printMoney(t.value_12)} in the last 12 months (${printMoney(t.cup_12)} cups, ${printMoney(t.store_12)} store${d.includes_pos ? `, ${printMoney(t.po_12)} POs` : ""})`;

  const tile = (label, value, sub, tone) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0">
      <p class="text-[10px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="text-xl font-semibold mt-0.5 truncate ${tone || "text-gray-900"}">${value}</p>
      <p class="text-[11px] text-gray-500 mt-0.5 leading-snug">${sub}</p>
    </div>`;
  const tiles = [
    tile("Clients", t.clients.toLocaleString("en-PH"), `${t.never_ordered} never ordered`),
    tile("Active, last 90 days", t.active_90.toLocaleString("en-PH"), `${pct(t.active_90, t.ordering)}% of clients who've bought`),
    tile("New this month", t.new_this_month.toLocaleString("en-PH"), "first purchase this month"),
    tile("Repeat clients", t.repeat_rate === null ? "—" : t.repeat_rate + "%", "bought more than once", t.repeat_rate !== null && t.repeat_rate < 40 ? "text-amber-600" : ""),
    tile("Avg purchase", t.avg_order_value === null ? "—" : printMoney(t.avg_order_value), `${t.orders_12} sales, last 12 months`),
  ].join("");

  // --- best clients, last 12 months
  const maxTop = Math.max(...d.top.map((c) => c.value_12), 1);
  const topRows = d.top.length
    ? d.top
        .map(
          (c) => `
      <div class="flex items-center gap-2 text-xs py-1 cursor-pointer hover:bg-gray-50 rounded" data-dash-client="${c.id}"
           title="${escapeHtml(c.name)}: ${printMoney(c.value_12)} — ${printMoney(c.cup_12)} cup orders, ${printMoney(c.store_12)} store purchases${d.includes_pos ? `, ${printMoney(c.po_12 || 0)} POs` : ""} (${c.orders_12} sales)">
        ${clientsDashAvatar(c)}
        <span class="w-28 shrink-0 truncate text-gray-700">${escapeHtml(c.name)}</span>
        <div class="flex-1 h-3 bg-gray-50 rounded-sm overflow-hidden flex"><div style="width:${(c.cup_12 / maxTop) * 100}%;background:#1e3a8a;height:100%"></div><div style="width:${(c.store_12 / maxTop) * 100}%;background:#16a34a;height:100%"></div><div style="width:${((c.po_12 || 0) / maxTop) * 100}%;background:#d97706;height:100%"></div></div>
        <span class="w-24 shrink-0 text-right font-medium text-gray-800">${printMoney(c.value_12)}</span>
        <span class="w-14 shrink-0 text-right text-gray-400">${pct(c.value_12, t.value_12)}%</span>
      </div>`
        )
        .join("")
    : `<p class="text-sm text-gray-400 py-6 text-center">No sales in the last 12 months.</p>`;
  const concentration =
    t.top5_share === null
      ? ""
      : `<p class="text-[11px] mt-2 ${t.top5_share >= 60 ? "text-amber-600" : "text-gray-500"}">Top 5 clients make up <b>${t.top5_share}%</b> of the last 12 months' sales${
          t.top5_share >= 60 ? " — a lot rides on a few accounts." : "."
        }</p>`;

  const ov = d.overlap || { count: 0, amount: 0, list: [], pairs: {} };
  const overlapNote = ov.count
    ? `<p class="text-[11px] text-gray-500 mt-1"><b>${ov.count}</b> sale${ov.count === 1 ? "" : "s"} (${printMoney(ov.amount)}) were recorded in more than one place and are counted once — see the list below.</p>`
    : "";
  const SALE_LABEL = { cup: "Cup order", store: "Store receipt", po: "Collections PO" };
  const overlapRows = ov.list
    .map(
      (m) => `<tr class="cursor-pointer hover:bg-gray-50" data-dash-client="${m.client_id}">
        <td class="py-1.5 pr-2 font-medium text-gray-900 truncate max-w-[10rem]">${escapeHtml(m.client)}</td>
        <td class="py-1.5 pr-2 text-gray-400 whitespace-nowrap">${printShortDate(m.date)}</td>
        <td class="py-1.5 pr-2 text-right whitespace-nowrap">${printMoney(m.amount)}</td>
        <td class="py-1.5 pr-2 text-gray-500">${SALE_LABEL[m.kept]} + ${SALE_LABEL[m.dropped]}</td>
        <td class="py-1.5 text-right text-gray-400 whitespace-nowrap">${m.gap === 0 ? "same day" : m.gap + "d apart"}</td></tr>`
    )
    .join("");
  const pairSummary = Object.entries(ov.pairs || {})
    .map(([k, n]) => {
      const [a, b] = k.split("+");
      return `${n} × ${SALE_LABEL[a].toLowerCase()} = ${SALE_LABEL[b].toLowerCase()}`;
    })
    .join(" · ");

  // --- new vs returning, per month
  const maxActive = Math.max(...d.months.map((m) => m.active), 1);
  const BAR_H = 110;
  const monthName = (key) => new Date(key + "-01T00:00:00").toLocaleString("en-PH", { month: "short" });
  const chart = d.months
    .map((m) => {
      const returning = m.active - m.new;
      return `
      <div class="flex-1 min-w-0 flex flex-col items-center gap-1" title="${monthName(m.month)}: ${m.active} clients bought (${m.new} new, ${returning} returning) · ${m.orders} orders and receipts · ${printMoney(m.value)}">
        <div class="relative w-full flex-1" style="min-height:${BAR_H}px">
          <div class="absolute inset-0 flex flex-col justify-end items-center">
            <div style="width:55%;max-width:34px;height:${(m.new / maxActive) * 100}%;background:#16a34a;border-radius:4px 4px 0 0;margin-bottom:${m.new && returning ? 2 : 0}px"></div>
            <div style="width:55%;max-width:34px;height:${(returning / maxActive) * 100}%;background:#1e3a8a;border-radius:${m.new ? 0 : "4px 4px"} 0 0"></div>
          </div>
        </div>
        <span class="text-[10px] text-gray-500">${monthName(m.month)}</span>
        <span class="text-[10px] text-gray-400 leading-none">${m.active}</span>
      </div>`;
    })
    .join("");

  // --- clients overdue for a reorder
  const reorderRows = d.reorder.length
    ? d.reorder
        .map(
          (c) => `
      <tr class="cursor-pointer hover:bg-gray-50" data-dash-client="${c.id}">
        <td class="py-1.5 pr-2"><span class="inline-flex items-center gap-2">${clientsDashAvatar(c)}<span class="font-medium text-gray-900 truncate max-w-[9rem]">${escapeHtml(c.name)}</span></span></td>
        <td class="py-1.5 pr-2 text-gray-400 whitespace-nowrap">every ~${c.typical_gap_days}d</td>
        <td class="py-1.5 pr-2 text-right whitespace-nowrap text-amber-600 font-medium">${c.days_since}d quiet</td>
        <td class="py-1.5 text-right whitespace-nowrap text-gray-500">${printMoney(c.lifetime_value)}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="py-6 text-center text-gray-400">Nobody is overdue to reorder.</td></tr>`;

  // --- how complete the client file is
  const health = (label, n, of, hint) => {
    const p = pct(n, of);
    return `
      <div class="py-1.5" title="${hint}">
        <div class="flex justify-between text-xs mb-1"><span class="text-gray-600">${label}</span><span class="text-gray-800 font-medium">${n} of ${of} · ${p}%</span></div>
        <div class="h-2 bg-gray-100 rounded-sm overflow-hidden"><div style="width:${p}%;background:${p >= 70 ? "#16a34a" : p >= 30 ? "#f59e0b" : "#dc2626"};height:100%"></div></div>
      </div>`;
  };
  const healthHTML =
    health("Have contact details", t.with_contact, t.ordering, "A phone, email, Instagram, Facebook or named contact") +
    health("Have a logo", t.with_logo, t.ordering, "Logo uploaded on the client's page") +
    `<p class="text-[11px] text-gray-500 mt-2">${t.lapsed} client${t.lapsed === 1 ? " hasn't" : "s haven't"} ordered in over 90 days.</p>`;

  const card = (title, sub, body) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0 flex flex-col">
      <h4 class="text-sm font-semibold text-gray-900">${title}</h4>
      <p class="text-[11px] text-gray-400 mb-2">${sub}</p>
      <div class="flex-1 flex flex-col min-h-0">${body}</div>
    </div>`;

  host.innerHTML = `
    <div class="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-3">${tiles}</div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-3">
      ${card(
        "Who brings in the sales",
        `<span class="inline-block w-2 h-2 rounded-sm align-middle" style="background:#1e3a8a"></span> Cup orders <span class="inline-block w-2 h-2 rounded-sm align-middle ml-2" style="background:#16a34a"></span> Store purchases${d.includes_pos ? ` <span class="inline-block w-2 h-2 rounded-sm align-middle ml-2" style="background:#d97706"></span> Collections POs` : ""} · last 12 months · share of the total`,
        topRows + concentration + overlapNote
      )}
      ${card(
        "New vs returning clients",
        `<span class="inline-block w-2 h-2 rounded-sm align-middle" style="background:#1e3a8a"></span> Returning <span class="inline-block w-2 h-2 rounded-sm align-middle ml-2" style="background:#16a34a"></span> New · clients who bought, last 6 months`,
        `<div class="flex gap-1 pt-1 flex-1">${chart}</div>`
      )}
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
      ${card(
        "Due to reorder",
        d.reorder_count > 8 ? `Quiet well past their usual rhythm · top 8 of ${d.reorder_count}` : "Quiet well past their usual rhythm (3+ orders)",
        `<table class="w-full text-xs"><tbody class="divide-y divide-gray-100">${reorderRows}</tbody></table>`
      )}
      ${card("Client file health", "Among clients who have ordered", healthHTML)}
    </div>
    ${
      ov.count
        ? `<div class="mt-3">${card(
            "Same sale, recorded in more than one place",
            `Matched by client, amount and date (receipt and PO within 3 days, a cup order within 7) and counted once · ${pairSummary}`,
            `<table class="w-full text-xs"><tbody class="divide-y divide-gray-100">${overlapRows}</tbody></table>
             ${ov.count > ov.list.length ? `<p class="text-[11px] text-gray-400">Latest ${ov.list.length} of ${ov.count}.</p>` : ""}`
          )}</div>`
        : ""
    }`;

  host.querySelectorAll("[data-dash-client]").forEach((el) => {
    el.addEventListener("click", () => openPrintClient(el.dataset.dashClient));
  });
}

// ---------------------------------------------------------------------------
// Import a StoreHub export against clients. Same steps as Monthly Sales'
// import: pick the file, read what would happen, and only save on Import.
// Each receipt is filed under the client its Customer column names.
// ---------------------------------------------------------------------------

let clientsStorehubFile = null;
let clientsStorehubData = null;

async function clientsStorehubSend(apply, choices) {
  const form = new FormData();
  form.append("file", clientsStorehubFile);
  form.append("apply", apply ? "1" : "0");
  form.append("choices", JSON.stringify(choices || {}));
  const res = await fetch("/api/print/clients/storehub", { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "That didn't work.");
  return data;
}

// what to do with each customer that isn't a client yet: "new", "skip", or
// an existing client's id (a suggestion taken)
function clientsStorehubChoices() {
  const out = {};
  document.querySelectorAll("#clientsStorehubPreview .sh-choice").forEach((sel) => {
    const v = sel.value;
    out[sel.dataset.key] = v === "new" || v === "skip" ? v : Number(v);
  });
  return out;
}

function updateClientsStorehubButton() {
  const data = clientsStorehubData;
  const go = document.getElementById("clientsStorehubGo");
  const extra = [...document.querySelectorAll("#clientsStorehubPreview .sh-choice")]
    .filter((sel) => sel.value !== "skip")
    .reduce((n, sel) => n + Number(sel.dataset.receipts), 0);
  const todo = data.counts.new + data.counts.update + extra;
  go.disabled = !todo;
  go.classList.toggle("opacity-50", !todo);
  go.textContent = todo ? `Import ${todo} receipt${todo === 1 ? "" : "s"}` : "Nothing to import";
}

function renderClientsStorehubPreview(data) {
  clientsStorehubData = data;
  const c = data.counts;
  const matchedRows = data.matched
    .slice(0, 8)
    .map(
      (m) => `<tr class="border-b border-gray-100">
        <td class="py-1 pr-3"><span class="font-medium">${escapeHtml(m.name)}</span>${
          m.variants.length ? `<span class="block text-[11px] text-gray-400">also written as ${m.variants.map(escapeHtml).join(", ")}</span>` : ""
        }</td>
        <td class="py-1 pr-3 text-right text-gray-500 align-top">${m.receipts}</td>
        <td class="py-1 text-right align-top">${printMoney(m.net)}</td></tr>`
    )
    .join("");

  const choiceRow = (u) => {
    const sg = u.suggestion;
    const def = sg && sg.confident ? String(sg.id) : "new";
    const options = [
      sg ? `<option value="${sg.id}">Use “${escapeHtml(sg.name)}”${sg.confident ? "" : " (maybe)"}</option>` : "",
      `<option value="new">Add as new client</option>`,
      `<option value="skip">Skip</option>`,
    ].join("");
    return `<div class="flex items-center gap-2 py-1.5 border-b border-gray-100 text-sm">
        <span class="flex-1 min-w-0"><span class="block truncate">${escapeHtml(u.name)}</span>
          <span class="text-[11px] text-gray-400">${u.receipts} receipt${u.receipts === 1 ? "" : "s"} · ${printMoney(u.net)}</span></span>
        <select class="sh-choice border border-gray-300 rounded-md px-1.5 py-1 text-xs max-w-[13rem]" data-key="${escapeHtml(u.key)}" data-receipts="${u.receipts}" data-default="${def}">${options}</select>
      </div>`;
  };
  const similar = data.unmatched.filter((u) => u.suggestion);
  const plain = data.unmatched.filter((u) => !u.suggestion);

  const notes = [];
  if (c.same) notes.push(`${c.same} already imported`);
  if (c.update) notes.push(`${c.update} will be updated`);
  if (c.cancelled) notes.push(`${c.cancelled} cancelled (kept, not counted)`);
  if (c.returns) notes.push(`${c.returns} return${c.returns === 1 ? "" : "s"} counted as negative`);
  notes.push(`${data.blank_customer} receipt${data.blank_customer === 1 ? "" : "s"} with no customer skipped`);

  document.getElementById("clientsStorehubPreview").innerHTML = `
    <p class="text-sm mb-3"><b>${data.rows - data.blank_customer}</b> receipts name a customer, ${printShortDate(data.date_from)} to ${printShortDate(data.date_to)}.
      <span class="text-gray-400">${notes.join(" · ")}.</span></p>
    ${
      data.matched.length
        ? `<p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-1">Existing clients · ${data.matched.length}</p>
           <table class="w-full text-sm mb-1"><thead><tr class="text-xs text-gray-400"><th class="text-left font-normal">Client</th><th class="text-right font-normal pr-3">Receipts</th><th class="text-right font-normal">Total</th></tr></thead><tbody>${matchedRows}</tbody></table>
           ${data.matched.length > 8 ? `<p class="text-xs text-gray-400 mb-3">and ${data.matched.length - 8} more</p>` : `<div class="mb-3"></div>`}`
        : ""
    }
    ${
      similar.length
        ? `<p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-1">Looks like a client we have · ${similar.length}</p>
           <div class="max-h-52 overflow-y-auto border border-gray-200 rounded-lg px-3 mb-1">${similar.map(choiceRow).join("")}</div>
           <p class="text-[11px] text-gray-400 mb-3">Pick “Use …” and the name is remembered, so next time it matches by itself.</p>`
        : ""
    }
    ${
      plain.length
        ? `<div class="flex items-center justify-between mb-1">
             <p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono">Not a client yet · ${plain.length}</p>
             <span class="text-xs text-gray-500"><button type="button" id="shReset" class="text-brand-blue hover:underline">reset</button> · <button type="button" id="shSkipAll" class="text-brand-blue hover:underline">skip all</button></span>
           </div>
           <div class="max-h-56 overflow-y-auto border border-gray-200 rounded-lg px-3">${plain.map(choiceRow).join("")}</div>
           <p class="text-[11px] text-gray-400 mt-1">Skip the one-off walk-ins you don't want on the client list; their receipts are then left out.</p>`
        : ""
    }`;

  document.querySelectorAll("#clientsStorehubPreview .sh-choice").forEach((sel) => {
    sel.value = sel.dataset.default;
    sel.addEventListener("change", updateClientsStorehubButton);
  });
  const setAll = (value) => {
    document.querySelectorAll("#clientsStorehubPreview .sh-choice").forEach((sel) => {
      if (value === "default" || [...sel.options].some((o) => o.value === value)) sel.value = value === "default" ? sel.dataset.default : value;
    });
    updateClientsStorehubButton();
  };
  const reset = document.getElementById("shReset");
  const skipAll = document.getElementById("shSkipAll");
  if (reset) reset.addEventListener("click", () => setAll("default"));
  if (skipAll) skipAll.addEventListener("click", () => setAll("skip"));
  updateClientsStorehubButton();
}

function clientsStorehubModal(open) {
  const modal = document.getElementById("clientsStorehubModal");
  modal.classList.toggle("hidden", !open);
  modal.classList.toggle("flex", open);
}

let printClientRows = [];
let printClientsSearchTimer = null;
// which page, how it is sorted and which chip is on - kept between visits to
// the tab, reset to page 1 whenever the search, sort or chip changes
const printClientsState = { page: 1, perPage: 25, sort: "name", dir: "asc", filter: "all" };

const CLIENT_COLUMNS = [
  { key: "name", label: "Client", align: "left" },
  { key: null, label: "Contact", align: "left" },
  { key: "orders", label: "Orders", align: "right" },
  { key: "sales", label: "Cup sales · 12 mo", align: "right" },
  { key: "store", label: "Store purchases", align: "right" },
  { key: "last", label: "Last activity", align: "left" },
];
const CLIENT_CHIPS = [
  ["all", "All"],
  ["active", "Active"],
  ["new", "New"],
  ["quiet", "Gone quiet"],
  ["never", "Never bought"],
];
const CLIENT_CHIP_HINTS = {
  active: "Ordered or bought something in the last 90 days",
  new: "First cup order was in the last 30 days",
  quiet: "Has bought before, but nothing in the last 90 days",
  never: "No cup orders and no store purchases yet",
};

async function loadPrintClientsPage() {
  const st = printClientsState;
  const params = new URLSearchParams({
    page: st.page, per_page: st.perPage, sort: st.sort, dir: st.dir, filter: st.filter,
  });
  const q = (document.getElementById("printClientSearch").value || "").trim();
  if (q) params.set("q", q);

  const body = document.getElementById("printClientsBody");
  let data;
  try {
    const res = await fetch(`/api/print/clients/page?${params.toString()}`);
    if (!res.ok) throw new Error("Could not load the clients.");
    data = await res.json();
  } catch (err) {
    body.innerHTML = `<tr><td colspan="6" class="px-3 py-6 text-center text-gray-500">${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  st.page = data.page; // the server clamps it if a filter left fewer pages
  printClientRows = data.clients;
  renderPrintClients(data);
}

// "today", "12d ago", "3 mo ago" - how long since an ISO date
function clientAgo(iso) {
  if (!iso) return null;
  const days = Math.round((new Date(isoDate(new Date()) + "T00:00:00") - new Date(iso + "T00:00:00")) / 86400000);
  if (days <= 0) return "today";
  if (days < 60) return `${days}d ago`;
  if (days < 700) return `${Math.round(days / 30)} mo ago`;
  return `${(days / 365).toFixed(1)} yr ago`;
}

function clientStatusBadge(c) {
  const tag = (text, cls, title) => `<span class="text-[9px] uppercase tracking-wide font-semibold rounded px-1.5 py-px ${cls}" title="${title}">${text}</span>`;
  const today = isoDate(new Date());
  const daysSince = (iso) => Math.round((new Date(today + "T00:00:00") - new Date(iso + "T00:00:00")) / 86400000);
  if (!c.last_activity) return tag("No orders", "bg-gray-100 text-gray-500", "No cup orders or store purchases yet");
  if (c.first_order && daysSince(c.first_order) <= 30) return tag("New", "bg-green-100 text-green-700", "First cup order in the last 30 days");
  if (daysSince(c.last_activity) > 90) return tag("Quiet", "bg-amber-100 text-amber-700", "Nothing in the last 90 days");
  return "";
}

function renderPrintClients(data) {
  const st = printClientsState;
  const rows = data.clients;

  document.getElementById("printClientsSubtitle").textContent =
    `${data.counts.all} client${data.counts.all === 1 ? "" : "s"}`;

  // headline figures for whatever the search matches (not just this page)
  const kpi = (label, value, sub) => `
    <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm min-w-0">
      <p class="text-[10px] uppercase tracking-wide font-mono text-gray-400">${label}</p>
      <p class="text-lg font-semibold mt-0.5 truncate">${value}</p>
      <p class="text-[11px] text-gray-500 leading-snug">${sub}</p>
    </div>`;
  document.getElementById("clientsKpis").innerHTML = [
    kpi("Clients", data.counts.all.toLocaleString("en-PH"), `${data.counts.active} active · ${data.counts.quiet} gone quiet`),
    kpi("Cup sales · 12 mo", printMoney(data.totals.value_12), "drafts and cancelled lines left out"),
    kpi("Store purchases", printMoney(data.totals.store_net), "from imported StoreHub receipts, net of returns"),
  ].join("");

  // filter chips, each with how many it would show
  const chips = document.getElementById("clientsChips");
  chips.innerHTML = CLIENT_CHIPS.map(([key, label]) => {
    const on = st.filter === key;
    return `<button type="button" data-filter="${key}" title="${CLIENT_CHIP_HINTS[key] || "Every client"}"
      class="text-xs rounded-full border px-3 py-1 transition ${on ? "bg-brand-blue border-brand-blue text-white" : "bg-white border-gray-300 text-gray-600 hover:border-brand-blue"}">
      ${label} <span class="${on ? "text-white/70" : "text-gray-400"}">${data.counts[key]}</span></button>`;
  }).join("");
  chips.querySelectorAll("[data-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      st.filter = b.dataset.filter;
      st.page = 1;
      loadPrintClientsPage();
    })
  );

  // sortable headings
  const head = document.getElementById("clientsHeadRow");
  head.innerHTML = CLIENT_COLUMNS.map((col) => {
    const align = col.align === "right" ? "text-right" : "text-left";
    if (!col.key) return `<th class="${align} px-3 py-2">${col.label}</th>`;
    const on = st.sort === col.key;
    return `<th class="${align} px-3 py-2"><button type="button" data-sort="${col.key}" class="uppercase tracking-wide hover:text-gray-700 ${on ? "text-gray-700" : ""}">${col.label}${on ? (st.dir === "asc" ? " ▲" : " ▼") : ""}</button></th>`;
  }).join("");
  head.querySelectorAll("[data-sort]").forEach((b) =>
    b.addEventListener("click", () => {
      if (st.sort === b.dataset.sort) st.dir = st.dir === "asc" ? "desc" : "asc";
      else {
        st.sort = b.dataset.sort;
        // money, counts and dates read best biggest/newest first
        st.dir = b.dataset.sort === "name" ? "asc" : "desc";
      }
      st.page = 1;
      loadPrintClientsPage();
    })
  );

  const body = document.getElementById("printClientsBody");
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="6" class="px-3 py-6 text-center text-gray-400 italic">Nobody matches that.</td></tr>`;
  } else {
    body.innerHTML = rows
      .map((c) => {
        const contact = [c.primary_contact, c.phone, c.instagram && "@" + String(c.instagram).replace(/^@/, "")]
          .filter(Boolean);
        const ago = clientAgo(c.last_activity);
        const lastBits = [c.last_order && "order", c.last_store && "store"].filter(Boolean);
        return `
      <tr class="hover:bg-gray-50">
        <td class="px-3 py-2">
          <span class="inline-flex items-center gap-2">
            ${printLogo(c.name, false, c.logo_filename).replace("w-9 h-9 text-sm", "w-6 h-6 text-[10px]")}
            <button class="print-client-btn font-medium hover:text-brand-blue text-left" data-client="${c.id}">${escapeHtml(c.name)} &rsaquo;</button>
            ${clientStatusBadge(c)}
          </span>
        </td>
        <td class="px-3 py-2 text-xs ${contact.length ? "text-gray-600" : "text-gray-300"}">${
          contact.length ? escapeHtml(contact[0]) + (contact.length > 1 ? `<span class="block text-[11px] text-gray-400">${escapeHtml(contact.slice(1).join(" · "))}</span>` : "") : "—"
        }</td>
        <td class="px-3 py-2 text-right ${c.order_count ? "" : "text-gray-300"}">${c.order_count || "—"}</td>
        <td class="px-3 py-2 text-right ${c.value_12 > 0 ? "" : "text-gray-300"}">${c.value_12 > 0 ? printMoney(c.value_12) : "—"}</td>
        <td class="px-3 py-2 text-right ${c.store_net !== 0 ? "" : "text-gray-300"}" ${c.store_receipts ? `title="${c.store_receipts} receipt${c.store_receipts === 1 ? "" : "s"}"` : ""}>${c.store_net !== 0 ? printMoney(c.store_net) : "—"}</td>
        <td class="px-3 py-2 whitespace-nowrap text-xs ${ago ? "text-gray-600" : "text-gray-300"}" ${lastBits.length ? `title="${c.last_order ? "Last order " + printShortDate(c.last_order) : ""}${c.last_order && c.last_store ? " · " : ""}${c.last_store ? "Last store purchase " + printShortDate(c.last_store) : ""}"` : ""}>${ago || "—"}</td>

      </tr>`;
      })
      .join("");
    body.querySelectorAll(".print-client-btn").forEach((b) => {
      b.addEventListener("click", () => openPrintClient(b.dataset.client));
    });
  }

  renderClientsPager(data);
}

// page numbers with gaps: 1 … 4 5 [6] 7 8 … 29
function clientPageList(page, pages) {
  const set = new Set([1, pages, page, page - 1, page + 1, page - 2, page + 2]);
  const list = [...set].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const out = [];
  list.forEach((n, i) => {
    if (i && n - list[i - 1] > 1) out.push("…");
    out.push(n);
  });
  return out;
}

function renderClientsPager(data) {
  const st = printClientsState;
  const pager = document.getElementById("clientsPager");
  if (!data.total) {
    pager.innerHTML = "";
    return;
  }
  const from = (data.page - 1) * data.per_page + 1;
  const to = Math.min(data.page * data.per_page, data.total);
  const btn = (label, page, { on = false, off = false } = {}) =>
    `<button type="button" ${off ? "disabled" : `data-page="${page}"`} class="min-w-[2rem] px-2 py-1 rounded-md border text-xs ${
      on ? "bg-brand-blue border-brand-blue text-white" : off ? "border-gray-200 text-gray-300" : "border-gray-300 text-gray-600 hover:border-brand-blue"
    }">${label}</button>`;
  pager.innerHTML = `
    <span class="text-xs text-gray-500">Showing <b>${from}–${to}</b> of <b>${data.total}</b></span>
    <div class="flex items-center gap-1 flex-wrap">
      ${btn("‹ Prev", data.page - 1, { off: data.page <= 1 })}
      ${clientPageList(data.page, data.pages)
        .map((n) => (n === "…" ? `<span class="px-1 text-gray-400">…</span>` : btn(n, n, { on: n === data.page })))
        .join("")}
      ${btn("Next ›", data.page + 1, { off: data.page >= data.pages })}
    </div>
    <label class="text-xs text-gray-500 flex items-center gap-1.5">Per page
      <select id="clientsPerPage" class="border border-gray-300 rounded-md px-1.5 py-1 text-xs">
        ${[25, 50, 100].map((n) => `<option value="${n}"${n === st.perPage ? " selected" : ""}>${n}</option>`).join("")}
      </select>
    </label>`;
  pager.querySelectorAll("[data-page]").forEach((b) =>
    b.addEventListener("click", () => {
      st.page = Number(b.dataset.page);
      loadPrintClientsPage();
      document.getElementById("printClientsView").scrollIntoView({ block: "start" });
    })
  );
  document.getElementById("clientsPerPage").addEventListener("change", (e) => {
    st.perPage = Number(e.target.value);
    st.page = 1;
    loadPrintClientsPage();
  });
}

// A client on its own, no order attached - needed because not every client
// buys cups, so the "type an unknown name and it gets created" trick on the
// New Order form (and Collections' "+ New PO", which can't do that trick at
// all) doesn't reach clients who only ever appear in Collections.
function openAddClientModal() {
  document.getElementById("addClientName").value = "";
  document.getElementById("addClientTradeName").value = "";
  document.getElementById("addClientTaxId").value = "";
  document.getElementById("addClientContact").value = "";
  document.getElementById("addClientPhone").value = "";
  document.getElementById("addClientEmail").value = "";
  document.getElementById("addClientError").classList.add("hidden");
  const modal = document.getElementById("addClientModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("addClientName").focus();
}

function closeAddClientModal() {
  const modal = document.getElementById("addClientModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function saveAddClient() {
  const errorEl = document.getElementById("addClientError");
  errorEl.classList.add("hidden");
  const name = document.getElementById("addClientName").value.trim();
  if (!name) {
    errorEl.textContent = "A client needs a name.";
    errorEl.classList.remove("hidden");
    return;
  }
  try {
    await postJSON("/api/print/clients", {
      name,
      trade_name: document.getElementById("addClientTradeName").value,
      tax_id: document.getElementById("addClientTaxId").value,
      primary_contact: document.getElementById("addClientContact").value,
      phone: document.getElementById("addClientPhone").value,
      email: document.getElementById("addClientEmail").value,
    });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
    return;
  }
  closeAddClientModal();
  loadPrintClientsPage();
  loadPrintClients();
}

document.getElementById("addClientBtn").addEventListener("click", openAddClientModal);
document.getElementById("addClientCancel").addEventListener("click", closeAddClientModal);
document.getElementById("addClientSave").addEventListener("click", saveAddClient);

// ---------------------------------------------------------------------------
// Cup pricing page
// ---------------------------------------------------------------------------

// The price list as staff use it: one table per cup family, a row for the
// cup on its own and one per lid that fits it, a final price in every cell
// (print price plus that lid). Changing a price is a separate "Edit prices"
// view, so a lookup can't turn into an accidental edit.
//
// Shelf prices (retail, wholesale, cost) are deliberately not shown here.

// the cups that get quoted most come first; everything else follows A-Z
const PRIORITY_FAMILIES = ["Dabba", "PPY", "PET 95mm", "Double Wall"];
let pricingTab = PRIORITY_FAMILIES[0];
let pricingEdit = false;
let pricingSize = null; // the size picked within the current tab

async function loadPricing() {
  const cat = await loadPrintCatalogue();
  const host = document.getElementById("pricingTables");
  if (!cat) {
    host.innerHTML = `<p class="text-sm text-gray-500 py-8 text-center">Could not load the price list.</p>`;
    return;
  }
  renderPricing();
  renderFees();
}

function renderFees() {
  const fees = (printCatalogue && printCatalogue.fees) || {};
  document.getElementById("feeRush").value = fees.rush_fee != null ? fees.rush_fee : "";
  document.getElementById("feeFrame").value = fees.frame_fee != null ? fees.frame_fee : "";
}

const money2 = (n) => Number(n).toFixed(2);

// One cup, one short list: the cup on its own, then every lid that fits it,
// with the price per cup at each quantity. Nothing to read across.
// The lids for one cup, split under headers: hard lids lead for Double Wall
// (its main lid), plastic lids lead for everything else. Hard lids (the hot
// coffee ones) always show in full, black included; a black plastic lid only
// shows on a black cup.
function pricingLidGroups(cup, lids) {
  const blackCup = /black/i.test(cup.family);
  const hard = lids.filter((l) => /hard lid/i.test(l.family));
  const plastic = lids.filter((l) => !/hard lid/i.test(l.family) && (blackCup || !/black/i.test(l.family)));
  const groups = /^Double Wall/.test(cup.family)
    ? [["Hard lids", hard], ["Plastic lids", plastic]]
    : [["Plastic lids", plastic], ["Hard lids", hard]];
  return groups.filter(([, list]) => list.length);
}

// Blue and Orange Double Wall carry their own prices (the Double Wall BLUE
// rows) but are shown inside the Double Wall tab, under the regular cup.
const PRICING_COLOUR_DOTS = { Blue: "#2563eb", Orange: "#f97316" };

// colour: { names: [...] } draws a lighter header with a colour dot per name,
// no size picker
function priceCard(cup, cat, sizes, colour) {
  const fitIds = (cat.fits[String(cup.id)] || []).map(String);
  const lids = cat.lids.filter((l) => fitIds.includes(String(l.id)));
  const hasPrint = cup.print_only_1k != null || cup.print_only_sub1k != null;
  // a small grey peso sign, so the figure itself stays the loudest thing
  const peso = `<span style="font-size:.7em;font-weight:500;color:#9ca3af;margin-right:.2rem">₱</span>`;
  const row = (label, lid, cls) => `
    <tr class="${cls || ""}">
      <th scope="row">${label}</th>
      <td>${hasPrint ? `${peso}${money2(priceFor(cup, lid, 500))}` : "—"}</td>
      <td>${hasPrint ? `${peso}${money2(priceFor(cup, lid, 1000))}` : "—"}</td>
    </tr>`;
  const groupRows = pricingLidGroups(cup, lids).map(([title, list]) =>
    `<tr class="pm-lidgroup"><th colspan="3">${title}</th></tr>` +
    list.map((l) => row(escapeHtml(l.family), l)).join("")).join("");
  const heading = colour
    ? colour.names.map((n) => `<span class="pm-dot" style="background:${PRICING_COLOUR_DOTS[n] || "#9ca3af"}"></span>`).join("") +
      `<h4 class="font-display font-semibold text-lg">${colour.names.map(escapeHtml).join(" &amp; ")}</h4>`
    : `<h4 class="font-display font-semibold text-lg">${escapeHtml(sizes ? cup.family : cup.label)}</h4>`;
  return `
    <section class="pm-card border border-gray-200 bg-white rounded-xl shadow-sm overflow-hidden${colour ? " mt-4" : ""}">
      <div class="pm-family${colour ? " pm-colour" : ""}">
        ${heading}
        <span class="text-xs">price per cup${colour ? ` · Double Wall ${escapeHtml(cup.size || "")}` : ""}</span>
        ${sizes && sizes.length > 1
          ? `<nav class="pm-sizenav">${sizes.map((s) =>
              `<button type="button" class="pm-sizebtn${s === (cup.size || cup.family) ? " is-on" : ""}" data-size="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join("")}</nav>`
          : ""}
      </div>
      <table class="pm-matrix pm-list">
        <thead><tr>
          <th class="pm-lidhead">Lid</th><th>Under 1,000</th><th>1,000 and up</th>
        </tr></thead>
        <tbody>
          ${row("No lid <span>cup only</span>", null, "pm-nolid")}
          ${groupRows}
        </tbody>
      </table>
    </section>`;
}

// the same family, as the figures themselves, for changing them
function editBlock(family, items, isLids) {
  const columns = isLids
    ? [["wholesale", "Lid price"]]
    : [["print_only_sub1k", "Under 1,000"], ["print_only_1k", "1,000+"]];
  const rows = items
    .map(
      (p) => `<tr>
        <td class="font-medium whitespace-nowrap">${escapeHtml(isLids ? p.family : p.size || p.family)}</td>
        ${columns
          .map(([key]) => {
            const missing = p[key] == null;
            return `<td class="text-right c-print">
              <span class="print-edit price-cell ${missing ? "text-gray-300" : ""}"
                    tabindex="0" role="button" data-product="${p.id}" data-field="${key}"
                    title="Click to edit">${missing ? "—" : money2(p[key])}</span>
            </td>`;
          })
          .join("")}
      </tr>`
    )
    .join("");
  return `
    <section class="border border-gray-200 bg-white rounded-xl shadow-sm overflow-hidden">
      <div class="pm-family">
        <h4 class="font-display font-semibold text-base">${escapeHtml(family)}</h4>
        <span class="text-[11px] text-gray-400">${isLids ? "the price a lid adds to a cup" : "print price per cup, lid not included"}</span>
      </div>
      <div class="overflow-x-auto">
        <table class="pm-table">
          <thead><tr class="text-[10px]">
            <th class="text-left">${isLids ? "Lid" : "Size"}</th>
            ${columns.map(([, label]) => `<th class="text-right">${label}</th>`).join("")}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;
}

function renderPricing() {
  const cat = printCatalogue;
  const q = (document.getElementById("pricingSearch").value || "").trim().toLowerCase();

  const gaps = cat.cups.filter((p) => p.print_only_1k == null && p.print_only_sub1k == null).length;
  document.getElementById("pricingSubtitle").textContent =
    `${cat.cups.length} cups · ${cat.lids.length} lids` + (gaps ? ` · ${gaps} without a print price` : "");

  const editBtn = document.getElementById("pricingEditBtn");
  editBtn.textContent = pricingEdit ? "Done editing" : "Edit prices";
  editBtn.classList.toggle("is-on", pricingEdit);
  document.getElementById("pricingHint").textContent = pricingEdit
    ? "Click any figure to change it. It saves as soon as you click away."
    : "Pick a cup size, then find the lid. Every price is per cup and already includes that lid.";

  // the tabs: the priority families first, then the rest; lids only to edit
  // Double Wall BLUE is folded into the Double Wall tab, not a tab of its own
  const folded = (p) => p.family === "Double Wall BLUE";
  const families = [...new Set(cat.cups.filter((p) => !folded(p)).map((p) => p.family))];
  const priority = PRIORITY_FAMILIES.filter((f) => families.includes(f));
  const others = families.filter((f) => !PRIORITY_FAMILIES.includes(f)).sort();
  const tabs = [...priority, ...others, ...(pricingEdit && cat.lids.length ? ["Lids"] : [])];
  if (!tabs.includes(pricingTab)) pricingTab = tabs[0];

  // the four you quote most are always on show; every other family lives in
  // one dropdown, and the lids join the main group only while editing
  const tabsEl = document.getElementById("pricingTabs");
  const mainTabs = [...priority, ...(pricingEdit && cat.lids.length ? ["Lids"] : [])];
  const moreOn = others.includes(pricingTab);
  tabsEl.innerHTML = q
    ? `<span class="text-xs text-gray-500">Showing matches from every tab.
         <button type="button" id="pricingClearSearch" class="text-brand-blue hover:underline">Clear search</button></span>`
    : `<div class="pm-seg">${mainTabs.map((name) =>
         `<button type="button" class="pm-segbtn${name === pricingTab ? " is-on" : ""}" data-tab="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join("")}</div>` +
      (others.length
        ? `<select id="pricingMore" class="pm-more${moreOn ? " is-on" : ""}" aria-label="More cups">
             <option value="">More cups</option>
             ${others.map((name) => `<option value="${escapeHtml(name)}"${name === pricingTab ? " selected" : ""}>${escapeHtml(name)}</option>`).join("")}
           </select>`
        : "");
  tabsEl.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => {
    pricingTab = btn.dataset.tab;
    pricingSize = null;
    renderPricing();
  }));
  const more = document.getElementById("pricingMore");
  if (more) more.addEventListener("change", () => {
    if (!more.value) return;
    pricingTab = more.value;
    pricingSize = null;
    renderPricing();
  });
  const clear = document.getElementById("pricingClearSearch");
  if (clear) clear.addEventListener("click", () => {
    document.getElementById("pricingSearch").value = "";
    renderPricing();
  });

  // one tab at a time; a search looks across all of them
  const cups = cat.cups.filter((p) =>
    q ? p.label.toLowerCase().includes(q) : p.family === pricingTab || (pricingTab === "Double Wall" && folded(p)));
  const lids = pricingEdit ? cat.lids.filter((p) => (q ? p.family.toLowerCase().includes(q) : pricingTab === "Lids")) : [];

  const groups = [];
  cups.forEach((p) => {
    const hit = groups.find((f) => f.name === p.family);
    if (hit) hit.items.push(p);
    else groups.push({ name: p.family, items: [p] });
  });

  const host = document.getElementById("pricingTables");
  if (!groups.length && !lids.length) {
    host.innerHTML = `<p class="text-sm text-gray-400 italic py-8 text-center">Nothing matches that.</p>`;
    return;
  }

  if (pricingEdit) {
    host.innerHTML = groups.map((f) => editBlock(f.name === "Double Wall BLUE" ? "Double Wall · Blue & Orange" : f.name, f.items, false)).join("") + (lids.length ? editBlock("Lids", lids, true) : "");
    host.querySelectorAll(".print-edit").forEach(wireEditCell);
    return;
  }

  // the staff view: pick a size, read its list. A search skips the picking
  // and lists every cup it matches.
  let shown = cups;
  let sizes = null;
  let colourCups = [];
  if (!q) {
    const sizeOf = (c) => c.size || c.family;
    const base = cups.filter((c) => !folded(c));
    sizes = [...base].sort((a, b) => parseInt(a.size) - parseInt(b.size)).map(sizeOf);
    if (!sizes.includes(pricingSize)) pricingSize = sizes[0];
    shown = base.filter((c) => sizeOf(c) === pricingSize);
    // the Blue / Orange prices for the size on show, below the regular cup
    colourCups = cups.filter((c) => folded(c) && c.size === pricingSize);
  }
  host.innerHTML = shown.map((c) => priceCard(c, cat, sizes)).join("") +
    colourCups.map((c) => priceCard(c, cat, null, { names: ["Blue", "Orange"] })).join("");
  host.querySelectorAll("[data-size]").forEach((btn) => btn.addEventListener("click", () => {
    pricingSize = btn.dataset.size;
    renderPricing();
  }));
}

// ---------------------------------------------------------------------------
// Order quote - the "Quote" button on Cup Prints.
//
// A working copy of one order, priced from the price list (the discounted
// columns when the client is a discounted one) plus the rush and new-frame
// fees. Every line, fee and amount can be edited or removed; none of it
// touches the order itself. "View receipt" turns the same numbers into the
// page that goes to the client.
// ---------------------------------------------------------------------------

// a negative charge (a discount line) reads -₱50.00, not ₱-50.00
function cqMoney(n) {
  return Number(n) < 0 ? "-" + printMoney(-Number(n)) : printMoney(n);
}

let cq = null;

function cqLine(l) {
  const qty = Number(l.qty || 0);
  if (l.kind === "cup") {
    const cat = printCatalogue;
    const cup = cat.cups.find((c) => String(c.id) === String(l.cup));
    const lid = cat.lids.find((x) => String(x.id) === String(l.lid));
    // Blue / Orange Double Wall is priced from the Double Wall BLUE row
    const asId = l.colour && cat.price_as && cat.price_as[String(l.cup)] && cat.price_as[String(l.cup)][l.colour];
    const priceCup = (asId && cat.cups.find((c) => c.id === asId)) || cup;
    const auto = priceBreakdown(priceCup, lid, qty, cq.discounted ? cq.rules : null, l.tierQty);
    const edited = l.unit != null && l.unit !== "";
    const unit = edited ? Number(l.unit) : auto.unit;
    const label = cup ? [cup.label + (l.colour ? ` (${l.colour})` : ""), lid ? lid.family : ""].filter(Boolean).join(" + ") : "";
    return { cup, lid, qty, unit, auto, edited, label, custom: false,
             amount: Math.round(unit * qty * 100) / 100 };
  }
  const unit = Number(l.unit || 0);
  return { qty, unit, edited: false, label: l.desc || "", custom: true,
           amount: Math.round(unit * qty * 100) / 100 };
}

function cqTotals() {
  const lines = cq.lines.map(cqLine);
  const items = lines.reduce((n, l) => n + l.amount, 0);
  const rush = cq.rush.on ? Math.round(Number(cq.rush.amount || 0) * 100) / 100 : 0;
  const frame = cq.frame.on ? Math.round(Number(cq.frame.amount || 0) * 100) / 100 : 0;
  const cups = lines.reduce((n, l) => n + (l.custom ? 0 : l.qty), 0);
  return { lines, items, rush, frame, cups, total: Math.round((items + rush + frame) * 100) / 100 };
}

function cqDiscBadge() {
  return `<span class="disc-badge" title="This client is on the discounted price list">% Discounted</span>`;
}

// A quote with no order behind it - opened from Cup Pricing. Same popup, same
// pricing, same receipt; the client is typed or picked here instead.
function cqBlankOrder() {
  return {
    id: null, is_blank: true, client_id: null, client_name: "", logo_filename: null,
    order_date: isoDate(new Date()), due_date: null, items: [],
    is_rush: false, needs_new_frame: false, is_paid: false, is_draft: false, is_discounted: false,
  };
}

async function cqSetClient(name) {
  if (!cq || !cq.order.is_blank) return;
  const typed = (name || "").trim();
  const hit = printClients.find((c) => c.name.toLowerCase() === typed.toLowerCase());
  const id = hit ? hit.id : null;
  const shown = hit ? hit.name : typed;
  if ((cq.order.client_id || null) === id && cq.order.client_name === shown) return;   // nothing changed
  cq.order.client_name = shown;
  cq.order.client_id = id;
  cq.order.logo_filename = hit ? hit.logo_filename : null;
  let rules = [];
  if (id) {
    try {
      const res = await fetch(`/api/print/clients/${id}/discounts`);
      if (res.ok) rules = (await res.json()).discounts;
    } catch (e) { /* regular rates are the safe fallback */ }
  }
  if (!cq) return;
  cq.rules = rules;
  cq.discounted = rules.length > 0;
  cq.order.is_discounted = rules.length > 0;
  cqRender();
}

function cqRender() {
  const o = cq.order;
  const header = document.getElementById("cqHeader");
  const typing = o.is_blank && cq.view !== "receipt";
  const dates = o.is_blank
    ? `New quote · ${escapeHtml(printShortDate(o.order_date))}`
    : `${cq.view === "receipt" ? "Receipt preview" : "Quote"} · ordered ${escapeHtml(printShortDate(o.order_date))}${
        o.due_date ? ` · due ${escapeHtml(printShortDate(o.due_date))}` : ""}`;
  header.innerHTML = `
    ${printLogo(o.client_name, false, o.logo_filename)}
    ${typing ? `
    <div class="min-w-0 flex-1">
      <div class="relative">
        <input id="cqClientInput" autocomplete="off" value="${escapeHtml(o.client_name)}" placeholder="Client (optional) - type a name"
               class="w-full max-w-sm border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm font-semibold" />
        <div id="cqClientDrop" class="hidden absolute z-20 left-0 mt-1 w-full max-w-sm bg-white border border-gray-200 rounded-lg shadow-lg max-h-56 overflow-y-auto text-sm py-1"></div>
      </div>
      <p class="text-xs text-gray-500 mt-1">${dates} ${cq.discounted ? cqDiscBadge() : ""}</p>
    </div>` : `
    <div class="min-w-0 flex-1">
      <h3 class="font-display font-semibold text-lg leading-tight truncate">
        ${escapeHtml(o.client_name || (o.is_blank ? "Customer" : ""))} ${cq.discounted ? cqDiscBadge() : ""}
        ${o.is_draft ? `<span class="cps-draft ml-1">Draft</span>` : ""}
      </h3>
      <p class="text-xs text-gray-500">${dates}</p>
    </div>`}
    <button type="button" id="cqClose" class="text-gray-400 hover:text-gray-700 text-xl leading-none px-1" aria-label="Close">&#10005;</button>`;

  const body = document.getElementById("cqBody");
  const footer = document.getElementById("cqFooter");
  if (cq.view === "receipt") {
    body.innerHTML = `<div class="max-w-xl mx-auto border border-gray-200 rounded-xl shadow-sm p-6 bg-white">${cqReceiptHtml()}</div>`;
    footer.innerHTML = `
      <button type="button" id="cqBack" class="border border-gray-300 rounded-lg px-4 py-2 text-sm hover:border-gray-400 transition bg-white">&larr; Back to quote</button>
      <span id="cqCopied" class="text-xs text-green-700"></span>
      <span class="flex-1"></span>
      <button type="button" id="cqCopy" class="border border-gray-300 rounded-lg px-4 py-2 text-sm hover:border-gray-400 transition bg-white">Copy as text</button>
      <button type="button" id="cqPrint" class="border border-gray-300 rounded-lg px-4 py-2 text-sm hover:border-gray-400 transition bg-white">Print / PDF</button>
      <button type="button" id="cqCopyImg" class="bg-brand-green text-white rounded-lg px-4 py-2 text-sm font-semibold hover:opacity-90 transition">Copy as image</button>`;
  } else {
    body.innerHTML = cqQuoteHtml();
    footer.innerHTML = `
      <span class="text-[11px] text-gray-400 flex-1 min-w-[10rem]">${o.is_blank ? "Nothing here is saved." : "Changes here only affect this quote, not the order."}</span>
      <button type="button" id="cqReset" class="border border-gray-300 rounded-lg px-4 py-2 text-sm hover:border-gray-400 transition bg-white">${o.is_blank ? "Start over" : "Reset to order"}</button>
      <button type="button" id="cqReceipt" class="bg-brand-green text-white rounded-lg px-4 py-2 text-sm font-semibold hover:opacity-90 transition">View receipt</button>`;
  }
  cqWire();
}

function cqQuoteHtml() {
  const cat = printCatalogue;
  const rows = cq.lines.map((l, i) => {
    const c = cqLine(l);
    const del = `<button type="button" class="cq-del text-gray-300 hover:text-red-600 text-base leading-none" data-i="${i}" title="Remove this line" aria-label="Remove">&#10005;</button>`;
    const unitCell = `<td class="text-right align-top" data-l="Unit price">
        <input class="cq-unit w-24 border border-gray-300 rounded px-2 py-1 text-sm text-right" type="number" min="0" step="0.01"
               data-i="${i}" value="${c.unit ? c.unit.toFixed(2) : (l.kind === "cup" ? "" : "0.00")}" placeholder="0.00" />
        <div class="cq-note text-[10px] mt-0.5 text-right" data-i="${i}"></div>
      </td>`;
    const tail = `${unitCell}
      <td class="text-right align-top pt-2 font-medium whitespace-nowrap" data-l="Amount"><span class="cq-amount" data-i="${i}"></span></td>
      <td class="text-right align-top pt-1.5">${del}</td>`;
    if (l.kind === "custom") {
      return `<tr class="cq-row border-t border-gray-100">
        <td colspan="2" class="align-top pr-2"><input class="cq-desc w-full border border-gray-300 rounded px-2 py-1 text-sm" data-i="${i}" value="${escapeHtml(l.desc || "")}" placeholder="Description" /></td>
        <td class="align-top" data-l="Qty"><input class="cq-qty w-20 border border-gray-300 rounded px-2 py-1 text-sm text-right" type="number" min="0" step="1" data-i="${i}" value="${l.qty}" /></td>
        ${tail}</tr>`;
    }
    const allowed = (cat.fits[l.cup] || []).map(String);
    const lids = cat.lids.filter((x) => allowed.includes(String(x.id)));
    return `<tr class="cq-row border-t border-gray-100">
      <td class="align-top pr-2">
        <select class="cq-cup w-full border border-gray-300 rounded px-2 py-1 text-sm bg-white" data-i="${i}">
          <option value="">Pick a cup…</option>
          ${cat.cups.map((x) => `<option value="${x.id}"${String(x.id) === String(l.cup) ? " selected" : ""}>${escapeHtml(x.label)}</option>`).join("")}
        </select>
      </td>
      <td class="align-top pr-2">
        <select class="cq-lid w-full border border-gray-300 rounded px-2 py-1 text-sm bg-white" data-i="${i}" ${l.cup ? "" : "disabled"}>
          <option value="">No lid</option>
          ${lids.map((x) => `<option value="${x.id}"${String(x.id) === String(l.lid) ? " selected" : ""}>${escapeHtml(x.family)}</option>`).join("")}
        </select>
      </td>
      <td class="align-top" data-l="Qty"><input class="cq-qty w-20 border border-gray-300 rounded px-2 py-1 text-sm text-right" type="number" min="0" step="50" data-i="${i}" value="${l.qty}" /></td>
      ${tail}</tr>`;
  }).join("");

  const feeRow = (key, icon, label) => cq[key].on
    ? `<div class="flex items-center gap-2 py-1.5 border-t border-gray-100">
         <span class="w-5 text-center">${icon}</span>
         <span class="flex-1 text-sm">${label}</span>
         <span class="text-gray-400 text-sm">₱</span>
         <input class="cq-fee w-24 border border-gray-300 rounded px-2 py-1 text-sm text-right" type="number" min="0" step="0.01" data-fee="${key}"
                value="${cq[key].amount != null && cq[key].amount !== "" ? cq[key].amount : ""}" placeholder="0.00" />
         <button type="button" class="cq-fee-del text-gray-300 hover:text-red-600 text-base leading-none" data-fee="${key}" title="Remove this fee" aria-label="Remove">&#10005;</button>
       </div>`
    : "";
  const addFee = (key, label) => !cq[key].on
    ? `<button type="button" class="cq-fee-add text-xs border border-gray-300 rounded-full px-2.5 py-1 text-gray-600 hover:border-gray-400" data-fee="${key}">+ ${label}</button>`
    : "";

  return `
    <div class="overflow-x-auto">
      <table class="cq-table w-full text-sm">
        <thead>
          <tr class="text-[10px] uppercase tracking-wide font-mono text-gray-400">
            <th class="text-left font-normal pb-1.5">Cup</th><th class="text-left font-normal pb-1.5">Lid</th>
            <th class="text-left font-normal pb-1.5">Qty</th><th class="text-right font-normal pb-1.5">Unit price</th>
            <th class="text-right font-normal pb-1.5">Amount</th><th></th>
          </tr>
        </thead>
        <tbody>${rows || `<tr><td colspan="6" class="text-sm text-gray-400 italic py-4 text-center">No lines - add a cup below.</td></tr>`}</tbody>
      </table>
    </div>
    <div class="flex flex-wrap gap-4 mt-3">
      <button type="button" id="cqAddCup" class="text-sm text-brand-blue hover:underline">+ Add a cup</button>
      <button type="button" id="cqAddOther" class="text-sm text-brand-blue hover:underline">+ Add another charge</button>
    </div>

    <div class="mt-4 grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_17rem] gap-4 items-start">
      <div>
        <p class="text-[11px] text-gray-400 uppercase tracking-wide font-mono mb-1">Fees</p>
        ${feeRow("rush", `<span class="text-amber-500">&#9889;</span>`, "Rush fee")}
        ${feeRow("frame", `<span class="text-emerald-500">&#127381;</span>`, "New frame fee")}
        <div class="flex flex-wrap gap-2 ${cq.rush.on && cq.frame.on ? "" : "pt-1.5 border-t border-gray-100"}">
          ${addFee("rush", "Rush fee")}${addFee("frame", "New frame fee")}
        </div>
        ${cqDiscountBlock()}
        <p id="cqFeeHint" class="text-[11px] text-amber-700 mt-2"></p>
      </div>
      <div id="cqTotals" class="bg-gray-50 border border-gray-200 rounded-xl px-4 py-3"></div>
    </div>`;
}

function cqDiscountBlock() {
  const rules = cq.rules || [];
  if (!rules.length) {
    return cq.order.is_blank && !cq.order.client_id
      ? `<p class="text-[11px] text-gray-400 mt-3">Pick a client above to use their special prices. Without one, regular rates apply.</p>`
      : `<p class="text-[11px] text-gray-400 mt-3">${escapeHtml(cq.order.client_name)} has no special prices, so regular rates apply.</p>`;
  }
  const unused = rules.filter((r) => !r.product_id || !parseDiscountValue(r.discount));
  return `
    <label class="inline-flex items-center gap-2 text-sm text-gray-700 mt-3 cursor-pointer">
      <input id="cqDisc" type="checkbox" class="rounded border-gray-300" ${cq.discounted ? "checked" : ""} />
      Apply ${escapeHtml(cq.order.client_name)}'s special prices
    </label>
    ${unused.length ? `<p class="text-[11px] text-gray-500 mt-1.5">Not used here: ${unused.map((r) => `${escapeHtml(r.item)} (${escapeHtml(r.discount)})`).join(", ")}.
      ${unused.some((r) => !r.product_id) ? "Link them to the price list under Clients &rarr; Discounts to use them." : ""}</p>` : ""}`;
}

function cqRefresh() {
  const t = cqTotals();
  document.querySelectorAll("#cqBody .cq-amount").forEach((el) => {
    const c = t.lines[Number(el.dataset.i)];
    el.textContent = c ? cqMoney(c.amount) : "";
  });
  document.querySelectorAll("#cqBody .cq-note").forEach((el) => {
    const c = t.lines[Number(el.dataset.i)];
    if (!c || c.custom) { el.textContent = ""; return; }
    let msg = "", cls = "text-gray-400";
    if (!c.cup) { msg = ""; }
    else if (c.edited) {
      msg = `edited · list ${c.auto.unit.toFixed(2)} (<button type="button" class="cq-unit-reset underline" data-i="${el.dataset.i}">reset</button>)`;
      cls = "text-blue-700";
    } else if (cq.discounted && c.auto.discountApplied) {
      msg = `special price · ${escapeHtml(c.auto.source)} (regular ${c.auto.regularUnit.toFixed(2)})`;
      cls = "text-amber-700 font-semibold";
    } else if (cq.discounted && c.auto.fallback) {
      msg = "no special price for this - regular rate";
    }
    el.className = `cq-note text-[10px] mt-0.5 text-right ${cls}`;
    el.innerHTML = msg;
  });
  document.querySelectorAll("#cqBody .cq-unit-reset").forEach((b) => {
    b.addEventListener("click", () => {
      cq.lines[Number(b.dataset.i)].unit = null;
      cqRender();
    });
  });
  // keep the unit box in step with the list price until it is typed over
  document.querySelectorAll("#cqBody .cq-unit").forEach((el) => {
    const l = cq.lines[Number(el.dataset.i)];
    const c = t.lines[Number(el.dataset.i)];
    if (l && l.kind === "cup" && !c.edited && document.activeElement !== el) el.value = c.unit ? c.unit.toFixed(2) : "";
  });

  const row = (label, value) =>
    `<div class="flex items-baseline justify-between text-sm py-0.5"><span class="text-gray-600">${label}</span><span>${value}</span></div>`;
  document.getElementById("cqTotals").innerHTML =
    row(`Items <span class="text-[11px] text-gray-400">· ${t.cups.toLocaleString("en-PH")} cup${t.cups === 1 ? "" : "s"}</span>`, cqMoney(t.items)) +
    (cq.rush.on ? row(`<span class="text-amber-500">&#9889;</span> Rush fee`, cqMoney(t.rush)) : "") +
    (cq.frame.on ? row(`<span class="text-emerald-500">&#127381;</span> New frame fee`, cqMoney(t.frame)) : "") +
    `<div class="flex items-baseline justify-between border-t border-gray-300 mt-1.5 pt-1.5">
       <span class="text-[11px] text-gray-500 uppercase tracking-wide font-mono">Total</span>
       <span class="font-display font-semibold text-xl">${cqMoney(t.total)}</span></div>`;

  const hint = document.getElementById("cqFeeHint");
  if (hint) {
    const unset = [cq.rush.on && !Number(cq.rush.amount) ? "rush" : "", cq.frame.on && !Number(cq.frame.amount) ? "new frame" : ""].filter(Boolean);
    hint.textContent = unset.length
      ? `The ${unset.join(" and ")} fee is ₱0 - set it on Cup Pricing (Order fees) or type it here.`
      : "";
  }
}

function cqWire() {
  const body = document.getElementById("cqBody");
  document.getElementById("cqClose").addEventListener("click", closeCupQuote);

  const clientInput = document.getElementById("cqClientInput");
  if (clientInput) {
    attachClientPicker(clientInput, document.getElementById("cqClientDrop"), () => printClients);
    clientInput.addEventListener("input", () => { cq.order.client_name = clientInput.value; });
    // the picker fills the box without moving focus, so a click on a
    // suggestion, Enter, or leaving the box each re-read what it says
    const settle = () => setTimeout(() => cqSetClient(clientInput.value), 0);
    clientInput.addEventListener("blur", settle);
    clientInput.addEventListener("keydown", (e) => { if (e.key === "Enter") settle(); });
    document.getElementById("cqClientDrop").addEventListener("mousedown", settle);
  }

  if (cq.view === "receipt") {
    document.getElementById("cqBack").addEventListener("click", () => { cq.view = "quote"; cqRender(); });
    document.getElementById("cqPrint").addEventListener("click", cqPrint);
    document.getElementById("cqCopyImg").addEventListener("click", cqCopyImage);
    document.getElementById("cqCopy").addEventListener("click", async () => {
      const note = document.getElementById("cqCopied");
      try {
        await navigator.clipboard.writeText(cqReceiptText());
        note.textContent = "Copied - paste it to the client.";
      } catch (e) {
        note.textContent = "";
        alert(cqReceiptText());
      }
    });
    return;
  }

  body.querySelectorAll(".cq-cup").forEach((el) => el.addEventListener("change", () => {
    const l = cq.lines[Number(el.dataset.i)];
    l.cup = el.value;
    l.colour = "";
    l.lid = "";
    l.tierQty = null;   // the old lid may not fit the new cup
    l.unit = null;
    cqRender();
  }));
  body.querySelectorAll(".cq-lid").forEach((el) => el.addEventListener("change", () => {
    cq.lines[Number(el.dataset.i)].lid = el.value;
    cq.lines[Number(el.dataset.i)].unit = null;
    cqRender();
  }));
  body.querySelectorAll(".cq-qty").forEach((el) => el.addEventListener("input", () => {
    cq.lines[Number(el.dataset.i)].qty = Number(el.value || 0);
    cq.lines[Number(el.dataset.i)].tierQty = null;   // a hand-edited quantity prices on its own
    cqRefresh();
  }));
  body.querySelectorAll(".cq-desc").forEach((el) => el.addEventListener("input", () => {
    cq.lines[Number(el.dataset.i)].desc = el.value;
  }));
  body.querySelectorAll(".cq-unit").forEach((el) => el.addEventListener("input", () => {
    cq.lines[Number(el.dataset.i)].unit = el.value === "" ? null : Number(el.value);
    cqRefresh();
  }));
  body.querySelectorAll(".cq-del").forEach((el) => el.addEventListener("click", () => {
    cq.lines.splice(Number(el.dataset.i), 1);
    cqRender();
  }));
  body.querySelectorAll(".cq-fee").forEach((el) => el.addEventListener("input", () => {
    cq[el.dataset.fee].amount = el.value === "" ? null : Number(el.value);
    cqRefresh();
  }));
  body.querySelectorAll(".cq-fee-del").forEach((el) => el.addEventListener("click", () => {
    cq[el.dataset.fee].on = false;
    cqRender();
  }));
  body.querySelectorAll(".cq-fee-add").forEach((el) => el.addEventListener("click", () => {
    const key = el.dataset.fee;
    const fees = (printCatalogue && printCatalogue.fees) || {};
    cq[key].on = true;
    if (cq[key].amount == null) cq[key].amount = key === "rush" ? fees.rush_fee : fees.frame_fee;
    cqRender();
  }));
  document.getElementById("cqAddCup").addEventListener("click", () => {
    cq.lines.push({ kind: "cup", cup: "", lid: "", qty: 500, unit: null });
    cqRender();
  });
  document.getElementById("cqAddOther").addEventListener("click", () => {
    cq.lines.push({ kind: "custom", desc: "", qty: 1, unit: 0 });
    cqRender();
    const inputs = document.querySelectorAll("#cqBody .cq-desc");
    if (inputs.length) inputs[inputs.length - 1].focus();
  });
  const discBox = document.getElementById("cqDisc");
  if (discBox) discBox.addEventListener("change", (e) => {
    cq.discounted = e.target.checked;
    // an edited price stays; every list price is read again
    cqRender();
  });
  document.getElementById("cqReset").addEventListener("click", async () => {
    const blank = cq.order.is_blank;
    if (!(await confirmDialog(
      blank ? "The client, lines and fees are cleared." : "Lines and fees go back to what the order has, at list prices.",
      { title: blank ? "Start this quote over?" : "Reset this quote?", confirmLabel: blank ? "Start over" : "Reset" }))) return;
    openCupQuote(blank ? cqBlankOrder() : cq.order);
  });
  document.getElementById("cqReceipt").addEventListener("click", () => {
    const bad = cq.lines.find((l) => l.kind === "cup" && !l.cup);
    if (bad) {
      alert("Pick a cup on every line, or remove the empty one.");
      return;
    }
    cq.view = "receipt";
    cqRender();
  });
  cqRefresh();
}

// the page that goes to the client - inline styles throughout, so it prints
// the same whether it is shown in the popup or in the print layer
function cqReceiptHtml() {
  const o = cq.order;
  const t = cqTotals();
  const th = "text-align:right;font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:#6b7280;padding:6px 8px;border-bottom:2px solid #111827;";
  const td = "padding:7px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;vertical-align:top;";
  const lineRows = t.lines.filter((l) => (l.custom ? (l.label || l.amount) : true)).map((l) => `
    <tr>
      <td style="${td}">${escapeHtml(l.label || "Item")}${
        !l.custom && cq.discounted && l.auto.discountApplied && !l.edited
          ? ` <span style="font-size:9px;font-weight:700;color:#92400e;background:#fef3c7;border:1px solid #f5c26b;border-radius:99px;padding:0 5px;">SPECIAL PRICE</span>` : ""}</td>
      <td style="${td}text-align:right;white-space:nowrap;">${l.qty.toLocaleString("en-PH")}</td>
      <td style="${td}text-align:right;white-space:nowrap;">${cqMoney(l.unit)}</td>
      <td style="${td}text-align:right;white-space:nowrap;font-weight:600;">${cqMoney(l.amount)}</td>
    </tr>`).join("");
  const feeRow = (on, label, amount) => on ? `
    <tr><td style="${td}" colspan="3">${label}</td><td style="${td}text-align:right;font-weight:600;white-space:nowrap;">${cqMoney(amount)}</td></tr>` : "";
  const name = window.BUSINESS_NAME || "Metro Packaging Depot";
  return `
    <div style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#111827;">
      <div style="display:flex;align-items:center;gap:12px;padding-bottom:12px;border-bottom:3px solid #15268f;">
        <img src="/static/icons/android-chrome-192x192.png" alt="" style="width:44px;height:44px;border-radius:9px;" />
        <div style="flex:1;">
          <div style="font-size:18px;font-weight:700;line-height:1.1;">${escapeHtml(name)}</div>
          <div style="font-size:11px;color:#6b7280;">Cup printing</div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:15px;font-weight:700;letter-spacing:.08em;color:#15268f;">ORDER RECEIPT</div>
          <div style="font-size:11px;color:#6b7280;">${o.id ? `Order #${o.id}` : "Quote"}</div>
        </div>
      </div>

      <div style="display:flex;flex-wrap:wrap;gap:16px;justify-content:space-between;margin:14px 0;font-size:13px;">
        <div>
          <div style="font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:#6b7280;">Billed to</div>
          <div style="font-weight:600;font-size:15px;">${escapeHtml(o.client_name || "Customer")}</div>
          ${cq.discounted ? `<div style="margin-top:3px;"><span style="font-size:10px;font-weight:700;letter-spacing:.05em;color:#92400e;background:#fef3c7;border:1px solid #f5c26b;border-radius:99px;padding:1px 7px;">DISCOUNTED CLIENT</span></div>` : ""}
        </div>
        <div style="text-align:right;">
          <div><span style="color:#6b7280;">Order date</span> <b>${escapeHtml(cqLongDate(o.order_date))}</b></div>
          ${o.due_date ? `<div><span style="color:#6b7280;">Needed by</span> <b>${escapeHtml(cqLongDate(o.due_date))}</b></div>` : ""}
          ${o.is_rush ? `<div style="color:#b45309;font-weight:700;">&#9889; Rush order</div>` : ""}
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;">
        <thead><tr>
          <th style="${th}text-align:left;">Item</th><th style="${th}">Qty</th>
          <th style="${th}">Unit price</th><th style="${th}">Amount</th>
        </tr></thead>
        <tbody>
          ${lineRows}
          ${feeRow(cq.rush.on, `<span style="color:#d97706;">&#9889;</span> Rush fee`, t.rush)}
          ${feeRow(cq.frame.on, `<span style="color:#059669;">&#127381;</span> New frame fee`, t.frame)}
        </tbody>
        <tfoot><tr>
          <td colspan="3" style="padding:12px 8px 4px;text-align:right;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280;">Total</td>
          <td style="padding:10px 8px 4px;text-align:right;font-size:20px;font-weight:700;white-space:nowrap;">${cqMoney(t.total)}</td>
        </tr></tfoot>
      </table>

      <div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;font-size:11px;color:#6b7280;">
        <span>${t.cups.toLocaleString("en-PH")} cup${t.cups === 1 ? "" : "s"} in this order</span>
      </div>
      <div style="margin-top:18px;text-align:center;font-size:12px;color:#6b7280;">Thank you for your order!</div>
    </div>`;
}

function cqLongDate(iso) {
  if (!iso) return "";
  return new Date(`${iso}T00:00:00`).toLocaleDateString("en-PH", { year: "numeric", month: "short", day: "numeric" });
}

function cqReceiptText() {
  const o = cq.order;
  const t = cqTotals();
  const out = [`${window.BUSINESS_NAME || "Metro Packaging Depot"} - order receipt`, "",
    `Client: ${o.client_name || "Customer"}${cq.discounted ? " (discounted client)" : ""}`,
    `Order date: ${cqLongDate(o.order_date)}${o.due_date ? `   Needed by: ${cqLongDate(o.due_date)}` : ""}`, ""];
  t.lines.forEach((l) => {
    if (l.custom && !l.label && !l.amount) return;
    out.push(`${l.qty.toLocaleString("en-PH")} x ${l.label || "Item"} - ${cqMoney(l.unit)} each - ${cqMoney(l.amount)}`);
  });
  if (cq.rush.on) out.push(`Rush fee - ${cqMoney(t.rush)}`);
  if (cq.frame.on) out.push(`New frame fee - ${cqMoney(t.frame)}`);
  out.push("", `Total: ${cqMoney(t.total)}`);
  return out.join("\n");
}

// The receipt as a picture, for pasting into Messenger, Viber, WhatsApp and
// the like. Drawn by html2canvas (loaded the first time it is needed) from
// the same markup the preview and the print layer use.
function loadHtml2Canvas() {
  if (window.html2canvas) return Promise.resolve(window.html2canvas);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js";
    s.onload = () => resolve(window.html2canvas);
    s.onerror = () => reject(new Error("Couldn't load the image tool - check the internet connection."));
    document.head.appendChild(s);
  });
}

async function cqReceiptBlob() {
  const h2c = await loadHtml2Canvas();
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:680px;background:#fff;padding:28px;";
  host.innerHTML = cqReceiptHtml();
  document.body.appendChild(host);
  try {
    // let the logo finish loading before it is drawn
    await Promise.all([...host.querySelectorAll("img")].map((img) => (img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; }))));
    const canvas = await h2c(host, { scale: 2, backgroundColor: "#ffffff", useCORS: true, logging: false });
    return await new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not make the image."))), "image/png"));
  } finally {
    host.remove();
  }
}

async function cqCopyImage() {
  const note = document.getElementById("cqCopied");
  const btn = document.getElementById("cqCopyImg");
  btn.disabled = true;
  note.className = "text-xs text-gray-500";
  note.textContent = "Making the image…";
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      // handing over the promise keeps the click's permission while it draws
      await navigator.clipboard.write([new ClipboardItem({ "image/png": cqReceiptBlob() })]);
      note.className = "text-xs text-green-700";
      note.textContent = "Image copied - paste it into your message.";
    } else {
      throw new Error("no-clipboard");
    }
  } catch (err) {
    if (/image tool|make the image/.test(err.message || "")) {
      note.className = "text-xs text-red-600";
      note.textContent = err.message;
    } else {
      // this browser won't put an image on the clipboard: save it instead
      try {
        const blob = await cqReceiptBlob();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${(cq.order.client_name || "quote").replace(/[^\w-]+/g, "-")}-receipt.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        note.className = "text-xs text-green-700";
        note.textContent = "Saved as a picture - attach it to your message.";
      } catch (e2) {
        note.className = "text-xs text-red-600";
        note.textContent = e2.message || "Could not make the image.";
      }
    }
  } finally {
    btn.disabled = false;
  }
}

// Printing shows only the receipt: it is copied into its own layer on the
// page, and the print stylesheet hides everything else while that is there.
function cqPrint() {
  let layer = document.getElementById("cupReceiptPrint");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "cupReceiptPrint";
    document.body.appendChild(layer);
  }
  layer.innerHTML = `<div style="max-width:680px;margin:0 auto;">${cqReceiptHtml()}</div>`;
  document.body.classList.add("printing-receipt");
  const done = () => {
    document.body.classList.remove("printing-receipt");
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
}

async function openCupQuote(order) {
  const cat = await loadPrintCatalogue();
  if (!cat) {
    alert("Could not load the price list.");
    return;
  }
  const fees = cat.fees || {};
  const lines = [];
  if (order.is_blank) {
    await loadPrintClients();
    lines.push({ kind: "cup", cup: "", lid: "", qty: 500, unit: null });
  }
  (order.items || []).filter((i) => i.status !== "cancelled").forEach((i) => {
    const known = i.product_id && cat.cups.some((c) => c.id === i.product_id);
    if (known) {
      const lidKnown = i.lid_product_id && cat.lids.some((l) => l.id === i.lid_product_id);
      if (i.lid_split && i.lids.every((l) => cat.lids.some((x) => x.id === l.lid_product_id))) {
        // one quote line per lid (plus the cups with no lid), all priced at
        // the print tier of the whole run
        i.lids.forEach((l) => lines.push({
          kind: "cup", cup: String(i.product_id), colour: i.cup_color || "", lid: String(l.lid_product_id),
          qty: l.quantity, tierQty: i.quantity, unit: null,
        }));
        if (i.no_lid_qty) lines.push({
          kind: "cup", cup: String(i.product_id), colour: i.cup_color || "", lid: "",
          qty: i.no_lid_qty, tierQty: i.quantity, unit: null,
        });
      } else {
        lines.push({ kind: "cup", cup: String(i.product_id), colour: i.cup_color || "", lid: lidKnown ? String(i.lid_product_id) : "", qty: i.quantity, unit: null });
      }
    } else {
      // a line the price list never matched keeps the price it was entered at
      const lidText = i.lid_label && i.lid_label !== "—" ? i.lid_label : "";
      lines.push({ kind: "custom", desc: [i.label, lidText].filter(Boolean).join(" + ") || "Item", qty: i.quantity, unit: i.unit_price || 0 });
    }
  });
  let rules = [];
  if (order.is_discounted) {
    try {
      const res = await fetch(`/api/print/clients/${order.client_id}/discounts`);
      if (res.ok) rules = (await res.json()).discounts;
    } catch (e) { /* no special prices is a safe fallback: regular rates */ }
  }
  cq = {
    order,
    rules,
    discounted: rules.length > 0,
    lines,
    view: "quote",
    rush: { on: !!order.is_rush, amount: fees.rush_fee },
    // same rule as the badge on the queue: a first order needs a new frame too
    frame: { on: !!order.needs_new_frame || order.client_order_count === 1, amount: fees.frame_fee },
  };
  const modal = document.getElementById("cupQuoteModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  cqRender();
}

function closeCupQuote() {
  const modal = document.getElementById("cupQuoteModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  cq = null;
}

if (document.getElementById("cupQuoteModal")) {
  document.getElementById("cupQuoteModal").addEventListener("mousedown", (e) => {
    if (e.target.id === "cupQuoteModal") closeCupQuote();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !cq) return;
    const confirm = document.getElementById("confirmModal");
    if (confirm && !confirm.classList.contains("hidden")) return;   // that dialog handles its own Escape
    closeCupQuote();
  });
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

if (tabPrintClientsBtn) {
  document.getElementById("clientsImportBtn").addEventListener("click", () => document.getElementById("clientsImportFile").click());
  document.getElementById("clientsImportFile").addEventListener("change", async (e) => {
    clientsStorehubFile = e.target.files[0];
    e.target.value = "";
    if (!clientsStorehubFile) return;
    document.getElementById("clientsStorehubFile").textContent = clientsStorehubFile.name;
    document.getElementById("clientsStorehubError").classList.add("hidden");
    document.getElementById("clientsStorehubPreview").innerHTML = `<p class="text-sm text-gray-400">Reading the file&hellip;</p>`;
    document.getElementById("clientsStorehubGo").disabled = true;
    clientsStorehubModal(true);
    try {
      renderClientsStorehubPreview(await clientsStorehubSend(false));
    } catch (err) {
      document.getElementById("clientsStorehubPreview").innerHTML = "";
      const el = document.getElementById("clientsStorehubError");
      el.textContent = err.message;
      el.classList.remove("hidden");
    }
  });
  document.getElementById("clientsStorehubCancel").addEventListener("click", () => clientsStorehubModal(false));
  document.getElementById("clientsStorehubGo").addEventListener("click", async () => {
    const go = document.getElementById("clientsStorehubGo");
    go.disabled = true;
    try {
      const data = await clientsStorehubSend(true, clientsStorehubChoices());
      clientsStorehubModal(false);
      await loadPrintClientsPage();
      const added = data.created_clients ? `, ${data.created_clients} new client${data.created_clients === 1 ? "" : "s"}` : "";
      const el = document.createElement("div");
      el.textContent = `Imported ${data.stored} receipt${data.stored === 1 ? "" : "s"}${added}.`;
      el.className = "fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] bg-gray-900 text-white text-sm rounded-lg px-4 py-2 shadow-lg";
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 3500);
    } catch (err) {
      const el = document.getElementById("clientsStorehubError");
      el.textContent = err.message;
      el.classList.remove("hidden");
      go.disabled = false;
    }
  });
  document.getElementById("printClientSearch").addEventListener("input", () => {
    clearTimeout(printClientsSearchTimer);
    printClientsState.page = 1;
    printClientsSearchTimer = setTimeout(loadPrintClientsPage, 250);
  });
}
if (tabPricingBtn) {
  document.getElementById("pricingSearch").addEventListener("input", () => {
    if (printCatalogue) renderPricing();
  });
  document.getElementById("pricingEditBtn").addEventListener("click", () => {
    pricingEdit = !pricingEdit;
    if (printCatalogue) renderPricing();
  });

  // the two flat order fees save as soon as the field is left
  [["feeRush", "rush_fee"], ["feeFrame", "frame_fee"]].forEach(([id, key]) => {
    document.getElementById(id).addEventListener("change", async (e) => {
      const note = document.getElementById("feesNote");
      try {
        const res = await postJSON("/api/print/fees", { [key]: e.target.value });
        if (printCatalogue) printCatalogue.fees = res.fees || { ...(printCatalogue.fees || {}), [key]: e.target.value === "" ? null : Number(e.target.value) };
        renderFees();
        note.textContent = "Saved.";
        setTimeout(() => { note.textContent = ""; }, 1500);
      } catch (err) {
        note.textContent = "";
        alert(err.message || "Could not save that fee.");
        renderFees();
      }
    });
  });

  document.getElementById("newQuoteBtn").addEventListener("click", () => openCupQuote(cqBlankOrder()));

  // the fees live in a small popup beside Edit prices
  const feesModal = document.getElementById("feesModal");
  const setFeesOpen = (on) => {
    feesModal.classList.toggle("hidden", !on);
    feesModal.classList.toggle("flex", on);
    if (on) { renderFees(); document.getElementById("feeRush").focus(); }
  };
  document.getElementById("feesBtn").addEventListener("click", () => setFeesOpen(true));
  document.getElementById("feesClose").addEventListener("click", () => setFeesOpen(false));
  document.getElementById("feesDone").addEventListener("click", () => setFeesOpen(false));
  feesModal.addEventListener("click", (e) => { if (e.target === feesModal) setFeesOpen(false); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !feesModal.classList.contains("hidden")) setFeesOpen(false);
  });
}


// Pick a cup or a lid from the catalogue, in place on the card. The lid
// list is filtered to what fits the cup on that line, the same rules the
// order form uses.
async function beginProductPick(cell, field) {
  const cat = await loadPrintCatalogue();
  if (!cat) return;

  const shown = cell.textContent;
  const current = cell.dataset.value || "";
  const isLid = field === "lid_product_id";

  // Most cups have no fixed colour list - only Double Wall does - so a
  // picker with nothing but "— colour" in it would be no picker at all.
  // Free text instead, same as the new-order form falls back to.
  if (field === "cup_color" && !printCupColours(cell.dataset.cup).length) {
    const input = document.createElement("input");
    input.className = "print-cell-input";
    input.value = current;
    input.placeholder = "Cup colour";
    cell.textContent = "";
    cell.appendChild(input);
    input.focus();
    input.select();
    let settledText = false;
    const finishText = async (commit) => {
      if (settledText) return;
      settledText = true;
      const value = input.value.trim();
      if (!commit || value === current) {
        cell.textContent = shown;
        return;
      }
      const res = await fetch(`/api/print/items/${cell.dataset.item}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cup_color: value || null }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.message || "Could not change that.");
        cell.textContent = shown;
        return;
      }
      refreshAllPrintViews();
    };
    input.addEventListener("blur", () => finishText(true));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finishText(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finishText(false);
      }
    });
    return;
  }

  let options;
  if (field === "cup_color") {
    options = [{ id: "", label: "— colour" }].concat(
      printCupColours(cell.dataset.cup).map((c) => ({ id: c, label: c }))
    );
  } else if (isLid) {
    const cupId = cell.dataset.cup;
    const allowed = (cat.fits[cupId] || []).map(String);
    options = [{ id: "", label: "No lid" }].concat(
      cat.lids.filter((l) => allowed.includes(String(l.id))).map((l) => ({ id: l.id, label: l.family }))
    );
  } else {
    options = cat.cups.map((c) => ({ id: c.id, label: c.label }));
  }

  const sel = document.createElement("select");
  sel.className = "print-cell-input";
  sel.innerHTML = options
    .map((o) => `<option value="${o.id}"${String(o.id) === current ? " selected" : ""}>${escapeHtml(o.label)}</option>`)
    .join("");

  cell.textContent = "";
  cell.appendChild(sel);
  sel.focus();

  let settled = false;
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const value = sel.value;
    if (!commit || String(value) === current) {
      cell.textContent = shown;
      return;
    }
    const res = await fetch(`/api/print/items/${cell.dataset.item}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        [field]: value === "" ? null : field === "cup_color" ? value : Number(value),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.message || "Could not change that.");
      cell.textContent = shown;
      return;
    }
    // changing the cup can invalidate the lid and always moves the price,
    // so every view of the orders is reloaded rather than patched
    refreshAllPrintViews();
  };

  sel.addEventListener("change", () => finish(true));
  sel.addEventListener("blur", () => finish(true));
  sel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
}


// ---------------------------------------------------------------------------
// Card menu and deleting an order
//
// Delete lives behind a menu rather than on the card face. The card is
// something you click twenty times a day to move work along, and a delete
// button in that space is a mis-click waiting to happen.
// ---------------------------------------------------------------------------

let printCardMenu = null;

function closeCardMenu() {
  if (printCardMenu) {
    printCardMenu.remove();
    printCardMenu = null;
  }
}

function openCardMenu(btn) {
  closeCardMenu();
  const orderId = btn.dataset.order;

  const order = printOrders.find((o) => String(o.id) === String(orderId));

  // scheduling from the menu as well as by dragging - a touch screen or a
  // trackpad makes dragging across seven columns a nuisance
  const days = weekDates()
    .map((d) => {
      const iso = isoDay(d);
      const on = order && order.scheduled_date === iso;
      return `<button type="button" class="cm-day w-full text-left px-3 py-1 hover:bg-gray-50 ${
        on ? "text-brand-blue font-semibold" : ""
      }" data-day="${iso}">${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" })}${on ? " ✓" : ""}</button>`;
    })
    .join("");

  const menu = document.createElement("div");
  menu.className = "fixed z-50 bg-white border border-gray-200 rounded-lg shadow-lg py-1 w-48 text-sm";
  menu.innerHTML = `
    <p class="px-3 pt-1 pb-1 text-[10px] uppercase tracking-wide font-mono text-gray-400">Print on</p>
    ${days}
    ${order && order.scheduled_date ? `<button type="button" class="cm-day w-full text-left px-3 py-1 text-gray-500 hover:bg-gray-50" data-day="">Not scheduled</button>` : ""}
    <div class="border-t border-gray-100 mt-1 pt-1">
      <button type="button" class="cm-delete w-full text-left px-3 py-1.5 text-red-600 hover:bg-red-50">Delete order…</button>
    </div>`;
  document.body.appendChild(menu);

  menu.querySelectorAll(".cm-day").forEach((b) => {
    b.addEventListener("click", () => {
      closeCardMenu();
      scheduleOrder(orderId, b.dataset.day);
      if (printState.mode !== "week") loadPrintQueue();
    });
  });

  const r = btn.getBoundingClientRect();
  const top = r.bottom + 80 > window.innerHeight ? r.top - menu.offsetHeight - 4 : r.bottom + 4;
  menu.style.top = `${Math.max(8, top)}px`;
  menu.style.left = `${Math.min(r.left - 120, window.innerWidth - menu.offsetWidth - 8)}px`;

  menu.querySelector(".cm-delete").addEventListener("click", () => {
    closeCardMenu();
    askDeleteOrder(orderId);
  });
  printCardMenu = menu;
}

// Cup Prints' own version of the same menu - no day-scheduling here, just
// the one destructive action, kept behind a click rather than a bare trash
// icon sitting on the row.
function openCupPrintsMenu(btn) {
  closeCardMenu();
  const orderId = btn.dataset.order;

  const menu = document.createElement("div");
  menu.className = "fixed z-50 bg-white border border-gray-200 rounded-lg shadow-lg py-1 w-40 text-sm";
  menu.innerHTML = `<button type="button" class="cm-delete w-full text-left px-3 py-1.5 text-red-600 hover:bg-red-50">Delete order…</button>`;
  document.body.appendChild(menu);

  const r = btn.getBoundingClientRect();
  const top = r.bottom + 60 > window.innerHeight ? r.top - menu.offsetHeight - 4 : r.bottom + 4;
  menu.style.top = `${Math.max(8, top)}px`;
  menu.style.left = `${Math.min(r.left - 120, window.innerWidth - menu.offsetWidth - 8)}px`;

  menu.querySelector(".cm-delete").addEventListener("click", () => {
    closeCardMenu();
    const order = cupPrintsOrders.find((o) => String(o.id) === orderId);
    if (order) askDeleteOrder(order.id, order);
  });
  printCardMenu = menu;
}

document.addEventListener("click", (e) => {
  if (printCardMenu && !printCardMenu.contains(e.target) && !e.target.closest(".print-card-menu")) {
    closeCardMenu();
  }
});

let printDeleteId = null;

function askDeleteOrder(orderId, orderArg) {
  // Cup Prints and Status carry orders the Board's own "open" filter
  // wouldn't have (finished, cancelled) - passing the order straight in
  // sidesteps that rather than teaching this a second list to search.
  const order =
    orderArg || printOrders.find((o) => String(o.id) === String(orderId)) ||
    printAllOrders.find((o) => String(o.id) === String(orderId));
  if (!order) return;
  printDeleteId = orderId;

  document.getElementById("printDeleteWhat").textContent =
    `${order.client_name} · ${printShortDate(order.order_date)}`;
  const lines = order.items.length;
  document.getElementById("printDeleteDetail").textContent =
    `${lines} line${lines === 1 ? "" : "s"} · ${order.quantity.toLocaleString("en-PH")} cups · ${printMoney(order.total)}`;

  const modal = document.getElementById("printDeleteModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("printDeleteCancel").focus();
}

function closeDeleteModal() {
  const modal = document.getElementById("printDeleteModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  printDeleteId = null;
}

if (document.getElementById("printDeleteModal")) {
  document.getElementById("printDeleteCancel").addEventListener("click", closeDeleteModal);
  document.getElementById("printDeleteModal").addEventListener("click", (e) => {
    if (e.target.id === "printDeleteModal") closeDeleteModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeCardMenu();
      closeDeleteModal();
    }
  });
  document.getElementById("printDeleteGo").addEventListener("click", async () => {
    if (!printDeleteId) return;
    const btn = document.getElementById("printDeleteGo");
    btn.disabled = true;
    const res = await fetch(`/api/print/orders/${printDeleteId}`, { method: "DELETE" });
    btn.disabled = false;
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.message || "Could not delete that order.");
      return;
    }
    closeDeleteModal();
    refreshAllPrintViews();
  });
}


// ---------------------------------------------------------------------------
// The press week
//
// A job's scheduled date is the day it goes on the press, which is not the
// day the client needs it - you print on Tuesday for a Friday deadline.
// Unscheduled open work sits on the left; drag it onto a day, or drop it
// back to take it off the schedule again.
// ---------------------------------------------------------------------------

let weekStart = mondayOf(new Date());

function mondayOf(d) {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (copy.getDay() + 6) % 7; // Monday = 0
  copy.setDate(copy.getDate() - day);
  return copy;
}

function isoDay(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function weekDates() {
  return [...Array(7)].map((_, i) => {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + i);
    return d;
  });
}

function setPrintMode(mode) {
  printState.mode = mode;
  savePrintPrefs();
  document.getElementById("printBoard").classList.toggle("hidden", mode === "week");
  document.getElementById("printWeek").classList.toggle("hidden", mode !== "week");
  document.getElementById("printModeBoard").classList.toggle("print-mode-on", mode === "board");
  document.getElementById("printModeWeek").classList.toggle("print-mode-on", mode === "week");
  loadPrintQueue();
}

function weekChip(o) {
  const ink = o.items.length ? o.items[0].ink_color : "";
  const finished = o.status === "done" || o.status === "cancelled";
  return `
    <div class="week-chip${finished ? " is-done" : ""}" draggable="true" data-order="${o.id}">
      <span class="wc-client">${finished ? "&#10003; " : ""}${escapeHtml(o.client_name)}</span>
      <span class="wc-meta">${o.quantity.toLocaleString("en-PH")} cups${
        ink ? ` · ${escapeHtml(ink)}` : ""
      }</span>
      ${o.is_rush && !finished ? `<span class="print-chip c-rush mt-1 inline-block">Rush</span>` : ""}
    </div>`;
}

function renderPrintWeek() {
  const q = (document.getElementById("printSearch").value || "").trim().toLowerCase();
  const open = printOrders.filter((o) => {
    if (!q) return true;
    return o.client_name.toLowerCase().includes(q);
  });

  const days = weekDates();
  const first = days[0], last = days[6];
  const sameMonth = first.getMonth() === last.getMonth();
  document.getElementById("weekLabel").textContent =
    `${first.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ` +
    `${last.toLocaleDateString(undefined, sameMonth ? { day: "numeric" } : { month: "short", day: "numeric" })}`;

  const todayIso = isoDay(new Date());
  const scheduled = {};
  days.forEach((d) => (scheduled[isoDay(d)] = []));
  const unscheduled = [];
  open.forEach((o) => {
    const finished = o.status === "done" || o.status === "cancelled";
    if (o.scheduled_date && scheduled[o.scheduled_date]) {
      // a day holds whatever ran on it, finished or not
      scheduled[o.scheduled_date].push(o);
    } else if (!o.scheduled_date && !finished) {
      // the rail is work still to place - a finished job with no day was
      // never scheduled and never will be
      unscheduled.push(o);
    }
  });
  Object.values(scheduled).forEach((list) =>
    list.sort((a, b) => {
      const rank = (o) => (o.status === "done" || o.status === "cancelled" ? 1 : 0);
      return rank(a) - rank(b);
    })
  );

  const weekCups = Object.values(scheduled).reduce(
    (n, list) => n + list.reduce((m, o) => m + o.quantity, 0), 0);
  document.getElementById("weekTotal").textContent =
    weekCups ? `${weekCups.toLocaleString("en-PH")} cups this week` : "nothing scheduled yet";

  const side = document.getElementById("weekUnscheduled");
  side.dataset.day = "";
  side.innerHTML =
    `<div class="flex items-baseline gap-2 px-1 pb-1 border-b border-gray-100">
       <h4 class="text-sm font-semibold">Not scheduled</h4>
       <span class="text-[11px] text-gray-400">${unscheduled.length}</span>
     </div>` +
    (unscheduled.length
      ? unscheduled.map(weekChip).join("")
      : `<p class="text-xs text-gray-400 italic px-1 py-3">Everything open is on a day.</p>`);

  document.getElementById("weekDays").innerHTML = days
    .map((d) => {
      const iso = isoDay(d);
      const list = scheduled[iso];
      const cups = list.reduce((n, o) => n + o.quantity, 0);
      const isToday = iso === todayIso;
      const isSunday = d.getDay() === 0;
      return `
        <div class="week-day border rounded-xl p-2 flex flex-col gap-2 ${
          isToday ? "border-brand-blue bg-blue-50/40" : "border-gray-200 bg-white"
        }" data-day="${iso}">
          <div class="flex items-baseline justify-between gap-1 px-0.5">
            <span class="text-xs font-semibold ${isSunday ? "text-gray-400" : ""}">${d.toLocaleDateString(undefined, { weekday: "short" })}</span>
            <span class="text-[11px] ${isToday ? "text-brand-blue" : "text-gray-400"}">${d.getDate()}</span>
          </div>
          ${list.map(weekChip).join("")}
          <span class="mt-auto text-[10px] ${cups ? "text-gray-500" : "text-gray-300"} px-0.5">${
            cups ? cups.toLocaleString("en-PH") + " cups" : "—"
          }</span>
        </div>`;
    })
    .join("");

  wireWeekDragging();
}

async function scheduleOrder(orderId, iso) {
  const res = await fetch(`/api/print/orders/${orderId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scheduled_date: iso || "" }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.message || "Could not schedule that job.");
    return;
  }
  const order = printOrders.find((o) => String(o.id) === String(orderId));
  if (order) order.scheduled_date = iso || null;
  renderPrintWeek();
}

function wireWeekDragging() {
  document.querySelectorAll(".week-chip").forEach((chip) => {
    chip.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", chip.dataset.order);
      e.dataTransfer.effectAllowed = "move";
      chip.classList.add("dragging");
    });
    chip.addEventListener("dragend", () => chip.classList.remove("dragging"));
  });

  const targets = [...document.querySelectorAll("[data-day]")];
  targets.forEach((zone) => {
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      zone.classList.add("drop-target");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("drop-target"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("drop-target");
      const id = e.dataTransfer.getData("text/plain");
      if (id) scheduleOrder(id, zone.dataset.day);
    });
  });
}

// tabPrintBtn, not just printWeek: printView's markup is still archived
// in the page (see templates/index.html), but with the tab gone there is
// nothing to wire it to and nothing that should be quietly fetching and
// rendering into it on every load.
if (document.getElementById("tabPrintBtn") && document.getElementById("printWeek")) {
  document.getElementById("printModeBoard").addEventListener("click", () => setPrintMode("board"));
  document.getElementById("printModeWeek").addEventListener("click", () => setPrintMode("week"));
  document.getElementById("weekPrev").addEventListener("click", () => {
    weekStart.setDate(weekStart.getDate() - 7);
    renderPrintWeek();
  });
  document.getElementById("weekNext").addEventListener("click", () => {
    weekStart.setDate(weekStart.getDate() + 7);
    renderPrintWeek();
  });
  document.getElementById("weekToday").addEventListener("click", () => {
    weekStart = mondayOf(new Date());
    renderPrintWeek();
  });
  setPrintMode(printState.mode);
}


// ---------------------------------------------------------------------------
// Quick add - one "+" (navbar on desktop, floating on phones) listing every
// "new ..." in the app the person is allowed to use. Each entry just presses
// the real button on its own page, so the form and the rules behind it are
// the same ones; the menu only gets you there. Nothing is saved by opening one.
// ---------------------------------------------------------------------------
const QUICK_ACTIONS = [
  // tabBtn: the tab that owns the button (its existence = access to that app)
  { app: "admin", label: "New order", tabBtn: "tabStatusBtn", btn: "statusNewBtn", can: () => !CURRENT_USER.cup_printing_read_only },
  { app: "admin", label: "New quote", tabBtn: "tabPricingBtn", btn: "newQuoteBtn", can: () => !CURRENT_USER.cup_printing_read_only },
  { app: "clients", label: "New client", tabBtn: "tabPrintClientsBtn", btn: "addClientBtn", can: () => !CURRENT_USER.cup_printing_read_only },
  { app: "products", label: "New product", tabBtn: "tabProductsBtn", btn: "productsAddBtn" },
  { app: "office", label: "New expense", tabBtn: "tabExpensesBtn", btn: "expenseAddBtn" },
  { app: "office", label: "New purchase order", tabBtn: "tabCollectionsBtn", btn: "newPoBtn" },
  { app: "office", label: "New note", tabBtn: "tabNotesBtn", btn: "noteAddBtn" },
  { app: "ops", label: "New supplier", tabBtn: "tabSuppliersBtn", btn: "supplierAddBtn", can: () => IS_SUPERUSER },
  { app: "ops", label: "New supplier PO", tabBtn: "tabPurchaseOrdersBtn", btn: "poAddBtn", can: () => IS_SUPERUSER },
  { app: "payroll", label: "New employee", tabBtn: "tabEmployeesBtn", btn: "addEmployeeBtn", can: () => !CURRENT_USER.is_view_only,
    // that button toggles an inline form, so only press it when it is closed
    skipIf: () => document.getElementById("addEmployeeForm").style.display !== "none" },
];
const QUICK_APP_ORDER = ["payroll", "admin", "clients", "products", "office", "ops"];

function quickActionsForMe() {
  return QUICK_ACTIONS.filter((a) => document.getElementById(a.tabBtn) && (!a.can || a.can()));
}

function runQuickAction(a) {
  closeQuickAdd();
  if (a.app !== currentApp) {
    switchApp(a.app);
    if (currentApp !== a.app) return;   // payroll asked for its PIN: pick it again once unlocked
  }
  const tab = document.getElementById(a.tabBtn);
  if (tab && !tab.classList.contains("active-tab")) tab.click();
  setTimeout(() => {
    if (a.skipIf && a.skipIf()) { document.getElementById(a.btn).scrollIntoView({ block: "center" }); return; }
    document.getElementById(a.btn).click();
  }, 0);
}

const quickAddMenu = document.getElementById("quickAddMenu");
const quickAddBtn = document.getElementById("quickAddBtn");
const quickAddFab = document.getElementById("quickAddFab");

function closeQuickAdd() {
  if (quickAddMenu) quickAddMenu.classList.add("hidden");
}

function openQuickAdd(anchor) {
  const mine = quickActionsForMe();
  if (!mine.length) return;
  const order = [currentApp, ...QUICK_APP_ORDER.filter((x) => x !== currentApp)];
  let html = "";
  order.forEach((app) => {
    const items = mine.filter((a) => a.app === app);
    if (!items.length) return;
    html += `<p class="qa-group">${escapeHtml(APP_NAMES[app])}${app === currentApp ? " &middot; here" : ""}</p>`;
    items.forEach((a) => {
      html += `<button type="button" class="qa-item" data-qa="${QUICK_ACTIONS.indexOf(a)}"><span class="qa-plus">+</span>${escapeHtml(a.label)}</button>`;
    });
  });
  quickAddMenu.innerHTML = html;
  quickAddMenu.querySelectorAll("[data-qa]").forEach((b) =>
    b.addEventListener("click", () => runQuickAction(QUICK_ACTIONS[Number(b.dataset.qa)])));
  // under the navbar button on desktop, above the floating one on a phone
  const r = anchor.getBoundingClientRect();
  quickAddMenu.style.top = quickAddMenu.style.bottom = quickAddMenu.style.left = quickAddMenu.style.right = "";
  quickAddMenu.style.right = Math.max(8, window.innerWidth - r.right) + "px";
  if (anchor === quickAddFab) quickAddMenu.style.bottom = window.innerHeight - r.top + 8 + "px";
  else quickAddMenu.style.top = r.bottom + 8 + "px";
  quickAddMenu.classList.remove("hidden");
  const first = quickAddMenu.querySelector(".qa-item");
  if (first) first.focus();
}

if (quickAddMenu && quickAddBtn && quickAddFab) {
  // someone with nothing to add never sees the button
  if (quickActionsForMe().length) {
    quickAddFab.classList.remove("hidden");
    quickAddFab.classList.add("flex", "sm:hidden");
  } else {
    quickAddBtn.remove();
  }
  [quickAddBtn, quickAddFab].forEach((btn) =>
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      quickAddMenu.classList.contains("hidden") ? openQuickAdd(btn) : closeQuickAdd();
    }));
  document.addEventListener("click", (e) => {
    if (!quickAddMenu.contains(e.target)) closeQuickAdd();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeQuickAdd(); });
  window.addEventListener("resize", closeQuickAdd);
}


// Christmas bonus tick: shows or hides the column for this payroll date
if (document.getElementById("payrollXmasInput")) {
  document.getElementById("payrollXmasInput").addEventListener("change", (e) => {
    const key = e.target.dataset.key;
    if (e.target.checked) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
    loadPayroll();
  });
}
