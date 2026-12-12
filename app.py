import datetime
import decimal
import json
import os
import re
from flask import Flask, jsonify, render_template, request
import pyodbc

app = Flask(__name__)
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0


@app.after_request
def disable_cache(response):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return response


SERVER = os.environ.get("MSSQL_SERVER", "localhost")
DATABASE = os.environ.get("MSSQL_DATABASE", "TicketTide")
SQL_USER = os.environ.get("MSSQL_USER")
SQL_PASSWORD = os.environ.get("MSSQL_PASSWORD")

ROLE_TO_DB_USER = {
    "customer": "demo_customer",
    "organizer": "demo_organizer",
}


def pick_odbc_driver() -> str:
    drivers = [d for d in pyodbc.drivers() if "SQL Server" in d]
    for preferred in (
        "ODBC Driver 18 for SQL Server",
        "ODBC Driver 17 for SQL Server",
        "SQL Server Native Client 11.0",
        "SQL Server",
    ):
        if preferred in drivers:
            return preferred
    return drivers[0] if drivers else "ODBC Driver 18 for SQL Server"


def get_connection() -> pyodbc.Connection:
    driver = pick_odbc_driver()
    parts = [
        f"DRIVER={{{driver}}}",
        f"SERVER={SERVER}",
        f"DATABASE={DATABASE}",
        "TrustServerCertificate=yes",
    ]
    if SQL_USER and SQL_PASSWORD:
        parts.append(f"UID={SQL_USER}")
        parts.append(f"PWD={SQL_PASSWORD}")
    else:
        parts.append("Trusted_Connection=yes")
    return pyodbc.connect(";".join(parts), autocommit=True, timeout=5)


def serialize_value(val):
    if isinstance(val, decimal.Decimal):
        return float(val)
    if isinstance(val, (datetime.datetime, datetime.date)):
        return val.isoformat(sep=" ", timespec="seconds") if isinstance(val, datetime.datetime) else val.isoformat()
    return val


def rows_to_dicts(cursor) -> list[dict]:
    cols = [col[0] for col in cursor.description]
    return [
        {col: serialize_value(val) for col, val in zip(cols, row)}
        for row in cursor.fetchall()
    ]


def fetch_result_sets(cursor) -> list[list[dict]]:
    sets = []
    while True:
        if cursor.description is not None:
            sets.append(rows_to_dicts(cursor))
        if not cursor.nextset():
            break
    return sets


def get_request_role(default_role: str = "customer") -> str:
    role = (request.headers.get("X-DB-Role") or default_role).strip().lower()
    if role not in ROLE_TO_DB_USER:
        raise ValueError(f"Invalid X-DB-Role '{role}'.")
    return role


def run_as_role(role: str | None, sql: str, params=()) -> list[list[dict]]:
    """Execute SQL impersonating the specified MSSQL database user, then REVERT."""
    db_user = ROLE_TO_DB_USER.get(role) if role else None
    with get_connection() as conn:
        cur = conn.cursor()
        if db_user:
            cur.execute(f"EXECUTE AS USER = '{db_user}'")
        try:
            cur.execute(sql, params)
            return fetch_result_sets(cur)
        finally:
            if db_user:
                try:
                    conn.cursor().execute("REVERT")
                except Exception:
                    pass


def query_as_role(role: str | None, sql: str, params=()) -> list[dict]:
    sets = run_as_role(role, sql, params)
    return sets[0] if sets else []


def clean_sql_error(exc: Exception) -> tuple[str, int]:
    # pyodbc errors are (sqlstate, message); use the message, not the tuple's repr
    msg = str(exc.args[1]) if len(exc.args) > 1 else str(exc)
    matches = re.findall(r"\[SQL Server\]([^\n\r]+)", msg)
    cleaned = matches[-1].strip() if matches else msg
    # drop the trailing "(51041) (SQLExecDirectW)" error number and ODBC call name
    cleaned = re.sub(r"\s*\(\d+\)\s*\(SQL\w+\)\W*$", "", cleaned)
    status = 403 if "permission was denied" in cleaned.lower() else 400
    return cleaned, status


@app.errorhandler(pyodbc.Error)
def handle_pyodbc_error(err):
    cleaned, status = clean_sql_error(err)
    return jsonify({"error": cleaned}), status


@app.errorhandler(ValueError)
def handle_value_error(err):
    return jsonify({"error": str(err)}), 400


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/health")
def health():
    role = request.headers.get("X-DB-Role")
    if role and role.lower() in ROLE_TO_DB_USER:
        rows = query_as_role(
            role.lower(),
            "SELECT @@SERVERNAME AS ServerName, DB_NAME() AS DatabaseName, USER_NAME() AS ActiveDbUser, SYSDATETIME() AS ServerTime",
        )
        return jsonify({**rows[0], "Role": role.lower()})
    rows = query_as_role(
        None,
        "SELECT @@SERVERNAME AS ServerName, DB_NAME() AS DatabaseName, USER_NAME() AS ActiveDbUser, SYSDATETIME() AS ServerTime",
    )
    return jsonify(rows[0])


