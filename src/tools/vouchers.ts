import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { FortnoxError } from "../services/errors.js";
import { ResponseFormat, FETCH_ALL_DELAY_MS } from "../constants.js";
import {
  buildToolResponse,
  buildErrorResponse,
  formatMoney,
  formatDisplayDate,
  formatListMarkdown,
  buildPaginationMeta,
} from "../services/formatters.js";
import {
  periodToDateRange,
  getPeriodDescription,
} from "../services/dateHelpers.js";
import {
  ListVouchersSchema,
  GetVoucherSchema,
  CreateVoucherSchema,
  ListVoucherSeriesSchema,
  AccountActivitySchema,
  SearchVouchersSchema,
  type ListVouchersInput,
  type GetVoucherInput,
  type CreateVoucherInput,
  type ListVoucherSeriesInput,
  type AccountActivityInput,
  type SearchVouchersInput,
} from "../schemas/vouchers.js";

// API response types
interface FortnoxVoucherRow {
  Account: number;
  Debit?: number;
  Credit?: number;
  Description?: string;
  CostCenter?: string;
  Project?: string;
  Removed?: boolean;
}

interface FortnoxVoucher {
  VoucherSeries: string;
  VoucherNumber: number;
  Year: number;
  Description: string;
  TransactionDate: string;
  VoucherRows?: FortnoxVoucherRow[];
  "@url"?: string;
}

interface FortnoxVoucherListItem {
  VoucherSeries: string;
  VoucherNumber: number;
  Year?: number;
  Description: string;
  TransactionDate: string;
  "@url"?: string;
}

interface VoucherListResponse {
  Vouchers: FortnoxVoucherListItem[];
  MetaInformation?: {
    "@TotalResources": number;
    "@TotalPages": number;
    "@CurrentPage": number;
  };
}

interface VoucherResponse {
  Voucher: FortnoxVoucher;
}

function voucherRows(voucher: FortnoxVoucher, includeRemoved = false) {
  return (voucher.VoucherRows ?? []).filter(
    (row) => includeRemoved || row.Removed !== true,
  );
}

function voucherReference(
  voucher: FortnoxVoucherListItem,
  financialYear?: number,
) {
  return {
    series: voucher.VoucherSeries,
    number: voucher.VoucherNumber,
    financial_year_id: voucher.Year ?? financialYear ?? null,
  };
}

function resolveVoucherFilters(params: {
  financial_year?: number;
  financial_year_id?: number;
  period?: string;
  from_date?: string;
  to_date?: string;
}) {
  const { financial_year, financial_year_id, period, from_date, to_date } =
    params;
  let issue: string | undefined;
  if (
    financial_year !== undefined &&
    financial_year_id !== undefined &&
    financial_year !== financial_year_id
  ) {
    issue = "financial_year conflicts with financial_year_id.";
  } else if (period && (from_date || to_date)) {
    issue = "period cannot be combined with from_date or to_date.";
  } else if (
    [from_date, to_date].some(
      (date) =>
        date !== undefined && !z.string().date().safeParse(date).success,
    )
  ) {
    issue = "Date filters must be real dates in YYYY-MM-DD format.";
  } else if (from_date && to_date && from_date > to_date) {
    issue = "from_date must not follow to_date.";
  }
  if (issue)
    throw new FortnoxError(
      issue,
      "INVALID_REQUEST",
      "Correct the conflicting or invalid filters.",
    );
  return financial_year_id ?? financial_year;
}

type MissingVoucher = { voucher_series: string; voucher_number: number };

async function fetchVoucherDetails(
  batch: FortnoxVoucherListItem[],
  financialYear: number | undefined,
  missing: MissingVoucher[],
) {
  const details = await Promise.all(
    batch.map(async (voucher) => {
      const endpoint = `/3/vouchers/${encodeURIComponent(voucher.VoucherSeries)}/${voucher.VoucherNumber}`;
      try {
        const detail = await fortnoxRequest<VoucherResponse>(
          endpoint,
          "GET",
          undefined,
          { financialyear: financialYear },
        );
        return Array.isArray(detail.Voucher?.VoucherRows) &&
          detail.Voucher.VoucherSeries === voucher.VoucherSeries &&
          detail.Voucher.VoucherNumber === voucher.VoucherNumber
          ? detail.Voucher
          : null;
      } catch {
        return null;
      }
    }),
  );
  return details.flatMap((detail, index) => {
    if (detail) return [detail];
    missing.push({
      voucher_series: batch[index].VoucherSeries,
      voucher_number: batch[index].VoucherNumber,
    });
    return [];
  });
}

function scanCoverage(
  attempted: number,
  missing: MissingVoucher[],
  total: number,
  truncated: boolean,
) {
  return {
    attempted,
    succeeded: attempted - missing.length,
    failed: missing.length,
    complete: !truncated && attempted >= total && missing.length === 0,
    missing_vouchers: missing,
  };
}

function coverageWarning(coverage: ReturnType<typeof scanCoverage>) {
  return `**Incomplete scan**: ${coverage.succeeded} of ${coverage.attempted} checked. ${coverage.failed ? `Missing details: ${coverage.missing_vouchers.map((voucher) => `${voucher.voucher_series}${voucher.voucher_number}`).join(", ")}. ` : ""}Do not infer that an entry is absent.`;
}

const ledgerAccountSchema = z.object({
  account_number: z.number().int().min(1000).max(9999),
  financial_year_id: z.number().int().positive(),
  max_vouchers: z.number().int().min(1).max(5000).default(500),
});

const ledgerRangeSchema = ledgerAccountSchema.extend({
  from_date: z.string().date(),
  to_date: z.string().date(),
  voucher_series: z.string().min(1).optional(),
  min_amount_ore: z.number().int().nonnegative().safe().optional(),
  max_amount_ore: z.number().int().nonnegative().safe().optional(),
});

function toOre(amount: number) {
  const ore = Math.round(amount * 100);
  if (!Number.isSafeInteger(ore) || ore / 100 !== amount) {
    throw new Error(
      "Expected a monetary amount with at most two decimal places.",
    );
  }
  return ore;
}

function voucherTotals(rows: CreateVoucherInput["rows"]) {
  const debit_ore = rows.reduce(
    (total, row) => total + toOre(row.debit ?? 0),
    0,
  );
  const credit_ore = rows.reduce(
    (total, row) => total + toOre(row.credit ?? 0),
    0,
  );
  if (
    !Number.isSafeInteger(debit_ore) ||
    !Number.isSafeInteger(credit_ore) ||
    debit_ore !== credit_ore
  ) {
    throw new FortnoxError(
      `Voucher is not balanced in ore: debit ${debit_ore}, credit ${credit_ore}.`,
      "INVALID_REQUEST",
      "Correct the voucher rows before posting.",
    );
  }
  return { debit_ore, credit_ore };
}

