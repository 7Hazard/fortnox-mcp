import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAccountTools } from "../tools/accounts.js";
import { registerAnalyticsTools } from "../tools/analytics.js";
import { registerFortnoxApiTools } from "../tools/api.js";
import { registerArticleTools } from "../tools/articles.js";
import { registerBIAnalyticsTools } from "../tools/biAnalytics.js";
import { registerCompanyTools } from "../tools/company.js";
import { registerContractTools } from "../tools/contracts.js";
import { registerCostCenterTools } from "../tools/costCenters.js";
import { registerCurrencyTools } from "../tools/currencies.js";
import { registerCustomerTools } from "../tools/customers.js";
import { registerInvoicePaymentTools } from "../tools/invoicePayments.js";
import { registerInvoiceTools } from "../tools/invoices.js";
import { registerOrderTools } from "../tools/orders.js";
import { registerProjectTools } from "../tools/projects.js";
import { registerSupplierInvoicePaymentTools } from "../tools/supplierInvoicePayments.js";
import { registerSupplierInvoiceTools } from "../tools/supplierInvoices.js";
import { registerSupplierTools } from "../tools/suppliers.js";
import { registerTermsOfPaymentTools } from "../tools/termsOfPayment.js";
import { registerVoucherTools } from "../tools/vouchers.js";

export function registerFortnoxTools(
  server: McpServer,
  allowLocalFileUploads = false,
) {
  registerCustomerTools(server);
  registerInvoiceTools(server);
  registerSupplierTools(server);
  registerSupplierInvoiceTools(server);
  registerAccountTools(server);
  registerVoucherTools(server);
  registerCompanyTools(server);
  registerAnalyticsTools(server);
  registerOrderTools(server);
  registerBIAnalyticsTools(server);
  registerArticleTools(server);
  registerInvoicePaymentTools(server);
  registerSupplierInvoicePaymentTools(server);
  registerProjectTools(server);
  registerCostCenterTools(server);
  registerContractTools(server);
  registerCurrencyTools(server);
  registerTermsOfPaymentTools(server);
  registerFortnoxApiTools(server, { allowLocalFileUploads });
}