@app.route("/api/bootstrap")
def bootstrap():
    users = query_as_role(None, "SELECT UserID, Name, Email, Phone, CreatedAt FROM dbo.Users ORDER BY UserID")
    organizers = query_as_role(None, "SELECT OrganizerID, Name, ContactEmail, Phone FROM dbo.Organizer ORDER BY OrganizerID")
    venues = query_as_role(None, "SELECT VenueID, Name, City, Address FROM dbo.Venue ORDER BY VenueID")
    venue_sections = query_as_role(
        None,
        """
        SELECT VenueID, Section, COUNT(*) AS SeatCount
        FROM dbo.Seat
        GROUP BY VenueID, Section
        ORDER BY VenueID, Section
        """,
    )
    return jsonify({
        "users": users,
        "organizers": organizers,
        "venues": venues,
        "venueSections": venue_sections,
    })


@app.route("/api/events")
def list_events():
    role = get_request_role("customer")
    rows = query_as_role(role, "SELECT * FROM dbo.vw_EventAvailability ORDER BY EventDate, EventID")
    return jsonify(rows)


@app.route("/api/events", methods=["POST"])
def create_event():
    role = get_request_role("organizer")
    data = request.get_json(force=True) or {}
    organizer_id = data.get("organizerId")
    venue_id = data.get("venueId")
    title = (data.get("title") or "").strip()
    category = (data.get("category") or "").strip()
    event_date = (data.get("eventDate") or "").strip()
    section_prices = data.get("sectionPrices") or {}

    if organizer_id is None or venue_id is None or not title or not category or not event_date:
        return jsonify({"error": "Organizer, Venue, Title, Category, and Event Date are required."}), 400

    event_date_sql = event_date.replace("T", " ")
    if len(event_date_sql) == 16:
        event_date_sql += ":00"

    sets = run_as_role(
        role,
        """
        DECLARE @Dt DATETIME2(0) = CAST(? AS DATETIME2(0));
        EXEC dbo.usp_CreateEvent
            @OrganizerID = ?,
            @VenueID = ?,
            @Title = ?,
            @Category = ?,
            @EventDate = @Dt,
            @SectionPricesJson = ?
        """,
        (event_date_sql, int(organizer_id), int(venue_id), title, category, json.dumps(section_prices)),
    )
    return jsonify({"event": sets[0][0] if sets and sets[0] else None}), 201


@app.route("/api/events/<int:event_id>/seats")
def event_seats(event_id: int):
    role = get_request_role("customer")
    seats = query_as_role(
        role,
        """
        SELECT EventID, Title, SeatID, Section, RowNo, SeatNo, Price, DisplayStatus
        FROM dbo.vw_EventSeatMap
        WHERE EventID = ?
        ORDER BY Section, RowNo, SeatNo
        """,
        (event_id,),
    )
    return jsonify(seats)


@app.route("/api/holds", methods=["POST"])
def hold_seats():
    role = get_request_role("customer")
    data = request.get_json(force=True) or {}
    user_id = data.get("userId")
    event_id = data.get("eventId")
    seat_ids = data.get("seatIds") or []
    hold_minutes = int(data.get("holdMinutes") or 10)
    seat_list = ",".join(str(int(s)) for s in seat_ids)
    sets = run_as_role(
        role,
        "EXEC dbo.usp_HoldSeats @UserID = ?, @EventID = ?, @SeatList = ?, @HoldMinutes = ?",
        (user_id, event_id, seat_list, hold_minutes),
    )
    return jsonify({"heldSeats": sets[0] if sets else []})


@app.route("/api/bookings", methods=["POST"])
def create_booking():
    role = get_request_role("customer")
    data = request.get_json(force=True) or {}
    user_id = data.get("userId")
    event_id = data.get("eventId")
    seat_ids = data.get("seatIds")
    pay_window = int(data.get("payWindowMinutes") or 10)
    seat_list = ",".join(str(int(s)) for s in seat_ids) if seat_ids else None
    sets = run_as_role(
        role,
        "EXEC dbo.usp_CreateBooking @UserID = ?, @EventID = ?, @SeatList = ?, @PayWindowMinutes = ?",
        (user_id, event_id, seat_list, pay_window),
    )
    return jsonify({"booking": sets[0][0] if sets and sets[0] else None})


