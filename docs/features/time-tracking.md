# Time and Included Minutes

Log the time you spend for a customer and bill it monthly in arrears. A customer can have a number of included minutes per month, for example the small changes covered by a support retainer.

## Billing terms

On the customer page, the **Time** card has **Edit terms**:

| Field | Meaning |
|---|---|
| **Hourly rate** | What a billed hour costs |
| **Included minutes per month** | Minutes the customer earns every month |
| **Included from** | First month that earns included minutes, usually the month the contract starts |

## How the credit works

1. Every month from **Included from** adds the included minutes to the customer's credit.
2. Unused credit rolls over to the following months. On December 31 it expires, and January starts again with one month's minutes.
3. Time logged in a month draws on the credit first.
4. Only the rest is billed. It is rounded up to the next 15 minutes once per month, not per entry.

Example with 30 included minutes from January: nothing logged in January and February, 97 minutes in March. March has 90 minutes of credit, so 7 minutes remain, billed as 15 minutes.

## Closing a month

Time is entered minute by minute with a date and a description. Once a month is over, **Close month**:

- creates a **draft invoice** for the billed minutes at the hourly rate, with the month as service period, the default payment terms, and a time statement (every entry, the total, the credit used and the credit left) in the notes;
- closes a month fully covered by credit without an invoice;
- locks the month's entries, since every later month's credit depends on them.

Months are closed in order. **Reopen month** undoes the latest closed month as long as its invoice is still a draft; the draft is moved to the trash.

The built-in **Deutsch** template prints the notes below the totals whenever the invoice has a service date or period.

## API

```http
GET  /api/v1/time-tracking/:customerId/months/:month          (month as YYYY-MM)
PUT  /api/v1/time-tracking/:customerId/terms
POST /api/v1/time-tracking/:customerId/entries
PUT  /api/v1/time-tracking/:customerId/entries/:id
DELETE /api/v1/time-tracking/:customerId/entries/:id
POST /api/v1/time-tracking/:customerId/months/:month/settle
POST /api/v1/time-tracking/:customerId/months/:month/reopen
```
