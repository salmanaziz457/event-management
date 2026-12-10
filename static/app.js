const ROLE_META = {
  customer: { dbUser: "demo_customer", defaultTab: "events" },
  organizer: { dbUser: "demo_organizer", defaultTab: "organizer" },
};

const state = {
  role: "customer",
  users: [],
  organizers: [],
  venues: [],
  venueSections: [],
  events: [],
  activeUserId: null,
  selectedEventId: null,
  selectedSeatIds: new Set(),
  myHeldByEvent: new Map(), // eventId -> [{ SeatID, Section, RowNo, SeatNo, Price, HeldUntil }]
  seats: [],
  payContext: null,
};

async function api(url, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    "X-DB-Role": state.role,
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function toast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById("toastContainer").appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function fmtMoney(val) {
  return Number(val || 0).toLocaleString("en-PK", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function badge(status) {
  return `<span class="badge badge-${esc(status)}">${esc(status)}</span>`;
}

function activateTab(tabName) {
  document.querySelectorAll("#mainTabs .tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tabName}`);
  });
}

async function loadTabData(tabName) {
  if (tabName === "events") await refreshEventsAndCurrent();
  if (tabName === "my-tickets") await loadMyData();
  if (tabName === "organizer") await loadOrganizerReport();
}

async function switchRole(newRole) {
  state.role = newRole;
  const meta = ROLE_META[newRole];

  document.querySelectorAll("#roleSwitcher .role-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.role === newRole);
  });

  document.getElementById("customerContext").classList.toggle("hidden", newRole !== "customer");
  document.getElementById("organizerContext").classList.toggle("hidden", newRole !== "organizer");

  document.getElementById("activeRoleChip").innerHTML =
    `MSSQL Context: <code>EXECUTE AS USER = '${esc(meta.dbUser)}'</code>`;

  document.querySelectorAll("#mainTabs .tab").forEach((tab) => {
    const allowed = (tab.dataset.roles || "").split(",").includes(newRole);
    tab.classList.toggle("hidden", !allowed);
  });

  activateTab(meta.defaultTab);
  try {
    const health = await api("/api/health");
    document.getElementById("dbStatus").textContent =
      `Connected: ${health.ServerName} / ${health.DatabaseName} (${health.ActiveDbUser})`;
    await loadTabData(meta.defaultTab);
  } catch (err) {
    toast(err.message, "error");
  }
}

document.querySelectorAll("#roleSwitcher .role-pill").forEach((btn) => {
  btn.addEventListener("click", () => switchRole(btn.dataset.role));
});

document.querySelectorAll("#mainTabs .tab").forEach((btn) => {
  btn.addEventListener("click", async () => {
    activateTab(btn.dataset.tab);
    try {
      await loadTabData(btn.dataset.tab);
    } catch (err) {
      toast(err.message, "error");
    }
  });
});

async function init() {
  try {
    const [health, boot] = await Promise.all([api("/api/health"), api("/api/bootstrap")]);
    document.getElementById("dbStatus").textContent =
      `Connected: ${health.ServerName} / ${health.DatabaseName} (${health.ActiveDbUser})`;

    state.users = boot.users;
    state.organizers = boot.organizers;
    state.venues = boot.venues || [];
    state.venueSections = boot.venueSections || [];

    renderUserSelect();
    renderOrganizerSelect();
    renderNewEventOptions();

    await switchRole("customer");
  } catch (err) {
    document.getElementById("dbStatus").textContent = "Database connection error";
    document.getElementById("dbStatus").style.color = "#fca5a5";
    toast(err.message, "error");
  }
}

function renderUserSelect() {
  const sel = document.getElementById("activeUserSelect");
  sel.innerHTML = state.users
    .map((u) => `<option value="${u.UserID}">${esc(u.Name)} (#${u.UserID})</option>`)
    .join("");
  if (state.activeUserId === null && state.users.length) {
    state.activeUserId = state.users[0].UserID;
  }
  sel.value = String(state.activeUserId);
}

document.getElementById("activeUserSelect").addEventListener("change", async (e) => {
  state.activeUserId = Number(e.target.value);
  state.selectedSeatIds.clear();
  state.myHeldByEvent.clear();
  const activeTab = document.querySelector("#mainTabs .tab.active")?.dataset.tab || "events";
  await loadTabData(activeTab);
});

function renderOrganizerSelect() {
  const sel = document.getElementById("organizerSelect");
  sel.innerHTML = state.organizers
    .map((o) => `<option value="${o.OrganizerID}">${esc(o.Name)}</option>`)
    .join("");
}

function renderEvents() {
  const container = document.getElementById("eventCards");
  container.innerHTML = state.events
    .map((ev) => {
      const pct = ev.OccupancyPct || 0;
      const isSelected = ev.EventID === state.selectedEventId ? "selected" : "";
      return `
        <div class="event-card ${isSelected}" data-event-id="${ev.EventID}">
          <div class="row-between">
            ${badge(ev.EventStatus)}
            <span class="badge badge-Category">${esc(ev.Category)}</span>
          </div>
          <div>
            <h3 style="margin-bottom: 0.2rem;">${esc(ev.Title)}</h3>
            <p class="muted">${esc(ev.Venue)}, ${esc(ev.City)} &bull; ${esc(ev.EventDate)}</p>
            <p class="muted">Organizer: ${esc(ev.Organizer)}</p>
          </div>
          <div class="progress"><div style="width:${pct}%"></div></div>
          <div class="row-between muted" style="font-size: 0.8rem;">
            <span><strong>${ev.AvailableSeats}</strong> / ${ev.TotalSeats} available</span>
            <span>Held: ${ev.HeldSeats} &bull; Booked: ${ev.BookedSeats}</span>
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".event-card").forEach((card) => {
    card.addEventListener("click", () => selectEvent(Number(card.dataset.eventId)));
  });
}

async function selectEvent(eventId) {
  state.selectedEventId = eventId;
  state.selectedSeatIds.clear();
  renderEvents();
  await loadEventWorkspace(eventId);
}

async function refreshEventsAndCurrent() {
  state.events = await api("/api/events");
  renderEvents();
  if (state.selectedEventId === null && state.events.length) {
    state.selectedEventId = (state.events.find((e) => e.EventStatus === "Scheduled") || state.events[0]).EventID;
    renderEvents();
  }
  if (state.selectedEventId !== null) {
    await loadEventWorkspace(state.selectedEventId);
  }
}

async function loadEventWorkspace(eventId) {
  const ev = state.events.find((e) => e.EventID === eventId);
  if (!ev) return;

  document.getElementById("eventWorkspace").classList.remove("hidden");
  document.getElementById("selectedEventTitle").textContent = ev.Title;
  document.getElementById("selectedEventMeta").textContent =
    `${ev.Venue} (${ev.City}) • ${ev.EventDate} • Status: ${ev.EventStatus}`;

  state.seats = await api(`/api/events/${eventId}/seats`);
  const heldSet = new Set(state.seats.filter((s) => s.DisplayStatus === "Held").map((s) => s.SeatID));
  const cached = (state.myHeldByEvent.get(eventId) || []).filter((s) => heldSet.has(s.SeatID));
  state.myHeldByEvent.set(eventId, cached);

  renderSeatMap();
  renderHoldPanels();
}

function renderSeatMap() {
  const container = document.getElementById("seatMapContainer");
  const myHeldIds = new Set((state.myHeldByEvent.get(state.selectedEventId) || []).map((s) => s.SeatID));
  const sections = new Map();
  for (const s of state.seats) {
    if (!sections.has(s.Section)) sections.set(s.Section, new Map());
    const rows = sections.get(s.Section);
    if (!rows.has(s.RowNo)) rows.set(s.RowNo, []);
    rows.get(s.RowNo).push(s);
  }

  let html = "";
  for (const [sectionName, rows] of sections.entries()) {
    const firstSeat = rows.values().next().value[0];
    html += `<div class="seat-section">
      <div class="seat-section-title">
        <span>${esc(sectionName)}</span>
        <span>PKR ${fmtMoney(firstSeat.Price)}</span>
      </div>`;
    for (const [rowNo, seatList] of rows.entries()) {
      html += `<div class="seat-row"><span class="row-label">${esc(rowNo)}</span>`;
      for (const seat of seatList) {
        let cls = "available";
        let disabled = "";
        let title = `${seat.Section} ${seat.RowNo}-${seat.SeatNo} (PKR ${fmtMoney(seat.Price)})`;

        if (seat.DisplayStatus === "Booked") {
          cls = "booked";
          disabled = "disabled";
          title += " — Booked";
        } else if (seat.DisplayStatus === "Held") {
          if (myHeldIds.has(seat.SeatID)) {
            cls = "mine";
            disabled = "disabled";
            title += " — Held by You";
          } else {
            cls = "held";
            disabled = "disabled";
            title += " — Currently Held";
          }
        } else if (state.selectedSeatIds.has(seat.SeatID)) {
          cls = "selected";
        }

        html += `<button class="seat-btn ${cls}" data-seat-id="${seat.SeatID}" title="${esc(title)}" ${disabled}>${seat.SeatNo}</button>`;
      }
      html += `</div>`;
    }
    html += `</div>`;
  }

  container.innerHTML = html || `<p class="muted">No seats configured for this event.</p>`;
  container.querySelectorAll(".seat-btn.available, .seat-btn.selected").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.seatId);
      if (state.selectedSeatIds.has(id)) {
        state.selectedSeatIds.delete(id);
      } else {
        if (state.selectedSeatIds.size >= 8) {
          toast("You can select at most 8 seats per hold.", "error");
          return;
        }
        state.selectedSeatIds.add(id);
      }
      renderSeatMap();
      renderHoldPanels();
    });
  });
}

function renderHoldPanels() {
  const selected = state.seats.filter((s) => state.selectedSeatIds.has(s.SeatID));
  const summaryBox = document.getElementById("selectedSeatsSummary");
  const holdBtn = document.getElementById("holdSeatsBtn");

  if (selected.length === 0) {
    summaryBox.textContent = "Click available seats on the map to select them.";
    holdBtn.disabled = true;
  } else {
    const total = selected.reduce((sum, s) => sum + s.Price, 0);
    const labels = selected.map((s) => `${esc(s.Section)} ${esc(s.RowNo)}-${s.SeatNo}`).join(", ");
    summaryBox.innerHTML = `<strong>${selected.length} seat(s):</strong> ${labels}<br><strong>Total:</strong> PKR ${fmtMoney(total)}`;
    holdBtn.disabled = false;
  }

  const myHeld = state.myHeldByEvent.get(state.selectedEventId) || [];
  const myHeldBox = document.getElementById("myHeldSeatsBox");
  const bookBtn = document.getElementById("createBookingBtn");

  if (myHeld.length === 0) {
    myHeldBox.textContent = "Hold seats in Step 1 to create a booking.";
    bookBtn.disabled = true;
  } else {
    const total = myHeld.reduce((sum, s) => sum + s.Price, 0);
    const labels = myHeld.map((s) => `${esc(s.Section)} ${esc(s.RowNo)}-${s.SeatNo}`).join(", ");
    const until = myHeld[0].HeldUntil;
    myHeldBox.innerHTML = `<strong>${myHeld.length} held seat(s):</strong> ${labels}<br><strong>Total:</strong> PKR ${fmtMoney(total)}<br><span class="muted">Expires: ${esc(until)}</span>`;
    bookBtn.disabled = false;
  }
}

document.getElementById("holdSeatsBtn").addEventListener("click", async () => {
  try {
    const seatIds = Array.from(state.selectedSeatIds);
    const holdMinutes = Number(document.getElementById("holdMinutesInput").value || 10);
    const res = await api("/api/holds", {
      method: "POST",
      body: JSON.stringify({
        userId: state.activeUserId,
        eventId: state.selectedEventId,
        seatIds,
        holdMinutes,
      }),
    });
    state.selectedSeatIds.clear();
    state.myHeldByEvent.set(state.selectedEventId, res.heldSeats || []);
    toast(`Held ${seatIds.length} seat(s) for ${holdMinutes} minutes.`, "success");
    await refreshEventsAndCurrent();
  } catch (err) {
    toast(err.message, "error");
    await refreshEventsAndCurrent();
  }
});

document.getElementById("createBookingBtn").addEventListener("click", async () => {
  try {
    const held = state.myHeldByEvent.get(state.selectedEventId) || [];
    const seatIds = held.map((s) => s.SeatID);
    const payWindowMinutes = Number(document.getElementById("payWindowInput").value || 10);
    const res = await api("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        userId: state.activeUserId,
        eventId: state.selectedEventId,
        seatIds,
        payWindowMinutes,
      }),
    });
    const b = res.booking;
    state.myHeldByEvent.delete(state.selectedEventId);
    toast(`Created Pending Booking #${b.BookingID} (PKR ${fmtMoney(b.TotalAmount)}).`, "success");
    await refreshEventsAndCurrent();
    openPayModal(b.BookingID, document.getElementById("selectedEventTitle").textContent, b.TotalAmount);
  } catch (err) {
    toast(err.message, "error");
    await refreshEventsAndCurrent();
  }
});

document.getElementById("refreshEventsBtn").addEventListener("click", refreshEventsAndCurrent);

// Payment Modal
function openPayModal(bookingId, title, amount) {
  state.payContext = { bookingId, title, amount };
  document.getElementById("payBookingId").textContent = bookingId;
  document.getElementById("payEventTitle").textContent = title || "-";
  document.getElementById("payAmount").textContent = fmtMoney(amount);
  document.getElementById("payGatewayRef").value = `GW-${Date.now().toString().slice(-6)}`;
  document.getElementById("paymentModal").classList.remove("hidden");
}

function closePayModal() {
  document.getElementById("paymentModal").classList.add("hidden");
}
document.getElementById("closePayModalBtn").addEventListener("click", closePayModal);

async function submitPayment(succeeded) {
  if (!state.payContext) return;
  try {
    const method = document.getElementById("payMethod").value;
    const gatewayRef = document.getElementById("payGatewayRef").value;
    const res = await api(`/api/bookings/${state.payContext.bookingId}/pay`, {
      method: "POST",
      body: JSON.stringify({ method, succeeded, gatewayRef }),
    });
    closePayModal();
    if (succeeded) {
      toast(`Booking #${state.payContext.bookingId} Confirmed!`, "success");
    } else {
      toast(res.result?.Result || "Payment failed recorded.", "error");
    }
    const activeTab = document.querySelector("#mainTabs .tab.active")?.dataset.tab;
    if (activeTab === "events") await refreshEventsAndCurrent();
    if (activeTab === "my-tickets") await loadMyData();
  } catch (err) {
    toast(err.message, "error");
  }
}

document.getElementById("paySuccessBtn").addEventListener("click", () => submitPayment(true));
document.getElementById("payFailBtn").addEventListener("click", () => submitPayment(false));

// CUSTOMER TAB 2: MY BOOKINGS & TICKETS
async function loadMyData() {
  if (state.activeUserId === null) return;
  const data = await api(`/api/users/${state.activeUserId}/tickets`);
  const bookings = data.bookings || [];
  const tickets = data.tickets || [];

  const bBody = document.getElementById("myBookingsBody");
  bBody.innerHTML = bookings.length
    ? bookings
        .map(
          (b) => `
      <tr>
        <td>#${b.BookingID}</td>
        <td>${esc(b.Event || "-")}</td>
        <td>${esc(b.EventDate || "-")}</td>
        <td>${badge(b.BookingStatus)}</td>
        <td>PKR ${fmtMoney(b.TotalAmount)}</td>
        <td>${b.ActiveTickets}</td>
        <td>
          ${
            b.BookingStatus === "Pending"
              ? `<button class="btn btn-accent btn-sm pay-booking-btn" data-booking-id="${b.BookingID}" data-event="${esc(b.Event || "-")}" data-amount="${b.TotalAmount}">Pay</button>
                 <button class="btn btn-danger-outline btn-sm" onclick="abandonBooking(${b.BookingID})">Abandon</button>`
              : `<span class="muted">—</span>`
          }
        </td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="muted">No bookings found for this user.</td></tr>`;

  bBody.querySelectorAll(".pay-booking-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openPayModal(Number(btn.dataset.bookingId), btn.dataset.event, Number(btn.dataset.amount));
    });
  });

  const tBody = document.getElementById("myTicketsBody");
  tBody.innerHTML = tickets.length
    ? tickets
        .map(
          (t) => `
      <tr>
        <td>#${t.TicketID}</td>
        <td>${esc(t.Title)}<br><span class="muted">${esc(t.EventDate)}</span></td>
        <td>${esc(t.Section)} • Row ${esc(t.RowNo)} • Seat ${t.SeatNo}</td>
        <td>PKR ${fmtMoney(t.Price)}</td>
        <td><code>${esc(t.TicketCode)}</code></td>
        <td>${badge(t.TicketStatus)}</td>
        <td>
          ${
            t.TicketStatus === "Valid" && t.BookingStatus === "Confirmed"
              ? `<button class="btn btn-danger-outline btn-sm" onclick="cancelTicket(${t.TicketID}, ${t.RefundPreviewPct})">Cancel (${t.RefundPreviewPct}% refund)</button>`
              : `<span class="muted">—</span>`
          }
        </td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="muted">No tickets found for this user.</td></tr>`;
}