@app.route("/api/bookings/<int:booking_id>/pay", methods=["POST"])
def process_payment(booking_id: int):
    role = get_request_role("customer")
    data = request.get_json(force=True) or {}
    method = data.get("method") or "Card"
    succeeded = 1 if data.get("succeeded", True) else 0
    gateway_ref = (data.get("gatewayRef") or "").strip() or None
    sets = run_as_role(
        role,
        "EXEC dbo.usp_ProcessPayment @BookingID = ?, @Method = ?, @GatewaySucceeded = ?, @GatewayRef = ?",
        (booking_id, method, succeeded, gateway_ref),
    )
    return jsonify({"result": sets[0][0] if sets and sets[0] else None})


@app.route("/api/bookings/<int:booking_id>/cancel", methods=["POST"])
def cancel_pending_booking(booking_id: int):
    role = get_request_role("customer")
    data = request.get_json(force=True) or {}
    user_id = data.get("userId")
    sets = run_as_role(
        role,
        "EXEC dbo.usp_CancelPendingBooking @BookingID = ?, @UserID = ?",
        (booking_id, user_id),
    )
    return jsonify({"result": sets[0][0] if sets and sets[0] else None})


def compute_refund_preview_pct(event_date_str: str) -> int:
    try:
        ev_dt = datetime.datetime.fromisoformat(event_date_str)
        hours = (ev_dt - datetime.datetime.now()).total_seconds() / 3600.0
        if hours >= 48:
            return 100
        if hours >= 24:
            return 50
    except Exception:
        pass
    return 0


@app.route("/api/users/<int:user_id>/tickets")
def user_tickets(user_id: int):
    role = get_request_role("customer")
    tickets = query_as_role(
        role,
        """
        SELECT UserID, TicketID, TicketCode, TicketStatus, UsedAt,
               BookingID, BookingStatus, EventID, Title, EventDate,
               Section, RowNo, SeatNo, Price
        FROM dbo.vw_CustomerTickets
        WHERE UserID = ?
        ORDER BY EventDate DESC, BookingID DESC, TicketID DESC
        """,
        (user_id,),
    )
    bookings_map: dict[int, dict] = {}
    for t in tickets:
        t["RefundPreviewPct"] = compute_refund_preview_pct(t["EventDate"])
        bid = t["BookingID"]
        if bid not in bookings_map:
            bookings_map[bid] = {
                "BookingID": bid,
                "Event": t["Title"],
                "EventDate": t["EventDate"],
                "BookingStatus": t["BookingStatus"],
                "TotalAmount": 0.0,
                "ActiveTickets": 0,
            }
        b = bookings_map[bid]
        b["TotalAmount"] += float(t["Price"] or 0)
        if t["TicketStatus"] in ("Valid", "Used"):
            b["ActiveTickets"] += 1

    bookings = sorted(bookings_map.values(), key=lambda x: x["BookingID"], reverse=True)
    return jsonify({"bookings": bookings, "tickets": tickets})


@app.route("/api/tickets/<int:ticket_id>/cancel", methods=["POST"])
def cancel_ticket(ticket_id: int):
    role = get_request_role("customer")
    data = request.get_json(force=True) or {}
    user_id = data.get("userId")
    reason = (data.get("reason") or "Customer request").strip()
    sets = run_as_role(
        role,
        "EXEC dbo.usp_CancelTicket @TicketID = ?, @UserID = ?, @Reason = ?",
        (ticket_id, user_id, reason),
    )
    return jsonify({"result": sets[0][0] if sets and sets[0] else None})


@app.route("/api/organizers/<int:organizer_id>/report")
def organizer_report(organizer_id: int):
    role = get_request_role("organizer")
    sets = run_as_role(role, "EXEC dbo.usp_OrganizerReport @OrganizerID = ?", (organizer_id,))
    refunds = query_as_role(
        role,
        "SELECT * FROM dbo.vw_RefundReport WHERE OrganizerID = ? ORDER BY RefundID DESC",
        (organizer_id,),
    )
    return jsonify({
        "events": sets[0] if len(sets) > 0 else [],
        "sections": sets[1] if len(sets) > 1 else [],
        "totals": sets[2][0] if len(sets) > 2 and sets[2] else {},
        "refunds": refunds,
    })


@app.route("/api/events/<int:event_id>/cancel", methods=["POST"])
def cancel_event(event_id: int):
    role = get_request_role("organizer")
    data = request.get_json(force=True) or {}
    reason = (data.get("reason") or "Cancelled by organizer").strip()
    sets = run_as_role(
        role,
        "EXEC dbo.usp_CancelEvent @EventID = ?, @Reason = ?",
        (event_id, reason),
    )
    return jsonify({"result": sets[0][0] if sets and sets[0] else None})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5050"))
    app.run(host="127.0.0.1", port=port, debug=False)