async function readLockedPeriod() {
  const result = await fortnoxRequest<unknown>("/3/settings/lockedperiod");
  const response = z
    .object({
      LockedPeriod: z
        .object({ EndDate: z.string().date().nullish() })
        .nullish(),
    })
    .parse(result);
  return response.LockedPeriod?.EndDate ?? null;
}

const vatCorrectionSchema = z
  .object({
    periods: z
      .array(
        z
          .object({
            from_date: z.string().date(),
            to_date: z.string().date(),
            box_totals_ore: z.record(
              z.string().regex(/^\d{2}$/),
              z.number().int().safe(),
            ),
          })
          .strict(),
      )
      .min(1)
      .max(36),
    account_boxes: z
      .array(
        z
          .object({
            account_number: z.number().int().min(1000).max(9999),
            box: z.string().regex(/^\d{2}$/),
            sign: z.enum(["debit_minus_credit", "credit_minus_debit"]),
          })
          .strict(),
      )
      .max(500),
    corrections: z
      .array(
        CreateVoucherSchema.pick({ transaction_date: true, rows: true }).extend(
          {
            rows: CreateVoucherSchema.shape.rows.max(500),
          },
        ),
      )
      .min(1)
      .max(100),
  })
  .strict();

function previewVatCorrection(params: z.infer<typeof vatCorrectionSchema>) {
  const periods = [...params.periods].sort((left, right) =>
    left.from_date.localeCompare(right.from_date),
  );
  if (
    periods.some(
      (period, index) =>
        period.from_date > period.to_date ||
        (index > 0 && periods[index - 1].to_date >= period.from_date),
    )
  ) {
    throw new Error(
      "VAT periods must be ordered internally and must not overlap.",
    );
  }
  const mappings = new Map<number, typeof params.account_boxes>();
  for (const mapping of params.account_boxes) {
    const existing = mappings.get(mapping.account_number) ?? [];
    if (existing.some((item) => item.box === mapping.box))
      throw new Error("Duplicate account-to-box mapping.");
    mappings.set(mapping.account_number, [...existing, mapping]);
  }
  const addOre = (previous: number, change: number) => {
    const result = previous + change;
    if (!Number.isSafeInteger(result))
      throw new Error("VAT totals exceed the supported integer range.");
    return result;
  };
  const movements = periods.map(() => new Map<number, number>());
  for (const correction of params.corrections) {
    voucherTotals(correction.rows);
    const index = periods.findIndex(
      (period) =>
        correction.transaction_date >= period.from_date &&
        correction.transaction_date <= period.to_date,
    );
    if (index < 0)
      throw new Error(
        `No VAT period supplied for ${correction.transaction_date}.`,
      );
    for (const row of correction.rows) {
      const amount = toOre(row.debit ?? 0) - toOre(row.credit ?? 0);
      const accounts = movements[index];
      accounts.set(
        row.account_number,
        addOre(accounts.get(row.account_number) ?? 0, amount),
      );
    }
  }
  return {
    rounding: "truncate_toward_zero_to_whole_sek",
    periods: periods.flatMap((period, index) => {
      const accounts = movements[index];
      if (!accounts.size) return [];
      const boxes = new Map<string, number>();
      for (const [account, amount] of accounts) {
        for (const mapping of mappings.get(account) ?? []) {
          const change =
            mapping.sign === "debit_minus_credit" ? amount : -amount;
          boxes.set(mapping.box, addOre(boxes.get(mapping.box) ?? 0, change));
        }
      }
      return [
        {
          from_date: period.from_date,
          to_date: period.to_date,
          account_changes: Array.from(
            accounts,
            ([account_number, debit_minus_credit_ore]) => ({
              account_number,
              debit_minus_credit_ore,
            }),
          ),
          unmapped_accounts: [...accounts.keys()].filter(
            (account) => !mappings.has(account),
          ),
          box_changes: Array.from(boxes, ([box, change_ore]) => {
            const before_ore = period.box_totals_ore[box] ?? null;
            const after_ore =
              before_ore === null ? null : addOre(before_ore, change_ore);
            const before_sek =
              before_ore === null ? null : Math.trunc(before_ore / 100) || 0;
            const after_sek =
              after_ore === null ? null : Math.trunc(after_ore / 100) || 0;
            return {
              box,
              before_ore,
              after_ore,
              change_ore,
              before_sek,
              after_sek,
              change_sek:
                before_sek === null || after_sek === null
                  ? null
                  : after_sek - before_sek,
            };
          }),
        },
      ];
    }),
  };
}

async function readLedger(params: z.infer<typeof ledgerRangeSchema>) {
  if (params.from_date > params.to_date)
    throw new Error("from_date must not follow to_date.");
  if ((params.min_amount_ore ?? 0) > (params.max_amount_ore ?? Infinity)) {
    throw new Error("min_amount_ore must not exceed max_amount_ore.");
  }
  const result = await fetchAllPages<
    FortnoxVoucherListItem,
    VoucherListResponse
  >(
    "/3/vouchers",
    {
      financialyear: params.financial_year_id,
      fromdate: params.from_date,
      todate: params.to_date,
      voucherseries: params.voucher_series,
    },
    (response) => response.Vouchers,
    (response) => {
      const total = response.MetaInformation?.["@TotalResources"];
      if (total === undefined || !Number.isSafeInteger(total) || total < 0) {
        throw new Error("Fortnox did not return a reliable voucher total.");
      }
      return total;
    },
    { maxResults: params.max_vouchers },
  );
  const missing: MissingVoucher[] = [];
  const entries = [];
  const seen = new Set<string>();
  for (let offset = 0; offset < result.items.length; offset += 20) {
    const details = await fetchVoucherDetails(
      result.items.slice(offset, offset + 20),
      params.financial_year_id,
      missing,
    );
    for (const voucher of details) {
      const key = `${voucher.VoucherSeries}/${voucher.VoucherNumber}`;
      if (
        seen.has(key) ||
        !z.string().date().safeParse(voucher.TransactionDate).success ||
        voucher.Year !== params.financial_year_id
      ) {
        missing.push({
          voucher_series: voucher.VoucherSeries,
          voucher_number: voucher.VoucherNumber,
        });
        continue;
      }
      seen.add(key);
      if (
        voucher.TransactionDate < params.from_date ||
        voucher.TransactionDate > params.to_date
      )
        continue;
      if (
        params.voucher_series &&
        voucher.VoucherSeries !== params.voucher_series
      )
        continue;
      for (const [rowIndex, row] of (voucher.VoucherRows ?? []).entries()) {
        if (row.Removed === true || row.Account !== params.account_number)
          continue;
        const debit_ore = toOre(row.Debit ?? 0);
        const credit_ore = toOre(row.Credit ?? 0);
        const amount_ore = debit_ore - credit_ore;
        if (
          Math.abs(amount_ore) < (params.min_amount_ore ?? 0) ||
          Math.abs(amount_ore) > (params.max_amount_ore ?? Infinity)
        )
          continue;
        entries.push({
          voucher_ref: {
            series: voucher.VoucherSeries,
            number: voucher.VoucherNumber,
            financial_year_id: params.financial_year_id,
          },
          row_number: rowIndex + 1,
          date: voucher.TransactionDate,
          description: row.Description ?? voucher.Description,
          debit_ore,
          credit_ore,
          amount_ore,
        });
      }
    }
  }
  entries.sort(
    (left, right) =>
      left.date.localeCompare(right.date) ||
      left.voucher_ref.series.localeCompare(right.voucher_ref.series) ||
      left.voucher_ref.number - right.voucher_ref.number ||
      left.row_number - right.row_number,
  );
  const coverage = scanCoverage(
    result.items.length,
    missing,
    result.total,
    result.truncated || result.total !== result.items.length,
  );
  return {
    entries,
    coverage,
    scanned_movement_ore: entries.reduce(
      (sum, entry) => sum + entry.amount_ore,
      0,
    ),
  };
}

