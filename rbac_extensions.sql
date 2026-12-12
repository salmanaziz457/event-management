USE [TicketTide];
GO
SET ANSI_NULLS ON;
GO
SET QUOTED_IDENTIFIER ON;
GO

/* ==========================================================
   usp_CreateEvent (organizer)
   Creates a Scheduled event and initializes EventSeat rows
   for every seat in the chosen venue using @SectionPricesJson,
   e.g. '{"Front":5000,"Middle":3500,"Balcony":2000}'.
   ========================================================== */
CREATE OR ALTER PROCEDURE [dbo].[usp_CreateEvent]
    @OrganizerID        INT,
    @VenueID            INT,
    @Title              NVARCHAR(150),
    @Category           NVARCHAR(50),
    @EventDate          DATETIME2(0),
    @SectionPricesJson  NVARCHAR(MAX)
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRY
        IF NOT EXISTS (SELECT 1 FROM dbo.Organizer WHERE OrganizerID = @OrganizerID)
            THROW 51080, N'Organizer not found.', 1;
        IF NOT EXISTS (SELECT 1 FROM dbo.Venue WHERE VenueID = @VenueID)
            THROW 51081, N'Venue not found.', 1;
        IF LTRIM(RTRIM(ISNULL(@Title, N''))) = N'' OR LTRIM(RTRIM(ISNULL(@Category, N''))) = N''
            THROW 51082, N'Title and Category are required.', 1;
        IF @EventDate <= SYSDATETIME()
            THROW 51083, N'Event date must be in the future.', 1;

        DECLARE @Prices TABLE (
            Section NVARCHAR(30) PRIMARY KEY,
            Price   DECIMAL(10,2) NOT NULL
        );

        INSERT INTO @Prices (Section, Price)
        SELECT j.[key], TRY_CAST(j.[value] AS DECIMAL(10,2))
        FROM OPENJSON(@SectionPricesJson) j;

        IF EXISTS (SELECT 1 FROM @Prices WHERE Price IS NULL OR Price < 0)
            THROW 51084, N'All section prices must be valid non-negative numbers.', 1;

        IF EXISTS (
            SELECT 1
            FROM dbo.Seat s
            LEFT JOIN @Prices p ON p.Section = s.Section
            WHERE s.VenueID = @VenueID AND p.Section IS NULL
        )
            THROW 51085, N'Missing price for one or more sections in the selected venue.', 1;

        IF NOT EXISTS (SELECT 1 FROM dbo.Seat WHERE VenueID = @VenueID)
            THROW 51086, N'Selected venue has no seats configured.', 1;

        DECLARE @NewEventID INT;

        BEGIN TRANSACTION;

        INSERT INTO dbo.Event (OrganizerID, VenueID, Title, Category, EventDate, Status)
        VALUES (@OrganizerID, @VenueID, LTRIM(RTRIM(@Title)), LTRIM(RTRIM(@Category)), @EventDate, 'Scheduled');

        SET @NewEventID = SCOPE_IDENTITY();

        INSERT INTO dbo.EventSeat (EventID, SeatID, Price, Status)
        SELECT @NewEventID, s.SeatID, p.Price, 'Available'
        FROM dbo.Seat s
        JOIN @Prices p ON p.Section = s.Section
        WHERE s.VenueID = @VenueID;

        COMMIT TRANSACTION;

        SELECT * FROM dbo.vw_EventAvailability WHERE EventID = @NewEventID;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
        THROW;
    END CATCH
END;
GO

/* ==========================================================
   PERMISSIONS
   app.py runs each request as demo_customer or demo_organizer
   (EXECUTE AS USER), so the roles need these grants.
   Safe to run on an existing TicketTide database (keeps data).
   Procedures reach the tables through ownership chaining,
   so no direct table access is granted.
   ========================================================== */
-- Customer: browse events, hold/book/pay, view and cancel own tickets
GRANT SELECT  ON [dbo].[vw_EventAvailability]     TO [role_Customer];
GRANT SELECT  ON [dbo].[vw_EventSeatMap]          TO [role_Customer];
GRANT SELECT  ON [dbo].[vw_CustomerTickets]       TO [role_Customer];
GRANT EXECUTE ON [dbo].[usp_HoldSeats]            TO [role_Customer];
GRANT EXECUTE ON [dbo].[usp_CreateBooking]        TO [role_Customer];
GRANT EXECUTE ON [dbo].[usp_ProcessPayment]       TO [role_Customer];
GRANT EXECUTE ON [dbo].[usp_CancelPendingBooking] TO [role_Customer];
GRANT EXECUTE ON [dbo].[usp_CancelTicket]         TO [role_Customer];

-- Organizer: browse events, create/cancel events, reports
GRANT SELECT  ON [dbo].[vw_EventAvailability]     TO [role_Organizer];
GRANT SELECT  ON [dbo].[vw_EventSeatMap]          TO [role_Organizer];
GRANT SELECT  ON [dbo].[vw_OrganizerSales]        TO [role_Organizer];
GRANT SELECT  ON [dbo].[vw_SectionSales]          TO [role_Organizer];
GRANT SELECT  ON [dbo].[vw_RefundReport]          TO [role_Organizer];
GRANT EXECUTE ON [dbo].[usp_CreateEvent]          TO [role_Organizer];
GRANT EXECUTE ON [dbo].[usp_CancelEvent]          TO [role_Organizer];
GRANT EXECUTE ON [dbo].[usp_OrganizerReport]      TO [role_Organizer];
GRANT EXECUTE ON [dbo].[usp_ExpireHolds]          TO [role_Organizer];
GO