window.abandonBooking = async (bookingId) => {
  try {
    await api(`/api/bookings/${bookingId}/cancel`, {
      method: "POST",
      body: JSON.stringify({ userId: state.activeUserId }),
    });
    toast(`Booking #${bookingId} abandoned and seats released.`, "success");
    await loadMyData();
  } catch (err) {
    toast(err.message, "error");
  }
};

window.cancelTicket = async (ticketId, pct) => {
  const reason = prompt(`Cancel Ticket #${ticketId}? Estimated refund: ${pct}%.\nReason:`, "Customer request");
  if (reason === null) return;
  try {
    const res = await api(`/api/tickets/${ticketId}/cancel`, {
      method: "POST",
      body: JSON.stringify({ userId: state.activeUserId, reason }),
    });
    const r = res.result;
    toast(`Ticket #${ticketId} cancelled. Refund: ${r.RefundPercent}% (PKR ${fmtMoney(r.RefundAmount)}).`, "success");
    await loadMyData();
  } catch (err) {
    toast(err.message, "error");
  }
};

document.getElementById("refreshMyDataBtn").addEventListener("click", loadMyData);

// ORGANIZER TAB
async function loadOrganizerReport() {
  const orgId = document.getElementById("organizerSelect").value;
  if (!orgId) return;
  const data = await api(`/api/organizers/${orgId}/report`);
  const t = data.totals || {};

  document.getElementById("orgKpis").innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Events</div><div class="kpi-val">${t.Events || 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">Active Tickets</div><div class="kpi-val">${t.ActiveTickets || 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">Gross Revenue</div><div class="kpi-val">PKR ${fmtMoney(t.GrossRevenue)}</div></div>
    <div class="kpi-card"><div class="kpi-label">Refunds Processed</div><div class="kpi-val">PKR ${fmtMoney(t.RefundsProcessed)}</div></div>
    <div class="kpi-card"><div class="kpi-label">Net Revenue</div><div class="kpi-val" style="color:var(--accent);">PKR ${fmtMoney(t.NetRevenue)}</div></div>
  `;

  document.getElementById("orgEventsBody").innerHTML = data.events.length
    ? data.events
        .map(
          (e) => `
      <tr>
        <td><strong>${esc(e.Title)}</strong></td>
        <td>${esc(e.EventDate)}</td>
        <td>${badge(e.EventStatus)}</td>
        <td>${e.ActiveTickets}</td>
        <td>${e.OccupancyPct ?? 0}%</td>
        <td>PKR ${fmtMoney(e.GrossRevenue)}</td>
        <td>PKR ${fmtMoney(e.RefundsProcessed)}</td>
        <td>PKR ${fmtMoney(e.NetRevenue)}</td>
        <td>
          ${
            e.EventStatus === "Scheduled"
              ? `<button class="btn btn-danger-outline btn-sm cancel-org-event-btn" data-event-id="${e.EventID}" data-title="${esc(e.Title)}">Cancel Event</button>`
              : `<span class="muted">—</span>`
          }
        </td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="9" class="muted">No events for this organizer.</td></tr>`;

  document.getElementById("orgEventsBody").querySelectorAll(".cancel-org-event-btn").forEach((btn) => {
    btn.addEventListener("click", () => cancelOrgEvent(Number(btn.dataset.eventId), btn.dataset.title));
  });

  document.getElementById("orgSectionsBody").innerHTML = data.sections.length
    ? data.sections
        .map(
          (s) => `
      <tr>
        <td>${esc(s.Title)}</td>
        <td>${esc(s.Section)}</td>
        <td>${s.SeatsBooked} / ${s.SeatsInSection}</td>
        <td>PKR ${fmtMoney(s.BookedValue)}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="muted">No section data.</td></tr>`;

  document.getElementById("orgRefundsBody").innerHTML = data.refunds.length
    ? data.refunds
        .map(
          (r) => `
      <tr>
        <td>#${r.RefundID}</td>
        <td>${esc(r.Title)}</td>
        <td>${esc(r.Customer)}</td>
        <td>${esc(r.Section)} ${esc(r.RowNo)}-${r.SeatNo}</td>
        <td>PKR ${fmtMoney(r.Amount)}</td>
        <td>${badge(r.Status)}</td>
        <td>${esc(r.Reason)}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="muted">No refunds recorded.</td></tr>`;
}

window.cancelOrgEvent = async (eventId, title) => {
  const reason = prompt(`Cancel "${title}"?\nThis refunds all paid tickets in full and releases seats.\nReason:`, "Cancelled by organizer");
  if (reason === null) return;
  try {
    const res = await api(`/api/events/${eventId}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
    const r = res.result;
    toast(`Event cancelled. ${r.TicketsRefunded} ticket(s) refunded (PKR ${fmtMoney(r.TotalRefunded)}).`, "success");
    await loadOrganizerReport();
  } catch (err) {
    toast(err.message, "error");
  }
};