async function readLedgerBalance(
  params: z.infer<typeof ledgerAccountSchema> & { as_of: string },
) {
  const years = await fortnoxRequest<{
    FinancialYears: { Id: number; FromDate: string; ToDate: string }[];
  }>("/3/financialyears");
  const year = years.FinancialYears.find(
    (item) => item.Id === params.financial_year_id,
  );
  if (!year || params.as_of < year.FromDate || params.as_of > year.ToDate) {
    throw new Error("as_of must fall within the selected financial year.");
  }
  const accounts = await fortnoxRequest<{
    Accounts: {
      Number: number;
      Year?: number;
      BalanceBroughtForward?: number;
    }[];
  }>("/3/accounts", "GET", undefined, {
    financialyear: params.financial_year_id,
    fromaccount: params.account_number,
    toaccount: params.account_number,
  });
  const account = accounts.Accounts.find(
    (item) => item.Number === params.account_number,
  );
  const opening_balance_ore =
    account?.Year === params.financial_year_id &&
    typeof account.BalanceBroughtForward === "number"
      ? toOre(account.BalanceBroughtForward)
      : null;
  const ledger = await readLedger({
    ...params,
    from_date: year.FromDate,
    to_date: params.as_of,
  });
  return { opening_balance_ore, year_start: year.FromDate, ...ledger };
}

function compareBankEntries(
  bankRows: { reference: string; date: string; amount_ore: number }[],
  entries: Awaited<ReturnType<typeof readLedger>>["entries"],
  complete: boolean,
) {
  const byAmount = new Map<number, typeof entries>();
  const byDate = new Map<string, typeof entries>();
  for (const entry of entries) {
    if (!byAmount.has(entry.amount_ore)) byAmount.set(entry.amount_ore, []);
    byAmount.get(entry.amount_ore)?.push(entry);
    if (!byDate.has(entry.date)) byDate.set(entry.date, []);
    byDate.get(entry.date)?.push(entry);
  }
  const matches = bankRows.map((row) => {
    const sameAmount = byAmount.get(row.amount_ore) ?? [];
    const sameDate = sameAmount.filter((entry) => entry.date === row.date);
    const candidates = sameDate.length ? sameDate : sameAmount;
    const splitCandidates = [];
    const dateEntries = byDate.get(row.date) ?? [];
    const splitSearchComplete = dateEntries.length <= 100;
    if (splitSearchComplete) {
      for (const [index, first] of dateEntries.entries()) {
        if (Math.sign(first.amount_ore) !== Math.sign(row.amount_ore)) continue;
        for (const second of dateEntries.slice(index + 1)) {
          if (
            Math.sign(second.amount_ore) === Math.sign(row.amount_ore) &&
            first.amount_ore + second.amount_ore === row.amount_ore
          ) {
            splitCandidates.push([first, second]);
          }
        }
      }
    }
    return {
      ...row,
      candidates,
      split_candidates: splitCandidates,
      split_search_complete: splitSearchComplete,
    };
  });
  const uses = new Map<(typeof entries)[number], number>();
  for (const match of matches) {
    for (const entry of new Set([
      ...match.candidates,
      ...match.split_candidates.flat(),
    ])) {
      uses.set(entry, (uses.get(entry) ?? 0) + 1);
    }
  }
  return {
    bank_rows: matches.map((match) => {
      const candidateCount =
        match.candidates.length + match.split_candidates.length;
      const shared = [
        ...match.candidates,
        ...match.split_candidates.flat(),
      ].some((entry) => (uses.get(entry) ?? 0) > 1);
      const status =
        !complete || !match.split_search_complete
          ? "inconclusive"
          : shared || candidateCount > 1
            ? "ambiguous"
            : match.split_candidates.length
              ? "possible_split"
              : match.candidates.length
                ? match.candidates[0].date === match.date
                  ? "unverified_match"
                  : "date_difference"
                : "no_ledger_candidate";
      return { ...match, status };
    }),
    ledger_without_candidate: entries.filter((entry) => !uses.has(entry)),
  };
}

interface FortnoxVoucherSeries {
  Code: string;
  Description: string;
  Manual?: boolean;
  "@url"?: string;
}

interface VoucherSeriesListResponse {
  VoucherSeriesCollection: FortnoxVoucherSeries[];
}

/**
 * Register all voucher-related tools
 */
