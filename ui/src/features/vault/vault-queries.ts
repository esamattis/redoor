import { queryOptions } from "@tanstack/react-query";
import type { ApiClient } from "#ui/api/api-client.ts";
import { queryKeys } from "#ui/api/query-cache.ts";

/** The account's vault-encrypted SSH keys, listed in the vault settings for rewraps. */
export function vaultSshKeysQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.vaultSshKeys(),
        queryFn: () => api.listVaultSshKeys(),
    });
}

/** The vault without wrapped keys, shared by the vault dialog and the settings page. */
export function vaultStatusQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.vault(),
        queryFn: () => api.getVault(),
    });
}
