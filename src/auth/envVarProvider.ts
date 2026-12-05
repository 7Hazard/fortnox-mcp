import axios, { AxiosError } from "axios";
import { FORTNOX_OAUTH_URL, TOKEN_REFRESH_BUFFER_MS } from "../constants.js";
import { ITokenProvider, TokenInfo, AuthRequiredError } from "./types.js";
import {
  getFortnoxCredentials,
  hasRequiredFortnoxScopes,
} from "./credentials.js";
import {
  CompanyIdentity,
  readPersistedTokens,
  persistTokens,
} from "./fileTokenStore.js";

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

// Local mode token provider
export class EnvVarTokenProvider implements ITokenProvider {
  private clientId: string;
  private clientSecret: string;
  private tokens: TokenInfo | null = null;
  private refreshPromise: Promise<string> | null = null;

  constructor(
    private account?: string,
    allowEnvSeed = true,
  ) {
    const { clientId, clientSecret } = getFortnoxCredentials();
    this.clientId = clientId;
    this.clientSecret = clientSecret;

    // Initialize tokens: prefer persisted file (has latest refresh token),
    // fall back to environment variables for first-time setup
    const persisted = readPersistedTokens(this.account);
    const envRefreshToken = allowEnvSeed
      ? process.env.FORTNOX_REFRESH_TOKEN
      : undefined;

    if (
      persisted?.refreshToken &&
      hasRequiredFortnoxScopes(persisted.scope || "")
    ) {
      this.tokens = {
        accessToken: persisted.accessToken || "",
        refreshToken: persisted.refreshToken,
        expiresAt: persisted.expiresAt || 0,
        scope: persisted.scope || process.env.FORTNOX_SCOPE || "",
      };
    } else if (
      !persisted?.refreshToken &&
      envRefreshToken &&
      hasRequiredFortnoxScopes(process.env.FORTNOX_SCOPE || "")
    ) {
      this.tokens = {
        accessToken: process.env.FORTNOX_ACCESS_TOKEN || "",
        refreshToken: envRefreshToken,
        expiresAt: process.env.FORTNOX_ACCESS_TOKEN ? Date.now() + 3600000 : 0,
        scope: process.env.FORTNOX_SCOPE || "",
      };
    }
  }

  async getAccessToken(_userId?: string): Promise<string> {
    if (!this.tokens) {
      throw new AuthRequiredError();
    }

    const needsRefresh =
      Date.now() >= this.tokens.expiresAt - TOKEN_REFRESH_BUFFER_MS;

    if (needsRefresh || !this.tokens.accessToken) {
      if (!this.refreshPromise) {
        this.refreshPromise = this.refreshAccessToken().finally(() => {
          this.refreshPromise = null;
        });
      }
      return this.refreshPromise;
    }

    return this.tokens.accessToken;
  }

  isAuthenticated(_userId?: string): boolean {
    return this.tokens !== null && this.tokens.refreshToken !== "";
  }

  getTokenInfo(_userId?: string): TokenInfo | null {
    return this.tokens;
  }

  async exchangeAuthorizationCode(
    code: string,
    redirectUri: string,
    verifyCompany?: (accessToken: string) => Promise<CompanyIdentity>,
  ): Promise<void> {
    const tokenUrl = `${FORTNOX_OAUTH_URL}/token`;
    const auth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString(
      "base64",
    );

    try {
      const response = await axios.post<TokenResponse>(
        tokenUrl,
        new URLSearchParams({
          grant_type: "authorization_code",
          code: code,
          redirect_uri: redirectUri,
        }),
        {
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
        },
      );

      if (!hasRequiredFortnoxScopes(response.data.scope || "")) {
        throw new AuthRequiredError(
          this.account,
          "Fortnox authorization returned insufficient scopes.",
          "INSUFFICIENT_SCOPE",
        );
      }
      const company = await verifyCompany?.(response.data.access_token);
      this.storeTokens(response.data, company);
    } catch (error) {
      throw this.handleAuthError(
        error,
        "Failed to exchange authorization code",
      );
    }
  }

  getAuthorizationUrl(
    redirectUri: string,
    scopes: string[],
    state?: string,
  ): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      scope: scopes.join(" "),
      response_type: "code",
      access_type: "offline",
    });

    if (state) {
      params.set("state", state);
    }

    return `${FORTNOX_OAUTH_URL}/auth?${params.toString()}`;
  }

  private async refreshAccessToken(): Promise<string> {
    if (!this.tokens?.refreshToken) {
      throw new Error("No refresh token available");
    }

    const tokenUrl = `${FORTNOX_OAUTH_URL}/token`;
    const auth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString(
      "base64",
    );

    try {
      const response = await axios.post<TokenResponse>(
        tokenUrl,
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: this.tokens.refreshToken,
        }),
        {
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
        },
      );

      if (!hasRequiredFortnoxScopes(response.data.scope)) {
        this.tokens = null;
        throw new AuthRequiredError(
          undefined,
          "Fortnox authorization returned insufficient scopes. Please re-authorize the application.",
          "INSUFFICIENT_SCOPE",
        );
      }

      this.storeTokens(response.data);
      return this.tokens!.accessToken;
    } catch (error) {
      if (error instanceof AuthRequiredError) throw error;

      const refreshError = this.handleAuthError(
        error,
        "Failed to refresh access token",
      );
      if (
        error instanceof AxiosError &&
        error.response?.data?.error === "invalid_grant"
      ) {
        this.tokens = null;
        throw new AuthRequiredError(this.account, refreshError.message);
      }
      throw refreshError;
    }
  }

  private storeTokens(
    response: TokenResponse,
    company?: CompanyIdentity,
  ): void {
    const expiresAt = Date.now() + response.expires_in * 1000;
    this.tokens = {
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresAt,
      scope: response.scope,
    };
    // Persist to file so new refresh token survives process restarts
    persistTokens(
      response.refresh_token,
      response.access_token,
      expiresAt,
      response.scope,
      this.account,
      company,
    );
  }

  private handleAuthError(error: unknown, context: string): Error {
    if (error instanceof AxiosError) {
      const status = error.response?.status;
      const data = error.response?.data;

      if (status === 401) {
        return new Error(
          `${context}: Invalid credentials. Check FORTNOX_CLIENT_ID and FORTNOX_CLIENT_SECRET.`,
        );
      }
      if (status === 400) {
        const errorDesc =
          data?.error_description || data?.error || "Bad request";
        return new Error(`${context}: ${errorDesc}`);
      }
      return new Error(
        `${context}: API error ${status} - ${JSON.stringify(data)}`,
      );
    }

    return new Error(
      `${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