document.getElementById("organizerSelect").addEventListener("change", loadOrganizerReport);
document.getElementById("refreshOrgBtn").addEventListener("click", loadOrganizerReport);

// New Event Modal (Organizer)
const newEventModal = document.getElementById("newEventModal");

function renderNewEventOptions() {
  document.getElementById("newEventOrganizer").innerHTML = state.organizers
    .map((o) => `<option value="${o.OrganizerID}">${esc(o.Name)}</option>`)
    .join("");
  document.getElementById("newEventVenue").innerHTML = state.venues
    .map((v) => `<option value="${v.VenueID}">${esc(v.Name)} (${esc(v.City)})</option>`)
    .join("");
  renderNewEventSectionPrices();
}

function renderNewEventSectionPrices() {
  const venueId = Number(document.getElementById("newEventVenue").value);
  const sections = state.venueSections.filter((s) => s.VenueID === venueId);
  const defaults = { Front: 5000, Middle: 3500, Balcony: 2000, North: 2500, South: 1500 };
  const box = document.getElementById("newEventSectionPrices");
  box.innerHTML = sections
    .map(
      (s) => `
      <label class="inline-field">
        <span>${esc(s.Section)} (${s.SeatCount} seats)</span>
        <input type="number" class="section-price-input" data-section="${esc(s.Section)}" min="0" step="100" required value="${defaults[s.Section] || 2000}" />
      </label>`
    )
    .join("");
}

