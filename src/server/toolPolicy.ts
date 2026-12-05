import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getRequestContext, runWithContext } from "../auth/context.js";
import {
  listLocalAccounts,
  configuredLocalAccount,
  resolveLocalAccount,
} from "../services/localAccounts.js";
import { buildErrorResponse } from "../services/formatters.js";

const genericTool = "fortnox_call_api_operation";
const listCompaniesTool = "fortnox_list_companies";
const connectCompanyTool = "fortnox_connect_company";
const catalogTools = new Set([
  "fortnox_list_api_operations",
  "fortnox_get_api_operation_details",
]);
const isDefaultTool = (name: string) =>
  name !== genericTool && !catalogTools.has(name);
const rulesSchema = z
  .object({
    tools: z.array(z.string().min(1)),
    operations: z.array(z.string().min(1)).optional(),
    local_files: z.boolean().optional(),
  })
  .strict();
const policySchema = z
  .object({
    local: z.record(rulesSchema).default({}),
    remote: z.record(rulesSchema).default({}),
  })
  .strict();

function usesLocalFile(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const params = value as {
    file?: { file_path?: unknown };
    body?: { file?: { file_path?: unknown } };
  };
  return (
    params.file?.file_path !== undefined ||
    params.body?.file?.file_path !== undefined
  );
}

export function enableToolPolicy(
  server: McpServer,
  remoteCompany?: () => Promise<string>,
) {
  const configuredPolicy = process.env.FORTNOX_TOOL_POLICY;
  const policy =
    configuredPolicy === undefined
      ? undefined
      : policySchema.parse(JSON.parse(configuredPolicy));
  const rules = new Map(
    Object.entries((remoteCompany ? policy?.remote : policy?.local) ?? {}),
  );
  const allows = (company: string, tool: string) => {
    const rule = rules.get(company);
    return (
      rule?.tools.includes(tool) &&
      (tool !== genericTool || Boolean(rule.operations?.length))
    );
  };
  const localCompanies = () => {
    const accounts = listLocalAccounts();
    return accounts.length ? accounts : [configuredLocalAccount()];
  };
  const visibleFor = (name: string, companies: string[]) => {
    if (!remoteCompany && name === connectCompanyTool) {
      return [...rules.keys()].some((company) => allows(company, name));
    }
    return companies.some((company) => allows(company, name));
  };

  const setRequestHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) => {
    const requestSchema: unknown = schema;
    if (requestSchema === ListToolsRequestSchema) {
      return setRequestHandler(schema, async (request, extra) => {
        const result = (await handler(request, extra)) as ListToolsResult;
        if (!policy) {
          return {
            ...result,
            tools: result.tools.filter((tool) => isDefaultTool(tool.name)),
          };
        }
        if (rules.size === 0) return { ...result, tools: [] };
        const companies = remoteCompany
          ? [await remoteCompany()]
          : localCompanies();
        return {
          ...result,
          tools: result.tools.filter((tool) =>
            visibleFor(tool.name, companies),
          ),
        };
      });
    }
    if (requestSchema !== CallToolRequestSchema)
      return setRequestHandler(schema, handler);
    return setRequestHandler(schema, async (request, extra) => {
      let routedAccount: string | undefined;
      try {
        const { name, arguments: params } = (request as CallToolRequest).params;
        if (!policy) {
          if (!isDefaultTool(name)) {
            throw new Error(`Tool policy denies '${name}'.`);
          }
          if (usesLocalFile(params)) {
            throw new Error(
              "Tool policy denies local file uploads without an explicit grant.",
            );
          }
          return handler(request, extra);
        }
        if (![...rules.keys()].some((company) => allows(company, name))) {
          throw new Error(`Tool policy denies '${name}'.`);
        }
        const input = params as
          | { account?: string; operation_id?: string }
          | undefined;
        const companyIndependent =
          !remoteCompany &&
          (name === listCompaniesTool || catalogTools.has(name));
        const company = remoteCompany
          ? await remoteCompany()
          : companyIndependent
            ? undefined
            : name === connectCompanyTool
              ? input?.account
              : resolveLocalAccount(input?.account);
        if (
          company === undefined
            ? !companyIndependent || !visibleFor(name, localCompanies())
            : !allows(company, name)
        ) {
          throw new Error(`Tool policy denies '${name}' for this company.`);
        }
        const rule = company === undefined ? undefined : rules.get(company);
        if (
          name === genericTool &&
          (!input?.operation_id ||
            !rule?.operations?.includes(input.operation_id))
        ) {
          throw new Error("Tool policy denies this Fortnox API operation.");
        }
        if (usesLocalFile(params) && (remoteCompany || !rule?.local_files)) {
          throw new Error(
            "Tool policy denies local file uploads for this company.",
          );
        }
        if (!remoteCompany && name !== connectCompanyTool)
          routedAccount = company;
      } catch (error) {
        return buildErrorResponse(error);
      }
      if (routedAccount !== undefined) {
        return runWithContext(
          { ...getRequestContext(), account: routedAccount },
          () => handler(request, extra),
        );
      }
      return handler(request, extra);
    });
  };

  return {
    canListLocalCompany: (account: string) =>
      !policy || Boolean(allows(account, listCompaniesTool)),
  };
}
