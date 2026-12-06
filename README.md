# Fortnox MCP Server

An MCP (Model Context Protocol) server for integrating with the Fortnox Swedish accounting system. This server enables LLMs to interact with Fortnox for managing invoices, customers, suppliers, orders, accounts, vouchers, and provides business intelligence analytics.

## Two Ways to Use

| Mode            | Best For                | Setup                              |
| --------------- | ----------------------- | ---------------------------------- |
| **Remote Mode** | End users               | Just add URL, authorize in browser |
| **Local Mode**  | Developers, self-hosted | Configure environment variables    |

---

## Quick Start: Remote Mode (Recommended)

The easiest way to use Fortnox MCP - no credentials needed, just authorize in your browser.

### Option A: Add to Claude.ai (Web)

1. Go to [claude.ai](https://claude.ai)
2. Navigate to **Settings** → **Integrations** → **Add Integration**
3. Enter the URL: `https://fortnox-mcp.vercel.app/mcp`
4. Wait for it to load, then authorize access by clicking connect

### Option B: Add to Claude Desktop

Open your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add this configuration:

```json
{
  "mcpServers": {
    "fortnox": {
      "url": "https://fortnox-mcp.vercel.app/mcp"
    }
  }
}
```

Restart Claude Desktop. When you first ask Claude to do something with Fortnox, a browser window will open for you to authorize access to your Fortnox account. Once authorized, you're all set!

---

## Quick Start: Local Mode (Self-Hosted)

For developers who want to run the server locally or use their own Fortnox app credentials.

### 1. Get your Fortnox credentials

1. Register at [Fortnox Developer Portal](https://developer.fortnox.se)
2. Create an application to get your **Client ID** and **Client Secret**
3. (Optional) Pre-generate a **Refresh Token** if you do not want first-run browser bootstrap

### 2. Add to Claude Desktop

Open your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add this configuration:

```json
{
  "mcpServers": {
    "fortnox": {
      "command": "npx",
      "args": ["-y", "fortnox-mcp-server"],
      "env": {
        "FORTNOX_CLIENT_ID": "your-client-id",
        "FORTNOX_CLIENT_SECRET": "your-client-secret",
        "FORTNOX_REFRESH_TOKEN": "your-refresh-token"
      }
    }
  }
}
```

### 3. Restart Claude Desktop

The MCP server starts browser authorization if no usable token is available.
A configured refresh token is used without opening a browser when
`FORTNOX_SCOPE` includes all required scopes.

### Multiple Local Accounts

One local server can connect multiple companies using the configured Fortnox
app credentials:

1. Use `fortnox_connect_company` with an account name such as `company-two`.
   Authorize the intended company in the browser and verify the returned details.
2. Use `fortnox_list_companies` to see account names and available company details.
3. When more than one company is connected, specify its `account` name on each
   Fortnox tool call. Calls without an account are rejected. With one company,
   the account parameter is optional.

The original local account is named `__default__` unless `FORTNOX_ACCOUNT` was
configured. Access tokens refresh automatically. After a temporary refresh
failure, retry the tool call. If Fortnox rejects the refresh token or the
required scopes change, call `fortnox_connect_company` with its account name and
`reconnect: true`. Reconnection checks the company identity when previously
recorded; verify the returned details, especially for older tokens without saved
company details. Do not run multiple server instances against the same token
files: Fortnox refresh tokens are single-use.

---

## Features

### Customer Management

- `fortnox_list_customers` - List and search customers
- `fortnox_get_customer` - Get customer details
- `fortnox_create_customer` - Create new customer
- `fortnox_update_customer` - Update customer
- `fortnox_delete_customer` - Delete customer

### Invoice Management

- `fortnox_list_invoices` - List invoices with filtering
- `fortnox_get_invoice` - Get invoice details with line items
- `fortnox_create_invoice` - Create new invoice
- `fortnox_find_invoices_by_external_reference` - Find invoices by customer and exact external reference

For self-billed invoices, pass `external_invoice_reference` when creating the
draft. The tool checks Fortnox `ExternalInvoiceReference1` for the same customer
and blocks known duplicates, incomplete searches, and concurrent attempts for the
same connection in this server process. This is not an atomic uniqueness guarantee
across processes or other Fortnox clients. After an uncertain write, look up the
reference before retrying. Draft creation, attaching files, bookkeeping, sending,
and payment remain separate actions.

Invoice details expose `net`, `total_vat`, and `remaining_balance` when supplied.
`vat_by_rate` is only returned when the row amounts reconcile to Fortnox's VAT
total. Payment details include `voucher_ref` when Fortnox returns a voucher.
- `fortnox_update_invoice` - Update draft invoice
- `fortnox_bookkeep_invoice` - Bookkeep invoice
- `fortnox_cancel_invoice` - Cancel invoice
- `fortnox_credit_invoice` - Create credit note
- `fortnox_send_invoice_email` - Send invoice by email

### Supplier Management

- `fortnox_list_suppliers` - List and search suppliers
- `fortnox_get_supplier` - Get supplier details
- `fortnox_create_supplier` - Create new supplier
- `fortnox_update_supplier` - Update supplier
- `fortnox_delete_supplier` - Delete supplier

### Supplier Invoice Management

- `fortnox_list_supplier_invoices` - List supplier invoices with filtering
- `fortnox_get_supplier_invoice` - Get supplier invoice details
- `fortnox_approve_supplier_invoice` - Approve supplier invoice for payment
- `fortnox_payables_report` - Get accounts payable aging report

### Invoice Payments

- `fortnox_list_invoice_payments` - List customer invoice payments
- `fortnox_get_invoice_payment` - Get payment details
- `fortnox_create_invoice_payment` - Register a payment for a customer invoice
- `fortnox_delete_invoice_payment` - Remove an invoice payment
- `fortnox_bookkeep_invoice_payment` - Bookkeep an invoice payment

### Supplier Invoice Payments

- `fortnox_list_supplier_invoice_payments` - List supplier invoice payments
- `fortnox_get_supplier_invoice_payment` - Get supplier payment details
- `fortnox_create_supplier_invoice_payment` - Register a supplier invoice payment
- `fortnox_delete_supplier_invoice_payment` - Remove a supplier invoice payment
- `fortnox_bookkeep_supplier_invoice_payment` - Bookkeep a supplier invoice payment

### Order Management

- `fortnox_list_orders` - List sales orders with filtering
- `fortnox_list_offers` - List offers/quotes with filtering

### Article Management

- `fortnox_list_articles` - List and search articles/products
- `fortnox_get_article` - Get article details
- `fortnox_create_article` - Create new article
- `fortnox_update_article` - Update article
- `fortnox_delete_article` - Delete article

### Project Management

- `fortnox_list_projects` - List projects
- `fortnox_get_project` - Get project details
- `fortnox_create_project` - Create new project
- `fortnox_update_project` - Update project
- `fortnox_delete_project` - Delete project

### Cost Center Management

- `fortnox_list_cost_centers` - List all cost centers
- `fortnox_get_cost_center` - Get cost center details
- `fortnox_create_cost_center` - Create new cost center
- `fortnox_update_cost_center` - Update cost center
- `fortnox_delete_cost_center` - Delete cost center

### Contract Management

- `fortnox_list_contracts` - List recurring contracts
- `fortnox_get_contract` - Get contract details with rows
- `fortnox_create_contract` - Create new recurring contract
- `fortnox_update_contract` - Update contract
- `fortnox_create_invoice_from_contract` - Generate invoice from a contract
- `fortnox_finish_contract` - Mark a contract as finished

### Currency Management

- `fortnox_list_currencies` - List all configured currencies
- `fortnox_get_currency` - Get currency exchange rates
- `fortnox_create_currency` - Add a new currency
- `fortnox_update_currency` - Update exchange rates
- `fortnox_delete_currency` - Remove a currency

### Terms of Payment

- `fortnox_list_terms_of_payment` - List all payment terms
- `fortnox_get_terms_of_payment` - Get specific payment term
- `fortnox_create_terms_of_payment` - Create new payment term
- `fortnox_update_terms_of_payment` - Update payment term
- `fortnox_delete_terms_of_payment` - Delete payment term

### Account Management

- `fortnox_list_orders` - List sales orders with filtering
- `fortnox_list_offers` - List offers/quotes with filtering

### Account Management

- `fortnox_list_accounts` - List chart of accounts
- `fortnox_get_account` - Get account details
- `fortnox_create_account` - Create new account
- `fortnox_update_account` - Update account
- `fortnox_delete_account` - Delete account

### Ledger and Bank Reconciliation

- `fortnox_list_ledger_entries` lists active rows for an account, financial year,
  and inclusive date range. Series and absolute amount filters are optional.
- `fortnox_get_account_balance_as_of` adds movement through the inclusive cutoff
  to the opening balance. `balance_ore` is `null` when coverage is incomplete or
  Fortnox does not confirm the opening balance for the requested financial year.
- `fortnox_reconcile_bank_export` compares normalized bank rows (`reference`,
  `date`, `amount_ore`) and bank opening and closing balances to the ledger within
  one financial year. Exact amounts, date differences, and same-day two-row
  splits are candidates only. The tool never confirms a match in Fortnox or posts
  a voucher.

Amounts are integer ore; ledger movement is debit minus credit. Check
`coverage.complete` before inferring absence. The ledger reads voucher details;
neither sublist row completeness nor SIE equivalence has been verified live.

### Voucher Management

Use `fortnox_get_financial_year_for_date` to resolve a date to Fortnox's internal
`financial_year_id`. Voucher reads still accept the legacy `financial_year`
alias, but reject conflicting IDs, reversed date ranges, and `period` combined
with explicit dates. Voucher references use `series`, `number`, and
`financial_year_id` when known. List results expose `pagination`; scan results
expose `coverage` and `warnings`. Existing flat fields remain available.
Fields ending in `_ore` are integer cents; existing `debit` and `credit` fields
remain in kronor.

`fortnox_preview_voucher` checks the draft's date, row amounts, exact balance in
ore, and locked period without posting. `fortnox_get_locked_period` returns the
inclusive lock date independently. Account and series availability are checked
by Fortnox at posting, not by the preview. `fortnox_create_voucher` accepts an
optional `financial_year_id` and returns Fortnox's stored rows when available.

`fortnox_preview_vat_correction` simulates balanced corrections using supplied
VAT periods, signed account-to-box mappings, and existing box totals in ore.
It shows account movements and box totals before and after correction, discarding
fractional kroner separately from each total. Missing baselines produce no
whole-krona delta; unmapped accounts are listed for review. Verify inputs and
reported boxes against the actual VAT return. The tool makes no Fortnox calls
and cannot change or submit a return.

- `fortnox_list_vouchers` - List vouchers (journal entries)
- `fortnox_get_voucher` - Get voucher details with rows
- `fortnox_create_voucher` - Create manual voucher
- `fortnox_create_correction_voucher` - Post a new voucher with explicit correction rows and a reference to an existing voucher; never modifies or reverses the original automatically
- `fortnox_list_voucher_series` - List available voucher series
- `fortnox_account_activity` - Get activity for a specific account
- `fortnox_search_vouchers` - Search voucher descriptions, optionally including accounting row descriptions

Voucher details and searches exclude removed rows by default. Use `include_removed`
to show history (with `include_rows` for searches). Account activity and totals
always exclude removed rows. In account summaries, `debit_minus_credit` is debit
less credit; the existing `net_change` remains credit less debit.

Search and account activity return `attempted`, `succeeded`, `failed`, `complete`,
and `missing_vouchers`. `truncated` reports a scan limit separately. An empty
result with `complete: false` is not evidence that an entry is absent.
- `fortnox_list_voucher_file_connections` - List linked voucher files
- `fortnox_get_voucher_file_connection` - Get a voucher file connection
- `fortnox_create_voucher_file_connection` - Connect a file to a voucher
- `fortnox_delete_voucher_file_connection` - Remove a voucher file connection

Pass `attachment.file_id` from an archive or inbox upload to the voucher
connection tool. It is Fortnox `File.Id`, not `ArchiveFileId`. Uploads report
`attachment.status: "uploaded"`; a confirmed link reports `"linked"`, the target
`voucher_ref`, and the attachment name when Fortnox returns it. Omit `voucher_year`
unless you need to specify it explicitly.

### Archive

- `fortnox_list_archive` - List archive folders and files
- `fortnox_get_archive_file` - Retrieve an archive file by ID
- `fortnox_upload_archive_file` - Upload a file to the archive
- `fortnox_delete_archive_item` - Delete an archive file or folder

### Inbox and File Connections

- `fortnox_list_inbox` - List inbox root items
- `fortnox_get_inbox_item` - Retrieve an inbox file or folder
- `fortnox_upload_inbox_file` - Upload a file to the inbox
- `fortnox_delete_inbox_item` - Delete an inbox file or folder
- `fortnox_list_supplier_invoice_file_connections` - List supplier invoice file connections
- `fortnox_get_supplier_invoice_file_connection` - Get a supplier invoice file connection
- `fortnox_create_supplier_invoice_file_connection` - Connect a file to a supplier invoice
- `fortnox_delete_supplier_invoice_file_connection` - Remove a supplier invoice file connection
- `fortnox_list_article_file_connections` - List article file connections
- `fortnox_get_article_file_connection` - Get an article file connection
- `fortnox_create_article_file_connection` - Connect a file to an article
- `fortnox_delete_article_file_connection` - Remove an article file connection
- `fortnox_list_asset_file_connections` - List asset file connections
- `fortnox_create_asset_file_connection` - Connect a file to an asset
- `fortnox_delete_asset_file_connection` - Remove an asset file connection

Asset connections require access to Fortnox Assets. File connections use the `connectfile` scope; archive and inbox use their respective scopes. Uploads accept base64, or a local file path over stdio only.

### Attachments

- `fortnox_list_attachments` - List attachments for entities
- `fortnox_count_attachments` - Count attachments for entities
- `fortnox_attach_files` - Attach files to entities
- `fortnox_update_attachment` - Update an attachment
- `fortnox_detach_file` - Detach a file from an entity
- `fortnox_validate_attachments_on_send` - Validate attachments for inclusion on send

The attachment API's scope, customer-invoice entity mapping, upload ID mapping, and delivery behavior are not confirmed. See [customer invoice attachment research](docs/fortnox-customer-invoice-attachments.md).

### Company Information

- `fortnox_get_company_info` - Get company details
- `fortnox_list_financial_years` - List company financial years

### Analytics

- `fortnox_invoice_summary` - Get invoice statistics by period
- `fortnox_top_customers` - Get top customers by revenue
- `fortnox_unpaid_report` - Get detailed unpaid invoice report

### Business Intelligence

- `fortnox_cash_flow_forecast` - Forecast cash flow based on invoices and payables
- `fortnox_order_pipeline` - Analyze sales order pipeline
- `fortnox_sales_funnel` - Analyze sales funnel from offers to invoices
- `fortnox_product_performance` - Analyze product/article performance
- `fortnox_period_comparison` - Compare financial metrics across periods
- `fortnox_customer_growth` - Analyze customer acquisition and growth
- `fortnox_project_profitability` - Analyze project profitability (if using projects)
- `fortnox_cost_center_analysis` - Analyze costs by cost center
- `fortnox_expense_analysis` - Analyze expenses by category
- `fortnox_yearly_comparison` - Compare year-over-year performance
- `fortnox_gross_margin_trend` - Track gross margin trends over time

### Full API Coverage

- `fortnox_list_api_operations` - Search the documented Fortnox API operations
- `fortnox_get_api_operation_details` - Get parameters and request-body schema
- `fortnox_call_api_operation` - Call a documented API operation by operation ID

These tools expose the operations in `fortnox_docs/fortnox_api.json`, including
resources that do not have dedicated MCP tools yet. Access remains subject to
the connected Fortnox account's permissions and enabled modules. File uploads
use a `file` object with `filename`, `content_base64`, and optional
`content_type`. Local stdio can instead use an absolute
`file_path`; `filename` is then
optional and defaults to the file's basename. For example:

```json
{
  "operation_id": "ArchiveController_doCreate",
  "body": { "file": { "file_path": "C:\\Receipts\\invoice.pdf", "content_type": "application/pdf" } }
}
```

Local stdio can upload any file the server process can read, so only use it
with trusted MCP clients and approve uploads carefully. Path uploads are
disabled for HTTP and remote servers; use base64 there. The server must have
filesystem access to the files; containers need an explicit volume mount.

Uploads are subject to Fortnox, client, hosting and available-memory limits;
the MCP server does not impose a file-size limit.

API responses are returned in full in both text
and structured content; binary responses use base64 in `data.data`. Clients
and hosting platforms may impose their own response limits. These tools do not
extract PDF text.

Refresh the bundled official API reference and generated operation catalog with:

```bash
npm run sync:api-docs
npm run generate:api-catalog
```

## Installation

### Via npx (Recommended)

No installation needed! Just add the config above to Claude Desktop.

### Manual Installation

```bash
npm install -g fortnox-mcp-server
```

### From Source

```bash
git clone https://github.com/jakobwennberg/fortnox-mcp.git
cd fortnox-mcp
npm install
npm run build
```

## Configuration

### Tool Policy (Optional)

Dedicated tools, including write tools, are available by default over stdio and
HTTP, subject to Fortnox authorization. Set `FORTNOX_TOOL_POLICY` to a JSON
string only to restrict tool access or explicitly enable admin tools. When
configured, unlisted tools and companies are denied for both listing and calls.
Example read-only policy:

```json
{
  "local": {
    "__default__": {
      "tools": ["fortnox_list_companies", "fortnox_get_voucher", "fortnox_search_vouchers", "fortnox_account_activity"]
    }
  },
  "remote": {
    "42": { "tools": ["fortnox_get_voucher", "fortnox_search_vouchers"] }
  }
}
```

Use local account names in `local` and Fortnox database numbers in `remote`.
Replace `42` with the intended company's database number. Explicitly grant
`fortnox_connect_company` to an account only if the client should be able to
connect or reconnect it. When multiple local companies are connected, listing
shows the union of permitted tools; calls still require permission for the selected account.

The generic `fortnox_call_api_operation` is off by default. In an admin policy,
allow it in `tools` and add an `operations` array containing only the permitted
OpenAPI operation IDs for that company. Catalogue lookup tools require separate
tool grants. Using local file paths additionally requires `"local_files": true`
for that account and is supported only over stdio. MCP policy is separate from
Fortnox OAuth scopes and company module permissions.

### Environment Variables

#### Local Mode (default)

| Variable                | Required | Description                                                                                           |
| ----------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `FORTNOX_CLIENT_ID`     | Yes      | Your Fortnox app client ID                                                                            |
| `FORTNOX_CLIENT_SECRET` | Yes      | Your Fortnox app client secret                                                                        |
| `FORTNOX_REFRESH_TOKEN` | No       | Optional seed OAuth2 refresh token (if missing, server starts one-time local browser OAuth bootstrap) |
| `FORTNOX_ACCESS_TOKEN`  | No       | Current access token (auto-refreshed)                                                                 |
| `FORTNOX_SCOPE`         | No       | Granted scopes for a supplied refresh token                                                           |
| `FORTNOX_ACCOUNT`       | No       | Name for the initial local account, for compatibility with existing named profiles |
| `FORTNOX_OAUTH_CALLBACK_PORT` | No | Local OAuth callback port (default: 8888)                                                              |
| `TRANSPORT`             | No       | `stdio` (default) or `http`                                                                           |
| `PORT`                  | No       | HTTP port (default: 3000)                                                                             |

#### Remote Mode (AUTH_MODE=remote)

| Variable                   | Required | Description                         |
| -------------------------- | -------- | ----------------------------------- |
| `AUTH_MODE`                | Yes      | Set to `remote`                     |
| `SERVER_URL`               | Yes      | Public URL of your server           |
| `JWT_SECRET`               | Yes      | Secret for signing JWT tokens       |
| `FORTNOX_CLIENT_ID`        | Yes      | Your Fortnox app client ID          |
| `FORTNOX_CLIENT_SECRET`    | Yes      | Your Fortnox app client secret      |
| `UPSTASH_REDIS_REST_URL`   | Yes\*    | Upstash Redis URL for token storage |
| `UPSTASH_REDIS_REST_TOKEN` | Yes\*    | Upstash Redis token                 |
| `PORT`                     | No       | HTTP port (default: 3000)           |

\*Falls back to in-memory storage if not provided (not recommended for production)

### Getting OAuth Credentials

1. Register as a developer at [Fortnox Developer Portal](https://developer.fortnox.se)
2. Create a new application to get Client ID and Client Secret
3. Set `FORTNOX_CLIENT_ID` and `FORTNOX_CLIENT_SECRET`
4. On first run, authorize in browser when prompted (or provide `FORTNOX_REFRESH_TOKEN` up front)

## Usage

### With Claude Desktop

See [Quick Start](#quick-start-claude-desktop) above.

### As HTTP Server

```bash
TRANSPORT=http PORT=3000 node dist/index.js
```

Then connect to `http://localhost:3000/mcp`

## Tool Examples

### List Unpaid Invoices

```json
{
  "tool": "fortnox_list_invoices",
  "arguments": {
    "filter": "unpaid",
    "limit": 20
  }
}
```

### Create Invoice

```json
{
  "tool": "fortnox_create_invoice",
  "arguments": {
    "customer_number": "1001",
    "rows": [
      {
        "description": "Consulting services",
        "quantity": 10,
        "price": 1000
      }
    ]
  }
}
```

### Create Voucher

```json
{
  "tool": "fortnox_create_voucher",
  "arguments": {
    "voucher_series": "A",
    "description": "Office supplies",
    "transaction_date": "2025-01-24",
    "rows": [
      { "account_number": 6110, "debit": 500 },
      { "account_number": 1910, "credit": 500 }
    ]
  }
}
```

## Rate Limiting

The server queues Fortnox API requests at up to 25 attempts per 5 seconds per
process. On HTTP 429, GET requests retry up to twice and honor `Retry-After`.
If Fortnox requests a wait longer than 30 seconds, the server returns the error
without retrying. Writes are never retried automatically. After a timeout or
server error on a write, verify the record in Fortnox before retrying.

## Tool Errors

Tool errors retain their readable message and expose `structuredContent.error`
with `code`, `message`, `account`, `recommended_action`, `http_status`, and
`fortnox_code`. Unknown fields are `null`. A `WRITE_OUTCOME_UNKNOWN` error means
you must verify the result in Fortnox before retrying. A generic `PERMISSION_DENIED`
does not distinguish OAuth scopes from company permissions or licenses.

## Development

```bash
# Run in development mode with auto-reload
npm run dev

# Build for production
npm run build

# Clean build artifacts
npm run clean
```

## Publishing & Distribution

This server is published to multiple registries for easy installation:

| Registry         | URL                                                                                      | Purpose                        |
| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------ |
| **npm**          | [npmjs.com/package/fortnox-mcp-server](https://www.npmjs.com/package/fortnox-mcp-server) | Package distribution via `npx` |
| **MCP Registry** | [registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io)             | Official MCP server discovery  |
| **GitHub**       | [github.com/jakobwennberg/fortnox-mcp](https://github.com/jakobwennberg/fortnox-mcp)     | Source code                    |

### How It Works

1. **User adds config** to Claude Desktop with `npx fortnox-mcp-server`
2. **Claude Desktop starts the server** via npx (downloads latest version from npm)
3. **Server authenticates** with Fortnox using OAuth2 credentials from environment variables
4. **Claude can now use tools** like `fortnox_list_invoices`, `fortnox_create_customer`, etc.
5. **Server handles API calls** to Fortnox, including automatic token refresh and rate limiting

### Token Persistence (Local Mode)

Fortnox refresh tokens are single-use — each token refresh returns a new one. The server automatically persists the latest refresh token to `~/.fortnox-mcp/tokens.json` so it survives process restarts without requiring manual config updates.
Named company tokens are stored separately in `~/.fortnox-mcp/tokens-<account>.json`. The existing default file is not migrated or shared with named profiles.

- On first run, the server uses `FORTNOX_REFRESH_TOKEN` with a sufficient `FORTNOX_SCOPE` if provided, otherwise opens a one-time browser OAuth bootstrap flow
- After each token refresh, the new refresh token is saved to the instance's token file
- On subsequent restarts, the server uses the persisted token (which is always the latest)
- If required scopes change or authorization expires, reconnect the affected company. Its entry is retained so calls cannot silently switch to another company. Fortnox licenses and integration permissions still apply.
- The server requests all scope identifiers listed in Fortnox's [resource scope table](https://www.fortnox.se/developer/guides-and-good-to-know/scopes), including archive, inbox, payroll and developer API access. All requested scopes are required; the integration and account must be able to grant them. Fortnox scopes allow both read and write access.
- If the persisted file is missing or corrupt, the server falls back to the environment variable

The token file is created with restricted permissions (`0600`) for security.

### Releasing New Versions

To release a new version, use the release script:

```bash
# Bug fixes (1.0.0 → 1.0.1)
npm run release:patch

# New features (1.0.0 → 1.1.0)
npm run release:minor

# Breaking changes (1.0.0 → 2.0.0)
npm run release:major
```

The release script automatically:

1. Bumps the version in `package.json`
2. Updates `server.json` for the MCP Registry
3. Builds the project
4. Commits and tags the release
5. Publishes to npm
6. Publishes to MCP Registry
7. Pushes to GitHub

**Prerequisites for releasing:**

- `npm login` - Logged into npm
- `mcp-publisher login github` - Logged into MCP Registry
- Clean git working directory

### Users Get Updates Automatically

When you publish a new version, users running `npx -y fortnox-mcp-server` will automatically get the latest version the next time they restart Claude Desktop.

---

## Deploying Your Own Remote Server

Want to host your own instance of the Fortnox MCP server? Follow these instructions.

### Deploy to Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/jakobwennberg/fortnox-mcp)

#### 1. Prerequisites

- A [Vercel](https://vercel.com) account
- An [Upstash Redis](https://upstash.com) database (for token storage)
- A [Fortnox Developer](https://developer.fortnox.se) account with an app created

#### 2. Set Environment Variables

In your Vercel project settings, add these environment variables:

| Variable                   | Description                                                                      |
| -------------------------- | -------------------------------------------------------------------------------- |
| `AUTH_MODE`                | Set to `remote`                                                                  |
| `SERVER_URL`               | Your Vercel deployment URL (e.g., `https://your-app.vercel.app`)                 |
| `JWT_SECRET`               | A random secret string for signing tokens (generate with `openssl rand -hex 32`) |
| `FORTNOX_CLIENT_ID`        | Your Fortnox app client ID                                                       |
| `FORTNOX_CLIENT_SECRET`    | Your Fortnox app client secret                                                   |
| `UPSTASH_REDIS_REST_URL`   | Upstash Redis REST URL                                                           |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash Redis REST token                                                         |

#### 3. Configure Fortnox OAuth Callback

In your Fortnox app settings, add this redirect URI:

```
https://your-app.vercel.app/oauth/fortnox/callback
```

#### 4. Deploy

```bash
vercel --prod
```

### Server Endpoints

| Endpoint                                      | Description              |
| --------------------------------------------- | ------------------------ |
| `GET /health`                                 | Health check             |
| `GET /.well-known/oauth-authorization-server` | OAuth metadata           |
| `POST /authorize`                             | Start OAuth flow         |
| `POST /token`                                 | Exchange code for tokens |
| `GET /oauth/fortnox/callback`                 | Fortnox OAuth callback   |
| `POST /mcp`                                   | Protected MCP endpoint   |

### Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    fortnox-mcp-server                       │
├─────────────────────────────────────────────────────────────┤
│   Mode: AUTH_MODE=local | remote                            │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│   LOCAL MODE                    REMOTE MODE                 │
│   ───────────                   ───────────                 │
│   • Env var tokens              • OAuth flow                │
│   • Single user                 • Multi-user                │
│   • stdio or HTTP               • HTTP only                 │
│   • Auto-persisted tokens       • Token storage (Redis)     │
│     (~/.fortnox-mcp/)                                       │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## License

MIT
