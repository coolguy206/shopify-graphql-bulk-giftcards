# Shopify GraphQL Gift Card & Merchandise Credit Importer

A Node.js CLI pipeline that stream-parses bulk CSV files to issue gift cards and customer-linked merchandise credits in Shopify Plus stores via the Admin GraphQL API (`2026-04`).

## Business Impact

Migrating store balances or issuing thousands of promotional cards manually invites human error and consumes hours of admin work. This tool automates validation, customer matching, rate-limited GraphQL mutations, and exception reporting in one repeatable run.

## Core Architecture

- **Dual Ingestion Modes (`REQUIRE_CUSTOMER`):**
  - `true` (**Merchandise Credit Mode**): Requires a valid `customer_email`, resolves the Shopify customer GID, and attaches the balance directly to the customer profile.
  - `false` (**Bulk Gift Card Mode**): Issues unassigned promotional gift cards without requiring a customer match.
- **Client Credentials OAuth:** Exchanges client ID and secret keys for a fresh Admin API access token at runtime instead of storing static tokens.
- **Streaming CSV Pipeline:** Uses `csv-parser` with Node streams to process large spreadsheets line-by-line with low memory overhead.
- **Pre-Flight Validation & Pacing:** Enforces Shopify's 8–20 character code length rule, verifies required fields, and spaces requests (`250ms`) to respect API rate limits.
- **Audit & Exception Reporting:** Writes structured failure details to `errors.txt` and outputs a clean `not-uploaded.txt` summary of skipped records for easy follow-up.

## Tech Stack

- **Runtime:** Node.js
- **API:** Shopify Admin GraphQL API (`2026-04`)
- **Packages:** `csv-parser`, `dotenv`

## Prerequisites & Shopify App Setup

> **Note:** The Shopify Gift Card API requires a **Shopify Plus** plan.

1. Open your **Shopify Admin** and go to **Settings > Apps and sales channels > Develop apps**.
2. Create a custom app and open **Configuration > Admin API integration**.
3. Enable these scopes:
   - `read_gift_cards`
   - `write_gift_cards`
   - `read_customers`
   - `write_customers`
4. Install the app and copy your **Client ID** and **Client Secret** from the **API credentials** tab.

## Installation & Configuration

1. **Clone the repository and install dependencies:**
   ```bash
   git clone https://github.com
   cd shopify-graphql-bulk-giftcards
   npm install
   ```

2. **Create a `.env` file in the project root:**
   ```env
   SHOPIFYURL_LIVE=https://myshopify.com
   SHOPIFYCLIENTID_LIVE=your_client_id
   SHOPIFYSECRET_LIVE=your_client_secret
   REQUIRE_CUSTOMER=true
   CSV_FILE_PATH=./gift-cards.csv
   ```

3. **Prepare your CSV data:**
   Copy `gift-cards-template.csv` to `gift-cards.csv` and populate your rows using these headers:

   | Column | Required | Description |
   | :--- | :--- | :--- |
   | `code` | Yes | Unique gift card code (8–20 characters). |
   | `initial_value` | Yes | Starting monetary balance (e.g., `25.00`). |
   | `customer_email` | Conditional | Required when `REQUIRE_CUSTOMER=true`; optional otherwise. |
   | `note` | No | Internal admin note or migration reference. |
   | `expires_on` | No | Optional expiration date (`YYYY-MM-DD`). |

## Usage

Run the importer:

```bash
npm start
```

### Output Files

- **`not-uploaded.txt`:** Lists every skipped code, email, and reason (missing fields, invalid code length, customer not found, or API rejection).
- **`errors.txt`:** Timestamped diagnostic log of network or GraphQL errors.
