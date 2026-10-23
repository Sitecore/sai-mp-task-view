/**
 * Wrike data centres. The OAuth token `host` is untrusted, so API calls must use
 * one of these literal origins rather than a URL built from the response.
 * https://developers.wrike.com/docs/oauth-20-authorization
 */
const WRIKE_CURRENT_USER_URLS = {
  "www.wrike.com": "https://www.wrike.com/api/v4/contacts?me=true",
  "app-us2.wrike.com": "https://app-us2.wrike.com/api/v4/contacts?me=true",
  "app-eu.wrike.com": "https://app-eu.wrike.com/api/v4/contacts?me=true",
} as const;

function wrikeHostname(host: string): keyof typeof WRIKE_CURRENT_USER_URLS {
  const trimmed = host.trim();
  if (!trimmed) {
    throw new Error("Wrike token response is missing the host field.");
  }
  if (trimmed.includes("@") || trimmed.includes("\\")) {
    throw new Error("Wrike host is not on the allowlist.");
  }

  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    throw new Error("Invalid Wrike host in token response.");
  }

  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw new Error("Wrike host is not on the allowlist.");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Wrike host is not on the allowlist.");
  }

  const hostname = url.hostname.toLowerCase();
  if (
    hostname !== "www.wrike.com" &&
    hostname !== "app-us2.wrike.com" &&
    hostname !== "app-eu.wrike.com"
  ) {
    throw new Error("Wrike host is not on the allowlist.");
  }
  return hostname;
}

/**
 * Returns a fixed https origin for a known Wrike data centre.
 * The returned string is never derived from `host`.
 */
export function normalizeWrikeHost(host: string): string {
  switch (wrikeHostname(host)) {
    case "www.wrike.com":
      return "https://www.wrike.com";
    case "app-us2.wrike.com":
      return "https://app-us2.wrike.com";
    case "app-eu.wrike.com":
      return "https://app-eu.wrike.com";
  }
}

/** Profile URL for the signed-in user. Each result is a string literal. */
export function wrikeCurrentUserUrl(host: string): string {
  switch (wrikeHostname(host)) {
    case "www.wrike.com":
      return WRIKE_CURRENT_USER_URLS["www.wrike.com"];
    case "app-us2.wrike.com":
      return WRIKE_CURRENT_USER_URLS["app-us2.wrike.com"];
    case "app-eu.wrike.com":
      return WRIKE_CURRENT_USER_URLS["app-eu.wrike.com"];
  }
}

export function isPlaceholderWrikeSite(site: string | null | undefined): boolean {
  if (!site) return true;
  const normalized = site.trim().toLowerCase();
  return (
    normalized.includes("todo_replace") ||
    normalized === "" ||
    normalized === "https://todo_replace_with_platform_site"
  );
}

export function isPlaceholderWrikeUserId(userId: string | null | undefined): boolean {
  if (!userId) return true;
  return userId.trim().toLowerCase().includes("todo_replace");
}

export const WRIKE_MISSING_HOST_MESSAGE =
  "Wrike connection is missing a data-centre host. Disconnect and reconnect to Wrike.";