export function registerVoucherTools(server: McpServer): void {
  server.registerTool(
    "fortnox_preview_vat_correction",
    {
      description:
        "Calculate VAT correction impact from supplied periods, account-to-box mappings and pre-correction box totals in ore. Does not read, change or submit a VAT return.",
      inputSchema: vatCorrectionSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (params) => {
      try {
        const result = previewVatCorrection(params);
        return buildToolResponse(JSON.stringify(result), result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );
  server.registerTool(
    "fortnox_get_locked_period",
    {
      description:
        "Retrieve the Fortnox locked bookkeeping period end date; null means no period is locked.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const result = { locked_through: await readLockedPeriod() };
        return buildToolResponse(JSON.stringify(result), result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );

  server.registerTool(
    "fortnox_preview_voucher",
    {
      description:
        "Validate a proposed voucher and check the locked period without creating it. Fortnox checks account and series availability when posting.",
      inputSchema: CreateVoucherSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const totals = voucherTotals(params.rows);
        const locked_through = await readLockedPeriod();
        const result = {
          ...totals,
          transaction_date: params.transaction_date,
          voucher_series: params.voucher_series,
          financial_year_id: params.financial_year_id ?? null,
          row_count: params.rows.length,
          locked_through,
          period_locked:
            locked_through !== null &&
            params.transaction_date <= locked_through,
        };
        return buildToolResponse(JSON.stringify(result), result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );
  server.registerTool(
    "fortnox_reconcile_bank_export",
    {
      description:
        "Compare normalized bank export rows to posted ledger rows without making changes. Exact amounts and same-date two-row splits are candidates, not verified bank matches. Amounts are signed integer ore.",
      inputSchema: ledgerAccountSchema.extend({
        from_date: z.string().date(),
        to_date: z.string().date(),
        bank_opening_ore: z.number().int().safe(),
        bank_closing_ore: z.number().int().safe(),
        bank_rows: z
          .array(
            z.object({
              reference: z.string().min(1),
              date: z.string().date(),
              amount_ore: z.number().int().safe(),
            }),
          )
          .max(500),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        if (
          params.from_date > params.to_date ||
          params.bank_rows.some(
            (row) =>
              row.date < params.from_date ||
              row.date > params.to_date ||
              row.amount_ore === 0,
          )
        ) {
          throw new Error(
            "Bank rows must have a nonzero amount and fall within the ordered date range.",
          );
        }
        const ledger = await readLedgerBalance({
          ...params,
          as_of: params.to_date,
        });
        if (params.from_date < ledger.year_start)
          throw new Error(
            "The date range must be within one selected financial year.",
          );
        const entries = ledger.entries.filter(
          (entry) => entry.date >= params.from_date,
        );
        const before = ledger.entries
          .filter((entry) => entry.date < params.from_date)
          .reduce((sum, entry) => sum + entry.amount_ore, 0);
        const ledger_opening_ore =
          ledger.coverage.complete && ledger.opening_balance_ore !== null
            ? ledger.opening_balance_ore + before
            : null;
        const ledger_closing_ore =
          ledger_opening_ore === null
            ? null
            : ledger_opening_ore - before + ledger.scanned_movement_ore;
        const bank_movement_ore = params.bank_rows.reduce(
          (sum, row) => sum + row.amount_ore,
          0,
        );
        const result = {
          bank_opening_ore: params.bank_opening_ore,
          bank_closing_ore: params.bank_closing_ore,
          bank_movement_ore,
          bank_export_difference_ore:
            params.bank_closing_ore -
            params.bank_opening_ore -
            bank_movement_ore,
          ledger_opening_ore,
          ledger_closing_ore,
          opening_difference_ore:
            ledger_opening_ore === null
              ? null
              : params.bank_opening_ore - ledger_opening_ore,
          closing_difference_ore:
            ledger_closing_ore === null
              ? null
              : params.bank_closing_ore - ledger_closing_ore,
          coverage: ledger.coverage,
          ...compareBankEntries(
            params.bank_rows,
            entries,
            ledger.coverage.complete,
          ),
        };
        return buildToolResponse(JSON.stringify(result), result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );
  server.registerTool(
    "fortnox_list_ledger_entries",
    {
      description:
        "List active ledger rows for an account and financial year. Amounts are integer ore; signed amounts are debit minus credit. Check coverage before inferring absence.",
      inputSchema: ledgerRangeSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const result = {
          account_number: params.account_number,
          ...(await readLedger(params)),
        };
        return buildToolResponse(JSON.stringify(result), result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );
  server.registerTool(
    "fortnox_get_account_balance_as_of",
    {
      description:
        "Calculate an account balance through an inclusive date in the selected financial year. Returns no definitive balance if opening balance or full voucher coverage is unavailable.",
      inputSchema: ledgerAccountSchema.extend({ as_of: z.string().date() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { opening_balance_ore, scanned_movement_ore, coverage } =
          await readLedgerBalance(params);
        const result = {
          account_number: params.account_number,
          financial_year_id: params.financial_year_id,
          as_of: params.as_of,
          opening_balance_ore,
          scanned_movement_ore,
          coverage,
          balance_ore:
            coverage.complete && opening_balance_ore !== null
              ? opening_balance_ore + scanned_movement_ore
              : null,
        };
        return buildToolResponse(JSON.stringify(result), result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );
  // List vouchers
  server.registerTool(
    "fortnox_list_vouchers",
    {
      title: "List Fortnox Vouchers",
      description: `List vouchers (accounting entries) from Fortnox.

Retrieves a paginated list of vouchers with optional filtering.

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Args:
  - limit (number): Max results per page, 1-100 (default: 20)
  - page (number): Page number for pagination (default: 1)
  - voucher_series (string): Filter by voucher series (e.g., 'A', 'B')
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - from_date (string): Filter vouchers from this date (YYYY-MM-DD)
  - to_date (string): Filter vouchers to this date (YYYY-MM-DD)
  - response_format ('markdown' | 'json'): Output format

Returns:
  List of vouchers with series, number, description, and date.

Examples:
  - First call fortnox_list_financial_years to find that ID 4 = 2025
  - List vouchers for 2025: financial_year=4
  - List manual vouchers: voucher_series="A", financial_year=4`,
      inputSchema: ListVouchersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params: ListVouchersInput) => {
      try {
        let endpoint = "/3/vouchers";
        const queryParams: Record<
          string,
          string | number | boolean | undefined
        > = {
          limit: params.limit,
          page: params.page,
        };

        // Use sublist endpoint if filtering by series
        if (params.voucher_series) {
          endpoint = `/3/vouchers/sublist/${encodeURIComponent(params.voucher_series)}`;
        }

        const financialYear = resolveVoucherFilters(params);
        queryParams.financialyear = financialYear;
        if (params.from_date) queryParams.fromdate = params.from_date;
        if (params.to_date) queryParams.todate = params.to_date;

        const response = await fortnoxRequest<VoucherListResponse>(
          endpoint,
          "GET",
          undefined,
          queryParams,
        );
        const vouchers = response.Vouchers || [];
        const total =
          response.MetaInformation?.["@TotalResources"] || vouchers.length;

        const pagination = buildPaginationMeta(
          total,
          params.page,
          params.limit,
          vouchers.length,
        );
        const output = {
          ...pagination,
          pagination,
          vouchers: vouchers.map((v) => ({
            voucher_series: v.VoucherSeries,
            voucher_number: v.VoucherNumber,
            voucher_ref: voucherReference(v, financialYear),
            description: v.Description,
            transaction_date: v.TransactionDate,
          })),
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent = formatListMarkdown(
            "Vouchers",
            vouchers,
            total,
            params.page,
            params.limit,
            (v) =>
              `- **${v.VoucherSeries}${v.VoucherNumber}** (${formatDisplayDate(v.TransactionDate)}): ${v.Description}`,
          );
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );

  // Get single voucher
  server.registerTool(
    "fortnox_get_voucher",
    {
      title: "Get Fortnox Voucher",
      description: `Retrieve detailed information about a specific voucher. Removed rows are excluded by default.

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Args:
  - voucher_series (string): Voucher series (e.g., 'A') (required)
  - voucher_number (number): Voucher number within the series (required)
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Voucher details with active debit/credit rows, plus historical rows if include_removed is true.`,
      inputSchema: GetVoucherSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params: GetVoucherInput) => {
      try {
        let endpoint = `/3/vouchers/${encodeURIComponent(params.voucher_series)}/${params.voucher_number}`;
        const queryParams: Record<
          string,
          string | number | boolean | undefined
        > = {};

        const financialYear = resolveVoucherFilters(params);
        if (financialYear !== undefined) {
          queryParams.financialyear = financialYear;
        }

        const response = await fortnoxRequest<VoucherResponse>(
          endpoint,
          "GET",
          undefined,
          queryParams,
        );
        const voucher = response.Voucher;

        const output = {
          voucher_series: voucher.VoucherSeries,
          voucher_number: voucher.VoucherNumber,
          year: voucher.Year,
          voucher_ref: voucherReference(voucher, financialYear),
          description: voucher.Description,
          transaction_date: voucher.TransactionDate,
          rows: voucherRows(voucher, params.include_removed).map((row) => ({
            account_number: row.Account,
            debit: row.Debit || 0,
            credit: row.Credit || 0,
            description: row.Description || null,
            cost_center: row.CostCenter || null,
            project: row.Project || null,
            removed: row.Removed === true,
          })),
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines = [
            `# Voucher ${voucher.VoucherSeries}${voucher.VoucherNumber}`,
            "",
            `**Description**: ${voucher.Description}`,
            `**Date**: ${formatDisplayDate(voucher.TransactionDate)}`,
            `**Year**: ${voucher.Year}`,
            "",
            "## Accounting Rows",
            "",
            "| Account | Description | Debit | Credit |",
            "|---------|-------------|-------|--------|",
          ];

          let totalDebit = 0;
          let totalCredit = 0;

          for (const row of output.rows) {
            if (!row.removed) {
              totalDebit += row.debit;
              totalCredit += row.credit;
            }
            lines.push(
              `| ${row.account_number} | ${row.description || "-"}${row.removed ? " (removed)" : ""} | ${formatMoney(row.debit)} | ${formatMoney(row.credit)} |`,
            );
          }

          lines.push(
            `| **Total** | | **${formatMoney(totalDebit)}** | **${formatMoney(totalCredit)}** |`,
          );

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );

  const postVoucher = async (
    params: CreateVoucherInput,
    original?: {
      series: string;
      number: number;
      financial_year_id: number;
    },
  ) => {
    try {
      const { debit_ore } = voucherTotals(params.rows);
      let description = params.description;
      if (original) {
        description = `Correction of ${original.series}${original.number} (FY ${original.financial_year_id}): ${description}`;
        if (description.length > 200) {
          throw new FortnoxError(
            "Correction description exceeds 200 characters including the original reference.",
            "INVALID_REQUEST",
            "Shorten the description.",
          );
        }
        const { Voucher: originalVoucher } =
          await fortnoxRequest<VoucherResponse>(
            `/3/vouchers/${encodeURIComponent(original.series)}/${original.number}`,
            "GET",
            undefined,
            { financialyear: original.financial_year_id },
          );
        if (
          originalVoucher?.VoucherSeries !== original.series ||
          originalVoucher.VoucherNumber !== original.number ||
          originalVoucher.Year !== original.financial_year_id
        ) {
          throw new FortnoxError(
            "Fortnox did not confirm the original voucher reference.",
            "NOT_FOUND",
            "Verify the original voucher reference and company.",
          );
        }
      }

      const voucherData: Record<string, unknown> = {
        VoucherSeries: params.voucher_series,
        Description: description,
        TransactionDate: params.transaction_date,
        VoucherRows: params.rows.map((row) => {
          const voucherRow: Record<string, unknown> = {
            Account: row.account_number,
          };
          if (row.debit !== undefined && row.debit > 0)
            voucherRow.Debit = row.debit;
          if (row.credit !== undefined && row.credit > 0)
            voucherRow.Credit = row.credit;
          if (row.description) voucherRow.Description = row.description;
          if (row.cost_center || params.cost_center) {
            voucherRow.CostCenter = row.cost_center || params.cost_center;
          }
          if (row.project || params.project) {
            voucherRow.Project = row.project || params.project;
          }
          return voucherRow;
        }),
      };

      const response = await fortnoxRequest<VoucherResponse>(
        "/3/vouchers",
        "POST",
        { Voucher: voucherData },
        { financialyear: params.financial_year_id },
      );
      const voucher = response.Voucher;

      const output = {
        success: true,
        message: `Voucher ${voucher.VoucherSeries}${voucher.VoucherNumber} created successfully`,
        voucher_series: voucher.VoucherSeries,
        voucher_number: voucher.VoucherNumber,
        description: voucher.Description,
        transaction_date: voucher.TransactionDate,
        ...(original ? { original_voucher_ref: original } : {}),
        voucher_ref: {
          series: voucher.VoucherSeries,
          number: voucher.VoucherNumber,
          financial_year_id: voucher.Year ?? null,
        },
        rows:
          voucher.VoucherRows?.map((row) => ({
            account_number: row.Account,
            debit: row.Debit ?? 0,
            credit: row.Credit ?? 0,
            description: row.Description ?? null,
            cost_center: row.CostCenter ?? null,
            project: row.Project ?? null,
            removed: row.Removed === true,
          })) ?? null,
      };

      let textContent: string;
      if (params.response_format === ResponseFormat.JSON) {
        textContent = JSON.stringify(output, null, 2);
      } else {
        textContent =
          `# Voucher Created\n\n` +
          `**Voucher**: ${voucher.VoucherSeries}${voucher.VoucherNumber}\n` +
          `**Description**: ${voucher.Description}\n` +
          `**Date**: ${formatDisplayDate(voucher.TransactionDate)}\n` +
          `**Total**: ${formatMoney(debit_ore / 100)}\n\n` +
          `Voucher has been successfully created and booked.`;
      }

      return buildToolResponse(textContent, output);
    } catch (error) {
      return buildErrorResponse(error);
    }
  };

  const postingAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  };
  server.registerTool(
    "fortnox_create_voucher",
    {
      title: "Create Fortnox Voucher",
      description:
        "Post a new manual voucher with balanced debit and credit rows. Use fortnox_preview_voucher to check the draft without posting.",
      inputSchema: CreateVoucherSchema,
      annotations: postingAnnotations,
    },
    (params) => postVoucher(params),
  );

  server.registerTool(
    "fortnox_create_correction_voucher",
    {
      title: "Create Fortnox Correction Voucher",
      description:
        "Post a NEW voucher with explicit correction rows and a reference to the original. Does not edit, delete, or automatically reverse the original voucher.",
      inputSchema: CreateVoucherSchema.extend({
        financial_year_id: z.number().int().positive(),
        original_voucher_ref: z
          .object({
            series: z.string().min(1).max(2),
            number: z.number().int().positive(),
            financial_year_id: z.number().int().positive(),
          })
          .strict(),
      }),
      annotations: postingAnnotations,
    },
    ({ original_voucher_ref, ...params }) =>
      postVoucher(params, original_voucher_ref),
  );

  // List voucher series
  server.registerTool(
    "fortnox_list_voucher_series",
    {
      title: "List Fortnox Voucher Series",
      description: `List available voucher series in Fortnox.

Voucher series are used to categorize vouchers (e.g., 'A' for manual entries, 'B' for bank, etc.).

Args:
  - response_format ('markdown' | 'json'): Output format

Returns:
  List of voucher series with code, description, and whether manual entries are allowed.`,
      inputSchema: ListVoucherSeriesSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params: ListVoucherSeriesInput) => {
      try {
        const response =
          await fortnoxRequest<VoucherSeriesListResponse>("/3/voucherseries");
        const series = response.VoucherSeriesCollection || [];

        const output = {
          count: series.length,
          series: series.map((s) => ({
            code: s.Code,
            description: s.Description,
            manual: s.Manual ?? false,
          })),
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines = [
            "# Voucher Series",
            "",
            "| Code | Description | Manual |",
            "|------|-------------|--------|",
          ];

          for (const s of series) {
            lines.push(
              `| ${s.Code} | ${s.Description} | ${s.Manual ? "Yes" : "No"} |`,
            );
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );

  // Account Activity Tool - Filter vouchers by account number
  server.registerTool(
    "fortnox_account_activity",
    {
      title: "Account Activity Report",
      description: `Show all voucher transactions affecting specific account(s).

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Common use cases:
- Rent expenses: account_number=5010 (or 5010-5099 range)
- Salary costs: account_range={ from: 7000, to: 7999 }
- Bank transactions: account_number=1930
- Revenue analysis: account_range={ from: 3000, to: 3999 }

Note: This tool fetches voucher details and filters client-side since the Fortnox API
doesn't support native account filtering. Use date ranges to limit the scan.

Args:
  - account_number (number): Single account number to filter by (1000-9999)
  - account_numbers (array): Multiple account numbers to filter by (max 20)
  - account_range (object): Account range { from: 3000, to: 3999 }
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - period ('today' | ... | 'last_year'): Convenience date period filter
  - from_date (string): Filter vouchers from this date (YYYY-MM-DD)
  - to_date (string): Filter vouchers to this date (YYYY-MM-DD)
  - voucher_series (string): Filter by voucher series (e.g., 'A')
  - include_summary (boolean): Include totals per account (default: true)
  - max_vouchers (number): Max vouchers to scan, 10-500 (default: 500)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Transactions matching the account criteria with optional summary.

Examples:
  - First call fortnox_list_financial_years to find that ID 4 = 2025
  - Bank transactions this month: account_number=1930, financial_year=4, period="this_month"
  - Salary costs: account_range={ from: 7000, to: 7999 }, financial_year=4
  - Rent expenses: account_number=5010, financial_year=4`,
      inputSchema: AccountActivitySchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params: AccountActivityInput) => {
      try {
        // Build account filter set
        const accountFilter = new Set<number>();
        if (params.account_number !== undefined) {
          accountFilter.add(params.account_number);
        }
        if (params.account_numbers) {
          params.account_numbers.forEach((n) => accountFilter.add(n));
        }
        let accountRangeFrom: number | undefined;
        let accountRangeTo: number | undefined;
        if (params.account_range) {
          if (params.account_range.from > params.account_range.to) {
            throw new FortnoxError(
              "account_range.from must not exceed account_range.to.",
              "INVALID_REQUEST",
              "Correct the account range.",
            );
          }
          accountRangeFrom = params.account_range.from;
          accountRangeTo = params.account_range.to;
        }

        const financialYear = resolveVoucherFilters(params);
        // Build query params
        const queryParams: Record<
          string,
          string | number | boolean | undefined
        > = {
          financialyear: financialYear,
        };

        // Handle period convenience filter
        let dateRangeDescription: string | undefined;
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
          dateRangeDescription = getPeriodDescription(params.period);
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
          if (params.from_date || params.to_date) {
            dateRangeDescription = `${params.from_date || "start"} to ${params.to_date || "end"}`;
          }
        }

        // Determine endpoint based on series filter
        let endpoint = "/3/vouchers";
        if (params.voucher_series) {
          endpoint = `/3/vouchers/sublist/${encodeURIComponent(params.voucher_series)}`;
        }

        // Fetch voucher list
        const result = await fetchAllPages<
          FortnoxVoucherListItem,
          VoucherListResponse
        >(
          endpoint,
          queryParams,
          (r) => r.Vouchers || [],
          (r) => r.MetaInformation?.["@TotalResources"] || 0,
          {
            maxResults: params.max_vouchers,
            maxPages: Math.ceil(params.max_vouchers / 100),
          },
        );

        const voucherList = result.items;
        const totalVouchers = result.total;

        // Helper to check if account matches filter
        const accountMatches = (account: number): boolean => {
          if (accountFilter.has(account)) return true;
          if (accountRangeFrom !== undefined && accountRangeTo !== undefined) {
            return account >= accountRangeFrom && account <= accountRangeTo;
          }
          return false;
        };

        // Batch fetch voucher details with rate limiting
        const matchingTransactions: Array<{
          voucher_series: string;
          voucher_number: number;
          voucher_ref: ReturnType<typeof voucherReference>;
          transaction_date: string;
          voucher_description: string;
          account: number;
          description: string | null;
          debit: number;
          credit: number;
        }> = [];

        const accountSummary = new Map<
          number,
          { debit: number; credit: number; count: number }
        >();
        const missing: MissingVoucher[] = [];

        // Process vouchers in batches of 10
        const batchSize = 10;
        for (let i = 0; i < voucherList.length; i += batchSize) {
          const batch = voucherList.slice(i, i + batchSize);

          const details = await fetchVoucherDetails(
            batch,
            financialYear,
            missing,
          );

          // Process results
          for (const voucher of details) {
            for (const row of voucherRows(voucher)) {
              if (accountMatches(row.Account)) {
                matchingTransactions.push({
                  voucher_series: voucher.VoucherSeries,
                  voucher_number: voucher.VoucherNumber,
                  voucher_ref: voucherReference(voucher, financialYear),
                  transaction_date: voucher.TransactionDate,
                  voucher_description: voucher.Description,
                  account: row.Account,
                  description: row.Description || null,
                  debit: row.Debit || 0,
                  credit: row.Credit || 0,
                });

                // Update summary
                if (params.include_summary) {
                  const existing = accountSummary.get(row.Account) || {
                    debit: 0,
                    credit: 0,
                    count: 0,
                  };
                  existing.debit += row.Debit || 0;
                  existing.credit += row.Credit || 0;
                  existing.count += 1;
                  accountSummary.set(row.Account, existing);
                }
              }
            }
          }

          // Rate limit delay between batches (except last batch)
          if (i + batchSize < voucherList.length) {
            await new Promise((resolve) =>
              setTimeout(resolve, FETCH_ALL_DELAY_MS),
            );
          }
        }

        // Sort transactions by date descending
        matchingTransactions.sort(
          (a, b) =>
            b.transaction_date.localeCompare(a.transaction_date) ||
            b.voucher_number - a.voucher_number,
        );

        // Build output
        const summaryArray = params.include_summary
          ? Array.from(accountSummary.entries())
              .map(([account, data]) => ({
                account,
                total_debit: data.debit,
                total_credit: data.credit,
                net_change: data.credit - data.debit,
                debit_minus_credit: data.debit - data.credit,
                transaction_count: data.count,
              }))
              .sort((a, b) => a.account - b.account)
          : undefined;

        const coverage = scanCoverage(
          voucherList.length,
          missing,
          totalVouchers,
          result.truncated,
        );
        const output: Record<string, unknown> = {
          filter: {
            accounts: Array.from(accountFilter),
            account_range: params.account_range || null,
            financial_year: queryParams.financialyear,
            financial_year_id: queryParams.financialyear ?? null,
            date_range: dateRangeDescription || null,
            voucher_series: params.voucher_series || null,
          },
          ...coverage,
          coverage,
          warnings: coverage.complete ? [] : [coverageWarning(coverage)],
          vouchers_scanned: coverage.succeeded,
          total_vouchers_available: totalVouchers,
          truncated: result.truncated,
          truncation_reason: result.truncationReason,
          matching_transactions: matchingTransactions.length,
          summary: summaryArray,
          transactions: matchingTransactions,
        };

        // Format output
        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const accountDesc = params.account_number
            ? `Account ${params.account_number}`
            : params.account_range
              ? `Accounts ${params.account_range.from}-${params.account_range.to}`
              : `Accounts ${Array.from(accountFilter).join(", ")}`;

          const lines: string[] = [`# Account Activity: ${accountDesc}`, ""];

          if (dateRangeDescription) {
            lines.push(`**Period**: ${dateRangeDescription}`);
          }
          if (queryParams.financialyear !== undefined)
            lines.push(`**Financial Year**: ${queryParams.financialyear}`);
          lines.push(
            `**Vouchers Scanned**: ${coverage.succeeded} | **Matching Transactions**: ${matchingTransactions.length}`,
          );
          if (!coverage.complete) lines.push("", coverageWarning(coverage));

          if (result.truncated) {
            lines.push("");
            lines.push(`⚠️ **Note**: ${result.truncationReason}`);
          }

          if (summaryArray && summaryArray.length > 0) {
            lines.push("");
            lines.push("## Summary");
            lines.push("");
            lines.push(
              "| Account | Total Debit | Total Credit | Net Change | Transactions |",
            );
            lines.push(
              "|---------|-------------|--------------|------------|--------------|",
            );

            for (const s of summaryArray) {
              lines.push(
                `| ${s.account} | ${formatMoney(s.total_debit)} | ${formatMoney(s.total_credit)} | ${formatMoney(s.net_change)} | ${s.transaction_count} |`,
              );
            }
          }

          if (matchingTransactions.length > 0) {
            lines.push("");
            lines.push("## Transactions");
            lines.push("");
            lines.push(
              "| Date | Voucher | Account | Description | Debit | Credit |",
            );
            lines.push(
              "|------|---------|---------|-------------|-------|--------|",
            );

            const displayLimit = 100;
            const displayTransactions = matchingTransactions.slice(
              0,
              displayLimit,
            );

            for (const t of displayTransactions) {
              lines.push(
                `| ${formatDisplayDate(t.transaction_date)} | ${t.voucher_series}${t.voucher_number} | ${t.account} | ${t.description || t.voucher_description} | ${formatMoney(t.debit)} | ${formatMoney(t.credit)} |`,
              );
            }

            if (matchingTransactions.length > displayLimit) {
              lines.push(
                `| ... | ... | ... | *${matchingTransactions.length - displayLimit} more transactions* | ... | ... |`,
              );
            }
          } else {
            lines.push("");
            lines.push(
              coverage.complete
                ? "*No transactions found matching the account criteria.*"
                : "*No matching transactions in the data checked.*",
            );
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );

  // Search Vouchers Tool - Text search in voucher descriptions
  server.registerTool(
    "fortnox_search_vouchers",
    {
      title: "Search Vouchers",
      description: `Search vouchers by description text.

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Performs client-side text search across voucher descriptions.

Args:
  - search_text (string): Text to search for in voucher descriptions (min 2 chars)
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - period ('today' | ... | 'last_year'): Convenience date period filter
  - from_date (string): Filter vouchers from this date (YYYY-MM-DD)
  - to_date (string): Filter vouchers to this date (YYYY-MM-DD)
  - voucher_series (string): Filter by voucher series (e.g., 'A')
  - case_sensitive (boolean): Case-sensitive search (default: false)
  - include_rows (boolean): Search row descriptions and return row details (default: false)
  - include_removed (boolean): Include historical removed rows when include_rows is true (default: false)
  - max_vouchers (number): Max vouchers to scan, 10-500 (default: 500)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Vouchers with descriptions matching the search text.

Examples:
  - First call fortnox_list_financial_years to find that ID 4 = 2025
  - Find salary vouchers: search_text="salary", financial_year=4, period="this_year"
  - Find rent payments: search_text="rent", financial_year=4, voucher_series="B"`,
      inputSchema: SearchVouchersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params: SearchVouchersInput) => {
      try {
        const financialYear = resolveVoucherFilters(params);
        // Build query params
        const queryParams: Record<
          string,
          string | number | boolean | undefined
        > = {
          financialyear: financialYear,
        };

        // Handle period convenience filter
        let dateRangeDescription: string | undefined;
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
          dateRangeDescription = getPeriodDescription(params.period);
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
          if (params.from_date || params.to_date) {
            dateRangeDescription = `${params.from_date || "start"} to ${params.to_date || "end"}`;
          }
        }

        // Determine endpoint based on series filter
        let endpoint = "/3/vouchers";
        if (params.voucher_series) {
          endpoint = `/3/vouchers/sublist/${encodeURIComponent(params.voucher_series)}`;
        }

        // Fetch voucher list
        const result = await fetchAllPages<
          FortnoxVoucherListItem,
          VoucherListResponse
        >(
          endpoint,
          queryParams,
          (r) => r.Vouchers || [],
          (r) => r.MetaInformation?.["@TotalResources"] || 0,
          {
            maxResults: params.max_vouchers,
            maxPages: Math.ceil(params.max_vouchers / 100),
          },
        );

        const voucherList = result.items;
        const totalVouchers = result.total;

        // Prepare search
        const searchText = params.case_sensitive
          ? params.search_text
          : params.search_text.toLowerCase();

        const textMatches = (text: string | undefined): boolean => {
          if (!text) return false;
          const compareText = params.case_sensitive ? text : text.toLowerCase();
          return compareText.includes(searchText);
        };

        // First pass: filter by description in list
        const candidateVouchers = voucherList.filter((v) =>
          textMatches(v.Description),
        );

        // If include_rows is true, we need to fetch details and also check row descriptions
        interface MatchingVoucher {
          voucher_series: string;
          voucher_number: number;
          voucher_ref: ReturnType<typeof voucherReference>;
          transaction_date: string;
          description: string;
          matched_in: "description" | "row";
          rows?: Array<{
            account: number;
            description: string | null;
            debit: number;
            credit: number;
            removed: boolean;
          }>;
        }

        const matchingVouchers: MatchingVoucher[] = [];
        const missing: MissingVoucher[] = [];

        if (params.include_rows) {
          // Fetch details for all vouchers (to check row descriptions too)
          const batchSize = 10;
          for (let i = 0; i < voucherList.length; i += batchSize) {
            const batch = voucherList.slice(i, i + batchSize);

            const details = await fetchVoucherDetails(
              batch,
              financialYear,
              missing,
            );

            for (const voucher of details) {
              const descriptionMatch = textMatches(voucher.Description);
              const rows = voucherRows(voucher, params.include_removed);
              const rowMatch = rows.some((row) => textMatches(row.Description));

              if (descriptionMatch || rowMatch) {
                matchingVouchers.push({
                  voucher_series: voucher.VoucherSeries,
                  voucher_number: voucher.VoucherNumber,
                  voucher_ref: voucherReference(voucher, financialYear),
                  transaction_date: voucher.TransactionDate,
                  description: voucher.Description,
                  matched_in: descriptionMatch ? "description" : "row",
                  rows: rows.map((row) => ({
                    account: row.Account,
                    description: row.Description || null,
                    debit: row.Debit || 0,
                    credit: row.Credit || 0,
                    removed: row.Removed === true,
                  })),
                });
              }
            }

            // Rate limit delay between batches
            if (i + batchSize < voucherList.length) {
              await new Promise((resolve) =>
                setTimeout(resolve, FETCH_ALL_DELAY_MS),
              );
            }
          }
        }
        for (const v of candidateVouchers) {
          if (
            !params.include_rows ||
            missing.some(
              (voucher) =>
                voucher.voucher_series === v.VoucherSeries &&
                voucher.voucher_number === v.VoucherNumber,
            )
          ) {
            matchingVouchers.push({
              voucher_series: v.VoucherSeries,
              voucher_number: v.VoucherNumber,
              voucher_ref: voucherReference(v, financialYear),
              transaction_date: v.TransactionDate,
              description: v.Description,
              matched_in: "description",
            });
          }
        }

        // Sort by date descending
        matchingVouchers.sort(
          (a, b) =>
            b.transaction_date.localeCompare(a.transaction_date) ||
            b.voucher_number - a.voucher_number,
        );

        // Build output
        const coverage = scanCoverage(
          voucherList.length,
          missing,
          totalVouchers,
          result.truncated,
        );
        const output: Record<string, unknown> = {
          search_text: params.search_text,
          case_sensitive: params.case_sensitive,
          financial_year: queryParams.financialyear,
          financial_year_id: queryParams.financialyear ?? null,
          date_range: dateRangeDescription || null,
          voucher_series: params.voucher_series || null,
          ...coverage,
          coverage,
          warnings: coverage.complete ? [] : [coverageWarning(coverage)],
          vouchers_scanned: coverage.succeeded,
          total_vouchers_available: totalVouchers,
          truncated: result.truncated,
          truncation_reason: result.truncationReason,
          matching_count: matchingVouchers.length,
          vouchers: matchingVouchers,
        };

        // Format output
        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines: string[] = [
            `# Voucher Search: "${params.search_text}"`,
            "",
          ];

          if (dateRangeDescription) {
            lines.push(`**Period**: ${dateRangeDescription}`);
          }
          if (queryParams.financialyear !== undefined)
            lines.push(`**Financial Year**: ${queryParams.financialyear}`);
          lines.push(
            `**Vouchers Scanned**: ${coverage.succeeded} | **Matches**: ${matchingVouchers.length}`,
          );
          if (!coverage.complete) lines.push("", coverageWarning(coverage));

          if (result.truncated) {
            lines.push("");
            lines.push(`⚠️ **Note**: ${result.truncationReason}`);
          }

          if (matchingVouchers.length > 0) {
            lines.push("");
            lines.push("## Results");
            lines.push("");

            const displayLimit = 50;
            const displayVouchers = matchingVouchers.slice(0, displayLimit);

            for (const v of displayVouchers) {
              lines.push(
                `### ${v.voucher_series}${v.voucher_number} (${formatDisplayDate(v.transaction_date)})`,
              );
              lines.push(`**Description**: ${v.description}`);

              if (v.rows && v.rows.length > 0) {
                lines.push("");
                lines.push("| Account | Description | Debit | Credit |");
                lines.push("|---------|-------------|-------|--------|");
                for (const row of v.rows) {
                  const rowDesc = `${row.description || "-"}${row.removed ? " (removed)" : ""}`;
                  const highlight = textMatches(row.description || "")
                    ? " **"
                    : "";
                  lines.push(
                    `| ${row.account} | ${highlight}${rowDesc}${highlight} | ${formatMoney(row.debit)} | ${formatMoney(row.credit)} |`,
                  );
                }
              }
              lines.push("");
            }

            if (matchingVouchers.length > displayLimit) {
              lines.push(
                `*... and ${matchingVouchers.length - displayLimit} more matches*`,
              );
            }
          } else {
            lines.push("");
            lines.push(
              coverage.complete
                ? `*No vouchers found matching "${params.search_text}"*`
                : "*No matches in the data checked.*",
            );
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  );
}