function openNewEventModal(defaultOrganizerId = null) {
  renderNewEventOptions();
  if (defaultOrganizerId !== null) {
    document.getElementById("newEventOrganizer").value = String(defaultOrganizerId);
  }
  const dt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  dt.setMinutes(0, 0, 0);
  const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  document.getElementById("newEventDate").value = localIso;
  newEventModal.classList.remove("hidden");
}

document.getElementById("newEventVenue").addEventListener("change", renderNewEventSectionPrices);
document.getElementById("openNewEventBtn").addEventListener("click", () => {
  openNewEventModal(Number(document.getElementById("organizerSelect").value));
});
document.getElementById("closeNewEventBtn").addEventListener("click", () => newEventModal.classList.add("hidden"));
document.getElementById("cancelNewEventBtn").addEventListener("click", () => newEventModal.classList.add("hidden"));

document.getElementById("newEventForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const sectionPrices = {};
    document.querySelectorAll(".section-price-input").forEach((inp) => {
      sectionPrices[inp.dataset.section] = Number(inp.value);
    });
    const res = await api("/api/events", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("newEventTitle").value,
        category: document.getElementById("newEventCategory").value,
        eventDate: document.getElementById("newEventDate").value,
        organizerId: Number(document.getElementById("newEventOrganizer").value),
        venueId: Number(document.getElementById("newEventVenue").value),
        sectionPrices,
      }),
    });
    newEventModal.classList.add("hidden");
    document.getElementById("newEventForm").reset();
    toast(`Created event "${res.event.Title}" (#${res.event.EventID}) with ${res.event.TotalSeats} seats.`, "success");
    await loadOrganizerReport();
  } catch (err) {
    toast(err.message, "error");
  }
});

init();
